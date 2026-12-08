import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile
import bridge.features.updates.gateway as updater


@unittest.skipIf(os.name == 'nt', 'POSIX process state')
class ParentWaitTests(unittest.TestCase):
    def test_wait_accepts_exited_process_before_its_owner_reaps_it(self):
        child = subprocess.Popen([updater.sys.executable, '-c', 'pass'])
        self.addCleanup(child.wait)
        deadline = time.monotonic() + 5
        while True:
            try:
                state = subprocess.run(['ps', '-o', 'stat=', '-p', str(child.pid)],
                                       capture_output=True, text=True, timeout=2)
            except PermissionError:
                self.skipTest('sandbox blocks process inspection; run outside sandbox')
            if state.stdout.strip().startswith('Z'):
                break
            if time.monotonic() >= deadline:
                self.fail('fixture did not reach unreaped exit state')
            time.sleep(.02)
        # Do not poll/wait the child before checking: that would reap the zombie.
        os.kill(child.pid, 0)
        updater.wait_parent(child.pid, timeout=.5)
        self.assertFalse(updater.process_exists(child.pid))

    def test_live_parent_still_times_out(self):
        with self.assertRaisesRegex(TimeoutError, '应用尚未退出'):
            updater.wait_parent(os.getpid(), timeout=.01)

    def test_unavailable_state_probe_does_not_treat_live_process_as_exited(self):
        for error in (PermissionError('blocked'), subprocess.TimeoutExpired('ps', 2)):
            with self.subTest(error=type(error).__name__), patch.object(updater.subprocess, 'run', side_effect=error):
                self.assertTrue(updater.process_exists(os.getpid()))


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1] / '.tmp'
        root.mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def unpack(self, entries):
        archive = self.root / 'update.zip'
        with zipfile.ZipFile(archive, 'w') as target:
            for name, value, mode in entries:
                info = zipfile.ZipInfo('entry')
                # Preserve malformed wire names; ZipInfo(name) normalizes them
                # on Windows before the test archive is even written.
                info.filename = name
                info.orig_filename = name
                info.external_attr = mode << 16
                target.writestr(info, value)
        dest = self.root / 'unpacked'
        dest.mkdir(exist_ok=True)
        updater.extract(archive, dest)
        return dest

    def test_reject_path_traversal_before_writing(self):
        for name in ('../escape', '/absolute', 'x/../../escape', 'x\\escape', 'C:/escape', 'x/./y', 'x\0escape'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.unpack([(name, 'bad', stat.S_IFREG | 0o644)])
        self.assertFalse((self.root / 'escape').exists())

    def test_reject_external_links_and_writes_through_links(self):
        if updater.sys.platform == 'win32':
            self.skipTest('Windows rejects all archive symlinks')
        for entries in ([('link', '../outside', stat.S_IFLNK | 0o777)],
                        [('folder/link', '/outside', stat.S_IFLNK | 0o777)],
                        [('link', 'folder', stat.S_IFLNK | 0o777), ('link/file', 'bad', stat.S_IFREG | 0o644)]):
            with self.assertRaises(ValueError):
                self.unpack(entries)

    def test_reject_case_collisions_and_special_files(self):
        with self.assertRaises(ValueError):
            self.unpack([('file', 'a', stat.S_IFREG | 0o644), ('FILE', 'b', stat.S_IFREG | 0o644)])
        with self.assertRaises(ValueError):
            self.unpack([('socket', '', stat.S_IFSOCK | 0o644)])

    @unittest.skipIf(updater.sys.platform == 'win32', 'Unix executable permissions and symlinks')
    def test_preserve_executable_and_internal_framework_symlink(self):
        dest = self.unpack([('Versions/A/Executable', 'program', stat.S_IFREG | 0o755),
                            ('Versions/Current', 'A', stat.S_IFLNK | 0o777),
                            ('Executable', 'Versions/Current/Executable', stat.S_IFLNK | 0o777)])
        self.assertEqual((dest / 'Executable').read_text(), 'program')
        self.assertTrue((dest / 'Executable').stat().st_mode & stat.S_IXUSR)


class PreparePreflightTests(unittest.TestCase):
    def test_active_holder_blocks_before_archive_read_or_transaction_creation(self):
        root = Path(__file__).resolve().parents[1]/'.tmp'
        root.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as directory:
            base = Path(directory).resolve()
            target, data = base/'app', base/'data'
            target.mkdir(); data.mkdir()
            with patch.object(updater.sys, 'platform', 'win32'):
                app, worker, _ = updater.locations(target)
                worker.parent.mkdir(parents=True)
                app.touch(); worker.touch()
                with patch.object(updater, 'preflight', side_effect=ValueError('正常退出 ZCode')) as check, \
                        patch.object(updater.hashlib, 'sha256') as digest:
                    with self.assertRaisesRegex(ValueError, '正常退出 ZCode'):
                        updater.prepare(data, {'target': str(target), 'archive': 'unused'})
                    check.assert_called_once_with(target)
                    digest.assert_not_called()
            self.assertEqual(list(base.glob('.cmb-update-*')), [])

    def test_protected_install_dir_permission_error_surfaces_clear_guidance(self):
        root = Path(__file__).resolve().parents[1] / '.tmp'
        root.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as directory:
            base = Path(directory).resolve()
            target, data, archive = base / 'app', base / 'data', base / 'update.zip'
            target.mkdir(); data.mkdir()
            with zipfile.ZipFile(archive, 'w') as zf:
                zf.writestr('placeholder.txt', 'ok')
            digest = __import__('hashlib').sha256(archive.read_bytes()).hexdigest()
            with patch.object(updater.sys, 'platform', 'win32'):
                app, worker, _ = updater.locations(target)
                worker.parent.mkdir(parents=True)
                app.touch(); worker.touch()
                with patch.object(updater, 'preflight'), \
                     patch.object(updater, 'validate_transition', return_value=None), \
                     patch.object(updater.tempfile, 'mkdtemp', side_effect=PermissionError('access denied')):
                    with self.assertRaisesRegex(ValueError, '需要管理员权限'):
                        updater.prepare(data, {'target': str(target), 'archive': str(archive), 'sha256': digest})

    def test_windows_prepare_preserves_inno_setup_uninstaller_files(self):
        root = Path(__file__).resolve().parents[1] / '.tmp'
        root.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as directory:
            base = Path(directory).resolve()
            target, data, archive = base / 'app', base / 'data', base / 'update.zip'
            target.mkdir(); data.mkdir()
            with patch.object(updater.sys, 'platform', 'win32'):
                old_app, old_worker, _ = updater.locations(target)
                old_worker.parent.mkdir(parents=True)
                old_app.touch(); old_worker.touch()
                (target / 'unins000.exe').write_bytes(b'inno-unins-exe')
                (target / 'unins000.dat').write_bytes(b'inno-unins-dat')
                (target / 'unins000.msg').write_bytes(b'inno-unins-msg')
                with zipfile.ZipFile(archive, 'w') as zf:
                    zf.writestr('Codex Mobile Bridge.exe', 'new-app')
                    zf.writestr('resources/gateway/codex-mobile-gateway.exe', 'new-worker')
                    zf.writestr('resources/update-version.json', json.dumps({
                        'version': '2.2.4', 'platform': 'win32', 'arch': 'x64', 'dataFormat': updater.DATA_FORMAT,
                    }))
                digest = __import__('hashlib').sha256(archive.read_bytes()).hexdigest()
                with patch.object(updater, 'preflight'), \
                     patch.object(updater, 'validate_transition', return_value=None), \
                     patch.object(updater.subprocess, 'run'), \
                     patch('bridge.app.desktop.Desktop.status', return_value={'running': False, 'portOccupied': False, 'instanceId': None}):
                    prepared = updater.prepare(data, {
                        'target': str(target), 'archive': str(archive), 'sha256': digest,
                        'version': '2.2.4', 'platform': 'win32', 'arch': 'x64',
                        'parentPid': os.getpid(), 'token': 'tok-1',
                    })
                plan = json.loads(Path(prepared['plan']).read_text(encoding='utf-8'))
                staged = Path(plan['staged'])
                self.assertEqual((staged / 'unins000.exe').read_bytes(), b'inno-unins-exe')
                self.assertEqual((staged / 'unins000.dat').read_bytes(), b'inno-unins-dat')
                self.assertEqual((staged / 'unins000.msg').read_bytes(), b'inno-unins-msg')


class TransactionTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1] / '.tmp'
        root.mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.target, self.staged, self.backup = (self.root / name for name in ('app', 'staged', 'previous'))
        for directory, version in ((self.target, 'old'), (self.staged, 'new')):
            directory.mkdir()
            (directory / 'version').write_text(version)
        self.data = self.root / 'data'; self.data.mkdir()
        self.configs = ['config.json', 'desktop.json', 'notifications.json', 'notification-watches.json']
        for name in self.configs:
            (self.data / name).write_text('preserve exactly: ' + name)
        self.state = {'running': True, 'portOccupied': False, 'instanceId': 'old'}
        self.calls = []
        outer = self
        class Desktop:
            def status(self):
                return dict(outer.state)
            def stop(self):
                outer.calls.append('stop')
                outer.state.update(running=False, instanceId=None)
        self.desktop = Desktop()
        self.plan = {'target': str(self.target), 'staged': str(self.staged), 'backup': str(self.backup),
                     'dataDir': str(self.data), 'version': '0.2.0-beta.6', 'parentPid': 999999,
                     'token': 'test', 'runtime': dict(self.state)}
        self.plan_file = self.root / 'plan.json'
        self.plan_file.write_text(json.dumps(self.plan))
        self.addCleanup(self.check_configs)

    def check_configs(self):
        for name in self.configs:
            self.assertEqual((self.data / name).read_text(), 'preserve exactly: ' + name)

    def test_holder_appearing_before_apply_preserves_original_app_and_gateway(self):
        with patch.object(updater, 'preflight', side_effect=ValueError('正常退出 ZCode')):
            result = self.run_update()
        self.assertEqual(result['state'], 'failed')
        self.assertIn('正常退出 ZCode', result['message'])
        self.assertNotIn('stop', self.calls)
        self.assertEqual((self.target/'version').read_text(), 'old')

    def test_holder_appearing_after_gateway_stop_is_rechecked_before_swap(self):
        with patch.object(updater, 'preflight', side_effect=[{'ready': True}, ValueError('正常退出 ZCode')]):
            result = self.run_update()
        self.assertEqual(result['state'], 'failed')
        self.assertIn('stop', self.calls)
        self.assertEqual((self.target/'version').read_text(), 'old')
        self.assertFalse(self.backup.exists())

    def start(self, target, data_dir, desktop):
        self.calls.append('start-' + (target / 'version').read_text())
        self.state.update(running=True, instanceId='new')

    def launch(self, target, transaction, plan, acknowledge=True):
        self.calls.append('launch-' + (target / 'version').read_text())
        class Child:
            def poll(self): return None
            def terminate(self): pass
            def wait(self, timeout): pass
        return Child()

    def run_update(self, health=lambda *args: None, wait=lambda pid: None, desktop=None):
        with patch.object(updater, 'registry_version'), \
             patch('bridge.platforms.windows.updates.require_update_ready', return_value={'ready': True}), \
             patch('bridge.platforms.macos.updates.require_update_ready'):
            return updater.apply(self.plan_file, desktop=desktop or self.desktop, wait=wait,
                                 launch=self.launch, health=health, start=self.start)

    def test_success_stops_and_restarts_gateway_and_keeps_backup(self):
        result = self.run_update()
        self.assertEqual(result['state'], 'updated')
        self.assertEqual(self.calls, ['stop', 'launch-new', 'start-new'])
        self.assertEqual((self.target / 'version').read_text(), 'new')
        self.assertEqual((self.backup / 'version').read_text(), 'old')

    def test_unhealthy_app_rolls_back_before_restoring_gateway(self):
        def fail(*args): raise RuntimeError('health failed')
        result = self.run_update(health=fail)
        self.assertTrue(result['recovered'])
        self.assertEqual(result['state'], 'failed')
        self.assertEqual((self.target / 'version').read_text(), 'old')
        self.assertEqual(self.calls, ['stop', 'launch-new', 'start-old', 'launch-old'])

    def test_parent_timeout_never_stops_or_replaces_running_app(self):
        def fail(pid): raise TimeoutError('still running')
        self.assertEqual(self.run_update(wait=fail)['state'], 'failed')
        self.assertEqual(self.calls, [])
        self.assertEqual((self.target / 'version').read_text(), 'old')

    def test_changed_gateway_instance_is_not_stopped(self):
        self.state['instanceId'] = 'someone-else'
        self.assertEqual(self.run_update()['state'], 'failed')
        self.assertNotIn('stop', self.calls)
        self.assertEqual((self.target / 'version').read_text(), 'old')

    def test_health_timeout_after_identity_check_still_sends_stop(self):
        outer = self
        probes = iter([dict(self.state), {'running': False, 'pid': None}, {'running': False, 'pid': None}])
        class Desktop:
            def status(self): return next(probes, dict(outer.state))
            def stop(self):
                outer.calls.append('stop')
                outer.state.update(running=False, instanceId=None)
        self.assertEqual(self.run_update(desktop=Desktop())['state'], 'updated')
        self.assertIn('stop', self.calls)

    def test_health_timeout_is_not_exit_proof_for_verified_pid(self):
        outer = self
        probes = iter([{**self.state, 'pid': 424242}])
        class Desktop:
            def status(self): return next(probes, {'running': False, 'pid': None})
            def stop(self): outer.calls.append('stop')
        with patch.object(updater, 'process_exists', return_value=True), patch.object(updater, 'STOP_RETRY_SECONDS', .01):
            result = self.run_update(desktop=Desktop())
        self.assertEqual(result['state'], 'failed')
        self.assertNotIn('launch-new', self.calls)
        self.assertEqual((self.target / 'version').read_text(), 'old')

    def test_transient_gateway_status_is_retried(self):
        delayed = iter([{'running': False, 'portOccupied': False, 'instanceId': None}, None])
        outer = self
        class Desktop:
            def status(self):
                value = next(delayed, None)
                return value or dict(outer.state)
            def stop(self):
                outer.calls.append('stop')
                outer.state.update(running=False, instanceId=None)
        result = self.run_update(desktop=Desktop())
        self.assertEqual(result['state'], 'updated')
        self.assertEqual(self.calls, ['stop', 'launch-new', 'start-new'])

    def test_gateway_stop_retry_survives_first_ambiguous_probe(self):
        normal = self.start
        def start(target, data_dir, desktop):
            if (target / 'version').read_text() == 'new': normal(target, data_dir, desktop)
        self.start = start
        probes = iter([None, self.state, self.state, {'running': False, 'pid': None}])
        outer = self
        class Desktop:
            def status(self):
                value = next(probes, {'running': False, 'pid': None})
                return dict(value or outer.state)
            def stop(self):
                outer.calls.append('stop')
                outer.state.update(running=False, instanceId=None)
        with patch.object(updater, 'STOP_RETRY_SECONDS', .1):
            result = self.run_update(desktop=Desktop())
        self.assertEqual(result['state'], 'updated')
        self.assertEqual(self.calls, ['stop', 'launch-new', 'start-new'])

    def test_gateway_stop_failure_does_not_swap_or_leave_gateway_stopped(self):
        outer = self
        class Desktop:
            def status(self): return dict(outer.state)
            def stop(self): outer.calls.append('stop-failed'); raise RuntimeError('control timeout')
        with patch.object(updater, 'STOP_RETRY_SECONDS', .1):
            result = self.run_update(desktop=Desktop())
        self.assertEqual(result['state'], 'failed')
        self.assertIn('网关尚未停止', result['message'])
        self.assertNotIn('launch-new', self.calls)
        self.assertTrue(self.state['running'])

    def test_failed_update_keeps_durable_journal_after_transaction_cleanup(self):
        def fail(*args): raise RuntimeError('health failed')
        result = self.run_update(health=fail)
        rows = [json.loads(line) for line in (self.data/'desktop-update.log').read_text().splitlines()]
        self.assertEqual(rows[-1]['state'], 'failed')
        self.assertEqual(rows[-1]['message'], 'health failed')
        self.assertEqual(rows[-1]['target'], str(self.target))
        self.assertTrue(result['recovered'])

    def test_pending_transaction_is_rejected_until_helper_exits(self):
        transaction = self.root / '.cmb-update-pending'
        transaction.mkdir()
        updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        (transaction/'helper.json').write_text(json.dumps({'pid': updater.os.getpid()}))
        with self.assertRaisesRegex(ValueError, '上一次更新事务尚未完成'):
            updater.reject_pending_transaction(self.target)

    def test_stale_pending_transaction_is_removed(self):
        transaction = self.root / '.cmb-update-stale'
        transaction.mkdir()
        updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        updater.os.utime(transaction, (0, 0))
        updater.reject_pending_transaction(self.target)
        self.assertFalse(transaction.exists())

    def test_stale_live_pid_record_is_removed(self):
        transaction = self.root / '.cmb-update-reused-pid'
        transaction.mkdir()
        updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        (transaction/'helper.json').write_text(json.dumps({'pid': updater.os.getpid()}))
        updater.os.utime(transaction, (0, 0))
        updater.reject_pending_transaction(self.target)
        self.assertFalse(transaction.exists())

    def test_recovered_transactions_are_cleaned_but_unresolved_failures_remain(self):
        recovered = self.root / '.cmb-update-recovered'
        unresolved = self.root / '.cmb-update-unresolved'
        recovered.mkdir(); unresolved.mkdir()
        for transaction in (recovered, unresolved):
            updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        updater.write_json(recovered/'result.json', {'state': 'failed', 'recovered': True})
        updater.write_json(unresolved/'result.json', {'state': 'failed', 'recovered': False})
        updater.clean_transactions(self.target)
        self.assertFalse(recovered.exists())
        self.assertTrue(unresolved.exists())

    def test_crashed_swap_preserves_backup_even_with_dead_or_stale_helper(self):
        transaction = self.root / '.cmb-update-crashed'
        (transaction/'previous').mkdir(parents=True)
        backup = transaction/'previous/version'
        backup.write_text('old')
        updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        updater.write_json(transaction/'helper.json', {'pid': 999999})
        for stale in (False, True):
            if stale:
                updater.os.utime(transaction, (0, 0))
            with patch.object(updater, 'process_exists', return_value=False):
                with self.assertRaisesRegex(ValueError, '已保留备份'):
                    updater.reject_pending_transaction(self.target)
            updater.clean_transactions(self.target)
            self.assertEqual(backup.read_text(), 'old')

    def test_started_helper_without_result_is_never_discarded_by_age(self):
        transaction = self.root / '.cmb-update-started'
        transaction.mkdir()
        updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        updater.write_json(transaction/'ready.json', {'token': 'started'})
        updater.write_json(transaction/'helper.json', {'pid': updater.os.getpid()})
        updater.os.utime(transaction, (0, 0))
        with self.assertRaisesRegex(ValueError, '已保留备份'):
            updater.reject_pending_transaction(self.target)
        self.assertTrue((transaction/'ready.json').exists())

    def test_other_installations_and_unknown_ownership_are_untouched(self):
        for name, plan in (('other', {'target': str(self.root/'other-app')}), ('unknown', {})):
            transaction = self.root / ('.cmb-update-' + name)
            transaction.mkdir()
            updater.write_json(transaction/'plan.json', plan)
            updater.write_json(transaction/'helper.json', {'pid': updater.os.getpid()})
            updater.reject_pending_transaction(self.target)
            updater.os.utime(transaction, (0, 0))
            updater.reject_pending_transaction(self.target)
            updater.write_json(transaction/'result.json', {'state': 'updated'})
            updater.clean_transactions(self.target)
            self.assertTrue(transaction.exists())

    def test_unknown_result_state_keeps_backup(self):
        transaction = self.root / '.cmb-update-unknown-result'
        (transaction/'previous').mkdir(parents=True)
        updater.write_json(transaction/'plan.json', {'target': str(self.target)})
        updater.write_json(transaction/'result.json', {'state': 'unknown'})
        updater.clean_transactions(self.target)
        self.assertTrue((transaction/'previous').is_dir())

    def test_stopped_gateway_remains_stopped(self):
        self.state.update(running=False, instanceId=None)
        self.plan['runtime'] = dict(self.state)
        self.plan_file.write_text(json.dumps(self.plan))
        self.run_update()
        self.assertEqual(self.calls, ['launch-new'])
        self.assertFalse(self.state['running'])

    def test_app_exit_and_worker_errors_are_reported_with_diagnostics(self):
        class Child:
            def poll(self): return 2
            def terminate(self): pass
            def wait(self, timeout): pass
        transaction = self.root / 'transaction';transaction.mkdir()
        (transaction/'new-app.log').write_text('Electron failed: missing framework', encoding='utf-8')
        with self.assertRaisesRegex(RuntimeError, 'exit 2.*missing framework'):
            updater.check_app(Child(), transaction, self.plan)
        original_locations = updater.locations
        class Command:
            returncode = 1
            stdout = b'{"ok":false,"error":"cloudflared is missing"}'
            stderr = b'secondary detail'
        def fake_locations(target):
            if target == self.target: return original_locations(target)
            return (self.target/'unused', self.target/'unused-worker', self.target)
        with patch.object(updater, 'locations', fake_locations), \
             patch.object(updater.subprocess, 'run', return_value=Command()):
            with self.assertRaisesRegex(RuntimeError, 'cloudflared is missing'):
                updater.start_gateway(self.target, str(self.data), self.desktop)

    def test_failed_gateway_start_restores_original_app_and_gateway(self):
        normal = self.start
        def start(target, data_dir, desktop):
            if (target / 'version').read_text() == 'new':
                raise RuntimeError('new gateway failed')
            normal(target, data_dir, desktop)
        self.start = start
        result = self.run_update()
        self.assertTrue(result['recovered'])
        self.assertEqual((self.target / 'version').read_text(), 'old')
        self.assertIn('start-old', self.calls)


@unittest.skipIf(os.name != 'nt', 'Windows registry')
class RegistryVersionTests(unittest.TestCase):
    def test_registry_version_updates_hkcu_and_hklm_and_ignores_denied_hklm(self):
        import sys
        import types
        target = Path(r'D:\Program Files\Codex Mobile Bridge')
        uninstall_str = f'"{target / "Uninstall Codex Mobile Bridge.exe"}" /allusers'
        other_str = r'"C:\OtherApp\Uninstall.exe"'
        stores = {
            ('HKCU', 'sub-user'): {'UninstallString': uninstall_str, 'DisplayName': updater.APP, 'DisplayVersion': '2.2.1'},
            ('HKLM', '36883bea-4af2-555e-ace9-54ede116018b'): {'UninstallString': uninstall_str, 'DisplayName': f'{updater.APP} 2.2.2', 'DisplayVersion': '2.2.2'},
            ('HKLM', 'other-app'): {'UninstallString': other_str, 'DisplayName': updater.APP, 'DisplayVersion': '1.0.0'},
        }
        fake_winreg = types.SimpleNamespace(
            HKEY_CURRENT_USER='HKCU',
            HKEY_LOCAL_MACHINE='HKLM',
            KEY_READ=1,
            KEY_SET_VALUE=2,
            REG_SZ=1,
        )
        deny_hklm = False

        class FakeKey:
            def __init__(self, hive, sub=None):
                self.hive = hive
                self.sub = sub
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        def open_key(root_or_hive, subkey, reserved=0, access=0):
            if isinstance(root_or_hive, FakeKey):
                return FakeKey(root_or_hive.hive, subkey)
            if root_or_hive == 'HKLM' and deny_hklm:
                raise PermissionError('Access is denied')
            return FakeKey(root_or_hive)

        fake_winreg.OpenKey = open_key
        fake_winreg.QueryInfoKey = lambda key: (sum(1 for h, _ in stores if h == key.hive),)
        fake_winreg.EnumKey = lambda key, idx: [s for h, s in stores if h == key.hive][idx]
        fake_winreg.QueryValueEx = lambda key, name: (stores[(key.hive, key.sub)][name], 1)
        fake_winreg.SetValueEx = lambda key, name, r, t, val: stores[(key.hive, key.sub)].__setitem__(name, val)

        with patch.dict(sys.modules, {'winreg': fake_winreg}), patch.object(updater.os, 'name', 'nt'):
            updater.registry_version(target, '2.2.3-preview.1')
            self.assertEqual(stores[('HKCU', 'sub-user')]['DisplayVersion'], '2.2.3-preview.1')
            self.assertEqual(stores[('HKCU', 'sub-user')]['DisplayName'], updater.APP)
            self.assertEqual(stores[('HKLM', '36883bea-4af2-555e-ace9-54ede116018b')]['DisplayVersion'], '2.2.3-preview.1')
            self.assertEqual(stores[('HKLM', '36883bea-4af2-555e-ace9-54ede116018b')]['DisplayName'], f'{updater.APP} 2.2.3-preview.1')
            self.assertEqual(stores[('HKLM', 'other-app')]['DisplayVersion'], '1.0.0')

            deny_hklm = True
            updater.registry_version(target, '2.2.4')
            self.assertEqual(stores[('HKCU', 'sub-user')]['DisplayVersion'], '2.2.4')

    def test_registry_version_updates_inno_setup_entry(self):
        import sys
        import types
        target = Path(r'D:\Programs\Codex Mobile Bridge')
        uninstall_str = f'"{target / "unins000.exe"}"'
        stores = {
            ('HKCU', '{36883bea-4af2-555e-ace9-54ede116018b}_is1'): {
                'UninstallString': uninstall_str,
                'DisplayName': updater.APP,
                'DisplayVersion': '2.2.3-preview.2',
            },
        }
        fake_winreg = types.SimpleNamespace(
            HKEY_CURRENT_USER='HKCU',
            HKEY_LOCAL_MACHINE='HKLM',
            KEY_READ=1,
            KEY_SET_VALUE=2,
            REG_SZ=1,
        )

        class FakeKey:
            def __init__(self, hive, sub=None):
                self.hive = hive
                self.sub = sub
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        def open_key(root_or_hive, subkey, reserved=0, access=0):
            if isinstance(root_or_hive, FakeKey):
                return FakeKey(root_or_hive.hive, subkey)
            if root_or_hive == 'HKLM':
                raise PermissionError('Access is denied')
            return FakeKey(root_or_hive)

        fake_winreg.OpenKey = open_key
        fake_winreg.QueryInfoKey = lambda key: (sum(1 for h, _ in stores if h == key.hive),)
        fake_winreg.EnumKey = lambda key, idx: [s for h, s in stores if h == key.hive][idx]
        fake_winreg.QueryValueEx = lambda key, name: (stores[(key.hive, key.sub)][name], 1)
        fake_winreg.SetValueEx = lambda key, name, r, t, val: stores[(key.hive, key.sub)].__setitem__(name, val)

        with patch.dict(sys.modules, {'winreg': fake_winreg}), patch.object(updater.os, 'name', 'nt'):
            updater.registry_version(target, '2.2.4')
            self.assertEqual(stores[('HKCU', '{36883bea-4af2-555e-ace9-54ede116018b}_is1')]['DisplayVersion'], '2.2.4')
            self.assertEqual(stores[('HKCU', '{36883bea-4af2-555e-ace9-54ede116018b}_is1')]['DisplayName'], updater.APP)


class DeltaStagingTests(unittest.TestCase):
    def _write_delta_bundle(self, root_dir, files_dict, archive_sha='a' * 64):
        import gzip
        import hashlib
        entries = []
        staged = root_dir / 'staged'
        staged.mkdir(parents=True, exist_ok=True)
        for rel, content in files_dict.items():
            full = staged / rel
            full.parent.mkdir(parents=True, exist_ok=True)
            full.write_bytes(content)
            entries.append({
                'path': rel,
                'kind': 'file',
                'size': len(content),
                'sha256': hashlib.sha256(content).hexdigest(),
                'offset': 0,
                'compSize': len(content),
                'method': 0,
                'mode': 0o644,
            })
        manifest = {
            'schema': 1,
            'archiveName': 'test.zip',
            'archiveSize': 1234,
            'archiveSha256': archive_sha,
            'entries': entries,
        }
        gz_bytes = gzip.compress(json.dumps(manifest).encode('utf-8'))
        manifest_path = root_dir / 'test.delta.json.gz'
        manifest_path.write_bytes(gz_bytes)
        delta_sha = hashlib.sha256(gz_bytes).hexdigest()
        return staged, manifest_path, delta_sha, archive_sha

    def test_extract_delta_staged_verifies_and_copies_valid_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            staged, mpath, dsha, asha = self._write_delta_bundle(root, {
                'Codex Mobile Bridge.exe': b'exe-bytes',
                'resources/update-version.json': b'{"version":"2.2.4"}',
            })
            dest = root / 'dest'
            dest.mkdir()
            updater.extract_delta_staged(mpath, dsha, asha, staged, dest)
            self.assertEqual((dest / 'Codex Mobile Bridge.exe').read_bytes(), b'exe-bytes')
            self.assertEqual((dest / 'resources/update-version.json').read_bytes(), b'{"version":"2.2.4"}')

    def test_extract_delta_staged_rejects_tampered_file_and_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            staged, mpath, dsha, asha = self._write_delta_bundle(root, {
                'a.bin': b'hello',
            })
            dest1 = root / 'dest1'
            dest1.mkdir()
            with self.assertRaises(ValueError):
                updater.extract_delta_staged(mpath, '0' * 64, asha, staged, dest1)
            (staged / 'a.bin').write_bytes(b'tampr')
            dest2 = root / 'dest2'
            dest2.mkdir()
            with self.assertRaises(ValueError):
                updater.extract_delta_staged(mpath, dsha, asha, staged, dest2)

    def test_extract_delta_staged_rejects_smuggled_extra_file_and_traversal(self):
        import gzip
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            staged, mpath, dsha, asha = self._write_delta_bundle(root, {'ok.txt': b'ok'})
            (staged / 'extra.dll').write_bytes(b'evil')
            dest1 = root / 'dest1'
            dest1.mkdir()
            with self.assertRaises(ValueError):
                updater.extract_delta_staged(mpath, dsha, asha, staged, dest1)
            (staged / 'extra.dll').unlink()

            bad_manifest = gzip.compress(json.dumps({
                'schema': 1,
                'archiveSha256': asha,
                'entries': [{'path': '../escape.txt', 'kind': 'file', 'size': 2, 'sha256': hashlib.sha256(b'ok').hexdigest()}],
            }).encode('utf-8'))
            bad_path = root / 'bad.delta.json.gz'
            bad_path.write_bytes(bad_manifest)
            dest2 = root / 'dest2'
            dest2.mkdir()
            with self.assertRaises(ValueError):
                updater.extract_delta_staged(bad_path, hashlib.sha256(bad_manifest).hexdigest(), asha, staged, dest2)


if __name__ == '__main__':
    unittest.main()
