# Agent Note: Desktop Unified Apple-HIG Settings UI & Interaction Redesign

Status: implemented

Date: 2026-12-07

## Problem

The desktop console's Overview tab (`overview.css`, `tokens.css`, `ui.css`) uses a borderless Apple-HIG visual system with hairline dividers, capsule controls, and crisp Windows typography (`Microsoft YaHei UI`), while the remaining 5 tabs (`客户端与接入`, `网络访问`, `登录与设备`, `消息通知`, `应用与维护`) still rendered legacy 1px-bordered white boxes, harsh pastel section banners, low-contrast switch tracks, raw `<fieldset>` frames, underlined sub-tabs, indistinguishable duplicate connection names, expanded noise inside Notification Setup, and ambiguous save scope between `#save-bar` and `#save-device-policy`.

## Decision

Introduce a dedicated additive stylesheet `desktop/shell/pages.css` loaded last in `desktop/index.html` to unify all 5 non-Overview desktop tabs with the Overview token system (`tokens.css` / `ui.css`), paired with targeted structural and interaction enhancements:

1. **CSS isolation in `desktop/shell/pages.css`**:
   - Preserves `tests/browser/desktop-theme.spec.cjs`, which only loads the 8 legacy stylesheets and asserts `#theme-dialog` keeps `#222731` (`rgb(34, 39, 49)`) and `select:focus, button[aria-haspopup]:focus` keep `outline: none; box-shadow: none`.
   - Leaves shared `web/features/accounts/account.css` and `web/features/clients/client-lifecycle.css` untouched so Web and mobile layouts remain unaffected.
2. **Typography & semantic tokens** in `desktop/shared/tokens.css`:
   - Added `"Microsoft YaHei UI"` to `--ui-font-sans` and `"Cascadia Mono"` to `--ui-font-mono`, plus `--ui-amber-soft` / `--ui-amber-ink` in both light and dark schemes.
3. **Interaction clarity**:
   - `desktop/features/connections/connections.js`: rendered compact `.connection-mode-badge` protocol pills (`Tailscale`, `Cloudflare`, `SSH`, `反向代理`) beside custom connection titles without modifying `aria-label` strings.
   - `desktop/index.html` & `web/shared/i18n.js`: added save-scope badges (`重启后生效 · 底部保存` and `保存后立即生效`) on `登录验证` and `IP 访问规则`, collapsed the onboarding guide by default, and added a `#copy-logs` button wired in `desktop/shell/renderer.js`.
   - `desktop/shell/layout.js`: upgraded `.maintenance-tabs` to `.ui-segment` with `aria-pressed` state synchronization while keeping `maintenanceTab(key)` on a single line for unit test extraction in `tests/desktop.test.cjs`.
   - `desktop/shell/renderer.js`: exposed `data-active` on `[data-notification-status]` badges for green vs. neutral status styling.

## Alternatives considered

- **Modifying legacy `style.css` / `layout.css` / `network.css` directly**: Rejected because `tests/browser/desktop-theme.spec.cjs` asserts legacy dark-dialog background colors (`rgb(34, 39, 49)`) and legacy probe contrast directly against those files.
- **Rewriting form DOM structure into static `.ui-card` markup**: Rejected because `layout.js`, `renderer.js`, `connections.js`, and `tests/desktop.test.cjs` bind tightly to existing article/form IDs, dirty-tracking, and dynamic mounting order.
- **Editing shared `web/features/` CSS**: Rejected because Web mobile views share those stylesheets across iOS/Android/browser hosts.

## Consequences

- All 5 non-Overview desktop tabs now share Overview's card surface, typography, switch geometry, pill controls, and dark/light contrast without breaking legacy theme tests or shared Web CSS.
- Verified after final edits:
  - `node --test tests/localization.test.cjs tests/desktop.test.cjs` — 123/123 passed.
  - `$env:CMB_CHROMIUM_CHANNEL = 'chrome'; npx.cmd playwright test -c tests/browser/cloud-panel.config.cjs --project=chromium-wide --project=chromium-narrow` — 136/136 passed (with `desktop/shell/pages.css` included in `tests/browser/cloud-profiles.spec.cjs`).
  - `$env:CMB_CHROMIUM_CHANNEL = 'chrome'; npx.cmd playwright test -c tests/browser/playwright.config.cjs tests/browser/desktop-pages.spec.cjs tests/browser/desktop-theme.spec.cjs tests/browser/desktop-overview.spec.cjs --project=chromium-wide --project=chromium-narrow` — 30/30 passed (light & dark, wide & narrow, zero console/CSP errors, zero horizontal overflow, visual screenshots inspected).
  - `.\.local\build-venv\Scripts\python.exe -B scripts/check-boundaries.py` — passed (`22 explicit legacy edges remain`).
- **Subsequent upstream v2.2.4-preview.1 integration note**: After merging upstream PR #333 (see [2026-12-17-upstream-v2.2.4-preview.1-integration.md](../process/2026-12-17-upstream-v2.2.4-preview.1-integration.md) and [2026-12-16-desktop-settings-preview.md](2026-12-16-desktop-settings-preview.md)), the legacy Clients/Devices/Notifications/Maintenance form DOM and `#copy-logs` button were superseded by PR #333's native layout, while the trimmed `desktop/shell/pages.css` layer, `desktop/shared/tokens.css` Windows fonts, `.connection-mode-badge`, and `BridgeSelects` remain active.
