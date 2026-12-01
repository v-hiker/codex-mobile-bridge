import Foundation
import Darwin

enum LanDiscovery {
    static let serviceType = "_codexbridge._tcp."
    static let udpDiscoverType = "codex-bridge-discover"
    static let udpReplyType = "codex-bridge-here"
    static let defaultPort = 8787

    static func isPrivateLanIpv4(_ host: String) -> Bool {
        ConnectionDiscovery.isPrivateLanIpv4(host)
    }

    static func isPrivateLanOrigin(_ url: String) -> Bool {
        ConnectionDiscovery.isPrivateLanOrigin(url)
    }

    static func candidatePorts(_ savedEndpoints: [String]) -> [UInt16] {
        var ports = [UInt16]()
        for endpoint in savedEndpoints where endpoint.hasPrefix("http://") {
            if let port = URLComponents(string: endpoint)?.port, (1...65535).contains(port) {
                let value = UInt16(port)
                if !ports.contains(value) {
                    ports.append(value)
                    if ports.count >= 4 { break }
                }
            }
        }
        if ports.count < 4, !ports.contains(UInt16(defaultPort)) {
            ports.append(UInt16(defaultPort))
        }
        return ports
    }

    static func parseUdpReply(_ data: Data, deviceId: String, nonce: String) -> [String] {
        guard data.count > 0, data.count <= 4096,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["type"] as? String == udpReplyType,
              json["v"] as? Int == 1,
              json["deviceId"] as? String == deviceId,
              json["nonce"] as? String == nonce else { return [] }
        var origins = [String]()
        if let single = json["origin"] as? String, isPrivateLanOrigin(single), !origins.contains(single) {
            origins.append(single)
        }
        if let list = json["origins"] as? [String] {
            for item in list.prefix(16) where isPrivateLanOrigin(item) && !origins.contains(item) {
                origins.append(item)
            }
        }
        return origins
    }

    static func broadcastTargets() -> [in_addr] {
        var targets = [in_addr]()
        var seen = Set<UInt32>()
        var ifap: UnsafeMutablePointer<ifaddrs>?
        if getifaddrs(&ifap) == 0, let first = ifap {
            defer { freeifaddrs(first) }
            var cursor: UnsafeMutablePointer<ifaddrs>? = first
            while let ptr = cursor {
                let flags = Int32(ptr.pointee.ifa_flags)
                if (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0, (flags & IFF_BROADCAST) != 0,
                   let dst = ptr.pointee.ifa_dstaddr, dst.pointee.sa_family == sa_family_t(AF_INET) {
                    let sin = dst.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                    if seen.insert(sin.sin_addr.s_addr).inserted {
                        targets.append(sin.sin_addr)
                    }
                }
                cursor = ptr.pointee.ifa_next
            }
        }
        var global = in_addr()
        if inet_pton(AF_INET, "255.255.255.255", &global) == 1, seen.insert(global.s_addr).inserted {
            targets.append(global)
        }
        return targets
    }

    static func discover(deviceId: String, savedEndpoints: [String], timeout: TimeInterval = 3.5) -> AsyncStream<String> {
        let ports = candidatePorts(savedEndpoints)
        let prefix = "cmb-" + String(deviceId.prefix(12))
        return AsyncStream { continuation in
            let state = DiscoveryState(continuation: continuation)
            let bonjour = BonjourSession(deviceId: deviceId, servicePrefix: prefix) { origin in
                state.emit(origin)
            }
            bonjour.start()

            let udpTask = Task.detached {
                let origins = udpProbe(deviceId: deviceId, ports: ports, targets: broadcastTargets(), timeout: timeout)
                for origin in origins {
                    state.emit(origin)
                }
            }

            let finishTask = Task {
                try? await Task.sleep(nanoseconds: UInt64(max(0.4, timeout) * 1_000_000_000))
                if state.finish() {
                    bonjour.stop()
                    udpTask.cancel()
                }
            }

            continuation.onTermination = { _ in
                _ = state.finish(yieldFinish: false)
                finishTask.cancel()
                udpTask.cancel()
                bonjour.stop()
            }
        }
    }

    private static func udpProbe(deviceId: String, ports: [UInt16], targets: [in_addr], timeout: TimeInterval) -> [String] {
        guard !deviceId.isEmpty, !ports.isEmpty, !targets.isEmpty else { return [] }
        let nonce = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(16))
        guard let payload = try? JSONSerialization.data(withJSONObject: [
            "type": udpDiscoverType,
            "v": 1,
            "deviceId": deviceId,
            "nonce": nonce
        ]) else { return [] }

        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { Darwin.close(fd) }

        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &yes, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 0, tv_usec: 250_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        func sendAll() {
            for target in targets {
                for port in ports where port >= 1 {
                    var addr = sockaddr_in()
                    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                    addr.sin_family = sa_family_t(AF_INET)
                    addr.sin_port = port.bigEndian
                    addr.sin_addr = target
                    payload.withUnsafeBytes { raw in
                        withUnsafePointer(to: &addr) { ptr in
                            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                                _ = Darwin.sendto(fd, raw.baseAddress, raw.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                            }
                        }
                    }
                }
            }
        }

        let started = ProcessInfo.processInfo.systemUptime
        let deadline = started + max(0.3, timeout)
        var resent = false
        var found = [String]()
        var buffer = [UInt8](repeating: 0, count: 2048)

        sendAll()
        while !Task.isCancelled && ProcessInfo.processInfo.systemUptime < deadline {
            if !resent && ProcessInfo.processInfo.systemUptime - started >= 0.7 {
                resent = true
                sendAll()
            }
            var sender = sockaddr_storage()
            var senderLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let count = withUnsafeMutablePointer(to: &sender) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.recvfrom(fd, &buffer, buffer.count, 0, sa, &senderLen)
                }
            }
            if count > 0 {
                let origins = parseUdpReply(Data(buffer.prefix(Int(count))), deviceId: deviceId, nonce: nonce)
                for origin in origins where !found.contains(origin) {
                    found.append(origin)
                }
                if !found.isEmpty { break }
            }
        }
        return found
    }
}

private final class DiscoveryState: @unchecked Sendable {
    private let lock = NSLock()
    private var seen = Set<String>()
    private var finished = false
    private let continuation: AsyncStream<String>.Continuation

    init(continuation: AsyncStream<String>.Continuation) {
        self.continuation = continuation
    }

    func emit(_ origin: String) {
        guard LanDiscovery.isPrivateLanOrigin(origin) else { return }
        lock.lock()
        let isNew = !finished && seen.insert(origin).inserted
        lock.unlock()
        if isNew {
            continuation.yield(origin)
        }
    }

    func finish(yieldFinish: Bool = true) -> Bool {
        lock.lock()
        let shouldFinish = !finished
        finished = true
        lock.unlock()
        if shouldFinish && yieldFinish {
            continuation.finish()
        }
        return shouldFinish
    }
}

private final class BonjourSession: NSObject, NetServiceBrowserDelegate, NetServiceDelegate, @unchecked Sendable {
    private let deviceId: String
    private let servicePrefix: String
    private let onCandidate: @Sendable (String) -> Void
    private var browser: NetServiceBrowser?
    private var resolving = [NetService]()
    private var stopped = false

    init(deviceId: String, servicePrefix: String, onCandidate: @escaping @Sendable (String) -> Void) {
        self.deviceId = deviceId
        self.servicePrefix = servicePrefix
        self.onCandidate = onCandidate
    }

    func start() {
        DispatchQueue.main.async {
            guard !self.stopped else { return }
            let b = NetServiceBrowser()
            b.delegate = self
            self.browser = b
            b.searchForServices(ofType: LanDiscovery.serviceType, inDomain: "local.")
        }
    }

    func stop() {
        DispatchQueue.main.async {
            guard !self.stopped else { return }
            self.stopped = true
            self.browser?.stop()
            self.browser?.delegate = nil
            self.browser = nil
            for service in self.resolving {
                service.stop()
                service.delegate = nil
            }
            self.resolving.removeAll()
        }
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        DispatchQueue.main.async {
            guard !self.stopped, service.name.hasPrefix(self.servicePrefix) else { return }
            service.delegate = self
            self.resolving.append(service)
            service.resolve(withTimeout: 3.0)
        }
    }

    func netServiceDidResolveAddress(_ sender: NetService) {
        DispatchQueue.main.async {
            defer {
                sender.delegate = nil
                self.resolving.removeAll { $0 === sender }
            }
            guard !self.stopped else { return }
            if let txt = sender.txtRecordData() {
                let dict = NetService.dictionary(fromTXTRecord: txt)
                if let idData = dict["id"], let txtId = String(data: idData, encoding: .utf8), txtId != self.deviceId {
                    return
                }
            }
            let port = sender.port
            guard (1...65535).contains(port), let addresses = sender.addresses else { return }
            for raw in addresses {
                var sin = sockaddr_in()
                let size = MemoryLayout<sockaddr_in>.size
                guard raw.count >= size else { continue }
                raw.withUnsafeBytes { bytes in
                    if let base = bytes.baseAddress {
                        memcpy(&sin, base, size)
                    }
                }
                guard sin.sin_family == sa_family_t(AF_INET) else { continue }
                var hostBuffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var addr = sin.sin_addr
                guard inet_ntop(AF_INET, &addr, &hostBuffer, socklen_t(INET_ADDRSTRLEN)) != nil else { continue }
                let host = String(cString: hostBuffer)
                let origin = "http://\(host):\(port)"
                if LanDiscovery.isPrivateLanOrigin(origin) {
                    self.onCandidate(origin)
                }
            }
        }
    }

    func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
        DispatchQueue.main.async {
            sender.delegate = nil
            self.resolving.removeAll { $0 === sender }
        }
    }
}
