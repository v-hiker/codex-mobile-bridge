'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parsePeImportDlls } = require('./build-windows-installer.cjs');

const root = path.resolve(__dirname, '..');

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function verifyGatewayBundle(version) {
  const metadataPath = path.join(root, 'dist', 'update-version.json');
  if (!fs.existsSync(metadataPath)) {
    throw new Error('dist/update-version.json not found. Run scripts/build-desktop.py first.');
  }
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  if (metadata.platform !== 'win32' || metadata.arch !== 'x64' || metadata.version !== version) {
    throw new Error(
      `Gateway metadata mismatch: expected win32/x64/${version}, got ${JSON.stringify(metadata)}`
    );
  }
  if (metadata.dataFormat !== 'bridge-data-v1') {
    throw new Error('Gateway data format is missing or unsupported.');
  }
  fs.accessSync(path.join(root, 'dist', 'gateway', 'codex-mobile-gateway.exe'), fs.constants.R_OK);
  for (const helper of ['claude-bridge-helper.exe', 'codex-quit-helper.exe', 'codex-launcher.exe']) {
    fs.accessSync(path.join(root, 'dist', 'gateway', '_internal', 'client-helpers', helper), fs.constants.R_OK);
  }
  const bundledCloudflared = path.join(root, 'dist', 'gateway', '_internal', 'cloudflared');
  fs.accessSync(path.join(bundledCloudflared, 'cloudflared.exe'), fs.constants.R_OK);
  fs.accessSync(path.join(bundledCloudflared, 'LICENSE'), fs.constants.R_OK);
  const bundledConpty = path.join(root, 'dist', 'gateway', '_internal', 'conpty');
  for (const name of ['conpty.dll', 'x86/OpenConsole.exe', 'x64/OpenConsole.exe', 'arm64/OpenConsole.exe', 'LICENSE']) {
    fs.accessSync(path.join(bundledConpty, name), fs.constants.R_OK);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('scripts/build-windows-tauri.cjs must run on Windows.');
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const appId = pkg.build?.appId || 'io.github.try2love.codexmobilebridge';

  verifyGatewayBundle(version);

  // 1. Stage frontend & assets for Tauri embed
  console.log('Staging frontend assets for desktop-tauri...');
  const stageRes = spawnSync(process.execPath, [path.join(__dirname, 'stage-tauri-frontend.cjs')], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (stageRes.status !== 0) {
    throw new Error(`stage-tauri-frontend failed with code ${stageRes.status}`);
  }

  // 2. Build Tauri Rust release binary
  console.log('Building desktop-tauri release binary via Cargo...');
  const cargoRes = spawnSync('cargo', ['build', '--release'], {
    cwd: path.join(root, 'desktop-tauri'),
    stdio: 'inherit',
    windowsHide: true,
  });
  if (cargoRes.error) throw cargoRes.error;
  if (cargoRes.status !== 0) {
    throw new Error(`cargo build --release failed with code ${cargoRes.status}`);
  }

  // 3. Assemble win-unpacked/ under outputDir (defaults to dist/desktop for CI/release alignment)
  const outputDir = path.resolve(root, process.env.CMB_WIN_OUTPUT_DIR || path.join('dist', 'desktop'));
  const unpackedDir = path.join(outputDir, 'win-unpacked');
  const resourcesDir = path.join(unpackedDir, 'resources');
  fs.rmSync(unpackedDir, { recursive: true, force: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const cargoTargetDir = path.join(root, 'desktop-tauri', 'target', 'release');
  const mainExeSrc = path.join(cargoTargetDir, 'codex-mobile-bridge.exe');
  const mainExeDst = path.join(unpackedDir, 'Codex Mobile Bridge.exe');
  fs.copyFileSync(mainExeSrc, mainExeDst);
  const webviewDllSrc = path.join(cargoTargetDir, 'WebView2Loader.dll');
  const webviewDllDst = path.join(unpackedDir, 'WebView2Loader.dll');
  if (fs.existsSync(webviewDllSrc)) {
    fs.copyFileSync(webviewDllSrc, webviewDllDst);
  } else {
    const importedDlls = parsePeImportDlls(fs.readFileSync(mainExeDst));
    if (importedDlls.some((dll) => /^webview2loader\.dll$/i.test(dll))) {
      throw new Error(`Missing required WebView2Loader.dll next to ${mainExeSrc}`);
    }
    console.log('WebView2Loader is statically linked (MSVC); skipping external WebView2Loader.dll copy.');
  }

  copyDirRecursive(path.join(root, 'dist', 'gateway'), path.join(resourcesDir, 'gateway'));
  fs.copyFileSync(
    path.join(root, 'dist', 'update-version.json'),
    path.join(resourcesDir, 'update-version.json')
  );
  fs.writeFileSync(
    path.join(resourcesDir, 'application-identity.json'),
    JSON.stringify({ appId }) + '\n',
    'utf8'
  );

  const iconsDir = path.join(resourcesDir, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'desktop', 'assets', 'icon.ico'), path.join(iconsDir, 'icon.ico'));
  fs.copyFileSync(path.join(root, 'desktop', 'assets', 'icon-dark.ico'), path.join(iconsDir, 'icon-dark.ico'));

  const installerDir = path.join(resourcesDir, 'installer');
  fs.mkdirSync(installerDir, { recursive: true });
  fs.copyFileSync(
    path.join(root, 'desktop', 'nsis-stop-instances.ps1'),
    path.join(installerDir, 'stop-instances.ps1')
  );

  // 4. Create strict POSIX-path ZIP compatible with bridge/features/updates/gateway.py:extract()
  const zipPath = path.join(outputDir, `Codex-Mobile-Bridge-${version}-Windows-x64.zip`);
  if (fs.existsSync(outputDir)) {
    for (const name of fs.readdirSync(outputDir)) {
      if (/-Windows-x64\.zip(?:\.delta\.json\.gz)?$/i.test(name)) {
        fs.unlinkSync(path.join(outputDir, name));
      }
    }
  }
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  const pythonExe = fs.existsSync(path.join(root, '.local', 'build-venv', 'Scripts', 'python.exe'))
    ? path.join(root, '.local', 'build-venv', 'Scripts', 'python.exe')
    : 'python';
  const pyZipScript = [
    'import pathlib, sys, zipfile',
    'src = pathlib.Path(sys.argv[1]).resolve()',
    'dst = pathlib.Path(sys.argv[2]).resolve()',
    'with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
    '    for p in sorted(src.rglob("*")):',
    '        if p.is_file():',
    '            rel = p.relative_to(src).as_posix()',
    '            assert "\\\\" not in rel',
    '            zf.write(p, rel)',
  ].join('\n');
  const zipRes = spawnSync(pythonExe, ['-c', pyZipScript, unpackedDir, zipPath], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (zipRes.error) throw zipRes.error;
  if (zipRes.status !== 0) {
    throw new Error(`Python ZIP packaging failed with code ${zipRes.status}`);
  }

  // 5. Build single-file Rust + WebView2 installer targeting win-unpacked
  const installerRes = spawnSync(
    process.execPath,
    [path.join(__dirname, 'build-windows-installer.cjs')],
    {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
      env: {
        ...process.env,
        CMB_WIN_SOURCE_DIR: unpackedDir,
        CMB_WIN_OUTPUT_DIR: outputDir,
      },
    }
  );
  if (installerRes.error) throw installerRes.error;
  if (installerRes.status !== 0) {
    throw new Error(`build-windows-installer failed with code ${installerRes.status}`);
  }

  const exeSize = fs.statSync(mainExeDst).size;
  const zipSize = fs.statSync(zipPath).size;
  const setupPath = path.join(outputDir, `Codex-Mobile-Bridge-${version}-Windows-x64-Setup.exe`);
  const setupSize = fs.statSync(setupPath).size;
  console.log('\n=== Tauri v2 Windows Build Summary ===');
  console.log(`Shell EXE: ${(exeSize / (1024 * 1024)).toFixed(2)} MiB (${mainExeDst})`);
  console.log(`Portable ZIP: ${(zipSize / (1024 * 1024)).toFixed(2)} MiB (sha256=${sha256File(zipPath)})`);
  console.log(`Rust + WebView2 Setup: ${(setupSize / (1024 * 1024)).toFixed(2)} MiB (sha256=${sha256File(setupPath)})`);
}

main();
