'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');

const source = readFileSync('web/features/chat/offline-reader/hot-offline.js', 'utf8');
const tick = () => new Promise(setImmediate);

function fixture({failGateway = false, authResult = {authenticated: true, online: true, sessionSync: {version: 1, gatewayId: 'g1', identity: 'i1'}}} = {}) {
  const window = new EventTarget();
  const document = new EventTarget();
  const timers = new Map();
  let serial = 0;
  document.hidden = false;
  document.getElementById = id => (id === 'app' ? {hidden: false} : null);
  const authCalls = [];
  let offlineEnabled = false;
  const owner = {version: 1, gatewayId: 'g1', identity: 'i1'};
  const chatView = {
    syncTarget: {offline: false},
    before: 'b0',
    hasMore: false,
    following: true,
    abort: new AbortController(),
    syncLoop: true,
    capture: () => null,
    atBottom: () => true,
    historyStatus() {},
    restore() {},
    cancelWatch() {},
    syncRead: async () => ({index: [{key: 'r1'}], before: 'b1', hasMore: false}),
    mergeSyncRecent: async () => {},
    syncUpdates() {},
    wakeSync() {},
  };
  const OfflineChatReader = {
    cold: false,
    get enabled() { return offlineEnabled; },
    enableHot() { offlineEnabled = true; },
    disableHot() { offlineEnabled = false; },
    refreshList: async () => ({sessions: []}),
    request: async () => ({index: [{key: 'r1'}], before: 'b1', hasMore: false, meta: {offlineSync: 1}}),
    showStatus() {},
  };
  window.OfflineChatReader = OfflineChatReader;
  window.BridgeChatSyncCache = {owner, requireValidation() {}};
  window.CodexBridgeNativeOffline = {request: async () => ({sessions: []})};
  const state = {failGateway};
  const context = {
    window,
    document,
    navigator: {onLine: true},
    URLSearchParams,
    CustomEvent: class CustomEvent extends Event {
      constructor(type, init = {}) { super(type); this.detail = init.detail; }
    },
    AbortController,
    browserNavigation: {read: () => ({provider: 'codex', host: 'local', id: 'chat-1'})},
    chatTimeline: chatView,
    sessionUrl: (id, action, host) => `/api/sessions/${id}/${action}?host=${host}`,
    api: async (path, _body, _signal, _authCurrent, onlineOnly) => {
      authCalls.push({path, onlineOnly});
      if (state.failGateway) throw Object.assign(Error('gateway unreachable'), {status: 503});
      if (path.startsWith('/api/auth')) return authResult;
      return {index: [{key: 'r1'}]};
    },
    authLost() {},
    clearListSnapshot() {},
    showLogin() {},
    enter: async () => {},
    csrf: 'old',
    desktopSessions: null,
    setTimeout(fn, ms) { timers.set(++serial, {fn, ms}); return serial; },
    clearTimeout: id => { timers.delete(id); },
  };
  runInNewContext(source, context);
  return {window, document, timers, authCalls, chatView, state};
}

test('hot-offline triggers immediate reconnect on bridge-chat-foreground when online resumed in background', async () => {
  const f = fixture();
  f.window.dispatchEvent(new Event('offline'));
  await tick();
  assert.equal(f.window.OfflineChatReader.enabled, true);

  // While backgrounded, network comes back (deferred because document.hidden is true).
  f.document.hidden = true;
  f.window.dispatchEvent(new Event('online'));
  assert.equal(f.authCalls.length, 0);

  f.document.hidden = false;
  f.window.dispatchEvent(Object.assign(new Event('bridge-chat-foreground'), {detail: {foreground: false}}));
  assert.equal(f.timers.size, 0);
  assert.equal(f.authCalls.length, 0);

  f.window.dispatchEvent(Object.assign(new Event('bridge-chat-foreground'), {detail: {foreground: true}}));
  await tick();
  await tick();
  assert.equal(f.authCalls.length >= 1, true);
  assert.equal(f.window.OfflineChatReader.enabled, false);
  assert.equal(f.chatView.syncTarget.offline, false);
});

test('hot-offline also reconnects on bridge-channel-changed after gateway fallback while remaining online', async () => {
  const f = fixture({failGateway: true});
  await f.window.BridgeHotOffline.fallback('/api/sessions/chat-1/sync', undefined, undefined, {status: 503}).catch(() => {});
  await tick();
  const initialCalls = f.authCalls.length;
  assert.equal(f.window.OfflineChatReader.enabled, true);

  f.state.failGateway = false;
  f.window.dispatchEvent(new Event('bridge-channel-changed'));
  await tick();
  await tick();
  assert.equal(f.authCalls.length > initialCalls, true);
  assert.equal(f.window.OfflineChatReader.enabled, false);
});
