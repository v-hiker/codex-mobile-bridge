'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('both Android manifests request multicast permission for mDNS discovery', () => {
  for (const manifest of ['mobile/android/AndroidManifest.xml', 'mobile/android-push/AndroidManifest.xml']) {
    const source = read(manifest);
    assert.ok(
      source.includes('android.permission.CHANGE_WIFI_MULTICAST_STATE'),
      `${manifest} missing CHANGE_WIFI_MULTICAST_STATE`,
    );
  }
});

test('iOS Info.plist declares Bonjour _codexbridge._tcp and Xcode compiles LanDiscovery.swift only in main target', () => {
  const plist = read('mobile/ios/BridgePreview/Info.plist');
  assert.match(plist, /<key>NSBonjourServices<\/key>\s*<array>\s*<string>_codexbridge\._tcp<\/string>\s*<\/array>/);

  const pbx = read('mobile/ios/BridgePreview.xcodeproj/project.pbxproj');
  const objects = new Map([...pbx.matchAll(/([A-F0-9]{24})(?: \/\*[^*]*\*\/)? = \{([\s\S]*?)\};/g)]
    .map(([, id, body]) => [id, body.replace(/\/\*[\s\S]*?\*\//g, '')]));
  const field = (body, name) => body.match(new RegExp(`\\b${name} = ([^;]+);`))?.[1].trim().replace(/^"|"$/g, '');
  const ids = value => value.match(/[A-F0-9]{24}/g) || [];

  const mainTarget = [...objects.values()].find(b => field(b, 'isa') === 'PBXNativeTarget' && field(b, 'name') === 'BridgePreview');
  assert.ok(mainTarget);
  const mainSources = ids(field(mainTarget, 'buildPhases'))
    .map(id => objects.get(id))
    .find(b => field(b, 'isa') === 'PBXSourcesBuildPhase');
  const compiledPaths = ids(field(mainSources, 'files'))
    .map(id => field(objects.get(field(objects.get(id), 'fileRef')), 'path'));
  assert.equal(compiledPaths.filter(p => p === 'LanDiscovery.swift').length, 1);

  for (const extName of ['BridgeActivity', 'BridgeNotifications']) {
    const extTarget = [...objects.values()].find(b => field(b, 'isa') === 'PBXNativeTarget' && field(b, 'name') === extName);
    const extSources = ids(field(extTarget, 'buildPhases'))
      .map(id => objects.get(id))
      .find(b => field(b, 'isa') === 'PBXSourcesBuildPhase');
    const extPaths = ids(field(extSources, 'files'))
      .map(id => field(objects.get(field(objects.get(id), 'fileRef')), 'path'));
    assert.ok(!extPaths.includes('LanDiscovery.swift'), `${extName} must not compile LanDiscovery.swift`);
  }
});

test('Python, Android, and iOS share identical LAN discovery and self-adoption wire constants', () => {
  const pyLan = read('bridge/features/network/lan_discovery.py');
  const pyDisc = read('bridge/features/network/discovery.py');
  const pyHttp = read('bridge/api/httpd.py');
  const javaLan = read('mobile/android/src/io/github/try2love/codexbridge/LanDiscovery.java');
  const javaCh = read('mobile/android/src/io/github/try2love/codexbridge/GatewayChannels.java');
  const swiftLan = read('mobile/ios/BridgePreview/LanDiscovery.swift');
  const swiftDisc = read('mobile/ios/BridgePreview/ConnectionDiscovery.swift');

  for (const token of ['_codexbridge._tcp.', 'codex-bridge-discover', 'codex-bridge-here']) {
    assert.ok(pyLan.includes(token), `Python missing ${token}`);
    assert.ok(javaLan.includes(token), `Android missing ${token}`);
    assert.ok(swiftLan.includes(token), `iOS missing ${token}`);
  }
  for (const token of ['lan-challenge-v1', 'lan-adopt-v1']) {
    assert.ok(pyDisc.includes(token), `Python missing ${token}`);
    assert.ok(javaCh.includes(token), `Android missing ${token}`);
    assert.ok(swiftDisc.includes(token), `iOS missing ${token}`);
  }
  for (const route of ['/api/connection/lan-challenge', '/api/connection/lan-adopt']) {
    assert.ok(pyHttp.includes(route), `httpd.py missing ${route}`);
    assert.ok(javaCh.includes(route), `Android missing ${route}`);
    assert.ok(swiftDisc.includes(route), `iOS missing ${route}`);
  }
});
