'use strict';

// Cross-agent live dispatch strip & semantic row status pills for compact viewports.
const MobileDispatch = (() => {
  const PRIORITIES = { awaiting: 0, running: 1, completed: 2 };
  const STATUS_LABELS = {
    awaiting: '待确认',
    running: '运行中',
    completed: '刚完成',
  };

  function resolveClientMeta(clients, id) {
    if (!Array.isArray(clients)) return { id, name: id };
    const hit = clients.find((c) => c && c.id === id);
    if (hit) return hit;
    const base = String(id || '').split(':')[0];
    return clients.find((c) => c && c.id === base) || { id, name: id };
  }

  function collectDispatchItems({
    codexRows = [],
    codexActivity = null,
    desktopViews = null,
    desktopActivity = null,
    desktopState = null,
    desktopProvider = '',
    clients = [],
  } = {}) {
    const items = [];
    const seen = new Set();

    // 1. Codex & WSL entries
    if (Array.isArray(codexRows) && codexActivity?.rows) {
      const rowMap = new Map(codexRows.map((r) => [(r.host || 'local') + '|' + r.id, r]));
      for (const [key, entry] of Object.entries(codexActivity.rows)) {
        if (!entry || entry.offline) continue;
        const row = rowMap.get(key);
        const kind = entry.awaiting
          ? 'awaiting'
          : entry.running
            ? 'running'
            : entry.completed && !entry.read
              ? 'completed'
              : null;
        if (!kind) continue;
        const host = row?.host || key.split('|')[0] || 'local';
        const id = row?.id || key.slice(key.indexOf('|') + 1);
        const entryId = host && host.startsWith('wsl:') ? host : 'codex';
        const dedupeKey = `codex|${host}|${id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const meta = resolveClientMeta(clients, entryId);
        items.push({
          key: dedupeKey,
          provider: 'codex',
          entryId,
          entryName: meta.name || 'Codex',
          id,
          host,
          title: row?.title || '未命名聊天',
          projectName: row?.projectName || '',
          kind,
          label: STATUS_LABELS[kind],
          recency: Number(row?.recency || entry.updatedAt || 0),
        });
      }
    }

    // 2. Desktop / CLI clients (Claude, DeepSeek, ZCode, Antigravity)
    if (desktopViews && typeof desktopViews.entries === 'function') {
      for (const [provider, view] of desktopViews.entries()) {
        if (!provider || provider === 'codex') continue;
        const rows = Array.isArray(view?.rows) ? view.rows : [];
        const meta = resolveClientMeta(clients, provider);
        for (const row of rows) {
          if (!row || !row.id) continue;
          const actKey = provider + '|' + row.id;
          const act = desktopActivity?.rows?.[actKey];
          const liveRow = desktopProvider === provider && desktopState?.id === row.id ? desktopState : row;
          const hasRequest = Boolean(liveRow?.requests?.length);
          const kind = hasRequest
            ? act?.offline
              ? null
              : 'awaiting'
            : act?.awaiting
              ? 'awaiting'
              : act?.running
                ? 'running'
                : act?.completed && !act?.read
                  ? 'completed'
                  : null;
          if (!kind) continue;
          const dedupeKey = `${provider}|${row.id}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          items.push({
            key: dedupeKey,
            provider,
            entryId: provider,
            entryName: meta.name || provider,
            id: row.id,
            host: row.host || 'local',
            title: row.title || '未命名聊天',
            projectName: row.projectName || '',
            kind,
            label: STATUS_LABELS[kind],
            recency: Number(row.updatedAt || act?.updatedAt || 0),
          });
        }
      }
    }

    items.sort((a, b) => {
      const pDiff = (PRIORITIES[a.kind] ?? 9) - (PRIORITIES[b.kind] ?? 9);
      if (pDiff !== 0) return pDiff;
      return (b.recency || 0) - (a.recency || 0);
    });
    return items;
  }

  function createSvgGlyph(kind) {
    const lucideMap = { awaiting: 'circle-alert', running: 'loader-circle', completed: 'circle-check' };
    if (typeof ComposerIcons !== 'undefined') {
      const icon = ComposerIcons.createLucide(lucideMap[kind] || 'circle-check', { strokeWidth: '1.9', size: 14 });
      if (icon) {
        if (kind === 'running') icon.classList.add('mobile-now-spin');
        return icon;
      }
    }
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (kind === 'running') svg.classList.add('mobile-now-spin');
    const d = kind === 'awaiting' ? 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 6v4m0 4h.01'
      : kind === 'running' ? 'M21 12a9 9 0 1 1-6.219-8.56'
      : 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-3 10 2 2 4-4';
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  }

  function mount() {
    if (typeof document === 'undefined') return null;
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return null;

    let expanded = false;
    const containers = [];
    const buildContainer = (hostEl, anchorEl) => {
      if (!hostEl || !anchorEl) return null;
      const existing = hostEl.querySelector('.mobile-now-strip');
      if (existing) return existing;
      const strip = document.createElement('section');
      strip.className = 'mobile-now-strip';
      strip.hidden = true;
      strip.setAttribute('aria-label', typeof BridgeI18n !== 'undefined' ? BridgeI18n.t('此刻任务调度') : '此刻任务调度');
      anchorEl.before(strip);
      containers.push(strip);
      return strip;
    };

    const codexRegion = sidebar.querySelector('.session-list-region');
    buildContainer(sidebar, codexRegion);

    const dsList = document.querySelector('.ds-list');
    const dsRegion = dsList?.querySelector('.session-list-region');
    if (dsList && dsRegion) buildContainer(dsList, dsRegion);

    const t = (text) => (typeof BridgeI18n !== 'undefined' ? BridgeI18n.t(text) : text);

    const enrichSessionRows = () => {
      const rows = document.querySelectorAll('#sessions .session, .ds-list .session');
      for (const row of rows) {
        const dot = row.querySelector('.session-indicator');
        let badge = row.querySelector('.session-status-pill');
        if (!dot) {
          badge?.remove();
          delete row.dataset.activity;
          continue;
        }
        const kind = dot.classList.contains('awaiting')
          ? 'awaiting'
          : dot.classList.contains('completed')
            ? 'completed'
            : dot.classList.contains('unknown')
              ? 'unknown'
              : 'running';
        row.dataset.activity = kind;
        if (kind === 'unknown' || kind === 'completed') {
          badge?.remove();
          continue;
        }
        const label = t(STATUS_LABELS[kind] || '运行中');
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'session-status-pill';
          badge.setAttribute('aria-hidden', 'true');
          row.querySelector('strong')?.append(badge);
        }
        if (badge.dataset.kind !== kind || badge.textContent !== label) {
          badge.dataset.kind = kind;
          badge.textContent = label;
        }
      }
    };

    const getSnapshot = () => {
      if (typeof BridgeMobileDispatchBridge === 'object' && BridgeMobileDispatchBridge) {
        return BridgeMobileDispatchBridge.read();
      }
      return {
        codexRows: [],
        codexActivity: null,
        desktopViews: typeof desktopSessions !== 'undefined' ? desktopSessions?.providerViews : null,
        desktopActivity: typeof desktopSessions !== 'undefined' ? desktopSessions?.activity : null,
        desktopState: typeof desktopSessions !== 'undefined' ? desktopSessions?.state : null,
        desktopProvider: typeof desktopSessions !== 'undefined' ? desktopSessions?.provider : '',
        clients: typeof clientNavigation !== 'undefined' ? clientNavigation?.clients : [],
      };
    };

    const openItem = async (item) => {
      window.BridgeHaptics?.trigger?.('selection');
      if (typeof clientNavigation !== 'undefined' && clientNavigation) {
        const targetClient = item.entryId || item.provider;
        if (clientNavigation.activeClient?.() !== targetClient) {
          await clientNavigation.choose(targetClient, { loadList: true });
        }
      }
      if (item.provider === 'codex') {
        if (typeof BridgeMobileDispatchBridge?.openCodex === 'function') {
          await BridgeMobileDispatchBridge.openCodex(item.id, item.host || 'local');
        }
      } else if (typeof desktopSessions !== 'undefined' && desktopSessions) {
        await desktopSessions.open(item.id);
      }
    };

    let lastStamp = '';
    const render = () => {
      enrichSessionRows();
      const compact = typeof BridgeLayout !== 'undefined' ? BridgeLayout.isCompactViewport() : window.innerWidth <= 720;
      const dsRegionLate = document.querySelector('.ds-list .session-list-region');
      if (dsRegionLate && !dsRegionLate.parentElement.querySelector('.mobile-now-strip')) {
        buildContainer(dsRegionLate.parentElement, dsRegionLate);
      }
      if (!compact) {
        for (const c of containers) c.hidden = true;
        return;
      }
      const items = collectDispatchItems(getSnapshot());
      const stamp = JSON.stringify([expanded, items.map((i) => [i.key, i.kind, i.title]), typeof BridgeI18n !== 'undefined' ? BridgeI18n.language?.() : 'zh']);
      if (stamp === lastStamp) return;
      lastStamp = stamp;

      if (!items.length) {
        expanded = false;
        for (const c of containers) {
          c.hidden = true;
          c.replaceChildren();
        }
        return;
      }

      const counts = { awaiting: 0, running: 0, completed: 0 };
      for (const item of items) counts[item.kind] = (counts[item.kind] || 0) + 1;

      for (const container of containers) {
        container.hidden = false;
        container.replaceChildren();

        const bar = document.createElement('div');
        bar.className = 'mobile-now-bar';

        const chips = document.createElement('div');
        chips.className = 'mobile-now-chips';
        for (const kind of ['awaiting', 'running', 'completed']) {
          if (!counts[kind]) continue;
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `mobile-now-chip is-${kind}`;
          chip.append(createSvgGlyph(kind));
          const txt = document.createElement('span');
          txt.textContent = `${t(STATUS_LABELS[kind])} · ${counts[kind]}`;
          chip.append(txt);
          chip.onclick = () => {
            window.BridgeHaptics?.trigger?.('selection');
            if (items.length === 1) {
              void openItem(items[0]);
            } else {
              expanded = !expanded;
              lastStamp = '';
              render();
            }
          };
          chips.append(chip);
        }

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'mobile-now-toggle';
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', t(expanded ? '收起调度列表' : '展开调度列表'));
        toggle.textContent = t(expanded ? '收起' : '查看');
        toggle.onclick = () => {
          window.BridgeHaptics?.trigger?.('selection');
          expanded = !expanded;
          lastStamp = '';
          render();
        };

        bar.append(chips, toggle);
        container.append(bar);

        // Always show urgent awaiting card inline on top, or full list when expanded
        const visibleItems = expanded ? items.slice(0, 6) : items.filter((i) => i.kind === 'awaiting').slice(0, 2);
        if (visibleItems.length) {
          const deck = document.createElement('div');
          deck.className = 'mobile-now-deck';
          for (const item of visibleItems) {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = `mobile-now-card is-${item.kind}`;
            card.onclick = () => { void openItem(item); };

            const head = document.createElement('span');
            head.className = 'mobile-now-card-head';
            if (typeof clientNavigation !== 'undefined' && typeof clientNavigation.icon === 'function') {
              head.append(clientNavigation.icon(item.entryId));
            }
            const clientLabel = document.createElement('span');
            clientLabel.className = 'mobile-now-client';
            clientLabel.textContent = item.entryName;
            const stateBadge = document.createElement('span');
            stateBadge.className = `mobile-now-state is-${item.kind}`;
            stateBadge.textContent = t(item.label);
            head.append(clientLabel, stateBadge);

            const title = document.createElement('strong');
            title.className = 'mobile-now-title';
            title.textContent = item.title;

            card.append(head, title);
            deck.append(card);
          }
          container.append(deck);
        }
      }
    };

    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        render();
      });
    };

    for (const ev of ['bridge-activity-updated', 'bridge-language', 'resize']) {
      window.addEventListener(ev, schedule, { passive: true });
      document.addEventListener(ev, schedule, { passive: true });
    }
    const sessionsNode = document.getElementById('sessions');
    if (sessionsNode && typeof MutationObserver !== 'undefined') {
      new MutationObserver(schedule).observe(sessionsNode, { childList: true });
    }
    if (dsRegion && typeof MutationObserver !== 'undefined') {
      new MutationObserver(schedule).observe(dsRegion, { childList: true, subtree: true });
    }
    schedule();
    return { render, schedule, enrichSessionRows };
  }

  let controller = null;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { controller = mount(); }, { once: true });
    } else {
      controller = mount();
    }
  }

  return {
    collectDispatchItems,
    refresh: () => controller?.schedule?.(),
  };
})();

if (typeof window !== 'undefined') window.BridgeMobileDispatch = MobileDispatch;
if (typeof module !== 'undefined') module.exports = MobileDispatch;
