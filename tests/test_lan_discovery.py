import hashlib
import hmac
import http.client
import json
import socket
import struct
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

from bridge.api.httpd import GatewayServer
from bridge.features.auth.auth import Auth, password_record
from bridge.features.network.discovery import ConnectionDiscovery, mac
from bridge.features.network.interfaces import is_lan_origin, is_private_lan_ip
from bridge.features.network.lan_discovery import (
    CLASS_IN,
    SERVICES_ENUM,
    SERVICE_TYPE,
    TYPE_A,
    TYPE_PTR,
    TYPE_SRV,
    TYPE_TXT,
    LanDiscoveryResponder,
    build_mdns_response,
    decode_dns_name,
    encode_dns_name,
    handle_udp_probe,
    host_name,
    instance_name,
    parse_mdns_questions,
    select_best_address,
)
from bridge.features.network.runtime import DynamicListenerManager


ROOT = Path(__file__).resolve().parents[1]


def _build_mdns_query(name, qtype, unicast=False):
    header = struct.pack('!HHHHHH', 0, 0, 1, 0, 0, 0)
    qclass = CLASS_IN | (0x8000 if unicast else 0)
    return header + encode_dns_name(name) + struct.pack('!HH', qtype, qclass)


def _parse_mdns_answers(packet):
    _, flags, _, ancount, _, _ = struct.unpack('!HHHHHH', packet[:12])
    assert flags == 0x8400
    offset = 12
    records = []
    for _ in range(ancount):
        name, offset = decode_dns_name(packet, offset)
        rtype, rclass, ttl, rdlen = struct.unpack('!HHIH', packet[offset:offset + 10])
        offset += 10
        rdata = packet[offset:offset + rdlen]
        offset += rdlen
        records.append((name, rtype, rclass, ttl, rdata))
    return records


class LanDiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=ROOT / '.tmp')
        self.clock_now = 100.0
        self.auth = Auth({'mode': 'password', 'sessionHours': 0})
        self.secret, _ = self.auth.new_session('192.168.0.15', 'BridgeMobile/2.2.2-Android')
        self.old_lan = 'http://192.168.0.101:8787'
        self.new_lan = 'http://192.168.0.16:8787'
        self.fixed_https = 'https://chorus.tail1dbae6.ts.net'
        self.gateway = SimpleNamespace(
            auth=self.auth,
            origins={'http://127.0.0.1:8787', self.fixed_https, self.new_lan},
        )
        self.discovery = ConnectionDiscovery(
            self.tmp.name,
            self.gateway,
            clock=lambda: self.clock_now,
        )
        # Register initial paired session before LAN IP rotated from .101 -> .16
        self.gateway.origins.add(self.old_lan)
        self.initial_routes = self.discovery.mobile_routes(self.secret)
        self.gateway.origins.discard(self.old_lan)
        self.device_id = self.initial_routes['deviceId']
        self.verifier = self.auth.key(mac(self.secret, 'gateway-route-renew-v1'))
        self.verifier_id = hashlib.sha256(self.verifier.encode()).hexdigest()

    def tearDown(self):
        self.tmp.cleanup()

    def test_private_lan_validators(self):
        self.assertEqual(is_private_lan_ip('192.168.0.16'), '192.168.0.16')
        self.assertEqual(is_private_lan_ip('10.1.2.3'), '10.1.2.3')
        self.assertEqual(is_private_lan_ip('172.16.0.5'), '172.16.0.5')
        self.assertEqual(is_private_lan_ip('::ffff:192.168.1.9'), '192.168.1.9')
        for bad in ('127.0.0.1', '169.254.1.2', '100.113.132.60', '8.8.8.8', '172.32.0.1', '224.0.0.251', '255.255.255.255'):
            self.assertIsNone(is_private_lan_ip(bad), bad)
        self.assertTrue(is_lan_origin('http://192.168.0.16:8787'))
        for bad_origin in (
            'https://192.168.0.16:8787',
            'http://127.0.0.1:8787',
            'http://100.113.132.60:8787',
            'http://192.168.0.16:8787/path',
            'http://192.168.0.16',
        ):
            self.assertFalse(is_lan_origin(bad_origin), bad_origin)

    def test_mdns_packet_roundtrip_and_goodbye_without_secrets(self):
        device = 'a' * 32
        query = _build_mdns_query(SERVICE_TYPE, TYPE_PTR, unicast=True)
        questions = parse_mdns_questions(query)
        self.assertEqual(questions, [(SERVICE_TYPE, TYPE_PTR, CLASS_IN | 0x8000)])

        packet = build_mdns_response(device, 8787, '192.168.0.16', ttl=120, include_enum=True)
        answers = _parse_mdns_answers(packet)
        by_type = {(name, rtype): (ttl, rdata) for name, rtype, _, ttl, rdata in answers}
        self.assertIn((SERVICES_ENUM, TYPE_PTR), by_type)
        self.assertIn((SERVICE_TYPE, TYPE_PTR), by_type)
        self.assertIn((instance_name(device), TYPE_SRV), by_type)
        self.assertIn((instance_name(device), TYPE_TXT), by_type)
        self.assertIn((host_name(device), TYPE_A), by_type)
        self.assertEqual(socket.inet_ntoa(by_type[(host_name(device), TYPE_A)][1]), '192.168.0.16')
        srv_rdata = by_type[(instance_name(device), TYPE_SRV)][1]
        self.assertEqual(struct.unpack('!HHH', srv_rdata[:6]), (0, 0, 8787))
        txt_rdata = by_type[(instance_name(device), TYPE_TXT)][1]
        self.assertIn(f'id={device}'.encode('ascii'), txt_rdata)
        self.assertNotIn(socket.gethostname().encode('utf-8'), packet)

        goodbye = build_mdns_response(device, 8787, '192.168.0.16', ttl=0)
        self.assertTrue(all(ttl == 0 for _, _, _, ttl, _ in _parse_mdns_answers(goodbye)))

    def test_udp_probe_validation_and_subnet_preference(self):
        device = 'b' * 32
        addresses = ['10.0.0.5', '192.168.196.215', '192.168.0.16']
        self.assertEqual(select_best_address(addresses, '192.168.0.15'), '192.168.0.16')
        probe = json.dumps({'type': 'codex-bridge-discover', 'v': 1, 'deviceId': device, 'nonce': 'abcd1234'}).encode()
        reply_raw = handle_udp_probe(probe, device, 8787, addresses, '192.168.0.15')
        reply = json.loads(reply_raw.decode('utf-8'))
        self.assertEqual(reply['type'], 'codex-bridge-here')
        self.assertEqual(reply['deviceId'], device)
        self.assertEqual(reply['nonce'], 'abcd1234')
        self.assertEqual(reply['origin'], 'http://192.168.0.16:8787')
        self.assertEqual(reply['origins'][0], 'http://192.168.0.16:8787')

        # Wrong deviceId, non-private peer, invalid nonce must be silently ignored
        wrong_device = json.dumps({'type': 'codex-bridge-discover', 'v': 1, 'deviceId': 'c' * 32, 'nonce': 'abcd1234'}).encode()
        self.assertIsNone(handle_udp_probe(wrong_device, device, 8787, addresses, '192.168.0.15'))
        self.assertIsNone(handle_udp_probe(probe, device, 8787, addresses, '127.0.0.1'))
        self.assertIsNone(handle_udp_probe(probe, device, 8787, addresses, '8.8.8.8'))

    def test_lan_challenge_and_single_origin_adoption_preserves_existing_bindings(self):
        client_nonce = '1' * 64
        challenge = self.discovery.lan_challenge(
            self.device_id, self.verifier_id, client_nonce, self.new_lan, '192.168.0.15',
        )
        server_nonce = challenge['nonce']
        expected_proof = mac(
            self.verifier,
            '\n'.join(('lan-challenge-v1', self.device_id, self.new_lan, client_nonce, server_nonce)),
        )
        self.assertTrue(hmac.compare_digest(expected_proof, challenge['proof']))

        derived_new = 'cmbroute1_' + mac(self.secret, 'gateway-route-v1\n' + self.new_lan)
        digest_new = self.auth.key(derived_new)
        adopt_proof = mac(
            self.verifier,
            '\n'.join(('lan-adopt-v1', self.device_id, self.new_lan, digest_new, server_nonce)),
        )
        result = self.discovery.lan_adopt(
            {'deviceId': self.device_id, 'nonce': server_nonce, 'digest': digest_new, 'proof': adopt_proof},
            self.new_lan,
            '192.168.0.15',
            self.new_lan,
            'BridgeMobile/2.2.2-Android',
        )
        self.assertEqual(result, {'adopted': True, 'deviceId': self.device_id, 'origin': self.new_lan})

        # Single-use nonce cannot be replayed
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': server_nonce, 'digest': digest_new, 'proof': adopt_proof},
                self.new_lan,
                '192.168.0.15',
                self.new_lan,
                'BridgeMobile/2.2.2-Android',
            )

        # Derived route cookie authenticates the new LAN origin and preserves existing fixed HTTPS binding
        resolved = self.discovery.resolve_cookie(derived_new, self.new_lan)
        self.assertEqual(self.auth.get(resolved)['csrf'], self.auth.get(self.secret)['csrf'])
        derived_https = 'cmbroute1_' + mac(self.secret, 'gateway-route-v1\n' + self.fixed_https)
        self.assertTrue(self.discovery.resolve_cookie(derived_https, self.fixed_https))
        updated_routes = self.discovery.mobile_routes(resolved)
        self.assertIn(self.new_lan, updated_routes['endpoints'])
        self.assertNotIn(self.new_lan, updated_routes['unbound'])

    def test_lan_adopt_security_negative_cases(self):
        client_nonce = '2' * 64
        # Reject loopback peer & HTTPS origin on challenge
        with self.assertRaises(PermissionError):
            self.discovery.lan_challenge(self.device_id, self.verifier_id, client_nonce, self.new_lan, '127.0.0.1')
        with self.assertRaises(PermissionError):
            self.discovery.lan_challenge(self.device_id, self.verifier_id, client_nonce, self.fixed_https, '192.168.0.15')

        ch = self.discovery.lan_challenge(self.device_id, self.verifier_id, client_nonce, self.new_lan, '192.168.0.15')
        derived_new = 'cmbroute1_' + mac(self.secret, 'gateway-route-v1\n' + self.new_lan)
        digest_new = self.auth.key(derived_new)
        good_proof = mac(self.verifier, '\n'.join(('lan-adopt-v1', self.device_id, self.new_lan, digest_new, ch['nonce'])))

        # Non-mobile User-Agent rejected without burning nonce
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': ch['nonce'], 'digest': digest_new, 'proof': good_proof},
                self.new_lan, '192.168.0.15', self.new_lan, 'Mozilla/5.0',
            )
        # Missing/mismatched Origin header rejected
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': ch['nonce'], 'digest': digest_new, 'proof': good_proof},
                self.new_lan, '192.168.0.15', 'https://evil.example', 'BridgeMobile/2.2.2-iOS',
            )
        # Expired challenge rejected
        self.clock_now += 31.0
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': ch['nonce'], 'digest': digest_new, 'proof': good_proof},
                self.new_lan, '192.168.0.15', self.new_lan, 'BridgeMobile/2.2.2-iOS',
            )

        # Forged proof rejected and burns nonce
        ch2 = self.discovery.lan_challenge(self.device_id, self.verifier_id, client_nonce, self.new_lan, '192.168.0.15')
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': ch2['nonce'], 'digest': digest_new, 'proof': '0' * 64},
                self.new_lan, '192.168.0.15', self.new_lan, 'BridgeMobile/2.2.2-Android',
            )
        good2 = mac(self.verifier, '\n'.join(('lan-adopt-v1', self.device_id, self.new_lan, digest_new, ch2['nonce'])))
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': ch2['nonce'], 'digest': digest_new, 'proof': good2},
                self.new_lan, '192.168.0.15', self.new_lan, 'BridgeMobile/2.2.2-Android',
            )

        # Revoked session rejected on challenge & adopt
        ch3 = self.discovery.lan_challenge(self.device_id, self.verifier_id, client_nonce, self.new_lan, '192.168.0.15')
        self.auth.logout(self.secret)
        with self.assertRaises(PermissionError):
            self.discovery.lan_challenge(self.device_id, self.verifier_id, client_nonce, self.new_lan, '192.168.0.15')
        good3 = mac(self.verifier, '\n'.join(('lan-adopt-v1', self.device_id, self.new_lan, digest_new, ch3['nonce'])))
        with self.assertRaises(PermissionError):
            self.discovery.lan_adopt(
                {'deviceId': self.device_id, 'nonce': ch3['nonce'], 'digest': digest_new, 'proof': good3},
                self.new_lan, '192.168.0.15', self.new_lan, 'BridgeMobile/2.2.2-Android',
            )

    def test_dynamic_listener_updates_responder_addresses(self):
        responder = LanDiscoveryResponder('d' * 32, 8787, enabled=False)
        root = SimpleNamespace(origins=set(), hosts=set(), secure_hosts=set())
        listeners = []

        class FakeServer:
            def __init__(self, addr, *_args, **_kwargs):
                self.addr = addr
                listeners.append(addr[0])
            def serve_forever(self, **_kwargs):
                return
            def shutdown(self):
                return
            def server_close(self):
                return

        manager = DynamicListenerManager(root, 8787, None, {}, ROOT / 'web', FakeServer)
        manager.on_addresses_changed = responder.update_addresses
        manager.apply(['192.168.0.101'])
        self.assertEqual(responder.addresses(), ['192.168.0.101'])
        manager.apply(['192.168.0.16'])
        self.assertEqual(responder.addresses(), ['192.168.0.16'])
        manager.close()
        self.assertEqual(responder.addresses(), [])

    def test_http_endpoints_reject_loopback_and_wire_correctly(self):
        config = {'auth': {'mode': 'password', 'username': 'admin', **password_record('long-test-password')}, 'origins': []}
        with tempfile.TemporaryDirectory(dir=ROOT / '.tmp') as folder:
            server = GatewayServer(('127.0.0.1', 0), SimpleNamespace(accounts=SimpleNamespace()), config, ROOT / 'web', Path(folder))
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.1}, daemon=True)
            thread.start()
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
            try:
                port = server.server_port
                origin = f'http://127.0.0.1:{port}'
                server.origins.add(origin)
                server.hosts.add(f'127.0.0.1:{port}')
                server.connection_discovery = ConnectionDiscovery(folder, server)

                # Loopback peer must be rejected on /api/connection/lan-challenge & /api/connection/lan-adopt
                conn.request('GET', f'/api/connection/lan-challenge?device={server.connection_discovery.gateway_id}&id={"0"*64}&challenge={"1"*64}')
                res = conn.getresponse()
                res.read()
                self.assertEqual(res.status, 403)

                conn.request('POST', '/api/connection/lan-adopt', body='{}', headers={'Content-Type': 'application/json'})
                res2 = conn.getresponse()
                res2.read()
                self.assertEqual(res2.status, 403)
            finally:
                conn.close()
                server.shutdown()
                thread.join(timeout=2)
                server.harness.close()
                server.desktop_sessions.close()
                server.server_close()

    def test_udp_responder_live_socket_roundtrip_on_private_lan(self):
        from bridge.features.network.interfaces import eligible_lan_addresses, enumerate_interfaces
        lan_ips = eligible_lan_addresses(enumerate_interfaces())
        if not lan_ips:
            self.skipTest('No private LAN interface available for live UDP round-trip')
        target_ip = lan_ips[0]
        device = 'e' * 32
        responder = LanDiscoveryResponder(device, 8787, mdns_port=0, udp_port=0, enabled=True)
        responder.update_addresses([target_ip])
        responder.start()
        self.addCleanup(responder.close)
        udp_port = responder.actual_udp_port
        self.assertIsNotNone(udp_port)

        client = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.addCleanup(client.close)
        client.settimeout(2.0)
        client.bind((target_ip, 0))
        probe = json.dumps({
            'type': 'codex-bridge-discover',
            'v': 1,
            'deviceId': device,
            'nonce': 'cafebabe1234',
        }).encode('utf-8')
        client.sendto(probe, (target_ip, udp_port))
        data, _ = client.recvfrom(2048)
        reply = json.loads(data.decode('utf-8'))
        self.assertEqual(reply['type'], 'codex-bridge-here')
        self.assertEqual(reply['deviceId'], device)
        self.assertEqual(reply['nonce'], 'cafebabe1234')
        self.assertEqual(reply['origin'], f'http://{target_ip}:8787')
        self.assertIn(f'http://{target_ip}:8787', reply['origins'])

    def test_mdns_announce_sets_multicast_interface_per_address(self):
        calls = []

        class FakeMdnsSocket:
            def setsockopt(self, level, optname, value):
                calls.append(('setsockopt', level, optname, value))

            def sendto(self, data, target):
                calls.append(('sendto', data, target))

        responder = LanDiscoveryResponder('f' * 32, 8787, enabled=False)
        responder._mdns_sock = FakeMdnsSocket()
        responder._announce_locked(['192.168.0.16', '192.168.196.215'], ttl=120)
        sockopts = [item for item in calls if item[0] == 'setsockopt']
        sendtos = [item for item in calls if item[0] == 'sendto']
        self.assertEqual(len(sockopts), 2)
        self.assertEqual(len(sendtos), 2)
        self.assertEqual(sockopts[0][1:], (socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton('192.168.0.16')))
        self.assertEqual(sockopts[1][1:], (socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton('192.168.196.215')))
        a1 = [rdata for _, rtype, _, _, rdata in _parse_mdns_answers(sendtos[0][1]) if rtype == TYPE_A]
        a2 = [rdata for _, rtype, _, _, rdata in _parse_mdns_answers(sendtos[1][1]) if rtype == TYPE_A]
        self.assertEqual(a1, [socket.inet_aton('192.168.0.16')])
        self.assertEqual(a2, [socket.inet_aton('192.168.196.215')])

    def test_set_enabled_toggles_live_udp_responder_and_retains_addresses(self):
        from bridge.features.network.interfaces import eligible_lan_addresses, enumerate_interfaces
        lan_ips = eligible_lan_addresses(enumerate_interfaces())
        if not lan_ips:
            self.skipTest('No private LAN interface available for live UDP toggle test')
        target_ip = lan_ips[0]
        device = 'a' * 32
        responder = LanDiscoveryResponder(device, 8787, mdns_port=0, udp_port=0, enabled=False)
        responder.update_addresses([target_ip])
        self.assertIsNone(responder.actual_udp_port)
        responder.set_enabled(True)
        self.addCleanup(responder.close)
        udp_port = responder.actual_udp_port
        self.assertIsNotNone(udp_port)
        self.assertEqual(responder.addresses(), [target_ip])
        responder.set_enabled(False)
        self.assertIsNone(responder.actual_udp_port)
        self.assertEqual(responder.addresses(), [target_ip])
        responder.set_enabled(True)
        self.assertIsNotNone(responder.actual_udp_port)
