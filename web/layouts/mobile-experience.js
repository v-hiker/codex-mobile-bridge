'use strict';

// Compact viewport UX engine: keyboard viewport budget, edge-swipe back,
// turn outline navigator, approval risk classification, and code wrap toggle.
// Purely viewport and pointer driven.
const BridgeMobileExperience = (() => {
  const HIGH_RISK_PATTERNS = [
    /\brm\s+-[a-z]*[rf]{2}[a-z]*\b/i,
    /\brm\s+-rf\b/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bgit\s+push\b[^\n]*(?:\s--force\b|\s-f\b)/i,
    /\bgit\s+clean\s+-[a-z]*f/i,
    /\bsudo\s+/i,
    /\bdrop\s+(?:table|database|schema)\b/i,
    /\btruncate\s+table\b/i,
    /\bchmod\s+-r\b/i,
    /\bchown\s+-r\b/i,
    /\bkill\s+-9\b/i,
    /\bmkfs\b/i,
    /\bdd\s+if=/i,
    /\bremove-item\b[^\n]*-recurse[^\n]*-force/i,
    /\bdel\s+\/[sfq]/i,
    /\bformat\s+[a-z]:/i,
  ];

  function extractRequestText(request) {
    if (!request || typeof request !== 'object') return '';
    const parts = [];
    const push = (v) => {
      if (typeof v === 'string' && v.trim()) parts.push(v);
      else if (Array.isArray(v)) v.forEach(push);
      else if (v && typeof v === 'object') {
        for (const key of ['command', 'cmd', 'script', 'reason', 'message', 'tool', 'path', 'args', 'input']) {
          if (Object.hasOwn(v, key)) push(v[key]);
        }
      }
    };
    push(request.method);
    push(request.tool);
    push(request.params);
    push(request.input);
    return parts.join('\n');
  }

  function classifyApprovalRisk(request) {
    const text = extractRequestText(request);
    if (!text) return 'normal';
    for (const pattern of HIGH_RISK_PATTERNS) {
      if (pattern.test(text)) return 'high';
    }
    return 'normal';
  }

  function createKeyboardController(win = typeof window !== 'undefined' ? window : null, doc = typeof document !== 'undefined' ? document : null) {
    if (!win || !doc) return { update: () => {}, dispose: () => {} };
    const root = doc.documentElement;
    let frame = 0;
    let baselineHeight = 0;
    let baselineWidth = 0;

    const update = () => {
      frame = 0;
      const vv = win.visualViewport;
      const layoutWidth = win.innerWidth || root.clientWidth || 0;
      const layoutHeight = win.innerHeight || root.clientHeight || 0;
      const vvHeight = vv ? vv.height : layoutHeight;
      const offsetTop = vv ? vv.offsetTop : 0;
      const inset = Math.max(0, Math.round(layoutHeight - vvHeight - offsetTop));
      const compact = typeof BridgeLayout !== 'undefined' && typeof matchMedia === 'function' ? BridgeLayout.isCompactViewport() : layoutWidth <= 720;
      const activeEl = doc.activeElement;
      const textFocused = Boolean(
        activeEl &&
        activeEl.matches?.('textarea,input:not([type=checkbox]):not([type=radio]):not([type=range]),[contenteditable="true"]') &&
        !activeEl.closest?.('dialog[open]')
      );
      if (Math.abs(layoutWidth - baselineWidth) > 20 || (!textFocused && vvHeight > 0)) {
        baselineWidth = layoutWidth;
        baselineHeight = vvHeight;
      } else if (vvHeight > baselineHeight) {
        baselineHeight = vvHeight;
      }
      const resizedDrop = textFocused && baselineHeight > 0 ? Math.max(0, Math.round(baselineHeight - vvHeight)) : 0;
      const keyboardOpen = Boolean(compact && (inset > 110 || resizedDrop > 110 || (textFocused && vv && layoutHeight - vv.height > 90)));
      if (vvHeight > 0) root.style.setProperty('--vvh', Math.round(vvHeight) + 'px');
      root.style.setProperty('--kb-inset', inset + 'px');
      if (keyboardOpen) root.dataset.keyboardOpen = 'true';
      else delete root.dataset.keyboardOpen;
    };

    const schedule = () => {
      if (frame) return;
      frame = win.requestAnimationFrame ? win.requestAnimationFrame(update) : (update(), 0);
    };

    win.visualViewport?.addEventListener('resize', schedule, { passive: true });
    win.visualViewport?.addEventListener('scroll', schedule, { passive: true });
    win.addEventListener('resize', schedule, { passive: true });
    doc.addEventListener('focusin', schedule, { passive: true });
    doc.addEventListener('focusout', () => setTimeout(schedule, 60), { passive: true });
    update();

    return {
      update,
      dispose: () => {
        if (frame && win.cancelAnimationFrame) win.cancelAnimationFrame(frame);
        win.visualViewport?.removeEventListener('resize', schedule);
        win.visualViewport?.removeEventListener('scroll', schedule);
        win.removeEventListener('resize', schedule);
      },
    };
  }

  function activeConversationElements(doc = document) {
    const app = doc.getElementById('app');
    if (app && !app.hidden && !app.classList.contains('desktop-mode') && app.classList.contains('chat-open')) {
      return {
        pane: doc.getElementById('main'),
        underlay: doc.getElementById('sidebar'),
        timeline: doc.getElementById('timeline'),
        backButton: doc.getElementById('back'),
      };
    }
    const ds = doc.querySelector('.desktop-sessions:not([hidden]).ds-open');
    if (ds) {
      return {
        pane: ds.querySelector('.ds-main'),
        underlay: ds.querySelector('.ds-list'),
        timeline: ds.querySelector('.ds-messages'),
        backButton: ds.querySelector('.ds-back'),
      };
    }
    return null;
  }

  function extractTurnItems(timeline) {
    if (!timeline) return [];
    const t = (text) => (typeof BridgeI18n !== 'undefined' ? BridgeI18n.t(text) : text);
    const nodes = [...timeline.querySelectorAll('.message.user, .edited-files-card')];
    const turns = [];
    let index = 0;
    for (const node of nodes) {
      if (node.closest?.('[hidden]') || node.hidden) continue;
      if (node.classList.contains('edited-files-card')) {
        const label = node.querySelector('.edited-files-label')?.textContent?.trim() || t('文件变更');
        const stats = node.querySelector('.edited-files-stats')?.textContent?.trim() || '';
        turns.push({ kind: 'files', title: label, meta: stats, node });
        continue;
      }
      index += 1;
      const body = node.querySelector('.message-body')?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const time = node.querySelector('.message-time')?.textContent?.trim() || '';
      turns.push({
        kind: 'turn',
        index,
        title: body ? body.slice(0, 84) + (body.length > 84 ? '…' : '') : t('空消息'),
        meta: time,
        node,
      });
    }
    return turns;
  }

  function openTurnNavigator() {
    if (typeof document === 'undefined') return null;
    const active = activeConversationElements(document);
    if (!active?.timeline) return null;
    const t = (text) => (typeof BridgeI18n !== 'undefined' ? BridgeI18n.t(text) : text);
    const turns = extractTurnItems(active.timeline);
    const existing = document.getElementById('mobile-turn-navigator');
    existing?.remove();

    const dialog = document.createElement('dialog');
    dialog.id = 'mobile-turn-navigator';
    dialog.className = 'picker turn-navigator-sheet';

    const head = document.createElement('div');
    head.className = 'picker-head';
    const title = document.createElement('h2');
    title.textContent = t('会话大纲');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-button';
    closeBtn.setAttribute('aria-label', t('关闭'));
    closeBtn.textContent = '×';
    closeBtn.onclick = () => dialog.close();
    head.append(title, closeBtn);
    dialog.append(head);

    const list = document.createElement('div');
    list.className = 'turn-nav-list';
    if (!turns.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = t('暂无可跳转的对话轮次');
      list.append(empty);
    } else {
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      for (const item of turns) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `turn-nav-item is-${item.kind}`;
        const badge = document.createElement('span');
        badge.className = 'turn-nav-badge';
        badge.textContent = item.kind === 'files' ? t('改') : `#${item.index}`;
        const text = document.createElement('span');
        text.className = 'turn-nav-text';
        text.textContent = item.title;
        const meta = document.createElement('span');
        meta.className = 'turn-nav-meta';
        meta.textContent = item.meta;
        btn.append(badge, text, meta);
        btn.onclick = () => {
          window.BridgeHaptics?.trigger?.('selection');
          dialog.close();
          item.node.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
        };
        list.append(btn);
      }
    }

    const actions = document.createElement('div');
    actions.className = 'picker-actions';
    const bottomBtn = document.createElement('button');
    bottomBtn.type = 'button';
    bottomBtn.className = 'primary';
    bottomBtn.textContent = t('回到底部');
    bottomBtn.onclick = () => {
      window.BridgeHaptics?.trigger?.('light');
      dialog.close();
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      active.timeline.scrollTo?.({ top: active.timeline.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
    };
    actions.append(bottomBtn);

    dialog.append(list, actions);
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  function installEdgeSwipeBack() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    let gesture = null;

    const resetStyles = (pane, underlay) => {
      if (pane) {
        pane.style.transform = '';
        pane.style.transition = '';
        pane.style.boxShadow = '';
        pane.style.willChange = '';
      }
      if (underlay) {
        underlay.style.display = '';
        underlay.style.position = '';
        underlay.style.inset = '';
        underlay.style.zIndex = '';
        underlay.style.transform = '';
        underlay.style.transition = '';
        underlay.style.pointerEvents = '';
      }
    };

    document.addEventListener('touchstart', (event) => {
      if (event.touches.length !== 1) return;
      const compact = typeof BridgeLayout !== 'undefined' && typeof matchMedia === 'function' ? BridgeLayout.isCompactViewport() : window.innerWidth <= 720;
      if (!compact) return;
      if (document.querySelector('dialog[open]') || document.querySelector('.workbench-active')) return;
      const touch = event.touches[0];
      if (touch.clientX > 40) return;
      const target = event.target;
      if (target instanceof Element && target.closest('pre,table,.wb-terminal,.xterm,input,textarea,select')) return;
      const active = activeConversationElements(document);
      if (!active?.pane || !active.backButton) return;
      gesture = {
        ...active,
        startX: touch.clientX,
        startY: touch.clientY,
        startAt: performance.now(),
        dx: 0,
        active: false,
      };
    }, { passive: true });

    document.addEventListener('touchmove', (event) => {
      if (!gesture || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      if (!gesture.active) {
        if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
          gesture = null;
          return;
        }
        if (dx > 14 && dx > Math.abs(dy) * 1.4) {
          gesture.active = true;
          const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
          if (!reduce && gesture.underlay) {
            gesture.underlay.style.display = 'flex';
            gesture.underlay.style.position = 'fixed';
            gesture.underlay.style.inset = '0';
            gesture.underlay.style.zIndex = '0';
            gesture.underlay.style.pointerEvents = 'none';
          }
          gesture.pane.style.willChange = 'transform';
          gesture.pane.style.position = 'relative';
          gesture.pane.style.zIndex = '2';
          gesture.pane.style.background = 'var(--page)';
          gesture.pane.style.boxShadow = '-12px 0 36px rgba(17,19,24,0.14)';
        } else {
          return;
        }
      }
      if (event.cancelable) event.preventDefault();
      gesture.dx = Math.max(0, dx);
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!reduce) {
        const w = Math.max(1, gesture.pane.clientWidth || window.innerWidth);
        const progress = Math.min(1, gesture.dx / w);
        gesture.pane.style.transform = `translate3d(${Math.round(gesture.dx)}px, 0, 0)`;
        if (gesture.underlay) {
          gesture.underlay.style.transform = `translate3d(${Math.round(-18 * (1 - progress))}%, 0, 0)`;
        }
      }
    }, { passive: false });

    const finish = (cancel) => {
      if (!gesture) return;
      const current = gesture;
      gesture = null;
      if (!current.active) return;
      const w = Math.max(1, current.pane.clientWidth || window.innerWidth);
      const elapsed = Math.max(1, performance.now() - current.startAt);
      const velocity = current.dx / elapsed;
      const commit = !cancel && (current.dx >= w * 0.32 || velocity > 0.45);
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

      if (reduce) {
        resetStyles(current.pane, current.underlay);
        current.pane.style.position = '';
        current.pane.style.zIndex = '';
        current.pane.style.background = '';
        if (commit) {
          window.BridgeHaptics?.trigger?.('light');
          current.backButton.click();
        }
        return;
      }

      const ease = '220ms cubic-bezier(0.2, 0, 0, 1)';
      current.pane.style.transition = `transform ${ease}`;
      if (current.underlay) current.underlay.style.transition = `transform ${ease}`;

      if (commit) {
        current.pane.style.transform = `translate3d(${w}px, 0, 0)`;
        if (current.underlay) current.underlay.style.transform = 'translate3d(0, 0, 0)';
        window.BridgeHaptics?.trigger?.('light');
        setTimeout(() => {
          resetStyles(current.pane, current.underlay);
          current.pane.style.position = '';
          current.pane.style.zIndex = '';
          current.pane.style.background = '';
          current.backButton.click();
        }, 210);
      } else {
        current.pane.style.transform = 'translate3d(0, 0, 0)';
        if (current.underlay) current.underlay.style.transform = 'translate3d(-18%, 0, 0)';
        setTimeout(() => {
          resetStyles(current.pane, current.underlay);
          current.pane.style.position = '';
          current.pane.style.zIndex = '';
          current.pane.style.background = '';
        }, 220);
      }
    };

    document.addEventListener('touchend', () => finish(false), { passive: true });
    document.addEventListener('touchcancel', () => finish(true), { passive: true });
  }

  function enhanceCodeBlocks(root = document) {
    const t = (text) => (typeof BridgeI18n !== 'undefined' ? BridgeI18n.t(text) : text);
    const headers = root.querySelectorAll('.code-block-header');
    for (const header of headers) {
      if (header.querySelector('.code-wrap-toggle')) continue;
      const copyBtn = header.querySelector('.code-copy-button, button');
      const block = header.closest('.code-block');
      if (!block) continue;
      const wrapBtn = document.createElement('button');
      wrapBtn.type = 'button';
      wrapBtn.className = 'code-wrap-toggle';
      wrapBtn.setAttribute('aria-pressed', 'false');
      wrapBtn.textContent = t('折行');
      wrapBtn.onclick = () => {
        const next = !block.classList.contains('is-wrapped');
        block.classList.toggle('is-wrapped', next);
        wrapBtn.setAttribute('aria-pressed', String(next));
      };
      if (copyBtn) copyBtn.before(wrapBtn);
      else header.append(wrapBtn);
    }
  }

  if (typeof document !== 'undefined') {
    const start = () => {
      createKeyboardController(window, document);
      installEdgeSwipeBack();
      enhanceCodeBlocks(document);
      if (typeof MutationObserver !== 'undefined') {
        const obs = new MutationObserver((records) => {
          for (const rec of records) {
            for (const node of rec.addedNodes) {
              if (node instanceof Element) enhanceCodeBlocks(node);
            }
          }
        });
        const timeline = document.getElementById('messages');
        if (timeline) obs.observe(timeline, { childList: true, subtree: true });
        const dsMain = document.querySelector('.ds-main');
        if (dsMain) obs.observe(dsMain, { childList: true, subtree: true });
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  return {
    classifyApprovalRisk,
    extractTurnItems,
    openTurnNavigator,
    createKeyboardController,
    enhanceCodeBlocks,
  };
})();

if (typeof window !== 'undefined') window.BridgeMobileExperience = BridgeMobileExperience;
if (typeof module !== 'undefined') module.exports = BridgeMobileExperience;
