'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const tauriDir = path.join(root, 'desktop-tauri');
const distDir = path.join(tauriDir, 'dist-frontend');

function copyDirFiltered(src, dst, filterFn) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (filterFn && !filterFn(srcPath, entry)) continue;
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, dstPath, filterFn);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const buildFiles = Array.isArray(pkg.build?.files) ? pkg.build.files : [];

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  // 1. Copy desktop/ frontend assets (omitting Electron main-process *.cjs, Inno scripts, README)
  const srcDesktop = path.join(root, 'desktop');
  const dstDesktop = path.join(distDir, 'desktop');
  copyDirFiltered(srcDesktop, dstDesktop, (srcPath, entry) => {
    const rel = path.relative(srcDesktop, srcPath).replace(/\\/g, '/');
    if (rel === 'inno' || rel.startsWith('inno/')) return false;
    if (entry.isFile()) {
      if (rel.endsWith('.cjs') || rel === 'nsis-stop-instances.ps1' || rel === 'README.md') return false;
    }
    return true;
  });

  // 2. Patch staged desktop/index.html CSP ONLY to allow Tauri IPC protocol
  const indexHtmlPath = path.join(dstDesktop, 'index.html');
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (!indexHtml.includes("connect-src 'none'")) {
    throw new Error("Expected \"connect-src 'none'\" in desktop/index.html CSP header");
  }
  const patchedHtml = indexHtml.replace(
    "connect-src 'none'",
    "connect-src ipc: http://ipc.localhost"
  );
  fs.writeFileSync(indexHtmlPath, patchedHtml, 'utf8');

  // 3. Copy all web/ files declared in package.json build.files
  for (const pattern of buildFiles) {
    if (!pattern.startsWith('web/')) continue;
    if (pattern.endsWith('/**')) {
      const folderRel = pattern.slice(0, -3);
      const srcFolder = path.join(root, folderRel);
      const dstFolder = path.join(distDir, folderRel);
      if (fs.existsSync(srcFolder)) {
        copyDirFiltered(srcFolder, dstFolder, null);
      }
      continue;
    }
    const srcFile = path.join(root, pattern);
    const dstFile = path.join(distDir, pattern);
    if (!fs.existsSync(srcFile)) {
      throw new Error(`Missing declared frontend asset: ${pattern}`);
    }
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
  }

  // 4. Sync tray/window/bundle icons into desktop-tauri/icons/
  const iconsDir = path.join(tauriDir, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.copyFileSync(path.join(srcDesktop, 'assets', 'icon.ico'), path.join(iconsDir, 'icon.ico'));
  fs.copyFileSync(path.join(srcDesktop, 'assets', 'icon-dark.ico'), path.join(iconsDir, 'icon-dark.ico'));

  // 5. Keep tauri.conf.json version synchronized with package.json
  const confPath = path.join(tauriDir, 'tauri.conf.json');
  if (fs.existsSync(confPath)) {
    const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
    if (conf.version !== version) {
      conf.version = version;
      fs.writeFileSync(confPath, JSON.stringify(conf, null, 2) + '\n', 'utf8');
    }
  }

  console.log(`Staged Tauri frontend assets in ${distDir} (version ${version})`);
}

main();
