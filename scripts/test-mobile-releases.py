#!/usr/bin/env python3
"""Exercise native mobile update selection without devices or network calls."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
from android_build_variant import variant_inputs

root = Path(__file__).resolve().parents[1]
work = root / '.tmp/mobile-release-tests'
work.mkdir(parents=True, exist_ok=True)
jdk = next((root / '.tmp/mobile-tools/jdk').glob('*/Contents/Home'), None)
def java_tool(name):
    return str(jdk / 'bin' / name) if jdk else shutil.which(name)
for variant, repository in [('default', 'try2love/codex-mobile-bridge'), ('fork','v-hiker/codex-mobile-bridge')]:
    output = work / variant
    output.mkdir(exist_ok=True)
    _, sources = variant_inputs(root / 'mobile/android', output, variant)
    release = next(source for source in sources if source.name == 'MobileRelease.java')
    subprocess.run([java_tool('javac'), '-encoding', 'UTF-8', '-d', str(output), str(release),
                    str(root / 'mobile/tests/MobileReleaseTests.java')], check=True)
    subprocess.run([java_tool('java'), '-cp', str(output), 'MobileReleaseTests', repository], check=True)
if sys.platform == 'darwin':
    subprocess.run(['xcrun', 'swiftc', '-module-cache-path', str(work / 'cache'), str(root / 'mobile/ios/BridgePreview/MobileRelease.swift'), str(root / 'mobile/tests/MobileReleaseTests.swift'), '-o', str(work / 'swift-tests')], check=True)
    subprocess.run([str(work / 'swift-tests')], check=True)
