"""Zero-config private-LAN discovery responder (mDNS DNS-SD + UDP broadcast fallback).

Only non-sensitive instance metadata (gateway deviceId + port + active private IPv4)
is advertised. Root credentials, session tokens, hostnames, and chat contents are
never broadcast or disclosed.
"""
import json
import logging
import re
import select
import socket
import struct
import threading
import time

from .interfaces import is_private_lan_ip


LOGGER = logging.getLogger(__name__)

MDNS_ADDR = '224.0.0.251'
MDNS_PORT = 5353
SERVICE_TYPE = '_codexbridge._tcp.local.'
SERVICES_ENUM = '_services._dns-sd._udp.local.'
UDP_DISCOVER_TYPE = 'codex-bridge-discover'
UDP_REPLY_TYPE = 'codex-bridge-here'

TYPE_A = 1
TYPE_PTR = 12
TYPE_TXT = 16
TYPE_SRV = 33
TYPE_ANY = 255
CLASS_IN = 1
CACHE_FLUSH = 0x8001

_DEVICE_ID_RE = re.compile(r'^[a-f0-9]{16,64}$')
_NONCE_RE = re.compile(r'^[a-f0-9]{8,64}$')


def instance_name(device_id):
    return f'cmb-{device_id[:12]}.{SERVICE_TYPE}'


def host_name(device_id):
    return f'cmb-{device_id[:12]}.local.'


def encode_dns_name(name):
    parts = [part for part in name.rstrip('.').split('.') if part]
    encoded = bytearray()
    for part in parts:
        raw = part.encode('ascii')
        if not 1 <= len(raw) <= 63:
            raise ValueError('Invalid DNS label length')
        encoded.append(len(raw))
        encoded.extend(raw)
    encoded.append(0)
    return bytes(encoded)


def decode_dns_name(packet, offset):
    labels = []
    pos = offset
    end_pos = None
    jumps = 0
    length = len(packet)
    while pos < length:
        tag = packet[pos]
        if tag == 0:
            if end_pos is None:
                end_pos = pos + 1
            break
        if (tag & 0xC0) == 0xC0:
            if pos + 1 >= length:
                raise ValueError('Truncated DNS pointer')
            pointer = ((tag & 0x3F) << 8) | packet[pos + 1]
            if pointer >= length or jumps >= 16:
                raise ValueError('Invalid DNS pointer')
            if end_pos is None:
                end_pos = pos + 2
            pos = pointer
            jumps += 1
            continue
        if tag > 63 or pos + 1 + tag > length:
            raise ValueError('Invalid DNS label')
        labels.append(packet[pos + 1:pos + 1 + tag].decode('utf-8', errors='replace'))
        pos += 1 + tag
    else:
        raise ValueError('Unterminated DNS name')
    name = '.'.join(labels) + '.' if labels else '.'
    return name.lower(), end_pos if end_pos is not None else pos


def parse_mdns_questions(packet):
    """Return [(qname, qtype, qclass), ...] for a DNS/mDNS query packet."""
    if not isinstance(packet, (bytes, bytearray)) or len(packet) < 12:
        return []
    _, flags, qdcount, _, _, _ = struct.unpack('!HHHHHH', packet[:12])
    if flags & 0x8000:
        return []
    offset = 12
    questions = []
    for _ in range(min(qdcount, 32)):
        try:
            qname, offset = decode_dns_name(packet, offset)
        except ValueError:
            break
        if offset + 4 > len(packet):
            break
        qtype, qclass = struct.unpack('!HH', packet[offset:offset + 4])
        offset += 4
        questions.append((qname, qtype, qclass))
    return questions


def _pack_rr(name, rtype, rclass, ttl, rdata):
    return encode_dns_name(name) + struct.pack('!HHIH', rtype, rclass, ttl, len(rdata)) + rdata


def build_mdns_response(device_id, port, address, ttl=120, include_enum=False):
    """Build an RFC 6762 mDNS response packet advertising one private LAN IPv4."""
    if not _DEVICE_ID_RE.fullmatch(device_id or ''):
        raise ValueError('Invalid deviceId')
    canonical = is_private_lan_ip(address)
    if not canonical or not 1 <= int(port) <= 65535:
        raise ValueError('Invalid LAN endpoint')
    inst = instance_name(device_id)
    host = host_name(device_id)
    unique_class = CACHE_FLUSH if ttl > 0 else CLASS_IN
    txt_items = [b'v=1', f'id={device_id}'.encode('ascii')]
    txt_rdata = b''.join(bytes([len(item)]) + item for item in txt_items)
    srv_rdata = struct.pack('!HHH', 0, 0, int(port)) + encode_dns_name(host)
    a_rdata = socket.inet_aton(canonical)
    records = []
    if include_enum:
        records.append(_pack_rr(SERVICES_ENUM, TYPE_PTR, CLASS_IN, ttl, encode_dns_name(SERVICE_TYPE)))
    records.append(_pack_rr(SERVICE_TYPE, TYPE_PTR, CLASS_IN, ttl, encode_dns_name(inst)))
    records.append(_pack_rr(inst, TYPE_SRV, unique_class, ttl, srv_rdata))
    records.append(_pack_rr(inst, TYPE_TXT, unique_class, ttl, txt_rdata))
    records.append(_pack_rr(host, TYPE_A, unique_class, ttl, a_rdata))
    header = struct.pack('!HHHHHH', 0, 0x8400, 0, len(records), 0, 0)
    return header + b''.join(records)


def select_best_address(addresses, peer_ip):
    """Pick the active private LAN IPv4 closest to peer_ip (/24 > /16 > first)."""
    if not addresses:
        return None
    canonical_peer = is_private_lan_ip(peer_ip)
    if not canonical_peer:
        return addresses[0]
    peer_parts = canonical_peer.split('.')
    for addr in addresses:
        if addr.split('.')[:3] == peer_parts[:3]:
            return addr
    for addr in addresses:
        if addr.split('.')[:2] == peer_parts[:2]:
            return addr
    return addresses[0]


def handle_udp_probe(payload, device_id, port, addresses, peer_ip):
    """Validate an incoming UDP discovery probe and return a JSON reply or None."""
    if not addresses or not isinstance(payload, (bytes, bytearray)) or len(payload) > 512:
        return None
    if not is_private_lan_ip(peer_ip):
        return None
    try:
        data = json.loads(payload.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    if (data.get('type') != UDP_DISCOVER_TYPE or data.get('v') != 1
            or data.get('deviceId') != device_id):
        return None
    nonce = data.get('nonce')
    if not isinstance(nonce, str) or not _NONCE_RE.fullmatch(nonce):
        return None
    best = select_best_address(addresses, peer_ip)
    if not best:
        return None
    ordered = [best] + [addr for addr in addresses if addr != best]
    origins = [f'http://{addr}:{int(port)}' for addr in ordered[:8]]
    reply = {
        'type': UDP_REPLY_TYPE,
        'v': 1,
        'deviceId': device_id,
        'nonce': nonce,
        'origin': origins[0],
        'origins': origins,
    }
    return json.dumps(reply, separators=(',', ':')).encode('utf-8')


class LanDiscoveryResponder:
    """Respond to private-LAN mDNS queries and UDP discovery probes for this gateway."""

    def __init__(self, device_id, port, *, mdns_port=MDNS_PORT, udp_port=None, enabled=True):
        if not _DEVICE_ID_RE.fullmatch(device_id or ''):
            raise ValueError('Invalid deviceId')
        self.device_id = device_id
        self.port = int(port)
        self.mdns_port = int(mdns_port)
        self.udp_port = self.port if udp_port is None else int(udp_port)
        self.enabled = bool(enabled)
        self._lock = threading.RLock()
        self._addresses = []
        self._joined = set()
        self._mdns_sock = None
        self._udp_sock = None
        self._stop = threading.Event()
        self._thread = None
        self._last_multicast = 0.0
        self._reannounce_at = 0.0

    @property
    def actual_udp_port(self):
        with self._lock:
            if self._udp_sock is None:
                return None
            return self._udp_sock.getsockname()[1]

    def addresses(self):
        with self._lock:
            return list(self._addresses)

    def start(self):
        with self._lock:
            if not self.enabled or (self._thread and self._thread.is_alive()):
                return
            self._stop.clear()
            self._open_udp_socket()
            self._open_mdns_socket()
            if self._udp_sock is None and self._mdns_sock is None:
                return
            for addr in self._addresses:
                self._join_multicast(addr)
            if self._addresses:
                self._announce_locked(self._addresses, ttl=120)
                self._reannounce_at = time.monotonic() + 0.5
            self._thread = threading.Thread(target=self._run, name='lan-discovery', daemon=True)
            self._thread.start()

    def _open_udp_socket(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.bind(('0.0.0.0', self.udp_port))
            sock.setblocking(False)
            self._udp_sock = sock
        except OSError as exc:
            LOGGER.warning('LAN UDP discovery socket unavailable on port %s: %s', self.udp_port, exc)
            sock.close()
            self._udp_sock = None

    def _open_mdns_socket(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, 'SO_REUSEPORT'):
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                except OSError:
                    pass
            sock.bind(('', self.mdns_port))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)
            sock.setblocking(False)
            self._mdns_sock = sock
        except OSError as exc:
            LOGGER.warning('LAN mDNS discovery socket unavailable on port %s: %s', self.mdns_port, exc)
            sock.close()
            self._mdns_sock = None

    def _join_multicast(self, addr):
        if self._mdns_sock is None or addr in self._joined:
            return
        try:
            mreq = socket.inet_aton(MDNS_ADDR) + socket.inet_aton(addr)
            self._mdns_sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
            self._joined.add(addr)
        except OSError:
            pass

    def _drop_multicast(self, addr):
        if self._mdns_sock is None or addr not in self._joined:
            self._joined.discard(addr)
            return
        try:
            mreq = socket.inet_aton(MDNS_ADDR) + socket.inet_aton(addr)
            self._mdns_sock.setsockopt(socket.IPPROTO_IP, socket.IP_DROP_MEMBERSHIP, mreq)
        except OSError:
            pass
        self._joined.discard(addr)

    def _announce_locked(self, addresses, ttl=120, include_enum=False):
        if self._mdns_sock is None:
            return
        for addr in addresses:
            try:
                self._mdns_sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(addr))
                packet = build_mdns_response(self.device_id, self.port, addr, ttl=ttl, include_enum=include_enum)
                self._mdns_sock.sendto(packet, (MDNS_ADDR, self.mdns_port))
            except OSError:
                pass

    def update_addresses(self, addresses):
        cleaned = sorted({c for item in (addresses or ()) for c in (is_private_lan_ip(item),) if c})
        with self._lock:
            previous = self._addresses
            if cleaned == previous:
                return
            removed = [addr for addr in previous if addr not in cleaned]
            added = [addr for addr in cleaned if addr not in previous]
            self._addresses = cleaned
            if self._mdns_sock is not None:
                if removed:
                    self._announce_locked(removed, ttl=0)
                    for addr in removed:
                        self._drop_multicast(addr)
                for addr in added:
                    self._join_multicast(addr)
                if added:
                    self._announce_locked(added, ttl=120)
                    self._reannounce_at = time.monotonic() + 0.5

    def _handle_udp_packet(self, payload, peer):
        with self._lock:
            addresses = list(self._addresses)
            sock = self._udp_sock
        if sock is None:
            return
        reply = handle_udp_probe(payload, self.device_id, self.port, addresses, peer[0])
        if reply is not None:
            try:
                sock.sendto(reply, peer)
            except OSError:
                pass

    def _handle_mdns_packet(self, payload, peer):
        if not is_private_lan_ip(peer[0]):
            return
        questions = parse_mdns_questions(payload)
        if not questions:
            return
        inst = instance_name(self.device_id)
        host = host_name(self.device_id)
        want_enum = False
        matched = False
        unicast = peer[1] != self.mdns_port
        for qname, qtype, qclass in questions:
            if qname == SERVICES_ENUM and qtype in (TYPE_PTR, TYPE_ANY):
                want_enum = True
                matched = True
            elif qname == SERVICE_TYPE and qtype in (TYPE_PTR, TYPE_ANY):
                matched = True
            elif qname == inst and qtype in (TYPE_SRV, TYPE_TXT, TYPE_ANY):
                matched = True
            elif qname == host and qtype in (TYPE_A, TYPE_ANY):
                matched = True
            if qclass & 0x8000:
                unicast = True
        if not matched:
            return
        with self._lock:
            addresses = list(self._addresses)
            sock = self._mdns_sock
            if not addresses or sock is None:
                return
            best = select_best_address(addresses, peer[0])
            if unicast and best:
                try:
                    packet = build_mdns_response(self.device_id, self.port, best, ttl=120, include_enum=want_enum)
                    sock.sendto(packet, peer)
                except OSError:
                    pass
            now = time.monotonic()
            if now - self._last_multicast >= 0.25:
                self._last_multicast = now
                self._announce_locked([best] if best else addresses, ttl=120, include_enum=want_enum)

    def _run(self):
        while not self._stop.is_set():
            with self._lock:
                socks = [sock for sock in (self._udp_sock, self._mdns_sock) if sock is not None]
                reannounce_at = self._reannounce_at
                if reannounce_at and time.monotonic() >= reannounce_at:
                    self._reannounce_at = 0.0
                    if self._addresses:
                        self._announce_locked(self._addresses, ttl=120)
            if not socks:
                break
            try:
                readable, _, _ = select.select(socks, [], [], 0.35)
            except (OSError, ValueError):
                break
            for sock in readable:
                try:
                    data, peer = sock.recvfrom(4096)
                except OSError:
                    continue
                if sock is self._udp_sock:
                    self._handle_udp_packet(data, peer)
                elif sock is self._mdns_sock:
                    self._handle_mdns_packet(data, peer)

    def set_enabled(self, enabled):
        target = bool(enabled)
        with self._lock:
            if target:
                self.enabled = True
                self.start()
                return
            self.enabled = False
        self._stop_responder()

    def _stop_responder(self):
        self._stop.set()
        with self._lock:
            if self._mdns_sock is not None and self._addresses:
                self._announce_locked(self._addresses, ttl=0)
            for addr in list(self._joined):
                self._drop_multicast(addr)
            thread = self._thread
            self._thread = None
            udp_sock, mdns_sock = self._udp_sock, self._mdns_sock
            self._udp_sock = self._mdns_sock = None
            self._reannounce_at = 0.0
        for sock in (udp_sock, mdns_sock):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
        if thread and thread is not threading.current_thread():
            thread.join(timeout=2)

    def close(self):
        with self._lock:
            self.enabled = False
        self._stop_responder()
