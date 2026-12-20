'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function luminance(hex) {
  const rgb = hex.match(/[0-9a-f]{2}/gi).map((v) => parseInt(v, 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
}

function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function parseCssVars(cssBlock) {
  const vars = {};
  for (const match of cssBlock.matchAll(/--([a-z0-9-]+)\s*:\s*([^;}]+)/gi)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

test('design tokens and ChatAppearance enforce WCAG AA contrast in light and dark modes', () => {
  const styleCss = fs.readFileSync(path.join(ROOT, 'web/shell/style.css'), 'utf8');
  const lightMatch = styleCss.match(/:root\s*\{color-scheme:light;([^}]+)\}/);
  const darkMatch = styleCss.match(/:root\[data-theme=dark\]\s*\{([^}]+)\}/);
  assert.ok(lightMatch, 'light :root block present');
  assert.ok(darkMatch, 'dark :root block present');

  const light = parseCssVars(lightMatch[1]);
  const dark = parseCssVars(darkMatch[1]);

  // Surface vs primary/muted text
  assert.ok(contrastRatio(light.text, light.surface) >= 7.0);
  assert.ok(contrastRatio(light.muted, light.surface) >= 4.5);
  assert.ok(contrastRatio(dark.text, dark.surface) >= 7.0);
  assert.ok(contrastRatio(dark.muted, dark.surface) >= 4.5);

  // Calibrated hardware signals on their surfaces
  assert.ok(contrastRatio(light['signal-live'], light.surface) >= 4.5);
  assert.ok(contrastRatio(light['signal-action'], '#fffbeb') >= 4.5);
  assert.ok(contrastRatio(light['signal-info'], light.surface) >= 4.5);
  assert.ok(contrastRatio(light['signal-danger'], '#fef2f2') >= 4.5);

  assert.ok(contrastRatio(dark['signal-live'], dark.surface) >= 4.5);
  assert.ok(contrastRatio(dark['signal-action'], '#292010') >= 4.5);
  assert.ok(contrastRatio(dark['signal-info'], dark.surface) >= 4.5);
  assert.ok(contrastRatio(dark['signal-danger'], '#2a1417') >= 4.5);

  const ChatAppearance = require(path.join(ROOT, 'web/features/settings/presentation.js'));
  assert.equal(ChatAppearance.defaults.accent, '#14161a');
  const lightInk = ChatAppearance.colors('#14161a', false);
  const darkInk = ChatAppearance.colors('#14161a', true);
  assert.ok(contrastRatio(lightInk.actionInk, lightInk.actionBg) >= 12);
  assert.ok(contrastRatio(darkInk.actionInk, darkInk.actionBg) >= 12);
  assert.ok(contrastRatio(lightInk.text, '#ffffff') >= 4.5);
  assert.ok(contrastRatio(darkInk.text, '#0e1014') >= 4.5);
});

test('compact CSS obeys 11px readability floor and eliminates one-sided 3px selection bars', () => {
  const redesignCss = fs.readFileSync(path.join(ROOT, 'web/layouts/compact/mobile-redesign.css'), 'utf8');
  const fontSizes = [...redesignCss.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].map((m) => Number(m[1]));
  assert.ok(fontSizes.length > 0);
  for (const size of fontSizes) {
    assert.ok(size >= 11, `font size ${size}px must be >= 11px`);
  }

  for (const rel of ['web/shared/presentation.css', 'web/shell/content.css']) {
    const css = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/inset\s+3px\s+0\s+0\s+var\(--accent\)/i.test(css), false, `${rel} must not contain one-sided 3px accent bar`);
  }
});

test('BridgeMobileExperience classifies destructive commands cleanly and skips normal commands', () => {
  const exp = require(path.join(ROOT, 'web/layouts/mobile-experience.js'));
  assert.equal(exp.classifyApprovalRisk({ method: 'exec', params: { command: 'rm -rf /tmp/build' } }), 'high');
  assert.equal(exp.classifyApprovalRisk({ tool: 'Bash', input: { command: 'git reset --hard HEAD~2' } }), 'high');
  assert.equal(exp.classifyApprovalRisk({ params: { command: 'git push origin main --force' } }), 'high');
  assert.equal(exp.classifyApprovalRisk({ params: { cmd: 'DROP TABLE sessions;' } }), 'high');
  assert.equal(exp.classifyApprovalRisk({ params: { command: 'Remove-Item -Path dist -Recurse -Force' } }), 'high');
  assert.equal(exp.classifyApprovalRisk({ params: { command: 'npm run test:desktop' } }), 'normal');
  assert.equal(exp.classifyApprovalRisk(null), 'normal');
});

test('BridgeMobileExperience keyboard controller tracks visualViewport budget and toggles data-keyboard-open', () => {
  const exp = require(path.join(ROOT, 'web/layouts/mobile-experience.js'));
  const attrs = {};
  const vars = {};
  const listeners = new Map();
  const docListeners = new Map();
  const vv = {
    height: 844,
    offsetTop: 0,
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name) { listeners.delete(name); },
  };
  const win = {
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: vv,
    addEventListener(name, fn) { listeners.set('win:' + name, fn); },
    removeEventListener(name) { listeners.delete('win:' + name); },
  };
  const doc = {
    activeElement: { matches: () => true, closest: () => null },
    documentElement: {
      clientHeight: 844,
      dataset: attrs,
      style: { setProperty(k, v) { vars[k] = v; } },
    },
    addEventListener(name, fn) { docListeners.set(name, fn); },
  };

  const ctrl = exp.createKeyboardController(win, doc);
  assert.equal(vars['--vvh'], '844px');
  assert.equal(vars['--kb-inset'], '0px');
  assert.equal(attrs.keyboardOpen, undefined);

  vv.height = 512;
  ctrl.update();
  assert.equal(vars['--vvh'], '512px');
  assert.equal(vars['--kb-inset'], '332px');
  assert.equal(attrs.keyboardOpen, 'true');

  vv.height = 844;
  ctrl.update();
  assert.equal(attrs.keyboardOpen, undefined);
  ctrl.dispose();
});

test('MobileDispatch aggregates and sorts cross-agent dispatch items without duplicates', () => {
  const MobileDispatch = require(path.join(ROOT, 'web/features/clients/mobile-dispatch.js'));
  const desktopViews = new Map([
    ['claude', {
      rows: [
        { id: 'c1', title: 'fix race', projectName: 'api', updatedAt: 100 },
        { id: 'c2', title: 'write docs', projectName: 'api', updatedAt: 200 },
      ],
    }],
  ]);
  const items = MobileDispatch.collectDispatchItems({
    codexRows: [
      { id: 'x1', host: 'local', title: 'refactor css', projectName: 'web', recency: 150 },
      { id: 'x2', host: 'wsl:Ubuntu', title: 'sync wsl', projectName: 'core', recency: 300 },
    ],
    codexActivity: {
      rows: {
        'local|x1': { running: true, updatedAt: 150 },
        'wsl:Ubuntu|x2': { completed: true, read: false, updatedAt: 300 },
      },
    },
    desktopViews,
    desktopActivity: {
      rows: {
        'claude|c1': { awaiting: true, updatedAt: 100 },
        'claude|c2': { running: true, updatedAt: 200 },
      },
    },
    clients: [
      { id: 'codex', name: 'Codex' },
      { id: 'wsl:Ubuntu', name: 'Ubuntu' },
      { id: 'claude', name: 'Claude Code' },
    ],
  });

  assert.equal(items.length, 4);
  assert.deepEqual(
    items.map((i) => [i.kind, i.entryId, i.id]),
    [
      ['awaiting', 'claude', 'c1'],
      ['running', 'claude', 'c2'],
      ['running', 'codex', 'x1'],
      ['completed', 'wsl:Ubuntu', 'x2'],
    ],
  );
});

test('TerminalPanel.applyCtrlModifier maps ASCII control keys accurately', () => {
  const { TerminalPanel } = require(path.join(ROOT, 'web/features/workspace/terminal-panel.js'));
  assert.equal(TerminalPanel.applyCtrlModifier('c'), '\x03');
  assert.equal(TerminalPanel.applyCtrlModifier('C'), '\x03');
  assert.equal(TerminalPanel.applyCtrlModifier('d'), '\x04');
  assert.equal(TerminalPanel.applyCtrlModifier('l'), '\x0c');
  assert.equal(TerminalPanel.applyCtrlModifier('z'), '\x1a');
  assert.equal(TerminalPanel.applyCtrlModifier('['), '\x1b');
  assert.equal(TerminalPanel.applyCtrlModifier('hello'), null);
  assert.equal(TerminalPanel.applyCtrlModifier('1'), null);
});

test('BridgeHaptics validates main-frame, visibility, allowlist, 40ms cooldown, and native prompt handlers', () => {
  const scriptSrc = fs.readFileSync(path.join(ROOT, 'mobile/shared/web/mobile-ui.js'), 'utf8');
  const prompts = [];
  let now = 1000;
  const fakeWindow = {
    prompt(msg, val) { prompts.push([msg, val]); return 'ok'; },
    matchMedia() { return { matches: false, addEventListener() {} }; },
    addEventListener() {},
  };
  fakeWindow.top = fakeWindow;
  const sandbox = {
    window: fakeWindow,
    document: {
      documentElement: { classList: { contains: () => true, add() {} }, style: { setProperty() {} } },
      visibilityState: 'visible',
      getElementById: () => null,
      readyState: 'complete',
      addEventListener() {},
      dispatchEvent() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    location: { href: 'https://example.local/' },
    URL,
    Event: class Event { constructor(t) { this.type = t; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Set,
    Date: { now: () => now },
  };
  vm.runInNewContext(scriptSrc, sandbox);
  assert.ok(fakeWindow.BridgeHaptics, 'BridgeHaptics mounted');

  assert.equal(fakeWindow.BridgeHaptics.trigger('medium'), true);
  const hapticPrompts = () => prompts.filter(([msg]) => msg.startsWith('codexbridge-haptic:'));
  assert.equal(hapticPrompts().length, 1);
  assert.deepEqual(hapticPrompts()[0], ['codexbridge-haptic:__BRIDGE_CLIPBOARD_TOKEN__', 'medium']);

  // Cooldown < 40ms suppressed
  now += 10;
  assert.equal(fakeWindow.BridgeHaptics.trigger('light'), false);

  // Unknown style normalizes to light
  now += 50;
  assert.equal(fakeWindow.BridgeHaptics.trigger('bogus'), true);
  assert.equal(hapticPrompts()[1][1], 'light');

  // Hidden document blocks haptics
  now += 50;
  sandbox.document.visibilityState = 'hidden';
  assert.equal(fakeWindow.BridgeHaptics.trigger('success'), false);
  sandbox.document.visibilityState = 'visible';

  // Verify native origin + token checks in iOS & Android
  const swift = fs.readFileSync(path.join(ROOT, 'mobile/ios/BridgePreview/App.swift'), 'utf8');
  assert.match(swift, /prompt == "codexbridge-haptic:" \+ clipboardToken[\s\S]*GatewayURL\.same\(source, documentAddress\)/);
  const java = fs.readFileSync(path.join(ROOT, 'mobile/android/src/io/github/try2love/codexbridge/MainActivity.java'), 'utf8');
  assert.match(java, /prompt\.equals\("codexbridge-haptic:"\+clipboardToken\)[\s\S]*GatewayURL\.sameOrigin\(url,pageOrigin\)/);
});

test('turn-presentation CSS defines compact sticky process headers with overflow gating and reduced-transparency fallbacks', () => {
  const css = fs.readFileSync(path.join(ROOT, 'web/features/chat/turn-presentation.css'), 'utf8');
  assert.match(css, /\.chat-process-group-inner\{[^}]*overflow:visible/);
  assert.match(css, /\.chat-process-group\.chat-process-collapsed>\.chat-process-group-inner,\.chat-process-group\.is-animating>\.chat-process-group-inner\{overflow:clip\}/);
  assert.match(css, /\.chat-process-group\.is-closed \.chat-process-group-region,\.chat-process-group\.is-region-animating \.chat-process-group-region\{overflow:clip\}/);
  assert.match(css, /\.chat-process-group:not\(\.is-wide\):not\(\.is-closed\):not\(\.is-single\):not\(\.is-prose\) \.chat-process-group-toggle:not\(\[hidden\]\)\{[^}]*position:sticky;inset-block-start:var\(--chat-sticky-top,0px\)/);
  assert.match(css, /\.chat-process-group:not\(\.is-wide\) \.activity\[open\]>summary\{[^}]*position:sticky/);
  assert.match(css, /\.chat-compact-layout>\.chat-turn-completion\.is-open:not\(\.chat-turn-locator\):not\(:disabled\):not\(\.is-sticky-released\)\{[^}]*position:sticky/);
  assert.match(css, /@media\(prefers-reduced-transparency:reduce\)\{[^}]*\.chat-process-group-toggle\.is-stuck[^}]*\.activity\[open\]>summary\.is-stuck[^}]*backdrop-filter:none/);
  const custCss = fs.readFileSync(path.join(ROOT, 'web/features/settings/chat-customization.css'), 'utf8');
  assert.match(custCss, /overflow:var\(--process-body-overflow,auto\)/);
});
