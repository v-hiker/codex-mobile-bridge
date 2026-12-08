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
      onEvents: () => () => {},
      snapshot: async () => structuredClone(snapshot),
      language: async () => 'zh-CN',
      setLanguage: async value => value,
      appearance: async () => ({theme: 'system'}),
      desktopSessions: async request => {
        if (['list', 'clients'].includes(request.action)) {
          return {clients: structuredClone(clients), gatewayRunning: true};
        }
        if (request.action === 'accounts') {
          return {
            accounts: [{id: 'dsh-main', name: 'DeepSeek Harness', kind: 'oauth', canReadQuota: true}],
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
      logs: async () => ({text: '[23:40:12] INFO bridge.gateway: listening on 127.0.0.1:8787\n[23:40:14] INFO bridge.codex: persistent connection ready'}),
      copyLogs: async () => { calls.copied.push('[23:40:12] INFO bridge.gateway: listening on 127.0.0.1:8787\n[23:40:14] INFO bridge.codex: persistent connection ready'); return {copied: true}; },
      transferSettings: async () => ({clickDownloadMiB: 60}),
      updateHistory: async () => ({versions: [{tag: 'v2.2.3-preview.3', channel: 'preview', assets: [{name: 'Setup.exe'}]}], platformLabel: 'Windows x64'}),
      updateCache: async () => ({entries: [{name: 'Codex-Mobile-Bridge-2.2.3-preview.3-Windows-x64-Setup.exe', size: 148300000, inUse: true}]}),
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

    // 2. 客户端与接入
    await page.locator('[data-tab="accounts"]').click();
    await expect(page.locator('#clients-page')).toBeVisible();
    await expect(page.locator('.connection-table')).toBeVisible();
    await expect(page.locator('[data-client-account="deepseek"] .quota-link')).toBeVisible();
    const clientMetrics = await page.evaluate(() => {
      const deepseekCell = document.querySelector('[data-client-account="deepseek"]');
      const deepseekSpan = deepseekCell?.querySelector('span');
      const deepseekLink = deepseekCell?.querySelector('.quota-link');
      const spanRect = deepseekSpan?.getBoundingClientRect();
      const linkRect = deepseekLink?.getBoundingClientRect();
      const firstCell = document.querySelector('.connection-table td');
      const agyDesc = document.querySelector('tr[data-client-id="antigravity"] .connection-name small');
      return {
        quotaBelowName: !!(spanRect && linkRect && linkRect.top >= spanRect.bottom - 1),
        verticalAlign: firstCell ? getComputedStyle(firstCell).verticalAlign : '',
        agyDescHeight: agyDesc ? agyDesc.getBoundingClientRect().height : 0,
        nonEmptyInlineStyles: [...document.querySelectorAll('.connection-table style, .connection-table [style]')]
          .filter(el => el.tagName === 'STYLE' || (el.getAttribute('style') || '').trim() !== '')
          .map(el => el.tagName + '.' + el.className + ':' + el.getAttribute('style')),
      };
    });
    expect(clientMetrics.quotaBelowName).toBe(true);
    expect(clientMetrics.verticalAlign).toBe('top');
    expect(clientMetrics.agyDescHeight).toBeLessThanOrEqual(40);
    expect(clientMetrics.nonEmptyInlineStyles).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `clients-${suffix}-${theme}.png`)});

    // 2.1 客户端详情页（DeepSeek Harness 单行操作栏 & 统一折叠卡片样式）
    await page.locator('tr[data-client-id="deepseek"] .connection-secondary').click();
    await expect(page.locator('article[data-client-config="deepseek"]')).toBeVisible();
    const dshDetailMetrics = await page.evaluate(() => {
      const actions = [...document.querySelectorAll('[data-client-config="deepseek"] .client-auto-setup > .actions button')];
      const tops = actions.map(btn => Math.round(btn.getBoundingClientRect().top));
      const guide = document.querySelector('[data-client-config="deepseek"] details.guide-more');
      return {
        buttonCount: actions.length,
        hasSecondActionsRow: !!document.querySelector('[data-client-config="deepseek"] .deepseek-recovery-actions'),
        singleRowWide: tops.length >= 2 && (Math.max(...tops) - Math.min(...tops)) <= 2,
        guideBorderTop: guide ? getComputedStyle(guide).borderTopWidth : '',
      };
    });
    expect(dshDetailMetrics.buttonCount).toBe(3);
    expect(dshDetailMetrics.hasSecondActionsRow).toBe(false);
    if (suffix === 'wide') expect(dshDetailMetrics.singleRowWide).toBe(true);
    expect(dshDetailMetrics.guideBorderTop).toBe('0px');
    await page.screenshot({path: path.join(screenshotDir, `client-deepseek-${suffix}-${theme}.png`)});
    await page.locator('.client-config-back').click();

    // 3. 登录与设备
    await page.locator('[data-tab="devices"]').click();
    await expect(page.locator('#device-list')).toBeVisible();
    await expect(page.locator('#device-list .device-row')).toHaveCount(2);
    await expect(page.locator('[data-panel="devices"] .module-setting > summary .ui-badge')).toHaveCount(2);
    await expect(page.locator('#save-bar')).toBeHidden();
    await page.locator('#username').fill('admin-edited');
    await expect(page.locator('#save-bar')).toBeVisible();
    await page.locator('#discard-changes').click();
    await expect(page.locator('#username')).toHaveValue('admin');
    await expect(page.locator('#save-bar')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `devices-${suffix}-${theme}.png`)});

    // 4. 消息通知（字重层级、底部零留白与顶部吸顶校验）
    await page.locator('[data-tab="notifications"]').click();
    await expect(page.locator('[data-panel="notifications"]')).toBeVisible();
    expect(await page.locator('.notification-guide > details').first().evaluate(node => node.open)).toBe(false);
    await expect(page.locator('[data-notification-status="bark-enabled"]')).toHaveAttribute('data-active', 'true');
    await expect(page.locator('[data-notification-status="pushplus-enabled"]')).toHaveAttribute('data-active', 'false');
    const notifMetrics = await page.evaluate(() => {
      const group = document.querySelector('[data-panel="notifications"] .module-group');
      const heading = group?.querySelector('h2');
      const summaries = [...(group?.querySelectorAll(':scope > .module-setting > summary') || [])];
      const itemSummary = summaries[0];
      const lastSummary = summaries.at(-1);
      const groupRect = group?.getBoundingClientRect();
      const headingRect = heading?.getBoundingClientRect();
      const firstSummaryRect = itemSummary?.getBoundingClientRect();
      const lastSummaryRect = lastSummary?.getBoundingClientRect();
      window.scrollTo(0, 320);
      const topBarRect = document.querySelector('body > main > .top-bar')?.getBoundingClientRect();
      const heroRect = document.getElementById('hero-card')?.getBoundingClientRect();
      window.scrollTo(0, 0);
      return {
        groupPadBottom: group ? getComputedStyle(group).paddingBottom : '',
        headingMarginBottom: heading ? getComputedStyle(heading).marginBottom : '',
        headingWeight: heading ? getComputedStyle(heading).fontWeight : '',
        itemWeight: itemSummary ? getComputedStyle(itemSummary).fontWeight : '',
        firstRowGap: headingRect && firstSummaryRect ? Math.abs(firstSummaryRect.top - headingRect.bottom) : 99,
        lastRowGap: groupRect && lastSummaryRect ? Math.abs(groupRect.bottom - lastSummaryRect.bottom) : 99,
        topBarTop: topBarRect ? topBarRect.top : -1,
        heroTop: heroRect ? heroRect.top : -1,
      };
    });
    expect(notifMetrics.groupPadBottom).toBe('0px');
    expect(notifMetrics.headingMarginBottom).toBe('0px');
    expect(notifMetrics.headingWeight).toBe('600');
    expect(notifMetrics.itemWeight).toBe('400');
    expect(notifMetrics.firstRowGap).toBeLessThanOrEqual(1);
    expect(notifMetrics.lastRowGap).toBeLessThanOrEqual(1);
    expect(Math.abs(notifMetrics.topBarTop)).toBeLessThanOrEqual(1.5);
    if (suffix === 'wide') {
      expect(notifMetrics.heroTop).toBeGreaterThan(40);
      expect(notifMetrics.heroTop).toBeLessThan(120);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `notifications-${suffix}-${theme}.png`)});

    // 5. 应用与维护 (常规 + 更新 + 日志)
    await page.locator('[data-tab="advanced"]').click();
    await expect(page.locator('.maintenance-tabs.ui-segment')).toBeVisible();
    await expect(page.locator('[data-maintenance-tab="general"]')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({path: path.join(screenshotDir, `maintenance-general-${suffix}-${theme}.png`)});

    await page.locator('[data-maintenance-tab="updates"]').click();
    await expect(page.locator('[data-panel="updates"]')).toBeVisible();
    await expect(page.locator('[data-maintenance-tab="updates"]')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

    await page.locator('[data-maintenance-tab="logs"]').click();
    await expect(page.locator('[data-panel="logs"]')).toBeVisible();
    await expect(page.locator('#log-output')).toContainText('persistent connection ready');
    await page.locator('#copy-logs').click();
    await expect.poll(() => page.evaluate(() => window.pagesFixture.calls.copied.at(-1)))
      .toContain('persistent connection ready');
    await page.screenshot({path: path.join(screenshotDir, `maintenance-logs-${suffix}-${theme}.png`)});
    await page.locator('#toast-close').click();
  }

  await checkClean();
});
