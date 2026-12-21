/**
 * WebUI 连接状态提示（纯 DOM，零第三方依赖）。
 *
 * 三块 UI：
 * 1. 底部非遮挡连接状态细条：仅在断连持续时呈现（琥珀色 6px 点 + 第几次 + 倒计时 + 立即重试），
 *    不遮挡顶栏、标签栏与搜索框；恢复连接后短暂闪出绿色提示。
 * 2. 首屏离线闸门：初始握手因离线 / 宿主不可达失败时占据整屏，避免 `src/main.tsx` 的 startup_preflight
 *    苦等 135 秒后误报「桌面数据库恢复」。
 * 3. 右下角克制小胶囊堆叠：Service Worker 新版本（刷新启用 / 稍后忽略）、PWA 安装入口（可永久关闭）。
 *
 * 跟随页面语言；颜色走 CSS 变量（`--background` / `--foreground` / `--card` / `--border`），
 * 边框 1px，圆点 6px，数字用 `tabular-nums`。
 */

export type ConnectionBannerTone = 'warning' | 'success' | 'danger' | 'info';

const DOT_COLORS: Record<ConnectionBannerTone, string> = {
  warning: '#f59e0b',
  success: '#10b981',
  danger: '#ef4444',
  info: '#3b82f6',
};

const STYLE_ID = 'ds-webui-banner-styles';
const SW_UPDATE_DISMISSED_KEY = 'ds_sw_update_dismissed';
const RECONNECT_GRACE_MS = 1200;
const RECONNECTED_VISIBLE_MS = 1800;
const FADE_MS = 180;

function hasDom(): boolean {
  return typeof document !== 'undefined' && typeof window !== 'undefined' && document.body !== null;
}

// During cold start the app may not have set a language yet. Keep the existing Chinese fallback.
function english(): boolean {
  return /^en(?:-|$)/i.test(document.documentElement.lang);
}

function ensureStyles(): void {
  if (!hasDom() || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .ds-webui-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: min(92vw, 480px);
      padding: 4px 10px;
      border-radius: 9999px;
      border: 1px solid hsl(var(--border, 0 0% 88%) / 0.4);
      background: hsl(var(--card, 0 0% 99%) / 0.96);
      color: hsl(var(--foreground, 220 9% 18%));
      font-family: var(--app-font-family, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif);
      font-size: 12px;
      line-height: 1.35;
      font-variant-numeric: tabular-nums;
      box-shadow: 0 2px 10px hsl(0 0% 0% / 0.08);
      box-sizing: border-box;
      transition: opacity ${FADE_MS}ms ease, transform ${FADE_MS}ms ease;
      pointer-events: auto;
    }
    .ds-webui-pill[data-hidden='true'] {
      opacity: 0;
      transform: translateY(6px);
      pointer-events: none;
    }
    .ds-webui-pill--top {
      position: fixed;
      top: auto;
      bottom: calc(var(--ds-composer-space, 0px) + var(--mobile-safe-area-bottom, env(safe-area-inset-bottom, 0px)) + 12px);
      left: 50%;
      transform: translateX(-50%);
      z-index: 60;
      width: max-content;
      border-radius: 16px;
      max-width: min(calc(100vw - 24px), 520px);
      padding: 3px 10px;
    }
    .ds-webui-pill--top[data-hidden='true'] {
      transform: translate(-50%, 6px);
    }
    .ds-webui-pill-stack {
      position: fixed;
      top: auto;
      right: max(16px, env(safe-area-inset-right));
      bottom: calc(var(--ds-composer-space, 0px) + var(--mobile-safe-area-bottom, env(safe-area-inset-bottom, 0px)) + 16px);
      z-index: 40;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      pointer-events: none;
    }
    @media (max-width: 767.98px) {
      .ds-webui-pill-stack {
        top: auto;
        left: auto;
        right: max(12px, env(safe-area-inset-right));
        align-items: flex-end;
        max-width: calc(100vw - 24px);
      }
      .ds-webui-pill-stack .ds-webui-pill {
        max-width: 100%;
        padding: 4px 8px;
        font-size: 12px;
      }
    }
    /* A floating workbench window can put the composer well above the viewport edge. */
    @supports (anchor-name: --ds-web-composer) {
      /* The queue and composer notices are part of the same interaction area. */
      .chat-composer-motion-frame--docked,
      .unified-input-docked:not(.chat-composer-motion-frame--docked .unified-input-docked) {
        anchor-name: --ds-web-composer;
      }
      .ds-webui-pill-stack, .ds-webui-pill--top {
        bottom: max(
          calc(anchor(--ds-web-composer top, 0px) + 8px),
          calc(var(--ds-composer-space, 0px) + var(--mobile-safe-area-bottom, env(safe-area-inset-bottom, 0px)) + 16px)
        );
      }
    }
    /* Without anchor positioning the measured input height excludes the queue.
       Postpone only the optional install prompt, never a connection warning. */
    @supports not (anchor-name: --ds-web-composer) {
      body:has(.chat-queue-slot .chat-queued-messages) #ds-webui-pwa-install { display: none; }
    }
    .ds-webui-dot {
      width: 6px;
      height: 6px;
      border-radius: 9999px;
      flex-shrink: 0;
    }
    .ds-webui-text {
      min-width: 0;
      word-break: break-word;
    }
    .ds-webui-action {
      flex-shrink: 0;
      min-height: 26px;
      padding: 2px 9px;
      border-radius: 9999px;
      border: 1px solid hsl(var(--border, 0 0% 88%) / 0.35);
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    @media (hover: hover) {
      .ds-webui-action:hover {
        background: hsl(var(--foreground, 220 9% 18%) / 0.06);
      }
    }
    .ds-webui-pill-stack[hidden] { display: none; }

    .ds-webui-pill-stack {
      max-height: calc(100dvh - 40px - var(--ds-composer-space, 0px) - env(safe-area-inset-top, 0px) - var(--mobile-safe-area-bottom, env(safe-area-inset-bottom, 0px)));
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .ds-webui-pill-stack:has(.ds-webui-transfer) { pointer-events: auto; }
    .ds-webui-pill.ds-webui-transfer {
      flex-direction: column;
      align-items: stretch;
      flex-shrink: 0;
      width: min(360px, calc(100vw - 24px));
      border-radius: 14px;
      padding: 12px;
    }
    .ds-webui-transfer ul { margin: 0; padding: 0; max-height: 33dvh; overflow-y: auto; overscroll-behavior: contain; }
    .ds-webui-transfer strong { overflow-wrap: anywhere; }
    .ds-webui-transfer ul:focus-visible { outline: 2px solid hsl(var(--ring, 214 62% 50%)); }
    .ds-webui-transfer li, .ds-webui-transfer footer {
      display: flex; gap: 8px; justify-content: space-between; padding-block: 3px;
    }
    .ds-webui-transfer footer { justify-content: flex-end; flex-wrap: wrap; }
    .ds-webui-transfer footer[hidden] { display: none; }
    .ds-webui-transfer li span:first-child { overflow-wrap: anywhere; min-width: 0; }
    .ds-webui-transfer li span:last-child { flex-shrink: 0; }
    .ds-webui-transfer [data-failed] { color: hsl(var(--destructive, 0 70% 45%)); }
    @media (pointer: coarse) {
      .ds-webui-action { min-height: 44px; }
    }
    .ds-webui-action:focus-visible {
      outline: 2px solid hsl(var(--ring, 214 62% 50%));
      outline-offset: 2px;
    }
    .ds-webui-offline-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: grid;
      place-items: center;
      padding:
        max(24px, env(safe-area-inset-top))
        max(24px, env(safe-area-inset-right))
        max(24px, env(safe-area-inset-bottom))
        max(24px, env(safe-area-inset-left));
      overflow-y: auto;
      background: hsl(var(--background, 40 20% 99%));
      color: hsl(var(--foreground, 220 9% 18%));
      font-family: var(--app-font-family, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif);
      -webkit-text-size-adjust: 100%;
    }
    .ds-webui-offline-card {
      width: 100%;
      max-width: 400px;
      padding: 24px;
      border-radius: 12px;
      background: hsl(var(--card, 0 0% 99%));
      color: hsl(var(--foreground, 220 9% 18%));
      border: 1px solid hsl(var(--border, 0 0% 88%) / 0.35);
      box-sizing: border-box;
    }
    .ds-webui-offline-status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 12px;
      font-size: 12px;
      color: hsl(var(--muted-foreground, 220 6% 42%));
      font-variant-numeric: tabular-nums;
    }
    .ds-webui-offline-divider {
      height: 1px;
      border: 0;
      margin: 0 0 16px;
      background: hsl(var(--border, 0 0% 88%) / 0.35);
    }
    .ds-webui-offline-title {
      margin: 0 0 8px;
      font-size: 17px;
      font-weight: 600;
      line-height: 1.35;
    }
    .ds-webui-offline-desc {
      margin: 0 0 14px;
      font-size: 14px;
      line-height: 1.55;
      color: hsl(var(--muted-foreground, 220 6% 42%));
      word-break: break-word;
    }
    .ds-webui-offline-tips {
      margin: 0 0 18px;
      padding: 12px 14px 12px 28px;
      border-radius: 8px;
      border: 1px solid hsl(var(--border, 0 0% 88%) / 0.35);
      background: hsl(var(--background, 40 20% 99%) / 0.55);
      color: hsl(var(--muted-foreground, 220 6% 42%));
      font-size: 13px;
      line-height: 1.55;
      box-sizing: border-box;
    }
    .ds-webui-offline-tips li + li {
      margin-top: 6px;
    }
    .ds-webui-offline-retry {
      width: 100%;
      min-height: 44px;
      padding: 10px 16px;
      border-radius: 8px;
      border: 1px solid hsl(var(--border, 0 0% 88%) / 0.35);
      background: hsl(var(--foreground, 220 9% 18%) / 0.9);
      color: hsl(var(--background, 40 20% 99%));
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      box-sizing: border-box;
    }
    .ds-webui-offline-retry:hover {
      opacity: 0.92;
    }
    .ds-webui-offline-retry:focus-visible {
      outline: 2px solid hsl(var(--ring, 214 62% 50%));
      outline-offset: 2px;
    }
    @media (prefers-reduced-motion: reduce) {
      .ds-webui-pill,
      .ds-webui-pill-stack {
        transition: none !important;
      }
    }
  `;
  (document.head ?? document.documentElement).appendChild(style);
}

function createDot(tone: ConnectionBannerTone): HTMLSpanElement {
  const dot = document.createElement('span');
  dot.className = 'ds-webui-dot';
  dot.setAttribute('aria-hidden', 'true');
  dot.style.background = DOT_COLORS[tone];
  return dot;
}

function createAction(label: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ds-webui-action';
  button.textContent = label;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

// ---------------------------------------------------------------- 连接状态细条（不遮挡顶栏控件）

let topPill: HTMLDivElement | null = null;
let topPillTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;

function ensureTopPill(): HTMLDivElement {
  if (topPill && topPill.isConnected) return topPill;
  const pill = document.createElement('div');
  pill.className = 'ds-webui-pill ds-webui-pill--top';
  pill.id = 'ds-webui-connection-pill';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');
  document.body.appendChild(pill);
  topPill = pill;
  syncStackVisibility();
  return pill;
}

function clearTopPillTimer(): void {
  if (topPillTimer !== null) {
    clearTimeout(topPillTimer);
    topPillTimer = null;
  }
}

function clearReconnectGraceTimer(): void {
  if (reconnectGraceTimer !== null) {
    clearTimeout(reconnectGraceTimer);
    reconnectGraceTimer = null;
  }
}

function fillTopPill(
  pill: HTMLDivElement,
  tone: ConnectionBannerTone,
  text: string,
  action?: { label: string; onClick: () => void },
): void {
  pill.textContent = '';
  pill.dataset.hidden = 'false';
  const label = document.createElement('span');
  label.className = 'ds-webui-text';
  label.textContent = text;
  pill.append(createDot(tone), label);
  if (action) pill.append(createAction(action.label, action.onClick));
}

function removeTopPill(): void {
  clearTopPillTimer();
  clearReconnectGraceTimer();
  if (topPill) {
    topPill.remove();
    topPill = null;
    syncStackVisibility();
  }
}

/** 断线重连中：短暂抖动先静默宽限，断连持续（attempt >= 2 或超宽限期）时再以细条呈现。 */
export function showReconnecting(attempt: number, nextRetryMs: number, onRetryNow: () => void): void {
  if (!hasDom()) return;
  ensureStyles();
  clearTopPillTimer();
  clearReconnectGraceTimer();
  const seconds = (Math.max(0, nextRetryMs) / 1000).toFixed(1);
  const message = english()
    ? `Reconnecting in ${seconds}s (attempt ${attempt}).` + (attempt >= 2 ? ' Check the desktop service and Wi-Fi.' : '')
    : attempt >= 2
      ? `与服务器连接已断开，正在重连（第 ${attempt} 次，${seconds}s）· 请检查电脑端桌面服务与同一 Wi-Fi`
      : `与服务器连接已断开，正在重连（第 ${attempt} 次，${seconds}s）`;
  const render = () => {
    const pill = ensureTopPill();
    fillTopPill(pill, 'warning', message, {
      label: english() ? 'Retry now' : '立即重试',
      onClick: onRetryNow,
    });
  };
  if (attempt <= 1 && !(topPill && topPill.isConnected)) {
    reconnectGraceTimer = setTimeout(() => {
      reconnectGraceTimer = null;
      render();
    }, RECONNECT_GRACE_MS);
    return;
  }
  render();
}

/** 浏览器明确处于离线态：暂停后台退避轮询，等待网络恢复或手动重连。 */
export function showOfflineWaiting(onRetryNow: () => void): void {
  if (!hasDom()) return;
  ensureStyles();
  clearTopPillTimer();
  clearReconnectGraceTimer();
  const pill = ensureTopPill();
  fillTopPill(pill, 'warning', english() ? 'Offline. We’ll reconnect automatically. Check the desktop service and Wi-Fi.' : '网络已断开，恢复在线后将自动重连 · 请确认手机与电脑在同一 Wi-Fi 且电脑端服务已开启', {
    label: english() ? 'Retry now' : '立即重试',
    onClick: onRetryNow,
  });
}

/** Keep unsaved text available to copy, without sending it to a replacement library. */
export function showLibraryChanged(onReload: () => void): void {
  if (!hasDom()) return;
  ensureStyles();
  clearTopPillTimer();
  clearReconnectGraceTimer();
  const pill = ensureTopPill();
  pill.setAttribute('role', 'alert');
  fillTopPill(pill, 'warning', english()
    ? 'The server library changed or could not be verified. Saving is paused. Copy unsaved work before reloading.'
    : '服务器上的学习库已更换或无法确认，已暂停保存。请先复制未保存的内容，再重新加载。', {
    label: english() ? 'Reload' : '重新加载',
    onClick: onReload,
  });
}

/** 已恢复：若之前确实展示过断连提示，则绿色点短暂显示后淡出；瞬时抖动静默收起。 */
export function showReconnected(): void {
  if (!hasDom()) return;
  clearTopPillTimer();
  if (reconnectGraceTimer !== null && !(topPill && topPill.isConnected)) {
    clearReconnectGraceTimer();
    return;
  }
  clearReconnectGraceTimer();
  ensureStyles();
  const pill = ensureTopPill();
  fillTopPill(pill, 'success', english() ? 'Reconnected' : '已恢复服务器连接');
  topPillTimer = setTimeout(() => {
    topPillTimer = null;
    if (!topPill) return;
    topPill.dataset.hidden = 'true';
    topPillTimer = setTimeout(() => {
      topPillTimer = null;
      removeTopPill();
    }, FADE_MS);
  }, RECONNECTED_VISIBLE_MS);
}

/** 立即收起连接状态细条（连接正常时不该有残留）。 */
export function hideConnectionBanner(): void {
  removeTopPill();
}

// ---------------------------------------------------------------- 首屏离线闸门

let offlineOverlay: HTMLDivElement | null = null;
let offlineReturnFocus: HTMLElement | null = null;
let offlineRetryHandler: (() => void) | null = null;
let offlineOnlineListenerAttached = false;

function handleOfflineOverlayOnline(): void {
  offlineRetryHandler?.();
}

/** 初始握手失败（离线 / 宿主不可达）时的整屏闸门；网络恢复后由 bootstrap 关闭。 */
export function showOfflineBootOverlay(onRetry: () => void): void {
  if (!hasDom()) return;
  ensureStyles();
  offlineRetryHandler = onRetry;
  if (!offlineOnlineListenerAttached) {
    window.addEventListener('online', handleOfflineOverlayOnline);
    offlineOnlineListenerAttached = true;
  }
  if (offlineOverlay && offlineOverlay.isConnected) return;

  const en = english();
  offlineReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = document.createElement('div');
  overlay.className = 'ds-webui-offline-overlay';
  overlay.id = 'ds-webui-offline-overlay';

  const card = document.createElement('div');
  card.className = 'ds-webui-offline-card';
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-modal', 'true');

  const statusRow = document.createElement('div');
  statusRow.className = 'ds-webui-offline-status';
  const statusLabel = document.createElement('span');
  statusLabel.textContent = en ? 'Deep Student Web' : 'Deep Student 网页工作台';
  statusRow.append(createDot('warning'), statusLabel);

  const divider = document.createElement('hr');
  divider.className = 'ds-webui-offline-divider';

  const title = document.createElement('h2');
  title.className = 'ds-webui-offline-title';
  title.id = 'ds-webui-offline-title';
  title.textContent = en ? 'Unable to connect to Deep Student' : '当前处于离线状态或无法连接宿主服务';
  title.tabIndex = -1;
  card.setAttribute('aria-labelledby', title.id);

  const desc = document.createElement('p');
  desc.className = 'ds-webui-offline-desc';
  desc.id = 'ds-webui-offline-desc';
  desc.textContent = en
    ? 'We’ll reconnect automatically when the desktop app is available. In the meantime, check the following.'
    : '请按以下步骤快速检查连接状态，网络恢复在线后将自动重连进入学习桌面：';
  card.setAttribute('aria-describedby', desc.id);

  const tips = document.createElement('ul');
  tips.className = 'ds-webui-offline-tips';
  tips.dataset.testid = 'ds-webui-offline-tips';
  for (const itemText of en ? [
    'Keep the computer awake and Deep Student running.',
    'Connect this device and the computer to the same Wi-Fi or local network.',
    'If you changed networks, check the address shown on the computer.',
  ] : [
    '确认电脑端 Deep Student 桌面服务已开启并保持运行（电脑未休眠）',
    '确认手机或平板与电脑连接在同一 Wi-Fi / 局域网下',
    '若刚切换热点或路由器，请重新核对电脑端显示的访问地址',
  ]) {
    const li = document.createElement('li');
    li.textContent = itemText;
    tips.appendChild(li);
  }

  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'ds-webui-offline-retry';
  retry.dataset.testid = 'ds-webui-offline-retry';
  retry.textContent = en ? 'Retry now' : '立即重试';
  retry.addEventListener('click', (event) => {
    event.preventDefault();
    offlineRetryHandler?.();
  });

  card.append(statusRow, divider, title, desc, tips, retry);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  offlineOverlay = overlay;
  syncStackVisibility();
  // 先读标题，窄屏打开时不自动滚到末尾。重试是这里唯一的可操作控件。
  title.focus({ preventScroll: true });
  card.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    retry.focus();
  });
}

export function hideOfflineBootOverlay(): void {
  if (offlineOnlineListenerAttached && typeof window !== 'undefined') {
    window.removeEventListener('online', handleOfflineOverlayOnline);
    offlineOnlineListenerAttached = false;
  }
  offlineRetryHandler = null;
  if (offlineOverlay) {
    const restore = offlineOverlay.contains(document.activeElement);
    offlineOverlay.remove();
    offlineOverlay = null;
    syncStackVisibility();
    if (restore && offlineReturnFocus?.isConnected) offlineReturnFocus.focus({ preventScroll: true });
    offlineReturnFocus = null;
  }
}

// ---------------------------------------------------------------- 顶部安全区提示堆叠

let pillStack: HTMLDivElement | null = null;
let swPill: HTMLDivElement | null = null;
let installPill: HTMLDivElement | null = null;

// Web bootstrap loads before React. Keep the effective height for notices opened later.
let composerSpace = '0px';
if (typeof window !== 'undefined') {
  window.addEventListener('ds:composer-dock-height', (event) => {
    composerSpace = (event as CustomEvent<string | null>).detail ?? '0px';
    positionNotices();
  });
}

function positionNotices(): void {
  topPill?.style.setProperty('--ds-composer-space', composerSpace);
  pillStack?.style.setProperty('--ds-composer-space', composerSpace);
}

// Keep pending install/update actions intact, but out of both view and tab order while offline.
function syncStackVisibility(): void {
  if (pillStack) pillStack.hidden = Boolean(topPill?.isConnected || offlineOverlay?.isConnected);
  positionNotices();
}

function ensurePillStack(): HTMLDivElement {
  if (pillStack && pillStack.isConnected) return pillStack;
  const stack = document.createElement('div');
  stack.className = 'ds-webui-pill-stack';
  document.body.appendChild(stack);
  pillStack = stack;
  syncStackVisibility();
  return stack;
}

function dropPill(pill: HTMLElement | null): void {
  if (!pill) return;
  pill.remove();
  if (pillStack && pillStack.childElementCount === 0) {
    pillStack.remove();
    pillStack = null;
  }
}

export type TransferState = 'queued' | 'pending' | 'ready' | 'failed' | 'sent' | 'expired' | 'cancelled' | 'tooLarge' | 'folder';

/** Keep actionable failures on screen. Acknowledgement is limited to handoff, not downstream import. */
export function showFileTransfer(names: string[], retry: () => void, cancel: () => void) {
  ensureStyles();
  const en = english();
  const labels = en
    ? {
        queued: 'Queued', pending: 'Uploading', ready: 'Waiting', failed: 'Failed', sent: 'Sent',
        expired: 'Not sent', cancelled: 'Cancelled', tooLarge: 'Too large', folder: 'Folder skipped',
      }
    : {
        queued: '排队中', pending: '正在上传', ready: '等待交接', failed: '上传失败', sent: '已交接',
        expired: '未交接', cancelled: '已取消', tooLarge: '文件过大', folder: '已跳过目录',
      };
  const card = document.createElement('section');
  card.className = 'ds-webui-pill ds-webui-transfer';
  const status = document.createElement('strong');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  const list = document.createElement('ul');
  list.tabIndex = 0;
  list.setAttribute('aria-label', en ? 'File transfers' : '文件传输');
  const rows = names.map((name, index) => {
    const item = document.createElement('li');
    const file = document.createElement('span');
    file.textContent = name || (en ? 'File ' : '文件 ') + (index + 1);
    const state = document.createElement('span');
    item.append(file, state);
    list.append(item);
    return state;
  });
  const actions = document.createElement('footer');
  const returnFocus = document.activeElement;
  function dismiss() {
    const restore = card.contains(document.activeElement);
    dropPill(card);
    if (restore && returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
  }
  let busy = false;
  const close = createAction('', () => busy ? cancel() : dismiss());
  const retryButton = createAction(en ? 'Retry failed' : '重试失败项', retry);
  actions.append(close, retryButton);
  card.append(status, list, actions);
  ensurePillStack().prepend(card);
  function updateRow(index: number, state: TransferState): void {
    const row = rows[index]!;
    if (row.textContent !== labels[state]) row.textContent = labels[state];
    row.toggleAttribute('data-failed', state === 'failed' || state === 'tooLarge');
  }

  function updateProgress(done: number, count: number) {
    status.textContent = en ? `Preparing files · ${done} of ${count}` : `正在准备文件 · ${done} / ${count}`;
  }

  function updateBatch(states: TransferState[]): void {
    states.forEach((state, index) => updateRow(index, state));
    const sent = states.filter((state) => state === 'sent').length;
    const count = states.filter(state => state !== 'folder').length;
    const pending = states.filter(state => state === 'queued' || state === 'pending' || state === 'ready').length;
    busy = pending > 0;
    list.setAttribute('aria-busy', String(busy));
    const expired = states.includes('expired');
    const failed = states.filter(state => state === 'failed').length;
    if (busy) {
      updateProgress(0, pending);
    } else if (expired) {
      status.textContent = en ? 'Destination unavailable. Drop unsent files again.' : '原接收位置已不可用，请重新拖入未交接的文件';
    } else {
      const summary = en ? `Sent ${sent} of ${count}` : `已交接 ${sent} / ${count} 份文件`;
      const title = count ? [summary] : [];
      if (states.includes('cancelled')) title.push(en ? 'Transfer cancelled' : '传输已取消');
      if (failed) title.push(en ? `${failed} failed` : `${failed} 份上传失败`);
      if (states.includes('tooLarge')) title.push(en ? 'Choose a smaller file.' : '请选择更小的文件');
      if (states.includes('folder')) title.push(en ? 'Drop folders in the library or a chat.' : '请将目录拖入资料库或对话');
      status.textContent = title.join(' · ');
    }
    const focused = document.activeElement;
    close.textContent = busy ? (en ? 'Cancel' : '取消') : (en ? 'Dismiss' : '关闭');
    close.hidden = sent === states.length;
    retryButton.hidden = !failed || expired;
    retryButton.disabled = busy;
    actions.hidden = close.hidden && retryButton.hidden;
    if (focused === retryButton && retryButton.hidden && !close.hidden) close.focus({ preventScroll: true });
    if (sent === states.length) {
      if (focused === close || focused === retryButton) list.focus({ preventScroll: true });
      window.setTimeout(dismiss, 3000);
    }
  }

  // A panel shown after the drop can cover the original elementFromPoint.
  // Exclude our own notices only for the synchronous destination check.
  function withoutOverlay<T>(fn: () => T): T {
    const stack = pillStack;
    if (!stack || stack.hidden) return fn();
    stack.hidden = true;
    try { return fn(); } finally { stack.hidden = false; }
  }
  function waitForImport() {
    status.textContent = en ? 'An import is running. Retry when it finishes.' : '正在导入文件，请在导入完成后重试';
  }

  return { updateRow, updateBatch, updateProgress, withoutOverlay, waitForImport };
}

function isSwUpdateDismissed(): boolean {
  try {
    return window.sessionStorage?.getItem(SW_UPDATE_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function markSwUpdateDismissed(): void {
  try {
    window.sessionStorage?.setItem(SW_UPDATE_DISMISSED_KEY, '1');
  } catch {
    // 隐私模式或禁用存储时忽略
  }
}

/** Service Worker 有新版本：`[刷新启用]` 触发 SKIP_WAITING + 重载，`[稍后]` 收起并在本会话内不再复弹。 */
export function showSwUpdateAvailable(onReload: () => void): void {
  if (!hasDom()) return;
  if (isSwUpdateDismissed()) return;
  ensureStyles();
  if (swPill && swPill.isConnected) return;

  const pill = document.createElement('div');
  pill.className = 'ds-webui-pill';
  pill.id = 'ds-webui-sw-update';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');

  const text = document.createElement('span');
  text.className = 'ds-webui-text';
  text.textContent = english() ? 'Update available' : '应用已更新至新版本';

  pill.append(
    createDot('info'),
    text,
    createAction(english() ? 'Reload' : '刷新启用', onReload),
    createAction(english() ? 'Later' : '稍后', () => {
      markSwUpdateDismissed();
      dropPill(pill);
      swPill = null;
    }),
  );

  ensurePillStack().appendChild(pill);
  swPill = pill;
}

export function hideSwUpdateAvailable(): void {
  dropPill(swPill);
  swPill = null;
}

/** PWA 安装入口：`[安装为独立应用]` 调 `beforeinstallprompt`，`[暂不]` 永久关闭。 */
export function showPwaInstallOption(onInstall: (() => void) | null, onDismiss: () => void): void {
  if (!hasDom()) return;
  ensureStyles();
  if (installPill && installPill.isConnected) return;

  const pill = document.createElement('div');
  pill.className = 'ds-webui-pill';
  pill.id = 'ds-webui-pwa-install';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');

  const en = english();
  const dismiss = onInstall ? (en ? 'Not now' : '暂不') : (en ? 'Dismiss' : '关闭');
  if (onInstall) {
    pill.append(createDot('info'), createAction(en ? 'Install app' : '安装为独立应用', onInstall));
  } else {
    const help = document.createElement('span');
    help.className = 'ds-webui-text';
    help.textContent = en
      ? 'Installation failed. Try Install app or Add to Home Screen in your browser menu.'
      : '安装失败。请尝试从浏览器菜单选择「安装应用」或「添加到主屏幕」。';
    pill.style.borderRadius = '16px';
    pill.append(createDot('warning'), help);
  }
  pill.append(
    createAction(dismiss, () => {
      dropPill(pill);
      installPill = null;
      onDismiss();
    }),
  );

  ensurePillStack().appendChild(pill);
  installPill = pill;
}

export function hidePwaInstallOption(): void {
  dropPill(installPill);
  installPill = null;
}
