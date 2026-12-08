"""Tests for cross-origin display preferences and core bundle asset assembly."""
import re
import tempfile
import unittest
from pathlib import Path

import test_bridge
from bridge.api.assets import current_version, served_asset_bytes
from bridge.features.workspace.preferences import display_preferences

ROOT = Path(__file__).resolve().parents[1]


class DisplayPreferencesUnitTests(unittest.TestCase):
    def test_defaults_validation_and_persistence(self):
        (ROOT / '.tmp').mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=ROOT / '.tmp') as folder:
            directory = Path(folder)
            self.assertEqual(display_preferences(directory), {'listMode': 'recent', 'sourceFilter': 'all'})
            saved = display_preferences(directory, {'listMode': 'project'})
            self.assertEqual(saved, {'listMode': 'project', 'sourceFilter': 'all'})
            self.assertEqual(display_preferences(directory), {'listMode': 'project', 'sourceFilter': 'all'})
            updated = display_preferences(directory, {'sourceFilter': 'desktop'})
            self.assertEqual(updated, {'listMode': 'project', 'sourceFilter': 'desktop'})
            for invalid in ({}, {'extra': 1}, {'listMode': 'invalid'}, {'sourceFilter': 'invalid'}):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    display_preferences(directory, invalid)


class DisplayPreferencesHttpTests(unittest.TestCase):
    setUpClass = classmethod(test_bridge.HttpTests.setUpClass.__func__)
    setUp = test_bridge.HttpTests.setUp
    tearDown = test_bridge.HttpTests.tearDown
    request = test_bridge.HttpTests.request
    login = test_bridge.HttpTests.login

    def test_auth_and_display_preferences_endpoint(self):
        (ROOT / '.tmp').mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=ROOT / '.tmp') as folder:
            self.server.transfer_directory = Path(folder)
            self.assertEqual(self.request('GET', '/api/display-preferences')[0], 401)
            headers = self.login()
            status, _, auth_initial = self.request('GET', '/api/auth', headers=headers)
            self.assertEqual(status, 200)
            self.assertEqual(auth_initial['displayPreferences'], {'listMode': 'recent', 'sourceFilter': 'all'})
            self.assertEqual(self.request('POST', '/api/display-preferences', {'listMode': 'project'}, {'Cookie': headers['Cookie']})[0], 403)
            self.assertEqual(self.request('POST', '/api/display-preferences', {'listMode': 'bad'}, headers)[0], 400)
            status, _, updated = self.request('POST', '/api/display-preferences', {'listMode': 'project'}, headers)
            self.assertEqual(status, 200)
            self.assertEqual(updated, {'listMode': 'project', 'sourceFilter': 'all'})
            status, _, auth_after = self.request('GET', '/api/auth', headers=headers)
            self.assertEqual(status, 200)
            self.assertEqual(auth_after['displayPreferences'], {'listMode': 'project', 'sourceFilter': 'all'})


class WebCoreBundlesTests(unittest.TestCase):
    def test_bundles_and_lazy_en_dictionary_assemble_and_version_icons(self):
        web = ROOT / 'web'
        index_html = served_asset_bytes(web, '/').decode('utf-8')
        self.assertIn('/core-views.css?v=' + current_version(web, '/core-views.css'), index_html)
        self.assertIn('/core-runtime.js?v=' + current_version(web, '/core-runtime.js'), index_html)
        self.assertIn('/i18n-en.js?v=' + current_version(web, '/i18n-en.js'), index_html)
        self.assertIn('data-bridge-feature="i18n-en"', index_html)
        core_css = served_asset_bytes(web, '/core-views.css').decode('utf-8')
        self.assertIn('.client-navigation', core_css)
        self.assertIn('.desktop-sessions', core_css)
        core_js = served_asset_bytes(web, '/core-runtime.js').decode('utf-8')
        self.assertIn('class DesktopSessionsView', core_js)
        self.assertIn('class ClientNavigation', core_js)
        for icon in ('codex', 'claude', 'deepseek', 'zcode', 'antigravity'):
            path = f'/client-icons/{icon}.png'
            expected = f'{path}?v={current_version(web, path)}'
            self.assertIn(expected, core_js)
        i18n_en_js = served_asset_bytes(web, '/i18n-en.js').decode('utf-8')
        self.assertGreater(len(i18n_en_js), 200_000)
        self.assertIn('__BRIDGE_I18N_EN__', i18n_en_js)
        self.assertFalse(re.search(r'^\s*const en=\{.*"所选模型', served_asset_bytes(web, '/i18n.js').decode('utf-8')))
