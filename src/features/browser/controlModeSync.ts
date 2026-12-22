/**
 * Browser Rust 权威运行时事件同步（ACR R2-10）
 *
 * Rust 为权威：`browser:control-mode-changed`（agent_claim / user_takeover / password_blocked）。
 * 本模块经 workbench eventHub 单订阅，把 controlMode / URL / title / history / close
 * 写回 sessionStore，避免 chrome 与 content Webview / Rust 权威漂移。
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  getState as getBrowserState,
  listDownloads,
  parseBrowserVideoState,
  parseControlMode,
  parsePendingHandoffInfo,
} from './browserApi';
import { browserMessages } from './browserMessages';
import {
  __resetClosedBrowserSessionsForTest,
  getBrowserSnapshotGeneration,
  hasPendingBrowserNavigation,
  invalidateBrowserNavigationSnapshot,
  isBrowserSessionClosed,
  markBrowserSessionClosed,
  readPersistedPendingHandoff,
  useBrowserSessionStore,
  writePersistedPendingHandoff,
} from './sessionStore';

/** 与 Rust `events::EVT_CONTROL_MODE_CHANGED` 对齐 */
export const BROWSER_CONTROL_MODE_CHANGED_EVENT = 'browser:control-mode-changed';
export const BROWSER_NAVIGATED_EVENT = 'browser:navigated';
export const BROWSER_NAVIGATION_BLOCKED_EVENT = 'browser:navigation-blocked';
export const BROWSER_TITLE_CHANGED_EVENT = 'browser:title-changed';
export const BROWSER_CLOSED_EVENT = 'browser:closed';
export const BROWSER_HANDOFF_UPDATED_EVENT = 'browser:handoff-updated';
export const BROWSER_TAB_SHARE_CHANGED_EVENT = 'browser:tab-share-changed';
export const BROWSER_TAB_OPENED_EVENT = 'browser:tab-opened';
/** Authenticated native content input; consumed by the Workbench browser shell. */
export const BROWSER_CONTENT_USER_INPUT_EVENT = 'browser:content-user-input';
/** Remote CDP screencast frames streamed to WebUI/Workbench browser viewport. */
export const BROWSER_SCREENCAST_FRAME_EVENT = 'browser:screencast-frame';
/** Remote CDP surface disconnected notification for WebUI reconnect banner. */
export const BROWSER_SURFACE_DISCONNECTED_EVENT = 'browser:surface-disconnected';
/** Completed browser download notification (Host forwarded & native channel). */
export const BROWSER_DOWNLOAD_FINISHED_EVENT = 'browser:download-finished';
export const BROWSER_NATIVE_DOWNLOAD_FINISHED_EVENT = 'dstu-browser://download-finished';
/** Context-menu learning actions emitted from native Electron WebContentsView. */
export const BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT = 'browser:context-menu-learning-action';
export const BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT =
  'dstu-browser://context-menu-learning-action';
/** Explicit prompt when local/private origin access is blocked and can be granted. */
export const BROWSER_LOCAL_ACCESS_REQUIRED_EVENT = 'browser:local-access-required';
/** Live HTML5 <video> state update emitted by host/native browser surface. */
export const BROWSER_VIDEO_STATE_CHANGED_EVENT = 'browser:video-state-changed';
export const BROWSER_NATIVE_VIDEO_STATE_CHANGED_EVENT = 'dstu-browser://video-state-changed';

const SAFE_LEARNING_DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.epub',
  '.docx',
  '.pptx',
  '.md',
  '.csv',
  '.ipynb',
]);

function extractFileExtension(filename: string): string {
  const trimmed = filename.trim().toLowerCase();
  const lastDot = trimmed.lastIndexOf('.');
  return lastDot >= 0 ? trimmed.slice(lastDot) : '';
}

function isLocalOrPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') {
    return true;
  }
  if (host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal')) {
    return true;
  }
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

function extractGrantableLocalOrigin(rawUrl: string, reason: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const reasonHintsLocal =
      /local|loopback|private|intranet|本地|内网/i.test(reason);
    if (!isLocalOrPrivateHostname(parsed.hostname) && !reasonHintsLocal) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export interface BrowserControlModeChangedPayload {
  sessionId?: string;
  session_id?: string;
  label?: string;
  controlMode?: string;
  control_mode?: string;
  reason?: string;
  at?: string;
}

interface BrowserRuntimePayload {
  sessionId?: string;
  session_id?: string;
  url?: string;
  title?: string;
  canGoBack?: boolean;
  can_go_back?: boolean;
  canGoForward?: boolean;
  can_go_forward?: boolean;
  loading?: boolean;
  reason?: string;
  currentUrl?: string;
  current_url?: string;
  historyIndex?: number;
  history_index?: number;
}

let unlisteners: Array<() => void> = [];
let refCount = 0;
let refreshGeneration = 0;
let downloadGeneration = 0;

function payloadSessionId(payload: BrowserRuntimePayload): string | undefined {
  return payload.sessionId ?? payload.session_id;
}

function matchesCurrentSession(sessionId: string | undefined): boolean {
  const current = useBrowserSessionStore.getState().sessionId;
  return !sessionId || !current || sessionId === current;
}

async function refreshRuntimeSnapshot(sessionId: string): Promise<void> {
  const generation = ++refreshGeneration;
  const startSnapshotGen = getBrowserSnapshotGeneration();
  try {
    const snapshot = await getBrowserState(sessionId);
    if (generation !== refreshGeneration) return;
    if (getBrowserSnapshotGeneration() !== startSnapshotGen) return;
    if (isBrowserSessionClosed(snapshot.sessionId)) return;
    const current = useBrowserSessionStore.getState();
    if (current.sessionId && current.sessionId !== sessionId) return;
    const syncAddressDraft = !current.addressDraft || current.addressDraft === current.currentUrl;
    if (snapshot.pendingHandoff) {
      writePersistedPendingHandoff(snapshot.pendingHandoff);
    }
    useBrowserSessionStore.setState({
      sessionId: snapshot.sessionId,
      currentUrl: snapshot.currentUrl,
      title: snapshot.title,
      canGoBack: snapshot.canGoBack,
      canGoForward: snapshot.canGoForward,
      controlMode: snapshot.controlMode,
      loading: snapshot.loading,
      history: snapshot.history,
      historyIndex: snapshot.historyIndex,
      agentAutomationSupported: snapshot.agentAutomationSupported,
      userTakeover: snapshot.userTakeover ?? false,
      takeoverReason: snapshot.takeoverReason ?? null,
      ...(snapshot.activeTabId !== undefined ? { activeTabId: snapshot.activeTabId } : {}),
      sharedTab: snapshot.sharedTab ?? null,
      pendingHandoff: snapshot.pendingHandoff ?? null,
      ...(snapshot.sessionId ? {} : { contentVisible: false }),
      ...(syncAddressDraft ? { addressDraft: snapshot.currentUrl === 'about:blank' ? '' : snapshot.currentUrl } : {}),
    });
  } catch {
    // close / gate 变化可能先于刷新返回；closed 事件或下一次 hydrate 负责收敛。
  }
}

function applyControlModePayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as BrowserControlModeChangedPayload;
  const modeRaw = p.controlMode ?? p.control_mode;
  const mode = parseControlMode(modeRaw);
  const sessionId = p.sessionId ?? p.session_id;
  if (isBrowserSessionClosed(sessionId)) return;

  const state = useBrowserSessionStore.getState();
  // 无活跃 session 时仍接受权威态（开窗瞬间 claim 可能早于 hydrate）
  if (sessionId && state.sessionId && sessionId !== state.sessionId) {
    return;
  }

  const isTakeoverReason =
    mode === 'user' &&
    typeof p.reason === 'string' &&
    (p.reason === 'user_takeover' ||
      p.reason === 'password_blocked' ||
      p.reason === 'trusted_content_input' ||
      p.reason === 'user_navigation');
  const isAgentClaimOrResume =
    mode === 'agent' &&
    (p.reason === 'user_resume' || p.reason === 'agent_claim' || !p.reason);

  if (!hasPendingBrowserNavigation()) {
    invalidateBrowserNavigationSnapshot();
  }
  refreshGeneration += 1;
  if (isAgentClaimOrResume) {
    writePersistedPendingHandoff(null);
  }

  useBrowserSessionStore.setState({
    controlMode: mode,
    ...(isTakeoverReason
      ? { userTakeover: true, takeoverReason: p.reason ?? 'user_takeover', endedHandoffNotice: false }
      : {}),
    ...(isAgentClaimOrResume
      ? { userTakeover: false, takeoverReason: null, pendingHandoff: null, endedHandoffNotice: false }
      : {}),
  });
  // takeOver is the first step of user navigation. A snapshot here still
  // describes the previous page and would turn off the stop control.
  if (sessionId && !hasPendingBrowserNavigation()) {
    void refreshRuntimeSnapshot(sessionId);
  }
}

function applyNavigatedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as BrowserRuntimePayload;
  const sessionId = payloadSessionId(p);
  if (!sessionId && !useBrowserSessionStore.getState().sessionId) return;
  if (isBrowserSessionClosed(sessionId)) return;
  if (!matchesCurrentSession(sessionId)) return;

  const state = useBrowserSessionStore.getState();
  const nextUrl = typeof p.url === 'string' ? p.url : state.currentUrl;
  const syncAddressDraft = !state.addressDraft || state.addressDraft === state.currentUrl;
  useBrowserSessionStore.setState({
    ...(sessionId ? { sessionId } : {}),
    documentRevision: (state.documentRevision ?? 0) + 1,
    currentUrl: nextUrl,
    title: typeof p.title === 'string' ? p.title : state.title,
    canGoBack: p.canGoBack ?? p.can_go_back ?? state.canGoBack,
    canGoForward: p.canGoForward ?? p.can_go_forward ?? state.canGoForward,
    loading: typeof p.loading === 'boolean' ? p.loading : state.loading,
    ...(syncAddressDraft ? { addressDraft: nextUrl === 'about:blank' ? '' : nextUrl } : {}),
  });
  if (sessionId) void refreshRuntimeSnapshot(sessionId);
}

function applyNavigationBlockedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as BrowserRuntimePayload;
  const sessionId = payloadSessionId(p);
  if (!sessionId && !useBrowserSessionStore.getState().sessionId) return;
  if (isBrowserSessionClosed(sessionId)) return;
  if (!matchesCurrentSession(sessionId)) return;

  const reason = typeof p.reason === 'string' ? p.reason.trim() : '';
  const url = typeof p.url === 'string' ? p.url.trim() : '';
  const currentUrl = p.currentUrl ?? p.current_url;
  const detail = reason || url || browserMessages.securityPolicy();
  const message = browserMessages.navigationBlocked(detail);
  invalidateBrowserNavigationSnapshot();
  refreshGeneration += 1;
  const state = useBrowserSessionStore.getState();
  const rollbackDraft =
    typeof currentUrl === 'string' &&
    (!state.addressDraft || state.addressDraft === state.currentUrl || state.addressDraft === url);
  const grantableOrigin = extractGrantableLocalOrigin(url, reason);
  useBrowserSessionStore.setState({
    ...(sessionId ? { sessionId } : {}),
    ...(typeof currentUrl === 'string' ? { currentUrl } : {}),
    ...(typeof p.title === 'string' ? { title: p.title } : {}),
    canGoBack: p.canGoBack ?? p.can_go_back ?? state.canGoBack,
    canGoForward: p.canGoForward ?? p.can_go_forward ?? state.canGoForward,
    historyIndex: p.historyIndex ?? p.history_index ?? state.historyIndex,
    ...(rollbackDraft ? { addressDraft: currentUrl === 'about:blank' ? '' : currentUrl } : {}),
    pendingAnchorReveal: null,
    loading: false,
    lastError: message,
    error: message,
    ...(grantableOrigin
      ? {
          pendingLocalOriginPrompt: {
            origin: grantableOrigin,
            url,
            reason: detail,
            sessionId: sessionId ?? state.sessionId ?? null,
          },
        }
      : {}),
  });
  if (sessionId) void refreshRuntimeSnapshot(sessionId);
}

function applyTitlePayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as BrowserRuntimePayload;
  const sessionId = payloadSessionId(p);
  if (!sessionId && !useBrowserSessionStore.getState().sessionId) return;
  if (isBrowserSessionClosed(sessionId)) return;
  if (!matchesCurrentSession(sessionId)) return;
  if (typeof p.title === 'string') {
    const state = useBrowserSessionStore.getState();
    const history = state.history.map((entry, index) =>
      index === state.historyIndex ? { ...entry, title: p.title } : entry,
    );
    useBrowserSessionStore.setState({ title: p.title, history });
  }
}

function applyClosedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const sessionId = payloadSessionId(payload as BrowserRuntimePayload);
  if (!sessionId) return;
  markBrowserSessionClosed(sessionId);

  const currentSessionId = useBrowserSessionStore.getState().sessionId;
  if (!currentSessionId && hasPendingBrowserNavigation()) {
    // An open_session may not have returned its ID yet. Do not let an old
    // session's delayed close cancel that request; runNav matches the eventual
    // response against the closed-ID registry before applying it.
    return;
  }
  if (!currentSessionId) return;
  if (sessionId !== currentSessionId) return;
  const hadPendingHandoff =
    useBrowserSessionStore.getState().pendingHandoff !== null ||
    readPersistedPendingHandoff()?.browserSessionId === sessionId;
  refreshGeneration += 1;
  useBrowserSessionStore.getState().reset();
  if (hadPendingHandoff) {
    useBrowserSessionStore.setState({ endedHandoffNotice: true });
  }
}

function applyHandoffUpdatedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as { sessionId?: string; handoff?: unknown };
  if (isBrowserSessionClosed(p.sessionId)) return;
  if (!matchesCurrentSession(p.sessionId)) return;
  const parsed = parsePendingHandoffInfo(p.handoff);
  if (!parsed) return;
  if (!hasPendingBrowserNavigation()) {
    invalidateBrowserNavigationSnapshot();
  }
  refreshGeneration += 1;
  writePersistedPendingHandoff(parsed);
  useBrowserSessionStore.setState({
    userTakeover: true,
    takeoverReason: parsed.reason,
    pendingHandoff: parsed,
    endedHandoffNotice: false,
  });
}

function applyTabShareChangedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as { sessionId?: string };
  if (!p.sessionId || isBrowserSessionClosed(p.sessionId)) return;
  if (!matchesCurrentSession(p.sessionId)) return;
  void refreshRuntimeSnapshot(p.sessionId);
}

function applyScreencastFramePayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as {
    sessionId?: unknown;
    frameSeq?: unknown;
    data?: unknown;
    dataBase64?: unknown;
    mimeType?: unknown;
    width?: unknown;
    height?: unknown;
    timestamp?: unknown;
  };
  if (typeof p.sessionId === 'string' && p.sessionId !== '' && !matchesCurrentSession(p.sessionId)) {
    return;
  }
  const data = typeof p.data === 'string' && p.data.length > 0
    ? p.data
    : typeof p.dataBase64 === 'string' && p.dataBase64.length > 0
      ? p.dataBase64
      : null;
  if (!data) return;
  const mimeType = p.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
  const width = typeof p.width === 'number' && Number.isFinite(p.width) && p.width > 0 ? p.width : 1280;
  const height = typeof p.height === 'number' && Number.isFinite(p.height) && p.height > 0 ? p.height : 720;
  const timestamp = typeof p.timestamp === 'number' && Number.isFinite(p.timestamp) ? p.timestamp : Date.now();
  const frameSeq = typeof p.frameSeq === 'number' && Number.isFinite(p.frameSeq) ? p.frameSeq : undefined;
  const frameSessionId = typeof p.sessionId === 'number' ? p.sessionId : undefined;
  useBrowserSessionStore.setState({
    screencastFrame: {
      data,
      mimeType,
      width,
      height,
      timestamp,
      ...(frameSeq != null ? { frameSeq } : {}),
      ...(frameSessionId != null ? { sessionId: frameSessionId } : {}),
    },
    cachedSurfaceSnapshotUrl: `data:${mimeType};base64,${data}`,
    remoteDisconnected: false,
    remoteDisconnectReason: null,
  });
}

function applySurfaceDisconnectedPayload(payload: unknown): void {
  const p = payload && typeof payload === 'object'
    ? (payload as { sessionId?: string; session_id?: string; reason?: string })
    : {};
  const sessionId = p.sessionId ?? p.session_id;
  if (sessionId && !matchesCurrentSession(sessionId)) return;
  useBrowserSessionStore.setState({
    remoteDisconnected: true,
    remoteDisconnectReason: typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : null,
  });
}

// Electron emits the URL and original filename before the host has finished
// processing the file. Only the host manifest can supply an importable ID.
async function resolveNativeDownload(
  sessionId: string, url: string, filename: string, bytes: unknown, generation: number,
): Promise<void> {
  const receivedAt = Date.now();
  const current = () => generation === downloadGeneration &&
    useBrowserSessionStore.getState().sessionId === sessionId && !isBrowserSessionClosed(sessionId);
  for (const delay of [0, 150, 350, 750, 1500, 3000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (!current()) return;
    const rows = await listDownloads(sessionId);
    if (!current() || !Array.isArray(rows)) return;
    const matches = rows.filter((row) =>
      row.browserSessionId === sessionId && row.url === url &&
      (row.filename === filename || row.filename.replace(/^[0-9a-f]{8}-/i, '') === filename) &&
      (row.state !== 'completed' || (row.finishedAt && Date.parse(row.finishedAt) >= receivedAt - 3000)),
    );
    if (matches.length > 1) return;
    const row = matches[0];
    if (!row || row.state === 'processing' || row.state === 'started') continue;
    if (row.state !== 'completed' || !row.id || (typeof bytes === 'number' && row.sizeBytes !== bytes)) return;
    applyDownloadFinishedPayload({ ...row, filename });
    return;
  }
}

function applyDownloadFinishedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as Record<string, unknown>;
  const sessionId =
    typeof p.browserSessionId === 'string'
      ? p.browserSessionId
      : typeof p.browser_session_id === 'string'
        ? p.browser_session_id
        : typeof p.sessionId === 'string'
          ? p.sessionId
          : typeof p.session_id === 'string'
            ? p.session_id
            : undefined;
  if (sessionId && isBrowserSessionClosed(sessionId)) return;
  if (sessionId && !matchesCurrentSession(sessionId)) return;
  const state = typeof p.state === 'string' ? p.state.toLowerCase() : 'completed';
  if (state !== 'completed' || p.success === false) return;
  const downloadId =
    typeof p.downloadId === 'string'
      ? p.downloadId
      : typeof p.download_id === 'string'
        ? p.download_id
        : typeof p.id === 'string'
          ? p.id
          : '';
  const filename =
    typeof p.filename === 'string'
      ? p.filename.trim()
      : typeof p.fileName === 'string'
        ? p.fileName.trim()
        : '';
  if (!filename) return;
  const extension = extractFileExtension(filename);
  if (!SAFE_LEARNING_DOCUMENT_EXTENSIONS.has(extension)) return;
  const url = typeof p.url === 'string' ? p.url : undefined;
  if (!downloadId) {
    const active = useBrowserSessionStore.getState().sessionId;
    if (active && url && p.success === true) {
      void resolveNativeDownload(active, url, filename, p.receivedBytes, ++downloadGeneration)
        .catch(() => { /* Older hosts may lack a download manifest. Never guess an ID. */ });
    }
    return;
  }
  downloadGeneration += 1;
  const sizeBytes =
    typeof p.sizeBytes === 'number'
      ? p.sizeBytes
      : typeof p.size_bytes === 'number'
        ? p.size_bytes
        : null;
  const finishedAt =
    typeof p.finishedAt === 'string'
      ? p.finishedAt
      : typeof p.finished_at === 'string'
        ? p.finished_at
        : null;
  useBrowserSessionStore.setState({
    pendingDownloadNotice: {
      downloadId,
      browserSessionId: sessionId ?? useBrowserSessionStore.getState().sessionId ?? null,
      filename,
      extension,
      url,
      sizeBytes,
      finishedAt,
    },
  });
}

function applyLocalAccessRequiredPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as Record<string, unknown>;
  const sessionId =
    typeof p.sessionId === 'string'
      ? p.sessionId
      : typeof p.session_id === 'string'
        ? p.session_id
        : undefined;
  if (sessionId && !matchesCurrentSession(sessionId)) return;
  const url = typeof p.url === 'string' ? p.url.trim() : '';
  const rawOrigin = typeof p.origin === 'string' ? p.origin.trim() : '';
  const reason =
    typeof p.reason === 'string' && p.reason.trim()
      ? p.reason.trim()
      : browserMessages.securityPolicy();
  const origin = rawOrigin || extractGrantableLocalOrigin(url, reason) || '';
  if (!origin) return;
  useBrowserSessionStore.setState({
    pendingLocalOriginPrompt: {
      origin,
      url: url || origin,
      reason,
      sessionId: sessionId ?? useBrowserSessionStore.getState().sessionId ?? null,
    },
  });
}

function applyVideoStateChangedPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as Record<string, unknown>;
  const sessionId =
    typeof p.sessionId === 'string'
      ? p.sessionId
      : typeof p.session_id === 'string'
        ? p.session_id
        : undefined;
  if (sessionId && isBrowserSessionClosed(sessionId)) return;
  if (sessionId && !matchesCurrentSession(sessionId)) return;
  const parsed = parseBrowserVideoState(p);
  useBrowserSessionStore.setState({
    activeVideo: parsed.hasVideo ? parsed : null,
  });
}

/**
 * 订阅 ControlMode 权威事件。可重入：挂载计数，末次 dispose 才拆监听。
 */
function subscribeHostEvent(
  eventName: string,
  handler: (payload: unknown) => void,
): () => void {
  let cancelled = false;
  let unlisten: UnlistenFn | null = null;
  void Promise.resolve(
    listen(eventName, (event) => {
      if (!cancelled) {
        handler(event.payload);
      }
    }),
  )
    .then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      // Ignore missing native event bridge in isolated test environments.
    });

  return () => {
    if (cancelled) return;
    cancelled = true;
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
  };
}

export function ensureBrowserControlModeSync(): () => void {
  refCount += 1;
  if (unlisteners.length === 0) {
    unlisteners = [
      subscribeHostEvent(BROWSER_CONTROL_MODE_CHANGED_EVENT, applyControlModePayload),
      subscribeHostEvent(BROWSER_NAVIGATED_EVENT, applyNavigatedPayload),
      subscribeHostEvent(BROWSER_NAVIGATION_BLOCKED_EVENT, applyNavigationBlockedPayload),
      subscribeHostEvent(BROWSER_TITLE_CHANGED_EVENT, applyTitlePayload),
      subscribeHostEvent(BROWSER_CLOSED_EVENT, applyClosedPayload),
      subscribeHostEvent(BROWSER_SCREENCAST_FRAME_EVENT, applyScreencastFramePayload),
      subscribeHostEvent(BROWSER_SURFACE_DISCONNECTED_EVENT, applySurfaceDisconnectedPayload),
      subscribeHostEvent(BROWSER_HANDOFF_UPDATED_EVENT, applyHandoffUpdatedPayload),
      subscribeHostEvent(BROWSER_TAB_SHARE_CHANGED_EVENT, applyTabShareChangedPayload),
      subscribeHostEvent(BROWSER_TAB_OPENED_EVENT, (payload) => {
        if (!payload || typeof payload !== 'object') return;
        const sessionId = payloadSessionId(payload as BrowserRuntimePayload);
        const state = useBrowserSessionStore.getState();
        if (sessionId && sessionId === state.sessionId) void state.refreshTabs();
      }),
      subscribeHostEvent(BROWSER_DOWNLOAD_FINISHED_EVENT, applyDownloadFinishedPayload),
      subscribeHostEvent(BROWSER_NATIVE_DOWNLOAD_FINISHED_EVENT, applyDownloadFinishedPayload),
      subscribeHostEvent(BROWSER_LOCAL_ACCESS_REQUIRED_EVENT, applyLocalAccessRequiredPayload),
      subscribeHostEvent(BROWSER_VIDEO_STATE_CHANGED_EVENT, applyVideoStateChangedPayload),
      subscribeHostEvent(BROWSER_NATIVE_VIDEO_STATE_CHANGED_EVENT, applyVideoStateChangedPayload),
    ];
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    refCount = Math.max(0, refCount - 1);
    if (refCount === 0 && unlisteners.length > 0) {
      downloadGeneration += 1;
      for (const dispose of unlisteners) dispose();
      unlisteners = [];
    }
  };
}

/** 单测：直接喂事件载荷 */
export function __applyControlModePayloadForTest(payload: unknown): void {
  applyControlModePayload(payload);
}

export function __applyNavigatedPayloadForTest(payload: unknown): void {
  applyNavigatedPayload(payload);
}

export function __applyNavigationBlockedPayloadForTest(payload: unknown): void {
  applyNavigationBlockedPayload(payload);
}

export function __applyTitlePayloadForTest(payload: unknown): void {
  applyTitlePayload(payload);
}

export function __applyClosedPayloadForTest(payload: unknown): void {
  applyClosedPayload(payload);
}

export function __applyScreencastFramePayloadForTest(payload: unknown): void {
  applyScreencastFramePayload(payload);
}

export function __applyDownloadFinishedPayloadForTest(payload: unknown): void {
  applyDownloadFinishedPayload(payload);
}

export function __applyLocalAccessRequiredPayloadForTest(payload: unknown): void {
  applyLocalAccessRequiredPayload(payload);
}

export function __applyVideoStateChangedPayloadForTest(payload: unknown): void {
  applyVideoStateChangedPayload(payload);
}

/** 单测：重置订阅计数 */
export function __resetControlModeSyncForTest(): void {
  for (const dispose of unlisteners) dispose();
  unlisteners = [];
  refCount = 0;
  refreshGeneration = 0;
  downloadGeneration += 1;
  __resetClosedBrowserSessionsForTest();
}
