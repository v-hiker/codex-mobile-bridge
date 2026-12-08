'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const MAX_ENTRIES = 50000;
const MAX_UNPACKED_BYTES = 4 * 1024 * 1024 * 1024;
const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

function isZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return false;
  if (buf.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIG) return false;
  return findEocdOffset(buf) >= 0;
}

function findEocdOffset(buf) {
  const minOff = Math.max(0, buf.length - (22 + 65535));
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

function parseZip64Extra(extraBuf, uncompSize, compSize, localHeaderOffset) {
  let off = 0;
  let u = uncompSize;
  let c = compSize;
  let l = localHeaderOffset;
  while (off + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(off);
    const dataSize = extraBuf.readUInt16LE(off + 2);
    off += 4;
    if (off + dataSize > extraBuf.length) break;
    if (headerId === 0x0001) {
      let p = off;
      if (u === 0xffffffff && p + 8 <= off + dataSize) {
        u = Number(extraBuf.readBigUInt64LE(p));
        p += 8;
      }
      if (c === 0xffffffff && p + 8 <= off + dataSize) {
        c = Number(extraBuf.readBigUInt64LE(p));
        p += 8;
      }
      if (l === 0xffffffff && p + 8 <= off + dataSize) {
        l = Number(extraBuf.readBigUInt64LE(p));
      }
      break;
    }
    off += dataSize;
  }
  return { uncompSize: u, compSize: c, localHeaderOffset: l };
}

function validateZipRelPath(rawName, isDir) {
  if (typeof rawName !== 'string' || rawName.length === 0 || rawName.includes('\0')) {
    throw new Error(`Invalid ZIP entry path: ${String(rawName)}`);
  }
  const clean = isDir ? rawName.replace(/\/+$/, '') : rawName;
  if (!clean) {
    throw new Error(`Empty ZIP entry path: ${rawName}`);
  }
  if (
    clean.includes('\\') ||
    clean.includes(':') ||
    clean.startsWith('/') ||
    clean.endsWith('/') ||
    clean.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new Error(`Unsafe ZIP entry path: ${rawName}`);
  }
  return clean;
}

function buildDeltaManifestFromBuffer(zipBuf, { archiveName }) {
  if (!isZipBuffer(zipBuf)) {
    throw new Error(`File is not a valid ZIP archive: ${archiveName}`);
  }
  const eocdOff = findEocdOffset(zipBuf);
  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error(`ZIP64 central directory is not supported in ${archiveName}`);
  }
  if (totalEntries > MAX_ENTRIES) {
    throw new Error(`ZIP entry count exceeds limit (${totalEntries})`);
  }
  if (cdOffset + cdSize > eocdOff) {
    throw new Error(`Invalid central directory bounds in ${archiveName}`);
  }

  const archiveSha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const seenFold = new Set();
  const entries = [];
  let unpackedSum = 0;
  let ptr = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > cdOffset + cdSize) {
      throw new Error(`Truncated central directory entry at index ${idx}`);
    }
    const sig = zipBuf.readUInt32LE(ptr);
    if (sig !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid central directory header signature at index ${idx}`);
    }
    const flags = zipBuf.readUInt16LE(ptr + 8);
    if ((flags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entries are not supported (${archiveName})`);
    }
    const method = zipBuf.readUInt16LE(ptr + 10);
    let compSize = zipBuf.readUInt32LE(ptr + 20);
    let uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const externalAttr = zipBuf.readUInt32LE(ptr + 38);
    let localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);

    const nameEnd = ptr + 46 + nameLen;
    const extraEnd = nameEnd + extraLen;
    const nextPtr = extraEnd + commentLen;
    if (nextPtr > cdOffset + cdSize) {
      throw new Error(`Central directory entry overflows bounds at index ${idx}`);
    }

    const rawName = zipBuf.subarray(ptr + 46, nameEnd).toString('utf8');
    const extraBuf = zipBuf.subarray(nameEnd, extraEnd);
    ({ uncompSize, compSize, localHeaderOffset } = parseZip64Extra(
      extraBuf,
      uncompSize,
      compSize,
      localHeaderOffset
    ));
    ptr = nextPtr;

    const unixMode = (externalAttr >>> 16) & 0xffff;
    const fileTypeBits = unixMode & 0o170000;
    const isSymlink = fileTypeBits === 0o120000;
    const isDir = rawName.endsWith('/') || fileTypeBits === 0o040000;
    if (![0, 0o100000, 0o040000, 0o120000].includes(fileTypeBits)) {
      throw new Error(`Unsupported file type mode 0o${fileTypeBits.toString(8)} for ${rawName}`);
    }

    const cleanPath = validateZipRelPath(rawName, isDir);
    const foldKey = cleanPath.toLowerCase();
    if (seenFold.has(foldKey)) {
      throw new Error(`Duplicate case-folded path in ZIP: ${cleanPath}`);
    }
    seenFold.add(foldKey);

    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid local header offset for ${cleanPath}`);
    }
    if (zipBuf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Missing local header signature for ${cleanPath}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataOffset + compSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Compressed entry bounds exceed archive data for ${cleanPath}`);
    }

    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported compression method ${method} for ${cleanPath}`);
    }
    unpackedSum += uncompSize;
    if (unpackedSum > MAX_UNPACKED_BYTES) {
      throw new Error(`Unpacked archive size exceeds 4 GiB limit`);
    }

    const compSlice = zipBuf.subarray(dataOffset, dataEnd);
    let rawData;
    if (isDir) {
      rawData = Buffer.alloc(0);
    } else if (method === 0) {
      rawData = compSlice;
    } else {
      rawData = zlib.inflateRawSync(compSlice);
    }
    if (rawData.length !== uncompSize) {
      throw new Error(
        `Uncompressed size mismatch for ${cleanPath}: header=${uncompSize}, actual=${rawData.length}`
      );
    }

    const mode = unixMode & 0o777;
    if (isDir) {
      entries.push({
        path: cleanPath,
        kind: 'dir',
        size: 0,
        sha256: '',
        offset: dataOffset,
        compSize,
        method,
        mode: mode || 0o755,
      });
    } else if (isSymlink) {
      if (uncompSize > 4096) {
        throw new Error(`Symlink target too long for ${cleanPath}`);
      }
      const target = rawData.toString('utf8');
      const sha256 = crypto.createHash('sha256').update(rawData).digest('hex');
      entries.push({
        path: cleanPath,
        kind: 'symlink',
        target,
        size: uncompSize,
        sha256,
        offset: dataOffset,
        compSize,
        method,
        mode: mode || 0o777,
      });
    } else {
      const sha256 = crypto.createHash('sha256').update(rawData).digest('hex');
      entries.push({
        path: cleanPath,
        kind: 'file',
        size: uncompSize,
        sha256,
        offset: dataOffset,
        compSize,
        method,
        mode: mode || 0o644,
      });
    }
  }

  const manifest = {
    schema: 1,
    archiveName,
    archiveSize: zipBuf.length,
    archiveSha256,
    entries,
  };
  const jsonBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  const gzBytes = zlib.gzipSync(jsonBytes, { level: 9 });
  return { manifest, gzBytes };
}

function buildDeltaManifestFromZip(zipPath, { archiveName = path.basename(zipPath) } = {}) {
  const zipBuf = fs.readFileSync(zipPath);
  return buildDeltaManifestFromBuffer(zipBuf, { archiveName });
}

function deltaFilenameForZip(zipPathOrName) {
  const base = path.basename(zipPathOrName);
  if (!base.toLowerCase().endsWith('.zip')) {
    throw new Error(`Expected .zip filename, got: ${base}`);
  }
  return `${base.slice(0, -4)}.delta.json.gz`;
}

function writeDeltaManifest(zipPath) {
  const archiveName = path.basename(zipPath);
  const { manifest, gzBytes } = buildDeltaManifestFromZip(zipPath, { archiveName });
  const deltaName = deltaFilenameForZip(archiveName);
  const deltaPath = path.join(path.dirname(zipPath), deltaName);
  fs.writeFileSync(deltaPath, gzBytes);
  const sha256 = crypto.createHash('sha256').update(gzBytes).digest('hex');
  return {
    name: deltaName,
    size: gzBytes.length,
    sha256,
    filePath: deltaPath,
    entryCount: manifest.entries.length,
    archiveSize: manifest.archiveSize,
    archiveSha256: manifest.archiveSha256,
  };
}

if (require.main === module) {
  const zipPath = process.argv[2];
  if (!zipPath) {
    console.error('Usage: node scripts/build-delta-manifest.cjs <path-to-zip>');
    process.exit(1);
  }
  const absZip = path.resolve(zipPath);
  const res = writeDeltaManifest(absZip);
  console.log(
    `Generated ${res.name}: ${res.entryCount} entries, ${res.size} B (${(res.size / 1024).toFixed(1)} KiB), sha256=${res.sha256}`
  );
}

module.exports = {
  isZipBuffer,
  buildDeltaManifestFromBuffer,
  buildDeltaManifestFromZip,
  deltaFilenameForZip,
  writeDeltaManifest,
};
