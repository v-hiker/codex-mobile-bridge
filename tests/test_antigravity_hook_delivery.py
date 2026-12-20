import json
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from bridge.clients.antigravity import hook_ipc
from bridge.clients.antigravity.hook_ipc import HookIPCServer, _write_frame


class HookDeliveryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1] / '.tmp')
        self.addCleanup(folder.cleanup)
        with mock.patch.object(HookIPCServer, '_start_server'):
            self.server = HookIPCServer(folder.name, session_resolver=lambda payload: 'chat')
        self.addCleanup(self.server.close)

    def failed_reply(self, failure):
        client, server = socket.socketpair()
        self.addCleanup(client.close)
        _write_frame(client, {'token': self.server.token, 'event': 'post_invocation', 'payload': {}})
        client.shutdown(socket.SHUT_WR)
        with mock.patch('bridge.clients.antigravity.hook_ipc._write_frame', side_effect=failure):
            self.server._handle_client(server)

    def test_reply_failure_cannot_restore_concurrently_delivered_message(self):
        self.server.enqueue_follow_up('chat', 'delivered by another Hook', mode='steer')
        dispatch = self.server._dispatch_resolved
        def other_client_then_this(*args):
            self.assertIn('injectSteps', dispatch(*args))
            return dispatch(*args)
        with mock.patch.object(self.server, '_dispatch_resolved', side_effect=other_client_then_this):
            self.failed_reply(OSError('broken pipe'))
        self.assertEqual(self.server.get_queued_items('chat'), [])

    def test_reply_failure_cannot_restore_concurrently_cancelled_or_edited_message(self):
        for operation in ('cancel', 'edit'):
            with self.subTest(operation=operation):
                old = self.server.enqueue_follow_up('chat', operation, mode='steer')
                dispatch = self.server._dispatch_resolved
                def remove_then_dispatch(*args):
                    self.server.remove_queued_item('chat', old['id'])
                    return dispatch(*args)
                with mock.patch.object(self.server, '_dispatch_resolved', side_effect=remove_then_dispatch):
                    self.failed_reply(OSError('broken pipe'))
                self.assertEqual(self.server.get_queued_items('chat'), [])

    def test_partial_reply_does_not_replay_consumed_items_and_keeps_unselected_queue(self):
        self.server.enqueue_follow_up('chat', 'possibly delivered', mode='steer')
        queued = self.server.enqueue_follow_up('chat', 'not selected', mode='queue')
        def partial(conn, value):
            self.assertIn('injectSteps', value)
            conn.sendall(b'\0\0')
            raise OSError('reply outcome unknown')
        self.failed_reply(partial)
        self.assertEqual([x['id'] for x in self.server.get_queued_items('chat')], [queued['id']])
        self.assertEqual(json.loads(self.server.queues_file.read_text())['chat'][0]['id'], queued['id'])
        self.assertEqual(self.server.dispatch_hook_event('post_invocation', {}), {})

    def test_state_and_plugin_json_writers_use_replace_session_file(self):
        from bridge.clients.antigravity import adapter as agy_adapter
        from bridge.clients.antigravity import hook_ipc as agy_hook_ipc
        from bridge.clients.antigravity import setup as agy_setup

        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1] / '.tmp') as tmp:
            root = Path(tmp)
            target_hook = root / 'state' / 'hook-endpoint.json'
            target_hook.parent.mkdir(parents=True, exist_ok=True)
            with mock.patch('bridge.clients.antigravity.hook_ipc.replace_session_file', wraps=agy_hook_ipc.replace_session_file) as hook_spy:
                self.server._save_json(target_hook, {'port': 8787, 'token': 'abc'})
            self.assertEqual(hook_spy.call_count, 1)
            self.assertEqual(json.loads(target_hook.read_text(encoding='utf-8')), {'port': 8787, 'token': 'abc'})

            home_dir = root / 'home'
            state_dir = root / 'state'
            with mock.patch('bridge.clients.antigravity.setup.replace_session_file', wraps=agy_setup.replace_session_file) as setup_spy:
                res = agy_setup.ensure_plugin(state_dir, home=home_dir)
            self.assertTrue(res['installed'])
            self.assertEqual(setup_spy.call_count, 2)
            self.assertTrue((home_dir / '.gemini' / 'config' / 'plugins' / 'codex-mobile-bridge' / 'hooks.json').is_file())

            adapter_dir = root / 'adapter'
            adapter = agy_adapter.Antigravity(adapter_dir, home=home_dir)
            self.addCleanup(adapter.close)
            with mock.patch('bridge.clients.antigravity.adapter.replace_session_file', wraps=agy_adapter.replace_session_file) as adapter_spy:
                adapter._update_session_settings('antigravity:app:abc', model='gemini-test')
            self.assertEqual(adapter_spy.call_count, 1)
            self.assertEqual(
                json.loads((adapter_dir / 'session-settings.json').read_text(encoding='utf-8'))['antigravity:app:abc']['model'],
                'gemini-test',
            )

    def test_save_json_cleans_tmp_and_handle_client_bounds_timeout_and_resolver_errors(self):
        target = self.server.permissions_file
        with mock.patch.object(Path, 'replace', side_effect=OSError('disk full')), \
                mock.patch('os.replace', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                self.server._save_json(target, {'chat': 'mobile-ask'})
        self.assertFalse(target.with_suffix('.tmp').exists())

        client, server = socket.socketpair()
        self.addCleanup(client.close)
        self.addCleanup(server.close)
        _write_frame(client, {'token': self.server.token, 'event': 'pre_tool_use', 'payload': {}})
        client.shutdown(socket.SHUT_WR)
        timeouts = []

        class _TrackedConn:
            def __enter__(self):
                return self
            def __exit__(self, *exc):
                return server.__exit__(*exc)
            @property
            def family(self):
                return server.family
            def settimeout(self, val):
                timeouts.append(val)
                return server.settimeout(val)
            def __getattr__(self, name):
                return getattr(server, name)

        with mock.patch.object(self.server, 'session_resolver', side_effect=RuntimeError('resolver boom')):
            self.server._handle_client(_TrackedConn())
        self.assertEqual(len(timeouts), 2)
        self.assertEqual(timeouts[0], hook_ipc._FRAME_READ_TIMEOUT)
        self.assertEqual(timeouts[1], hook_ipc.APPROVAL_TIMEOUT + 10.0)

    def test_prune_session_maps_bounds_idle_entries_and_preserves_protected_sessions(self):
        self.server._stop_requests.add('stopped-cid')
        self.server.enqueue_follow_up('queued-cid', 'keep me')
        for idx, name in enumerate(('stopped-cid', 'queued-cid', 'old-1', 'old-2')):
            self.server._dispatch_resolved(name, 'post_invocation', {'initialNumSteps': idx + 1, 'transcriptPath': f'/tmp/{name}'})
        with self.server._lock:
            self.server._heartbeats['old-1'] -= 1000.0
            self.server._heartbeats['old-2'] -= 900.0
        with mock.patch.object(hook_ipc, '_MAX_TRACKED_SESSIONS', 3):
            self.server._dispatch_resolved('fresh-1', 'post_invocation', {'initialNumSteps': 99, 'transcriptPath': '/tmp/fresh-1'})
        self.assertIn('stopped-cid', self.server._surface_hints)
        self.assertIn('stopped-cid', self.server._stop_requests)
        self.assertIn('queued-cid', self.server._heartbeats)
        self.assertIn('fresh-1', self.server._heartbeats)
        self.assertEqual(len(self.server._surface_hints), 3)
        self.assertEqual(set(self.server._surface_hints), {'stopped-cid', 'queued-cid', 'fresh-1'})
        self.assertNotIn('old-1', self.server._heartbeats)
        self.assertNotIn('old-2', self.server._heartbeats)

    def test_hook_client_round_trips_utf8_cjk_when_text_streams_use_cp936(self):
        import io
        from bridge.clients.antigravity import hook_client

        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1] / '.tmp') as tmp:
            state_dir = Path(tmp)
            (state_dir / 'hook-endpoint.json').write_text(
                json.dumps({'transport': 'tcp', 'host': '127.0.0.1', 'port': 55555, 'token': 'tok'}),
                encoding='utf-8',
            )
            payload_bytes = json.dumps(
                {'conversationId': 'cid-cjk', 'lastUserInput': '测试。你好世界，排队检查'},
                ensure_ascii=False,
            ).encode('utf-8')
            in_buf = io.BytesIO(payload_bytes)
            out_buf = io.BytesIO()
            fake_in = io.TextIOWrapper(in_buf, encoding='cp936', errors='strict')
            fake_out = io.TextIOWrapper(out_buf, encoding='cp936', errors='strict')
            captured = {}

            def fake_send(_endpoint, request, *, read_timeout):
                captured['request'] = request
                return {'decision': 'continue', 'reason': '手机端测试：继续处理。'}

            with mock.patch.object(hook_client, '_send_and_recv', side_effect=fake_send), \
                    mock.patch('sys.stdin', fake_in), \
                    mock.patch('sys.stdout', fake_out):
                rc = hook_client.main(['stop', '--state-dir', str(state_dir)])
            self.assertEqual(rc, 0)
            self.assertEqual(captured['request']['payload']['lastUserInput'], '测试。你好世界，排队检查')
            decoded = json.loads(out_buf.getvalue().decode('utf-8'))
            self.assertEqual(decoded, {'decision': 'continue', 'reason': '手机端测试：继续处理。'})

    def test_hook_ipc_unwraps_nested_stop_pre_tool_and_invocation_payloads(self):
        self.server.set_permission_mode('chat', 'auto-allow')
        self.server.enqueue_follow_up('chat', 'nested follow up')
        # Nested preInvocationHookArgs + common transcriptPath
        self.assertEqual(
            self.server.dispatch_hook_event('pre_invocation', {
                'common': {'conversationId': 'chat', 'transcriptPath': '/tmp/nested-transcript.jsonl'},
                'preInvocationHookArgs': {'invocationNum': 0, 'initialNumSteps': 5},
            }),
            {},
        )
        self.assertEqual(self.server._surface_hints.get('chat'), '/tmp/nested-transcript.jsonl')
        self.assertEqual(self.server._last_initial_steps.get('chat'), 5)
        # Nested preToolHookArgs toolCall unwrapping
        self.assertEqual(
            self.server.dispatch_hook_event('pre_tool_use', {
                'preToolHookArgs': {'toolCall': {'name': 'read_file', 'args': {'Path': 'a.py'}}},
            }),
            {'decision': 'allow'},
        )
        # Nested postInvocationHookArgs initialNumSteps
        self.assertEqual(
            self.server.dispatch_hook_event('post_invocation', {
                'postInvocationHookArgs': {'initialNumSteps': 8},
            }),
            {},
        )
        self.assertEqual(self.server._last_initial_steps.get('chat'), 8)
        # Nested stopHookArgs triggers queued follow-up delivery
        stop_reply = self.server.dispatch_hook_event('stop', {
            'stopHookArgs': {'fullyIdle': True, 'terminationReason': 'NO_TOOL_CALL'},
        })
        self.assertEqual(stop_reply.get('decision'), 'continue')
        self.assertIn('nested follow up', stop_reply.get('reason', ''))
        # Nested sessionStartHookArgs resolves cleanly in adapter._hook_session
        from bridge.clients.antigravity import adapter as agy_adapter
        cands = agy_adapter.Antigravity._hook_payload_candidates({
            'stopHookArgs': {'fullyIdle': True},
            'sessionStartHookArgs': {'conversationId': 'c1'},
        })
        self.assertEqual(len(cands), 3)
