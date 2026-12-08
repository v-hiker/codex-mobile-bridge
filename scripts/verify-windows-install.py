#!/usr/bin/env python3
"""Install the release Windows Setup package and verify its payload on an isolated runner."""
import argparse
import hashlib
from pathlib import Path
import subprocess
import sys
import time


def digest(path):
    with path.open('rb') as stream:
        return hashlib.sha256(stream.read()).hexdigest()


def resolve_dist_dir(root, explicit):
    if explicit:
        return (root / explicit).resolve()
    desktop_dir = root / 'dist/desktop'
    if list(desktop_dir.glob('*-Windows-x64-Setup.exe')):
        return desktop_dir
    tauri_dir = root / 'dist/desktop-tauri'
    if list(tauri_dir.glob('*-Windows-x64-Setup.exe')):
        return tauri_dir
    return desktop_dir


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', required=True, type=Path)
    parser.add_argument('--dist-dir', default='', help='Relative or absolute dist directory containing Setup.exe and win-unpacked')
    args = parser.parse_args()
    if sys.platform != 'win32':
        raise SystemExit('The installer check requires a Windows runner.')
    root = Path(__file__).resolve().parents[1]
    dist_dir = resolve_dist_dir(root, args.dist_dir)
    installers = list(dist_dir.glob('*-Windows-x64-Setup.exe'))
    if len(installers) != 1:
        raise SystemExit(f'Expected exactly one release installer in {dist_dir}.')
    target = args.target.resolve()
    if target.exists():
        raise SystemExit('Use a new isolated installation directory.')
    target.parent.mkdir(parents=True, exist_ok=True)
    source = dist_dir / 'win-unpacked'
    expected = {p.relative_to(source): digest(p) for p in source.rglob('*') if p.is_file()}
    if not expected:
        raise SystemExit('The unpacked payload is missing.')
    subprocess.run(
        [
            str(installers[0]),
            '/VERYSILENT',
            '/SUPPRESSMSGBOXES',
            '/NORESTART',
            '/SP-',
            '/CURRENTUSER',
            '/DIR=' + str(target),
        ],
        check=True,
        timeout=180,
    )
    uninstaller = target / 'Uninstall Codex Mobile Bridge.exe'
    deadline = time.monotonic() + 60
    missing = list(expected)
    while time.monotonic() < deadline:
        missing = [str(p) for p in expected if not (target / p).is_file()]
        if not missing and uninstaller.is_file():
            break
        time.sleep(1)
    if missing:
        raise SystemExit('Installer omitted files: ' + ', '.join(missing))
    if not uninstaller.is_file():
        raise SystemExit('Installer did not write Uninstall Codex Mobile Bridge.exe at ' + str(target))
    if uninstaller.read_bytes().endswith(b'CMBINST1'):
        raise SystemExit('Uninstaller stub must not contain installer payload footer CMBINST1.')
    mismatched = [str(p) for p, value in expected.items() if digest(target / p) != value]
    if mismatched:
        raise SystemExit('Installed payload differs: ' + ', '.join(mismatched))
    print('Verified complete installed payload:', len(expected), 'files at', target)


if __name__ == '__main__':
    main()
