'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const PAYLOAD_MAGIC = Buffer.from('CMBPKG1\0', 'ascii');
const FOOTER_MAGIC = Buffer.from('CMBINST1', 'ascii');

function parsePeImportDlls(exeBuffer) {
  if (exeBuffer.length < 0x40 || exeBuffer.readUInt16LE(0) !== 0x5A4D) {
    throw new Error('Built stub is not a valid PE executable (missing MZ header).');
  }
  const peOffset = exeBuffer.readUInt32LE(0x3C);
  if (exeBuffer.subarray(peOffset, peOffset + 4).toString('ascii') !== 'PE\0\0') {
    throw new Error('Built stub has invalid PE signature.');
  }
  const coffOffset = peOffset + 4;
  const numSections = exeBuffer.readUInt16LE(coffOffset + 2);
  const optHeaderSize = exeBuffer.readUInt16LE(coffOffset + 16);
  const optOffset = coffOffset + 20;
  const magic = exeBuffer.readUInt16LE(optOffset);
  if (magic !== 0x20B && magic !== 0x10B) {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }
  const sectionsOffset = optOffset + optHeaderSize;
  const sections = [];
  for (let i = 0; i < numSections; i++) {
    const s = sectionsOffset + i * 40;
    const virtualSize = exeBuffer.readUInt32LE(s + 8);
    const virtualAddress = exeBuffer.readUInt32LE(s + 12);
    const sizeOfRawData = exeBuffer.readUInt32LE(s + 16);
    const pointerToRawData = exeBuffer.readUInt32LE(s + 20);
    sections.push({
      va: virtualAddress,
      span: Math.max(virtualSize, sizeOfRawData),
      rawPtr: pointerToRawData,
    });
  }
  function rvaToOffset(rva) {
    for (const sec of sections) {
      if (rva >= sec.va && rva < sec.va + sec.span) {
        return sec.rawPtr + (rva - sec.va);
      }
    }
    return null;
  }
  const dataDirOffset = optOffset + (magic === 0x20B ? 112 : 96);
  const importRva = exeBuffer.readUInt32LE(dataDirOffset + 8);
  const importSize = exeBuffer.readUInt32LE(dataDirOffset + 12);
  if (!importRva || !importSize) {
    return [];
  }
  let off = rvaToOffset(importRva);
  if (off === null) {
    throw new Error('Could not map PE import table RVA to file offset.');
  }
  const dlls = [];
  while (off + 20 <= exeBuffer.length) {
    const origFirstThunk = exeBuffer.readUInt32LE(off);
    const timeDateStamp = exeBuffer.readUInt32LE(off + 4);
    const forwarderChain = exeBuffer.readUInt32LE(off + 8);
    const nameRva = exeBuffer.readUInt32LE(off + 12);
    const firstThunk = exeBuffer.readUInt32LE(off + 16);
    if (!origFirstThunk && !timeDateStamp && !forwarderChain && !nameRva && !firstThunk) {
      break;
    }
    const nameOff = rvaToOffset(nameRva);
    if (nameOff !== null) {
      const end = exeBuffer.indexOf(0, nameOff);
      if (end > nameOff) {
        dlls.push(exeBuffer.subarray(nameOff, end).toString('ascii'));
      }
    }
    off += 20;
  }
  return dlls;
}

function collectFilesSorted(sourceDir) {
  const entries = [];
  function walk(curDir) {
    for (const dirent of fs.readdirSync(curDir, { withFileTypes: true })) {
      const full = path.join(curDir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
      } else if (dirent.isFile()) {
        const relPosix = path.relative(sourceDir, full).replace(/\\/g, '/');
        entries.push({ full, relPosix });
      }
    }
  }
  walk(sourceDir);
  entries.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
  return entries;
}

function packSolidGzipPayload(entries) {
  let totalBytes = 0n;
  const parts = [];
  const header = Buffer.alloc(20);
  PAYLOAD_MAGIC.copy(header, 0);
  header.writeUInt32LE(entries.length, 8);
  parts.push(header);

  for (const entry of entries) {
    const pathBuf = Buffer.from(entry.relPosix, 'utf8');
    if (pathBuf.length === 0 || pathBuf.length > 4096) {
      throw new Error(`Invalid archive entry path length: ${entry.relPosix}`);
    }
    const data = fs.readFileSync(entry.full);
    const fileLen = BigInt(data.length);
    totalBytes += fileLen;

    const metaHead = Buffer.alloc(2 + pathBuf.length + 8);
    metaHead.writeUInt16LE(pathBuf.length, 0);
    pathBuf.copy(metaHead, 2);
    metaHead.writeBigUInt64LE(fileLen, 2 + pathBuf.length);
    parts.push(metaHead, data);
  }
  header.writeBigUInt64LE(totalBytes, 12);

  const rawArchive = Buffer.concat(parts);
  const gzPayload = zlib.gzipSync(rawArchive, { level: 9 });
  const payloadSha256 = crypto.createHash('sha256').update(gzPayload).digest();
  return { gzPayload, payloadSha256, totalBytes };
}

function buildFooter(payloadOffset, payloadLen, payloadSha256, unpackedBytes) {
  const footer = Buffer.alloc(64);
  FOOTER_MAGIC.copy(footer, 0);
  footer.writeBigUInt64LE(BigInt(payloadOffset), 8);
  footer.writeBigUInt64LE(BigInt(payloadLen), 16);
  payloadSha256.copy(footer, 24);
  footer.writeBigUInt64LE(BigInt(unpackedBytes), 56);
  return footer;
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('scripts/build-windows-installer.cjs must run on Windows.');
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const outputDir = path.resolve(root, process.env.CMB_WIN_OUTPUT_DIR || path.join('dist', 'desktop'));
  const sourceDir = path.resolve(root, process.env.CMB_WIN_SOURCE_DIR || path.join('dist', 'desktop', 'win-unpacked'));
  const baseFilename = `Codex-Mobile-Bridge-${version}-Windows-x64-Setup`;
  const expectedSetup = path.join(outputDir, `${baseFilename}.exe`);

  fs.accessSync(path.join(sourceDir, 'Codex Mobile Bridge.exe'), fs.constants.R_OK);
  fs.accessSync(path.join(sourceDir, 'resources', 'installer', 'stop-instances.ps1'), fs.constants.R_OK);
  const metadata = JSON.parse(
    fs.readFileSync(path.join(sourceDir, 'resources', 'update-version.json'), 'utf8')
  );
  if (metadata.version !== version || metadata.platform !== 'win32' || metadata.arch !== 'x64') {
    throw new Error(
      `Packaged win-unpacked metadata mismatch: expected ${version}/win32/x64, got ${JSON.stringify(metadata)}`
    );
  }

  const installerCrateDir = path.join(root, 'desktop-installer');
  fs.accessSync(path.join(installerCrateDir, 'Cargo.toml'), fs.constants.R_OK);

  console.log('Building native Rust + WebView2 installer stub via Cargo...');
  const cargoRes = spawnSync('cargo', ['build', '--release'], {
    cwd: installerCrateDir,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (cargoRes.error) throw cargoRes.error;
  if (cargoRes.status !== 0) {
    throw new Error(`cargo build --release failed in desktop-installer with exit code ${cargoRes.status}`);
  }

  const stubPath = path.join(installerCrateDir, 'target', 'release', 'codex-mobile-bridge-installer.exe');
  const stubBuffer = fs.readFileSync(stubPath);
  const importedDlls = parsePeImportDlls(stubBuffer);
  const forbiddenImports = importedDlls.filter((dll) =>
    /^(webview2loader\.dll|libgcc_s.*|libwinpthread.*|libstdc\+\+.*)$/i.test(dll)
  );
  if (forbiddenImports.length > 0) {
    throw new Error(
      `Installer stub must be single-file without non-system DLL imports, found: ${forbiddenImports.join(', ')}`
    );
  }

  if (fs.existsSync(outputDir)) {
    for (const name of fs.readdirSync(outputDir)) {
      if (/-Windows-x64-Setup\.exe$/i.test(name)) {
        fs.unlinkSync(path.join(outputDir, name));
      }
    }
  } else {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  console.log(`Packing ${sourceDir} into solid CMBPKG1 stream...`);
  const entries = collectFilesSorted(sourceDir);
  if (entries.length === 0) {
    throw new Error(`No files found under ${sourceDir}`);
  }
  const { gzPayload, payloadSha256, totalBytes } = packSolidGzipPayload(entries);
  const footer = buildFooter(stubBuffer.length, gzPayload.length, payloadSha256, totalBytes);
  const setupBuffer = Buffer.concat([stubBuffer, gzPayload, footer]);
  fs.writeFileSync(expectedSetup, setupBuffer);

  const stat = fs.statSync(expectedSetup);
  if (!stat.isFile() || stat.size < 10 * 1024 * 1024) {
    throw new Error(`Generated installer looks invalid or too small: ${expectedSetup} (${stat.size} bytes)`);
  }
  const sha256 = crypto.createHash('sha256').update(setupBuffer).digest('hex');
  console.log(
    `Built Rust + WebView2 installer: ${expectedSetup} (${entries.length} files, ${(stat.size / (1024 * 1024)).toFixed(2)} MiB, sha256=${sha256})`
  );
}

if (require.main === module) {
  main();
}
module.exports = { parsePeImportDlls };
