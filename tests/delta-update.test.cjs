'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
void spawnSync;

const {
  isZipBuffer,
  buildDeltaManifestFromZip,
  writeDeltaManifest,
} = require('../scripts/build-delta-manifest.cjs');
const { buildForkManifest } = require('../scripts/sign-fork-update.cjs');
const {
  Updater,
  manifest,
  assetName,
  releaseUrl,
  RELEASES,
} = require('../desktop/features/updates/updater.cjs');

function createRealZip(zipPath, filesMap) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  const entries = Object.entries(filesMap);
  for (const [rel, data] of entries) {
    const raw = Buffer.from(data);
    const comp = zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw);
    const nameBuf = Buffer.from(rel, 'utf8');

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc >>> 0, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...localParts, cdBuf, eocd]));
}

function makeTempDir(prefix) {
  const parent = path.join(__dirname, '../.tmp');
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('buildDeltaManifestFromZip parses standard ZIP local headers accurately and signs via sign-fork-update', (t) => {
  const dir = makeTempDir('delta-sign-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const version = '2.2.4';
  const zipName = assetName(version, 'win32', 'x64', 'zip');
  const zipPath = path.join(dir, zipName);
  const unchangedBuf = crypto.randomBytes(256 * 1024);
  const appJson = Buffer.from(JSON.stringify({ version }), 'utf8');
  createRealZip(zipPath, {
    'Codex Mobile Bridge.exe': unchangedBuf,
    'resources/update-version.json': appJson,
  });

  const zipBytes = fs.readFileSync(zipPath);
  assert.equal(isZipBuffer(zipBytes), true);
  assert.equal(isZipBuffer(Buffer.from('not-a-zip')), false);

  const { manifest: deltaManifest } = buildDeltaManifestFromZip(zipPath);
  assert.equal(deltaManifest.schema, 1);
  assert.equal(deltaManifest.archiveSize, zipBytes.length);
  assert.equal(deltaManifest.archiveSha256, sha256(zipBytes));
  assert.equal(deltaManifest.entries.length, 2);

  for (const entry of deltaManifest.entries) {
    const slice = zipBytes.subarray(entry.offset, entry.offset + entry.compSize);
    const inflated = entry.method === 8 ? zlib.inflateRawSync(slice) : slice;
    assert.equal(sha256(inflated), entry.sha256);
    assert.equal(inflated.length, entry.size);
  }

  const keys = crypto.generateKeyPairSync('ed25519');
  const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const signedJson = buildForkManifest({
    version,
    directory: dir,
    notes: 'Delta test',
    key: keys.privateKey,
    publicKeyPem: pubPem,
  });
  const parsed = manifest(Buffer.from(signedJson), keys.publicKey, {
    current: '2.2.3-preview.3',
    platform: 'win32',
    arch: 'x64',
    format: 'zip',
    expected: version,
    channel: 'stable',
  });
  assert.ok(parsed.asset.delta);
  assert.equal(parsed.asset.delta.name, `${zipName.slice(0, -4)}.delta.json.gz`);
  assert.equal(fs.existsSync(path.join(dir, parsed.asset.delta.name)), true);
});

test('Updater.install reuses unchanged local files via coalesced HTTP 206 Range and hands off stagedDir', async (t) => {
  const dir = makeTempDir('delta-e2e-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const keys = crypto.generateKeyPairSync('ed25519');
  const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const artifactDir = path.join(dir, 'artifacts');
  const installedDir = path.join(dir, 'installed');
  const updateDir = path.join(dir, 'updates');
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.mkdirSync(path.join(installedDir, 'resources'), { recursive: true });

  const nextVer = '2.2.4';
  const zipName = assetName(nextVer, 'win32', 'x64', 'zip');
  const zipPath = path.join(artifactDir, zipName);
  // 1.5 MiB incompressible unchanged payload + tiny changed file
  const bigRuntime = crypto.randomBytes(1536 * 1024);
  const newConfig = Buffer.from('updated-gateway-code-v2.2.4');
  createRealZip(zipPath, {
    'resources/big-runtime.bin': bigRuntime,
    'resources/changed.txt': newConfig,
  });

  // Seed existing installed dir with bigRuntime unchanged and old changed.txt
  fs.writeFileSync(path.join(installedDir, 'resources/big-runtime.bin'), bigRuntime);
  fs.writeFileSync(path.join(installedDir, 'resources/changed.txt'), Buffer.from('old-v2.2.3'));

  const deltaMeta = writeDeltaManifest(zipPath);
  const zipBytes = fs.readFileSync(zipPath);
  const deltaBytes = fs.readFileSync(deltaMeta.filePath);
  const manifestText = buildForkManifest({
    version: nextVer,
    directory: artifactDir,
    notes: 'Range test',
    key: keys.privateKey,
    publicKeyPem: pubPem,
  });

  let rangeCalls = 0;
  let rangeBytesTransferred = 0;
  let fullZipCalls = 0;

  const mockFetch = async (url, init = {}) => {
    if (url === RELEASES) {
      return new Response(JSON.stringify([{ tag_name: `v${nextVer}`, assets: [{ name: 'bridge-update.json' }] }]));
    }
    if (url === releaseUrl(nextVer, 'bridge-update.json')) {
      return new Response(manifestText);
    }
    if (url === releaseUrl(nextVer, deltaMeta.name)) {
      return new Response(deltaBytes);
    }
    if (url === releaseUrl(nextVer, zipName)) {
      const rangeHeader = init?.headers?.Range || init?.headers?.range;
      if (rangeHeader) {
        rangeCalls++;
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        assert.ok(m, `Unexpected Range header: ${rangeHeader}`);
        const s = Number(m[1]);
        const e = Number(m[2]);
        const slice = zipBytes.subarray(s, e + 1);
        rangeBytesTransferred += slice.length;
        return new Response(slice, {
          status: 206,
          headers: { 'Content-Range': `bytes ${s}-${e}/${zipBytes.length}` },
        });
      }
      fullZipCalls++;
      return new Response(zipBytes, { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  let applied = null;
  let verifiedInsideApply = false;
  const updater = new Updater({
    current: '2.2.3',
    platform: 'win32',
    arch: 'x64',
    format: 'zip',
    key: keys.publicKey,
    fetch: mockFetch,
    directory: updateDir,
    installTarget: installedDir,
    skipFile: path.join(dir, 'skip.json'),
    install: async (cand) => {
      applied = cand;
      // Verify staged contents BEFORE Updater.install cleans up stagingRoot in finally!
      assert.equal(
        fs.readFileSync(path.join(cand.stagedDir, 'resources/big-runtime.bin')).equals(bigRuntime),
        true
      );
      assert.equal(
        fs.readFileSync(path.join(cand.stagedDir, 'resources/changed.txt')).equals(newConfig),
        true
      );
      assert.equal(fs.existsSync(cand.deltaManifest), true);
      verifiedInsideApply = true;
      return { state: 'restarting' };
    },
  });

  const avail = await updater.check({ manual: true, channel: 'stable' });
  assert.equal(avail.state, 'available');
  const done = await updater.install({ candidateId: avail.candidateId });
  assert.equal(done.state, 'restarting');
  assert.equal(verifiedInsideApply, true);
  assert.ok(applied?.stagedDir);
  assert.equal(fullZipCalls, 0);
  assert.equal(rangeCalls, 1);
  assert.ok(rangeBytesTransferred < zipBytes.length * 0.05, `Expected <5% transfer, got ${rangeBytesTransferred}/${zipBytes.length}`);
});

test('Updater.install seamlessly falls back to full ZIP when server returns 200 instead of 206 or range data is tampered', async (t) => {
  for (const mode of ['no-206', 'tampered-range']) {
    const dir = makeTempDir(`delta-fallback-${mode}-`);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const keys = crypto.generateKeyPairSync('ed25519');
    const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const artifactDir = path.join(dir, 'artifacts');
    const installedDir = path.join(dir, 'installed');
    const updateDir = path.join(dir, 'updates');
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.mkdirSync(path.join(installedDir, 'resources'), { recursive: true });

    const nextVer = '2.2.4';
    const zipName = assetName(nextVer, 'win32', 'x64', 'zip');
    const zipPath = path.join(artifactDir, zipName);
    const bigRuntime = crypto.randomBytes(512 * 1024);
    createRealZip(zipPath, {
      'resources/big.bin': bigRuntime,
      'resources/ver.txt': Buffer.from('2.2.4'),
    });
    fs.writeFileSync(path.join(installedDir, 'resources/big.bin'), bigRuntime);
    fs.writeFileSync(path.join(installedDir, 'resources/ver.txt'), Buffer.from('2.2.3'));

    const deltaMeta = writeDeltaManifest(zipPath);
    const zipBytes = fs.readFileSync(zipPath);
    const deltaBytes = fs.readFileSync(deltaMeta.filePath);
    const manifestText = buildForkManifest({
      version: nextVer,
      directory: artifactDir,
      notes: 'Fallback test',
      key: keys.privateKey,
      publicKeyPem: pubPem,
    });

    let fullCalls = 0;
    const mockFetch = async (url, init = {}) => {
      if (url === RELEASES) {
        return new Response(JSON.stringify([{ tag_name: `v${nextVer}`, assets: [{ name: 'bridge-update.json' }] }]));
      }
      if (url === releaseUrl(nextVer, 'bridge-update.json')) return new Response(manifestText);
      if (url === releaseUrl(nextVer, deltaMeta.name)) return new Response(deltaBytes);
      if (url === releaseUrl(nextVer, zipName)) {
        const rangeHeader = init?.headers?.Range || init?.headers?.range;
        if (rangeHeader) {
          if (mode === 'no-206') {
            return new Response(zipBytes, { status: 200 });
          }
          const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
          const s = Number(m[1]), e = Number(m[2]);
          const corrupted = Buffer.from(zipBytes.subarray(s, e + 1));
          corrupted[0] ^= 0xff;
          return new Response(corrupted, {
            status: 206,
            headers: { 'Content-Range': `bytes ${s}-${e}/${zipBytes.length}` },
          });
        }
        fullCalls++;
        return new Response(zipBytes, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    let applied = null;
    const updater = new Updater({
      current: '2.2.3',
      platform: 'win32',
      arch: 'x64',
      format: 'zip',
      key: keys.publicKey,
      fetch: mockFetch,
      directory: updateDir,
      installTarget: installedDir,
      skipFile: path.join(dir, 'skip.json'),
      install: async (cand) => {
        applied = cand;
        return { state: 'restarting' };
      },
    });

    const avail = await updater.check({ manual: true, channel: 'stable' });
    const done = await updater.install({ candidateId: avail.candidateId });
    assert.equal(done.state, 'restarting');
    assert.ok(applied.archive, `${mode} should fall back to full archive`);
    assert.equal(applied.stagedDir, undefined);
    assert.ok(fullCalls >= 1);
  }
});
