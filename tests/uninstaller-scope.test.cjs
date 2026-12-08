'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const buildRs = fs.readFileSync(path.join(root, 'desktop-installer/build.rs'), 'utf8');
const cargoToml = fs.readFileSync(path.join(root, 'desktop-installer/Cargo.toml'), 'utf8');
const payloadRs = fs.readFileSync(path.join(root, 'desktop-installer/src/payload.rs'), 'utf8');
const winRs = fs.readFileSync(path.join(root, 'desktop-installer/src/win.rs'), 'utf8');
const mainRs = fs.readFileSync(path.join(root, 'desktop-installer/src/main.rs'), 'utf8');
const uiHtml = fs.readFileSync(path.join(root, 'desktop-installer/ui/index.html'), 'utf8');
const wv2LoaderRs = fs.readFileSync(path.join(root, 'desktop-installer/src/wv2_loader.rs'), 'utf8');

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const buildInstallerJs = fs.readFileSync(path.join(root, 'scripts/build-windows-installer.cjs'), 'utf8');
const buildTauriJs = fs.readFileSync(path.join(root, 'scripts/build-windows-tauri.cjs'), 'utf8');
const verifyPy = fs.readFileSync(path.join(root, 'scripts/verify-windows-install.py'), 'utf8');
const smokeUpgradeJs = fs.readFileSync(path.join(root, 'scripts/smoke-published-upgrade.cjs'), 'utf8');
const finalizeJs = fs.readFileSync(path.join(root, 'scripts/finalize-desktop-package.cjs'), 'utf8');

test('native Rust + WebView2 installer defines HiDPI manifest, AUMID, single-file loader, and standard ICO frames', () => {
  assert.match(cargoToml, /name = "codex-mobile-bridge-installer"/);
  assert.match(buildRs, /set_icon_with_id\(.*,\s*"1"\)/);
  assert.match(buildRs, /PerMonitorV2/);
  assert.match(buildRs, /level="asInvoker"/);
  assert.match(buildRs, /longPathAware/);
  assert.match(mainRs, /set_process_aumid\(INSTALLER_AUMID\)/);
  assert.match(mainRs, /Icon::from_resource\(1,\s*None\)/);
  assert.match(mainRs, /set_taskbar_icon/);
  assert.match(winRs, /APP_USER_MODEL_ID:\s*&str\s*=\s*"io\.github\.try2love\.codexmobilebridge"/);
  assert.match(winRs, /\{36883bea-4af2-555e-ace9-54ede116018b\}/);
  assert.match(wv2LoaderRs, /__imp_CreateCoreWebView2EnvironmentWithOptions/);
  assert.match(wv2LoaderRs, /EmbeddedBrowserWebView\.dll/);
  assert.match(payloadRs, /CMBINST1/);
  assert.match(payloadRs, /CMBPKG1\\0/);
  assert.match(payloadRs, /validate_rel_path/);
  assert.match(uiHtml, /Codex 和其他 Agent 的账号、会话及配置不会删除/);

  for (const icoRel of ['desktop/assets/icon.ico', 'desktop/assets/icon-dark.ico']) {
    const ico = fs.readFileSync(path.join(root, icoRel));
    assert.equal(ico.readUInt16LE(0), 0, `${icoRel} reserved must be 0`);
    assert.equal(ico.readUInt16LE(2), 1, `${icoRel} type must be 1 (ICO)`);
    const count = ico.readUInt16LE(4);
    assert.ok(count >= 5, `${icoRel} must contain multi-size icon frames`);
    const formats = new Map();
    for (let i = 0; i < count; i++) {
      const base = 6 + i * 16;
      const w = ico[base] || 256;
      const h = ico[base + 1] || 256;
      const offset = ico.readUInt32LE(base + 12);
      const isPng = ico.subarray(offset, offset + 4).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47]));
      assert.equal(w, h, `${icoRel} frame ${i} must be square`);
      formats.set(w, isPng ? 'PNG' : 'BMP');
    }
    for (const size of [16, 32, 48, 64]) {
      assert.equal(formats.get(size), 'BMP', `${icoRel} ${size}x${size} frame must be BMP/DIB for Windows Shell/taskbar compatibility`);
    }
    assert.ok(formats.has(256), `${icoRel} must contain a 256x256 frame`);
  }
});

test('optional uninstaller cleanup targets only gateway user-data dir with safety guards', () => {
  assert.match(mainRs, /if clean_data && !silent/);
  assert.match(winRs, /codex-mobile-bridge-desktop/);
  assert.match(winRs, /gateway-control\.json/);
  assert.match(winRs, /GetFileAttributesW/);
  assert.match(winRs, /FILE_ATTRIBUTE_REPARSE_POINT/);
  assert.match(winRs, /claude-accounts/);
  assert.match(winRs, /is_safe_gateway_data_dir/);
  assert.doesNotMatch(winRs, /"Codex"/);
});

test('installer and uninstaller stop running instances and migrate legacy Inno/NSIS registration', () => {
  assert.match(winRs, /nsis-stop-instances\.ps1/);
  assert.match(winRs, /check_and_stop_instances/);
  assert.match(winRs, /20 => StopOutcome::CodexLocked/);
  assert.match(winRs, /21 => StopOutcome::ZCodeLocked/);
  assert.match(winRs, /22 => StopOutcome::BothLocked/);
  assert.match(winRs, /UNINSTALL_KEY_PRIMARY/);
  assert.match(winRs, /UNINSTALL_KEY_INNO/);
  assert.match(winRs, /UNINSTALL_KEY_INNO_DOUBLE_BRACE/);
  assert.match(winRs, /\}\}_is1/);
  assert.match(winRs, /SHChangeNotify/);
  assert.match(winRs, /UNINSTALL_KEY_LEGACY_NSIS/);
  assert.match(winRs, /LEGACY_INSTALL_KEY/);
  assert.match(winRs, /unins000\.exe/);
  assert.match(winRs, /Uninstall Codex Mobile Bridge\.exe/);
  assert.match(finalizeJs, /stop-instances\.ps1/);
});

test('packaging configuration and install verification target Rust + WebView2 installer and portable ZIP', () => {
  assert.deepEqual(pkg.build.win.target, ['zip']);
  assert.equal(pkg.build.nsis, undefined);
  assert.match(pkg.scripts['build:windows'], /scripts\/build-windows-(tauri|installer)\.cjs/);
  assert.match(pkg.scripts['build:windows:tauri'], /scripts\/build-windows-tauri\.cjs/);
  assert.match(pkg.scripts['build:windows:installer'], /scripts\/build-windows-installer\.cjs/);
  assert.match(buildTauriJs, /build-windows-installer\.cjs/);
  assert.match(buildInstallerJs, /desktop-installer/);
  assert.match(buildInstallerJs, /CMBINST1/);
  assert.match(buildInstallerJs, /CMBPKG1/);
  assert.match(buildInstallerJs, /webview2loader\\\.dll/);
  assert.equal(fs.existsSync(path.join(root, 'desktop/inno/installer.iss')), false);
  assert.equal(fs.existsSync(path.join(root, 'desktop/installer.nsh')), false);
  assert.match(verifyPy, /\/VERYSILENT/);
  assert.match(verifyPy, /\/DIR=/);
  assert.match(verifyPy, /Uninstall Codex Mobile Bridge\.exe/);
  assert.match(smokeUpgradeJs, /CMBINST1/);
});
