'use strict';

const {test, expect} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {qrImage} = require('../../desktop/features/connections/qr.cjs');

const root = path.resolve(__dirname, '../..');
const local = 'http://127.0.0.1:8787/';
const lan = 'http://192.168.0.16:8787/';
const tailscaleUrl = 'https://chorus.tail1dbae6.ts.net';
const cloudflareUrl = 'https://bridge.example.test';
const now = Math.floor(Date.now() / 1000);

async function openDesktopPages(page, browserName) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    if (browserName === 'webkit' && message.text().startsWith('Refused to apply a stylesheet')) return;
    errors.push(message.text());
  });
  await page.emulateMedia({colorScheme: 'light', reducedMotion: 'reduce'});
  const qr = await qrImage(tailscaleUrl + '/');
  await page.addInitScript(({local, lan, tailscaleUrl, cloudflareUrl, now, qr}) => {
    window.pagesCspViolations = [];
    document.addEventListener('securitypolicyviolation', event => window.pagesCspViolations.push(event.sample));
    const snapshot = {
      runtime: {running: true, portOccupied: false, supportsNotifications: true, instanceId: 'running'},
      preferences: {
        port: 8787,
        localAccess: true,
        lan: true,
        autoStart: true,
        tunnel: false,
        connections: [
          {id: 'conn-ts', name: '台式机', accessMode: 'tailscale', enabled: true, publicUrl: tailscaleUrl},
          {id: 'conn-cf', name: '台式机', accessMode: 'cloudflare', enabled: false, publicUrl: cloudflareUrl},
        ],
      },
      auth: {mode: 'password', username: 'admin', sessionHours: 12},
      notifications: {
        enabled: true,
        server: 'https://ntfy.sh',
        topic: 'codex-demo-topic',
        barkEnabled: true,
        barkServer: 'https://api.day.app',
        pushplusEnabled: false,
        webhookEnabled: false,
        mobileEnabled: false,
        securityEnabled: true,
        addressEnabled: true,
        includeTitle: false,
        includeAnswer: false,
      },
      notificationStatus: {},
      origins: [],
      urls: [local, lan, tailscaleUrl + '/'],
      notificationUrls: [tailscaleUrl + '/'],
      dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\codex-mobile-bridge\\profile-1',
      loginStartup: {supported: true, enabled: false, requiresApproval: false},
      update: {version: '2.2.3-preview.3', channel: 'preview', state: 'idle'},
    };
    const calls = {copied: []};
    const clients = [
      {
        id: 'codex',
        name: 'Codex',
        installed: true,
        enabled: true,
        connected: false,
        setupStatus: 'needs-initialization',
        canInitializeDesktop: true,
        reason: 'Codex 尚未建立原生连接，可初始化连接。这是一段较长的状态说明用于验证多行截断与布局对齐效果。',
        entries: [{
          id: 'desktop',
          name: 'Codex',
          kind: 'desktop',
          installed: true,
          enabled: true,
          connected: false,
          setupStatus: 'needs-initialization',
          canInitializeDesktop: true,
          reason: 'Codex 尚未建立原生连接，可初始化连接。这是一段较长的状态说明用于验证多行截断与布局对齐效果。',
        }],
      },
      {id: 'claude', name: 'Claude Code', installed: true, enabled: false, connected: false},
      {
        id: 'deepseek',
        name: 'DSH',
        description: 'DeepSeek Harness',
        installed: true,
        configured: true,
        enabled: true,
        connected: true,
      },
      {
        id: 'antigravity',
        name: 'Antigravity',
        description: '管理 Antigravity App、CLI 和 IDE 的聊天、模型与审批，保留原客户端的账号和历史。',
        installed: true,
        enabled: false,
        connected: false,
        setupStatus: 'history-only',
        reason: '已发现 Antigravity，启用后可查看本机历史',
      },
    ];
    // Mock DeepSeek as background-running + running so detail view tests single-row toolbar actions.
    clients[2].running = true;
    clients[2].backgroundRunning = true;
    clients[2].setupStatus = 'failed';
    window.pagesFixture = {snapshot, calls};
    window.bridgeDesktop = {
      platform: 'win32',
      arch: 'x64',
      onEvents: () => () => {},
      snapshot: async () => structuredClone(snapshot),
      language: async () => 'zh-CN',
      setLanguage: async value => value,
      appearance: async () => ({theme: 'system'}),
      desktopSessions: async request => {
        if (['list', 'clients'].includes(request.action)) {
          return {clients: structuredClone(clients), gatewayRunning: true, inventoryAvailable: true};
        }
        if (request.action === 'accounts') {
          return {
            accounts: [{id: 'dsh-main', name: 'DeepSeek Harness', kind: 'oauth', canReadQuota: true, usage: {balance: {wallets: [{currency: 'USD', remaining: '8.25000000'}]}}}],
            activeIds: ['dsh-main'],
            current: {name: 'DeepSeek Harness'},
            capabilities: {quota: true},
          };
        }
        return {backends: {claude: {}, deepseek: {connected: true}}, claudeWorkspace: 'C:\\Users\\demo\\.bridge\\claude'};
      },
      accounts: async request => {
        if (request.action === 'quotaContinuation') return {enabled: false, tasks: []};
        return {
          accounts: [{id: 'codex-main', kind: 'chatgpt', name: 'dev@example.com', email: 'dev@example.com', planType: 'plus'}],
          activeId: 'codex-main',
          current: {status: 'ready', kind: 'chatgpt', name: 'dev@example.com'},
          loginAccount: {id: 'codex-main', kind: 'chatgpt', name: 'dev@example.com'},
          canManageDesktop: true,
        };
      },
      account: async () => ({visible: false}),
      devices: async () => ({
        sessions: [
          {id: 'dev-phone', name: 'Xiaomi 17', ip: '192.168.0.42', created: now - 3600, lastSeen: now - 15, clientInfo: {kind: 'app', platform: 'Android'}},
          {id: 'dev-browser', name: 'Chrome · Windows', ip: '127.0.0.1', created: now - 7200, lastSeen: now - 120, clientInfo: {kind: 'browser', browser: 'Chrome', platform: 'Windows'}},
        ],
        autoBlocks: [],
        policy: {allowlistEnabled: false, allowlist: [], blocklist: [], trustedProxies: []},
      }),
      cloudStatus: async () => ({profiles: []}),
      cloud: async () => ({profiles: []}),
      harness: async () => ({installed: false, running: false, state: 'stopped', config: {executable: '', home: ''}, logs: []}),
      notificationWatches: async () => ({watches: [{id: 'watch-1', host: 'local', title: 'Codex Windows 修复排查', finish: true}]}),
      notificationSettings: async body => body || snapshot.notifications,
      startupSettings: async changes => ({...snapshot, preferences: {...snapshot.preferences, ...changes}}),
      logs: async () => ({text: '[23:40:12] INFO bridge.gateway: listening on 127.0.0.1:8787\n[23:40:14] INFO bridge.codex: persistent connection ready'}),
      transferSettings: async () => ({clickDownloadMiB: 60}),
      updateVersions: async () => ({current: '2.2.4-preview.1', platform: 'win32', arch: 'x64', releases: [{version: '2.2.4-preview.1', channel: 'preview', assets: [{id: 'win-setup', name: 'Setup.exe', format: 'exe', size: 148300000}]}]}),
      updateCache: async () => ({entries: [{id: 'Setup.exe', version: '2.2.4-preview.1', format: 'exe', size: 148300000, inUse: true}], totalBytes: 148300000}),
      networkSettings: async () => ({applied: true}),
      pairing: async () => ({id: 'qr-1', state: 'active', image: qr, expires: now + 300}),
      open: async () => {},
      copy: async value => { calls.copied.push(value); },
    };
  }, {local, lan, tailscaleUrl, cloudflareUrl, now, qr});

  const contentType = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png'};
  await page.route(/\/(?:desktop|web)\//, route => {
    const filename = path.resolve(root, '.' + new URL(route.request().url()).pathname);
    if (!filename.startsWith(root + path.sep) || !fs.existsSync(filename)) return route.abort();
    return route.fulfill({path: filename, contentType: contentType[path.extname(filename)]});
  });

  await page.goto('/desktop/index.html');
  await expect(page.locator('#hero-port-chip')).toContainText('8787');
  return async () => {
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => window.pagesCspViolations)).toEqual([]);
  };
}

test('redesigned 5 settings tabs render cleanly in light & dark modes without overflow or interaction regressions', async ({page, browserName}, info) => {
  const checkClean = await openDesktopPages(page, browserName);
  const screenshotDir = path.join(root, '.tmp/browser-results/desktop-pages');
  fs.mkdirSync(screenshotDir, {recursive: true});
  const suffix = info.project.name.endsWith('-narrow') ? 'narrow' : 'wide';

  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({colorScheme: theme});

    // 0. 概览卡片底部内边距零留白检查
    await page.locator('[data-tab="overview"]').click();
    const overviewCardPadBottom = await page.locator('#addresses')
      .evaluate(node => getComputedStyle(node).paddingBottom);
    expect(overviewCardPadBottom).toBe('0px');

    // 1. 网络访问（含本地数据传输下拉框 + 二维码展示）
    await page.locator('[data-tab="network"]').click();
    await expect(page.locator('[data-panel="network"]')).toBeVisible();
    await expect(page.locator('.connection-mode-badge')).toHaveCount(2);
    await expect(page.locator('.connection-mode-badge').nth(0)).toHaveText('Tailscale');
    await expect(page.locator('.connection-mode-badge').nth(1)).toHaveText('Cloudflare');
    const netHeadBg = await page.locator('.network-section[aria-labelledby="local-connections-title"] .section-head')
      .evaluate(node => getComputedStyle(node).backgroundColor);
    expect(netHeadBg).toBe('rgba(0, 0, 0, 0)');
    const localLabelMarginTop = await page.locator('label[for="local-access"]')
      .evaluate(node => getComputedStyle(node).marginTop);
    expect(localLabelMarginTop).toBe('0px');
    await page.locator('#local-data-transfer > summary').click();
    await expect(page.locator('#local-transfer-select')).toBeAttached();
    await expect(page.locator('.local-transfer-toggle')).toBeVisible();
    await page.locator('.local-transfer-toggle').click();
    await expect(page.locator('.local-transfer-stage img')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `network-${suffix}-${theme}.png`)});
    await page.locator('.local-transfer-toggle').click();
    await expect(page.locator('.local-transfer-stage')).toBeHidden();
    await page.locator('#local-data-transfer > summary').click();

    // 2. 客户端与接入（PR #333 client-overview 列表与详情）
    await page.locator('[data-tab="accounts"]').click();
    await expect(page.locator('#clients-page')).toBeVisible();
    await expect(page.locator('#client-overview')).toBeVisible();
    const deepseekRow = page.locator('#client-overview [data-client-id="deepseek"]');
    await expect(deepseekRow).toBeVisible();
    await expect(deepseekRow.locator('.client-inline-actions button')).toHaveText('恢复并重新接入');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `clients-${suffix}-${theme}.png`)});

    // 2.1 客户端详情页（DeepSeek Harness 详情操作与折叠卡片样式）
    await deepseekRow.locator('[data-manage-client]').first().click();
    await expect(page.locator('article[data-client-config="deepseek"]')).toBeVisible();
    const dshDetailMetrics = await page.evaluate(() => {
      const actions = [...document.querySelectorAll('[data-client-config="deepseek"] .client-auto-setup > .actions button')];
      const guide = document.querySelector('[data-client-config="deepseek"] details.guide-more');
      return {
        buttonCount: actions.length,
        hasRecoveryRow: !!document.querySelector('[data-client-config="deepseek"] .deepseek-recovery-actions'),
        guideBorderTop: guide ? getComputedStyle(guide).borderTopWidth : '',
      };
    });
    expect(dshDetailMetrics.buttonCount).toBeGreaterThanOrEqual(1);
    expect(dshDetailMetrics.hasRecoveryRow).toBe(true);
    if (dshDetailMetrics.guideBorderTop) expect(dshDetailMetrics.guideBorderTop).toBe('0px');
    await page.screenshot({path: path.join(screenshotDir, `client-deepseek-${suffix}-${theme}.png`)});
    await page.locator('.client-config-back').click();
    await expect(page.locator('#client-overview')).toBeVisible();

    // 3. 登录与设备
    await page.locator('[data-tab="devices"]').click();
    await expect(page.locator('#devices-page')).toBeVisible();
    await expect(page.locator('.home-devices .entity-row.device')).toHaveCount(2);
    await expect(page.locator('.home-devices .device .kind.ui-badge')).toHaveCount(2);
    await page.locator('.home-devices .entity-row.device').first().click();
    await expect(page.locator('#page-back')).toBeVisible();
    await page.locator('#page-back').click();
    await expect(page.locator('.home-devices .entity-row.device')).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `devices-${suffix}-${theme}.png`)});

    // 4. 消息通知（PR #333 #notice-home + 顶部吸顶校验）
    await page.locator('[data-tab="notifications"]').click();
    await expect(page.locator('[data-panel="notifications"]')).toBeVisible();
    await expect(page.locator('#notice-channels')).toBeVisible();
    await expect(page.locator('#notice-options')).toBeVisible();
    const notifMetrics = await page.evaluate(() => {
      window.scrollTo(0, 320);
      const topBarRect = document.querySelector('body > main > .top-bar')?.getBoundingClientRect();
      const heroRect = document.getElementById('hero-card')?.getBoundingClientRect();
      window.scrollTo(0, 0);
      return {
        topBarTop: topBarRect ? topBarRect.top : -1,
        heroTop: heroRect ? heroRect.top : -1,
      };
    });
    expect(Math.abs(notifMetrics.topBarTop)).toBeLessThanOrEqual(1.5);
    if (suffix === 'wide') {
      expect(notifMetrics.heroTop).toBeGreaterThan(40);
      expect(notifMetrics.heroTop).toBeLessThan(120);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `notifications-${suffix}-${theme}.png`)});

    // 5. 应用与维护 (常规 + 更新 + 日志)
    await page.locator('[data-tab="advanced"]').click();
    await expect(page.locator('#maintenance-tabs .ui-segment')).toBeVisible();
    await expect(page.locator('#maintenance-tabs [data-jump="advanced"]')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `maintenance-general-${suffix}-${theme}.png`)});

    await page.locator('#maintenance-tabs [data-jump="updates"]').click();
    await expect(page.locator('[data-panel="updates"]')).toBeVisible();
    await expect(page.locator('#maintenance-tabs [data-jump="updates"]')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

    await page.locator('#maintenance-tabs [data-jump="logs"]').click();
    await expect(page.locator('[data-panel="logs"]')).toBeVisible();
    await expect(page.locator('#log-output')).toContainText('persistent connection ready');
    await expect(page.locator('#copy-logs')).toHaveCount(0);
    await page.screenshot({path: path.join(screenshotDir, `maintenance-logs-${suffix}-${theme}.png`)});
  }

  await checkClean();
});
