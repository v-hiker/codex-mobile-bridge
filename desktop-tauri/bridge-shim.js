(() => {
  'use strict';
  if (window.bridgeDesktop) return;

  const listeners = new Set();
  Object.defineProperty(window, '__bridgeEmitEvent', {
    value(event) {
      for (const callback of [...listeners]) {
        try {
          callback(event);
        } catch (err) {
          if (typeof console !== 'undefined') console.error?.(err);
        }
      }
    },
    configurable: false,
    enumerable: false,
    writable: false,
  });

  function invokeChannel(channel, payload, directory) {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== 'function') {
      return Promise.reject(new Error('Tauri IPC bridge is unavailable'));
    }
    return internals.invoke('bridge_invoke', {
      channel,
      payload: payload === undefined ? null : payload,
      directory: directory === undefined ? null : directory,
    }).catch(err => {
      const msg = typeof err === 'string'
        ? err
        : (err && typeof err.message === 'string' ? err.message : String(err));
      throw new Error(msg);
    });
  }

  const bridgeDesktop = {
    platform: 'win32',
    arch: 'x64',
    onEvents(callback) {
      if (typeof callback !== 'function') return () => {};
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    checkUpdate: value => invokeChannel('bridge:check-update', value),
    skipUpdate: () => invokeChannel('bridge:skip-update'),
    installUpdate: value => invokeChannel('bridge:install-update', value),
    updateVersions: value => invokeChannel('bridge:update-versions', value),
    downloadUpdate: value => invokeChannel('bridge:download-update', value),
    updateCache: value => invokeChannel('bridge:update-cache', value),
    appearance: theme => invokeChannel('bridge:appearance', theme),
    language: () => invokeChannel('bridge:language'),
    setLanguage: value => invokeChannel('bridge:set-language', value),
    authSettings: (value, directory) => invokeChannel('bridge:auth-settings', value, directory),
    startupSettings: (value, directory) => invokeChannel('bridge:startup-settings', value, directory),
    notificationWatches: value => invokeChannel('bridge:notification-watches', value),
    transferSettings: (value, directory) => invokeChannel('bridge:transfer-settings', value, directory),
    devices: (value, dataDir) => invokeChannel('bridge:devices', value, dataDir),
    pairing: value => invokeChannel('bridge:pairing', value),
    cloud: value => invokeChannel('bridge:cloud', value),
    cloudStatus: dataDir => invokeChannel('bridge:cloud-status', dataDir),
    installCloudflared: () => invokeChannel('bridge:install-cloudflared'),
    checkCloudflared: value => invokeChannel('bridge:check-cloudflared', value),
    copyServerDiagnostics: value => invokeChannel('bridge:copy-server-diagnostics', value),
    serverSetup: value => invokeChannel('bridge:server-setup', value),
    tailscaleSetup: value => invokeChannel('bridge:tailscale-setup', value),
    tailscaleAuthorize: value => invokeChannel('bridge:tailscale-authorize', value),
    connectionCredentials: value => invokeChannel('bridge:connection-credentials', value),
    readCredentials: value => invokeChannel('bridge:read-credentials', value),
    notificationSettings: (value, directory) => invokeChannel('bridge:notification-settings', value, directory),
    webhookEndpoint: (value, directory) => invokeChannel('bridge:webhook-endpoint', value, directory),
    networkSettings: value => invokeChannel('bridge:network-settings', value),
    networkAdaptation: value => invokeChannel('bridge:network-adaptation', value),
    snapshot: options => options?.refreshLoginStartup
      ? invokeChannel('bridge:snapshot', { refreshLoginStartup: true })
      : invokeChannel('bridge:snapshot'),
    accounts: (value, directory) => invokeChannel('bridge:accounts', value, directory),
    cliAccess: (value, directory) => invokeChannel('bridge:cli-access', value, directory),
    desktopSessions: (value, directory) => invokeChannel(
      'bridge:desktop-sessions',
      value?.action === 'list' ? { ...value, action: 'clients' } : value,
      directory
    ),
    harness: value => invokeChannel('bridge:harness', value),
    account: value => invokeChannel('bridge:account', value),
    save: (value, directory) => invokeChannel('bridge:save', value, directory),
    changePassword: value => invokeChannel('bridge:change-password', value),
    retryPasswordStart: value => invokeChannel('bridge:retry-password-start', value),
    start: () => invokeChannel('bridge:start'),
    stop: () => invokeChannel('bridge:stop'),
    logs: directory => invokeChannel('bridge:logs', undefined, directory),
    copyLogs: () => invokeChannel('bridge:copy-logs'),
    testNotification: (value, directory) => invokeChannel('bridge:test-notification', value, directory),
    exportDeployment: value => invokeChannel('bridge:export-deployment', value),
    copyDeployment: value => invokeChannel('bridge:copy-deployment', value),
    checkEntry: value => invokeChannel('bridge:check-entry', value),
    choose: kind => invokeChannel('bridge:choose', kind),
    open: target => invokeChannel('bridge:open', target),
    copy: target => invokeChannel('bridge:copy', target),
  };

  Object.defineProperty(window, 'bridgeDesktop', {
    value: Object.freeze(bridgeDesktop),
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();
