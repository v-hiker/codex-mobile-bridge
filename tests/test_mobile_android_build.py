from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

from scripts.android_build_variant import variant_inputs


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'mobile/android'
ATTR = '{http://schemas.android.com/apk/res/android}'


class AndroidPackageIdentityTests(unittest.TestCase):
    def test_install_identities_match_components_callbacks_and_java_inputs(self):
        original = ET.parse(SOURCE / 'AndroidManifest.xml').getroot()
        expected_versions = [original.get(ATTR + key) for key in ('versionCode', 'versionName')]
        original_permissions = {el.get(ATTR + 'name') for el in original.findall('uses-permission')}
        release = SOURCE / 'src/io/github/try2love/codexbridge/MobileRelease.java'
        scratch = ROOT / '.tmp'
        scratch.mkdir(exist_ok=True)
        cases = [
            ('default', 'io.github.try2love.codexbridge.preview', 'Codex Bridge'),
            ('isolated-preview', 'io.github.try2love.codexbridge.previewchannel', 'Bridge'),
            ('fork', 'io.github.vhiker.codexbridge', 'Codex Bridge (v-hiker)'),
        ]
        for variant, package, label in cases:
            with self.subTest(variant=variant), tempfile.TemporaryDirectory(dir=scratch) as work:
                manifest, java = variant_inputs(SOURCE, Path(work), variant)
                document = ET.parse(manifest).getroot()
                self.assertEqual(document.attrib['package'], package)
                self.assertEqual([document.get(ATTR + key) for key in ('versionCode', 'versionName')], expected_versions)
                self.assertEqual({el.get(ATTR + 'name') for el in document.findall('uses-permission')}, original_permissions)
                app = document.find('application')
                self.assertEqual(app.get(ATTR + 'label'), label)
                self.assertEqual(app.find('provider').get(ATTR + 'authorities'), package + '.downloads')
                for component in app:
                    if component.tag not in {'activity', 'service', 'receiver', 'provider'}:
                        continue
                    classname = component.get(ATTR + 'name')
                    self.assertIn(SOURCE / 'src' / (classname.replace('.', '/') + '.java'), java)
                routes = {(el.get(ATTR + 'scheme'), el.get(ATTR + 'host')) for el in app.iter('data')}
                self.assertEqual(routes, {(package + '.uu', 'result'), ('codexbridge', 'open')})
                selected = [path for path in java if path.name == 'MobileRelease.java']
                self.assertEqual(len(selected), 1)
                self.assertEqual(selected[0] == release, variant != 'fork')
                owner = 'v-hiker' if variant == 'fork' else 'try2love'
                self.assertIn(f'REPOSITORY = "{owner}/codex-mobile-bridge";', selected[0].read_text(encoding='utf-8'))

    def test_fork_requires_a_single_known_update_repository(self):
        scratch = ROOT / '.tmp'
        scratch.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=scratch) as staging:
            area = Path(staging)
            source, work = area / 'source', area / 'work'
            release = source / 'src/io/github/try2love/codexbridge/MobileRelease.java'
            release.parent.mkdir(parents=True)
            work.mkdir()
            (source / 'AndroidManifest.xml').write_bytes((SOURCE / 'AndroidManifest.xml').read_bytes())
            declaration = 'public static final String REPOSITORY = "try2love/codex-mobile-bridge";'
            for text in ('', declaration + '\n' + declaration):
                release.write_text(text, encoding='utf-8')
                with self.assertRaisesRegex(ValueError, 'exactly one upstream'):
                    variant_inputs(source, work, 'fork')

    def test_fork_and_isolated_preview_are_mutually_exclusive(self):
        run = subprocess.run(
            [sys.executable, '-B', ROOT / 'scripts/build-mobile-android.py', '--keystore', 'unused',
             '--fork', '--isolated-preview'], text=True, capture_output=True)
        self.assertEqual(run.returncode, 2)
        self.assertIn('not allowed with argument --fork', run.stderr)
