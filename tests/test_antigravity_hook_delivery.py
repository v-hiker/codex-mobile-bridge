import json
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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
