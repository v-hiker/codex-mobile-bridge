"""Prepare the manifest and Java inputs for the standalone APK builder."""
from pathlib import Path
import xml.etree.ElementTree as ET


ANDROID = 'http://schemas.android.com/apk/res/android'
INSTALL_IDENTITIES = {
    'isolated-preview': ('io.github.try2love.codexbridge.previewchannel', 'Bridge'),
    'fork': ('io.github.vhiker.codexbridge', 'Codex Bridge (v-hiker)'),
}


def variant_inputs(source: Path, work: Path, variant: str):
    manifest = source / 'AndroidManifest.xml'
    sources = list((source / 'src').rglob('*.java'))
    if variant == 'default':
        return manifest, sources

    package, label = INSTALL_IDENTITIES[variant]
    tree = ET.parse(manifest)
    root = tree.getroot()
    original = root.attrib['package']
    for element in root.iter():
        for key, value in element.attrib.items():
            if value == original or value.startswith(original + '.'):
                element.set(key, package + value[len(original):])
    root.find('application').set(f'{{{ANDROID}}}label', label)
    ET.register_namespace('android', ANDROID)
    manifest = work / 'AndroidManifest.xml'
    tree.write(manifest, encoding='utf-8', xml_declaration=True)

    if variant == 'fork':
        release = source / 'src/io/github/try2love/codexbridge/MobileRelease.java'
        text = release.read_text(encoding='utf-8')
        upstream = 'public static final String REPOSITORY = "try2love/codex-mobile-bridge";'
        if text.count(upstream) != 1:
            raise ValueError('Expected exactly one upstream MobileRelease.REPOSITORY declaration')
        generated = work / 'fork-src' / release.relative_to(source / 'src')
        generated.parent.mkdir(parents=True, exist_ok=True)
        generated.write_text(text.replace(upstream, 'public static final String REPOSITORY = "v-hiker/codex-mobile-bridge";'), encoding='utf-8')
        sources[sources.index(release)] = generated
    return manifest, sources
