/**
 * Browser Tauri command 封装（B2a）
 *
 * 历史权威在 Rust；本层只做 invoke + 载荷归一化。
 * 命令参数扁平 camelCase，与 `cmd/browser.rs` 对齐。
 */
import { invoke } from '@tauri-apps/api/core';

import { browserMessages } from './browserMessages';
import { assertBrowserLaunchable, BrowserGateClosedError } from './gates';
import type {
  BrowserCaptureRegionRect,
  BrowserCommandName,
  BrowserControlMode,
  BrowserDownloadObservation,
  BrowserExtractContentOptions,
  BrowserExtractedContent,
  BrowserGrantLocalAccessResult,
  BrowserHandleDialogResult,
  BrowserHistoryEntry,
  BrowserHostFacts,
  BrowserHostFactsBlockedNavigation,
  BrowserHostFactsScreenshot,
  BrowserImportDownloadResult,
  BrowserLocalAccessScope,
  BrowserPendingHandoffInfo,
  BrowserRegionCaptureResult,
  BrowserRemoteInputEvent,
  BrowserResumeAgentControlResult,
  BrowserSavePageResult,
  BrowserSessionSnapshot,
  BrowserSharedTabInfo,
  BrowserSurfaceBounds,
  BrowserSurfaceHostMode,
  BrowserTabInfo,
  BrowserVideoControlOptions,
  BrowserVideoMomentCaptureResult,
  BrowserVideoState,
} from './types';

export class BrowserApiError extends Error {
  readonly code: string;
  readonly command: BrowserCommandName | string;

  constructor(command: BrowserCommandName | string, message: string, code = 'BROWSER_API_ERROR') {
    super(message);
    this.name = 'BrowserApiError';
    this.command = command;
    this.code = code;
  }
}

async function ensureGatesOpen(command: BrowserCommandName): Promise<void> {
  try {
    await assertBrowserLaunchable();
  } catch (err) {
    if (err instanceof BrowserGateClosedError) {
      throw new BrowserApiError(command, err.message, err.code);
    }
    throw err;
  }
}

function rawMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>;
    if (typeof o.message === 'string') return o.message;
    if (typeof o.error === 'string') return o.error;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 识别「命令未注册 / 未接线」类错误，给出可展示文案 */
export function isCommandMissingError(err: unknown): boolean {
  const msg = rawMessage(err).toLowerCase();
  return (
    msg.includes('command') &&
    (msg.includes('not found') ||
      msg.includes('not allowed') ||
      msg.includes('does not exist') ||
      msg.includes('unknown') ||
      msg.includes('未找到') ||
      msg.includes('不存在'))
  );
}

/** Map Rust/English gate internals to user-facing copy in the current UI language. */
export function localizeBrowserGateMessage(message: string): string {
  const raw = message.trim();
  if (!raw) return raw;
  const withoutGenericPrefix = raw
    .replace(/^(?:(?:Validation error|Runtime error|Browser error|Error)\s*:\s*)+/i, '')
    .trim();
  const stripped = withoutGenericPrefix.replace(/^GATES_CLOSED:\s*/i, '').trim();
  const lower = stripped.toLowerCase();
  const hasActionableRemoteSetupHint =
    lower.includes('ds_browser_cdp_url') ||
    lower.includes('ds_browser_auto_launch') ||
    lower.includes('workbenchbrowsercdpurl') ||
    lower.includes('127.0.0.1:9222') ||
    lower.includes('chromium');
  if (hasActionableRemoteSetupHint) {
    // 保留后端返回的精确远程浏览器配置与排障指引，避免被笼统文案吞掉。
    return stripped;
  }
  if (
    lower.includes('remote cdp') ||
    lower.includes('webui mode') ||
    lower.includes('web ui mode') ||
    (lower.includes('managed browser') && lower.includes('not configured')) ||
    (lower.includes('browser runtime') &&
      (lower.includes('not configured') ||
        lower.includes('not attached') ||
        lower.includes('unavailable'))) ||
    /^UNSUPPORTED:/i.test(withoutGenericPrefix) ||
    lower.startsWith('unsupported:')
  ) {
    return browserMessages.webuiRuntimeUnavailable();
  }
  if (lower.includes('workbenchmode') || lower.includes('workbench mode')) {
    return browserMessages.needWorkbench();
  }
  if (lower.includes('workbenchbrowserenabled') || lower.includes('browserenabled')) {
    return browserMessages.needBrowserEnabled();
  }
  if (lower.includes('ui.workbench_browser') || lower.includes('feature flag')) {
    return browserMessages.flagDisabled();
  }
  if (/^GATES_CLOSED:/i.test(withoutGenericPrefix) || lower.startsWith('browser disabled')) {
    return browserMessages.disabled();
  }
  if (/^USER_TAKEOVER:/i.test(withoutGenericPrefix) || lower.startsWith('user_takeover')) {
    return browserMessages.userTakeoverBlocked();
  }
  if (/^HANDOFF_NOT_PENDING:/i.test(withoutGenericPrefix) || lower.startsWith('handoff_not_pending')) {
    return browserMessages.handbackNotPending();
  }
  if (/^NAVIGATION_BLOCKED:/i.test(withoutGenericPrefix) || lower.startsWith('navigation_blocked')) {
    return browserMessages.handbackOriginBlocked();
  }
  return raw;
}

export function toBrowserApiError(
  command: BrowserCommandName | string,
  err: unknown,
): BrowserApiError {
  if (err instanceof BrowserApiError) return err;
  const msg = rawMessage(err);
  if (isCommandMissingError(err)) {
    return new BrowserApiError(
      command,
      browserMessages.commandMissing(command),
      'BROWSER_COMMAND_MISSING',
    );
  }
  const structuredCode = msg.match(/^([A-Z][A-Z0-9_]+):/)?.[1];
  const localized = localizeBrowserGateMessage(msg);
  return new BrowserApiError(
    command,
    localized || browserMessages.commandFailed(command),
    structuredCode ?? 'BROWSER_API_ERROR',
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function pickBool(obj: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'boolean') return v;
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** 归一 ControlMode（Rust enum / camel / snake → 'user' | 'agent'） */
export function parseControlMode(raw: unknown): BrowserControlMode {
  if (typeof raw !== 'string') return 'user';
  const normalized = raw.toLowerCase();
  return normalized === 'agent' ? 'agent' : 'user';
}

/** Fail-safe to detached for older/unknown backend payloads. */
export function parseBrowserSurfaceHostMode(raw: unknown): BrowserSurfaceHostMode {
  const resolveMode = (value: string | undefined): BrowserSurfaceHostMode => {
    const normalized = value?.toLowerCase();
    if (
      normalized === 'embedded' ||
      normalized === 'remote' ||
      normalized === 'headless' ||
      normalized === 'unsupported'
    ) {
      return normalized;
    }
    return 'detached';
  };
  if (typeof raw === 'string') return resolveMode(raw);
  const obj = asRecord(raw);
  const mode = obj ? pickString(obj, 'hostMode', 'host_mode', 'mode') : undefined;
  return resolveMode(mode);
}

export function parseBrowserTabInfo(raw: unknown): BrowserTabInfo | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const tabId = pickString(obj, 'tabId', 'tab_id', 'id');
  if (!tabId) return null;
  return {
    tabId,
    url: pickString(obj, 'url') ?? '',
    title: pickString(obj, 'title') ?? '',
    active: pickBool(obj, 'active') ?? false,
    faviconUrl: pickString(obj, 'faviconUrl', 'favicon_url', 'favIconUrl') ?? null,
    loading: pickBool(obj, 'loading', 'isLoading', 'is_loading') ?? false,
  };
}

function parseHistoryEntry(raw: unknown): BrowserHistoryEntry | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const url = pickString(obj, 'url');
  if (!url) return null;
  return {
    url,
    title: pickString(obj, 'title') ?? null,
    visitedAt: pickString(obj, 'visitedAt', 'visited_at') ?? null,
    seq: pickNumber(obj, 'seq'),
  };
}

const DEFAULT_SEARCH_ENGINE_TEMPLATE = 'https://www.bing.com/search?q={{query}}';

function looksLikeLocalAddress(input: string): boolean {
  return (
    /^localhost(?::\d+)?(?:[/?#].*)?$/i.test(input) ||
    /^127(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#].*)?$/.test(input) ||
    /^\[::1\](?::\d+)?(?:[/?#].*)?$/.test(input)
  );
}

function looksLikeHostOrIp(input: string): boolean {
  if (/\s/.test(input)) return false;
  if (looksLikeLocalAddress(input)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#].*)?$/.test(input)) return true;
  if (/^\[[0-9a-fA-F:]+\](?::\d+)?(?:[/?#].*)?$/.test(input)) return true;
  // 合法域名需含点且顶级域至少 2 个 ASCII 字母（排除中文关键词或带空格自然语言）
  return /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}(?::\d+)?(?:[/?#].*)?$/.test(input);
}

/**
 * 地址栏输入双路由：
 * - 已有 scheme（http/https/about 等）保持原样（由后端安全策略最终裁决）；
 * - 合法域名 / IP / localhost 自动补全协议；
 * - 自然语言或中文搜索关键词路由至搜索引擎，避免拼成非法 `https://中文`。
 */
export function normalizeNavigationInput(
  input: string,
  searchEngineTemplate = DEFAULT_SEARCH_ENGINE_TEMPLATE,
): string {
  const trimmed = input.trim();
  if (!trimmed) return trimmed;
  if (looksLikeLocalAddress(trimmed)) {
    return `http://${trimmed}`;
  }
  // A dotted hostname with a numeric port also matches the scheme grammar.
  if (looksLikeHostOrIp(trimmed)) {
    return `https://${trimmed}`;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  const encoded = encodeURIComponent(trimmed);
  return searchEngineTemplate.includes('{{query}}')
    ? searchEngineTemplate.replace('{{query}}', encoded)
    : `${searchEngineTemplate}${encoded}`;
}

function parseSharedTabInfo(raw: unknown): BrowserSharedTabInfo | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const chatSessionId = pickString(obj, 'chatSessionId', 'chat_session_id');
  const browserSessionId = pickString(obj, 'browserSessionId', 'browser_session_id');
  const tabId = pickString(obj, 'tabId', 'tab_id');
  const origin = pickString(obj, 'origin');
  if (!chatSessionId || !browserSessionId || !tabId || !origin) return null;
  const kindRaw = pickString(obj, 'kind');
  const kind: BrowserSharedTabInfo['kind'] =
    kindRaw === 'agent_session' ? 'agent_session' : 'user_tab';
  return {
    kind,
    chatSessionId,
    browserSessionId,
    tabId,
    origin,
    title: pickString(obj, 'title') ?? '',
    grantedAt: pickString(obj, 'grantedAt', 'granted_at') ?? '',
    refEpoch: pickNumber(obj, 'refEpoch', 'ref_epoch') ?? 1,
  };
}

export function parsePendingHandoffInfo(raw: unknown): BrowserPendingHandoffInfo | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const handoffId = pickString(obj, 'handoffId', 'handoff_id');
  const browserSessionId = pickString(obj, 'browserSessionId', 'browser_session_id');
  if (!handoffId || !browserSessionId) return null;
  return {
    handoffId,
    browserSessionId,
    chatSessionId: pickString(obj, 'chatSessionId', 'chat_session_id') ?? null,
    messageId: pickString(obj, 'messageId', 'message_id') ?? null,
    variantId: pickString(obj, 'variantId', 'variant_id') ?? null,
    blockId: pickString(obj, 'blockId', 'block_id') ?? null,
    toolCallId: pickString(obj, 'toolCallId', 'tool_call_id') ?? null,
    tabId: pickString(obj, 'tabId', 'tab_id') ?? null,
    origin: pickString(obj, 'origin') ?? null,
    reason: pickString(obj, 'reason') ?? 'user_takeover',
    createdAt: pickString(obj, 'createdAt', 'created_at') ?? '',
  };
}

/** 将 Rust DTO（camel / snake；id/url 别名）归一为前端快照 */
export function parseBrowserSessionSnapshot(
  raw: unknown,
  fallback?: Partial<BrowserSessionSnapshot>,
): BrowserSessionSnapshot {
  // get_state 可能返回 null（无活跃 session）
  if (raw == null) {
    return {
      sessionId: fallback?.sessionId ?? null,
      currentUrl: fallback?.currentUrl ?? '',
      title: fallback?.title ?? '',
      canGoBack: fallback?.canGoBack ?? false,
      canGoForward: fallback?.canGoForward ?? false,
      controlMode: fallback?.controlMode ?? 'user',
      loading: fallback?.loading ?? false,
      history: fallback?.history ?? [],
      historyIndex: fallback?.historyIndex ?? -1,
      agentAutomationSupported: fallback?.agentAutomationSupported ?? false,
      error: fallback?.error ?? null,
      userTakeover: fallback?.userTakeover ?? false,
      takeoverReason: fallback?.takeoverReason ?? null,
      activeTabId: fallback?.activeTabId ?? null,
      refEpoch: fallback?.refEpoch ?? 1,
      sharedTab: fallback?.sharedTab ?? null,
      pendingHandoff: fallback?.pendingHandoff ?? null,
    };
  }

  const obj = asRecord(raw) ?? {};
  const historyRaw = obj.history;
  const history: BrowserHistoryEntry[] = Array.isArray(historyRaw)
    ? historyRaw.map(parseHistoryEntry).filter((e): e is BrowserHistoryEntry => !!e)
    : (fallback?.history ?? []);

  const sessionId =
    pickString(obj, 'sessionId', 'session_id', 'id') ?? fallback?.sessionId ?? null;

  const controlRaw =
    pickString(obj, 'controlMode', 'control_mode', 'controlOwner', 'control_owner') ??
    // Rust enum 默认 serde 可能是 "User"/"Agent"
    (typeof obj.controlMode === 'string' ? obj.controlMode : undefined) ??
    (typeof obj.control_mode === 'string' ? obj.control_mode : undefined);

  const hasSharedTabKey = 'sharedTab' in obj || 'shared_tab' in obj;
  const sharedTab = hasSharedTabKey
    ? parseSharedTabInfo(obj.sharedTab ?? obj.shared_tab)
    : (fallback?.sharedTab ?? null);
  const hasPendingHandoffKey = 'pendingHandoff' in obj || 'pending_handoff' in obj;
  const pendingHandoff = hasPendingHandoffKey
    ? parsePendingHandoffInfo(obj.pendingHandoff ?? obj.pending_handoff)
    : (fallback?.pendingHandoff ?? null);

  return {
    sessionId: sessionId && sessionId.length > 0 ? sessionId : null,
    currentUrl: pickString(obj, 'currentUrl', 'current_url', 'url') ?? fallback?.currentUrl ?? '',
    title: pickString(obj, 'title', 'currentTitle', 'current_title') ?? fallback?.title ?? '',
    canGoBack: pickBool(obj, 'canGoBack', 'can_go_back') ?? fallback?.canGoBack ?? false,
    canGoForward:
      pickBool(obj, 'canGoForward', 'can_go_forward') ?? fallback?.canGoForward ?? false,
    controlMode: parseControlMode(controlRaw ?? fallback?.controlMode),
    loading: pickBool(obj, 'loading', 'isLoading', 'is_loading') ?? fallback?.loading ?? false,
    history,
    historyIndex:
      pickNumber(obj, 'historyIndex', 'history_index') ?? fallback?.historyIndex ?? -1,
    agentAutomationSupported:
      pickBool(obj, 'agentAutomationSupported', 'agent_automation_supported') ??
      fallback?.agentAutomationSupported ??
      false,
    error: pickString(obj, 'error', 'lastError', 'last_error') ?? fallback?.error ?? null,
    userTakeover:
      pickBool(obj, 'userTakeover', 'user_takeover') ?? fallback?.userTakeover ?? false,
    takeoverReason:
      pickString(obj, 'takeoverReason', 'takeover_reason') ?? fallback?.takeoverReason ?? null,
    activeTabId: pickString(obj, 'activeTabId', 'active_tab_id') ?? fallback?.activeTabId ?? null,
    refEpoch: pickNumber(obj, 'refEpoch', 'ref_epoch') ?? fallback?.refEpoch ?? 1,
    sharedTab,
    pendingHandoff,
  };
}

async function invokeBrowser<T>(
  command: BrowserCommandName,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return args === undefined
      ? await invoke<T>(command)
      : await invoke<T>(command, args);
  } catch (err) {
    throw toBrowserApiError(command, err);
  }
}

async function invokeState(
  command: BrowserCommandName,
  args?: Record<string, unknown>,
): Promise<BrowserSessionSnapshot> {
  const raw = await invokeBrowser<unknown>(command, args);
  return parseBrowserSessionSnapshot(raw);
}

export async function openSession(
  url?: string,
  opts?: { fromAgent?: boolean },
): Promise<BrowserSessionSnapshot> {
  await ensureGatesOpen('browser_open_session');
  const normalized = url ? normalizeNavigationInput(url) : 'https://example.com';
  return invokeState('browser_open_session', {
    url: normalized,
    ...(opts?.fromAgent != null ? { fromAgent: opts.fromAgent } : {}),
  });
}

export async function closeSession(sessionId?: string | null): Promise<void> {
  const args: Record<string, unknown> = {};
  if (sessionId) args.sessionId = sessionId;
  await invokeBrowser('browser_close', args);
}

export async function navigate(
  url: string,
  sessionId: string,
  opts?: { replace?: boolean; fromAgent?: boolean },
): Promise<BrowserSessionSnapshot> {
  await ensureGatesOpen('browser_navigate');
  return invokeState('browser_navigate', {
    sessionId,
    url: normalizeNavigationInput(url),
    ...(opts?.replace != null ? { replace: opts.replace } : {}),
    ...(opts?.fromAgent != null ? { fromAgent: opts.fromAgent } : {}),
  });
}

export async function goBack(sessionId: string): Promise<BrowserSessionSnapshot> {
  return invokeState('browser_back', { sessionId });
}

export async function goForward(sessionId: string): Promise<BrowserSessionSnapshot> {
  return invokeState('browser_forward', { sessionId });
}

export async function reload(sessionId: string): Promise<BrowserSessionSnapshot> {
  return invokeState('browser_reload', { sessionId });
}

export async function getState(sessionId?: string | null): Promise<BrowserSessionSnapshot> {
  // Settings/flag closed: never hit Rust assert_gates_open (it hides the native content window).
  await ensureGatesOpen('browser_get_state');
  const args: Record<string, unknown> = {};
  if (sessionId) args.sessionId = sessionId;
  return invokeState('browser_get_state', args);
}

export async function focusContent(sessionId?: string | null): Promise<void> {
  const args: Record<string, unknown> = {};
  if (sessionId) args.sessionId = sessionId;
  await invokeBrowser('browser_focus', args);
}

/** Return keyboard focus from the embedded native page to the React shell. */
export async function releaseSurfaceFocus(sessionId: string): Promise<void> {
  await invokeBrowser('browser_release_surface_focus', { sessionId });
}

export async function setSurfaceBounds(
  sessionId: string,
  bounds: BrowserSurfaceBounds,
  sequence: number,
): Promise<BrowserSurfaceHostMode> {
  const raw = await invokeBrowser<unknown>('browser_set_surface_bounds', {
    sessionId,
    ...bounds,
    sequence,
  });
  return parseBrowserSurfaceHostMode(raw);
}

export async function setSurfaceVisibility(
  sessionId: string,
  visible: boolean,
  focus = false,
): Promise<BrowserSurfaceHostMode> {
  const raw = await invokeBrowser<unknown>('browser_set_surface_visibility', {
    sessionId,
    visible,
    focus,
  });
  return parseBrowserSurfaceHostMode(raw);
}

export async function getSurfaceHostMode(): Promise<BrowserSurfaceHostMode> {
  const raw = await invokeBrowser<unknown>('browser_get_surface_host_mode');
  return parseBrowserSurfaceHostMode(raw);
}

export async function promoteToInteractive(
  sessionId: string,
): Promise<BrowserSurfaceHostMode> {
  try {
    const raw = await invokeBrowser<unknown>('browser_promote_to_interactive', { sessionId });
    if (typeof raw === 'string') return parseBrowserSurfaceHostMode(raw);
    const obj = asRecord(raw);
    if (obj && (obj.hostMode !== undefined || obj.host_mode !== undefined || obj.mode !== undefined)) {
      return parseBrowserSurfaceHostMode(obj);
    }
    return await getSurfaceHostMode();
  } catch (err) {
    if (
      (err instanceof BrowserApiError && err.code === 'BROWSER_COMMAND_MISSING') ||
      isCommandMissingError(err)
    ) {
      return setSurfaceVisibility(sessionId, true, true);
    }
    throw err;
  }
}

/** 用户接管：打断 agent 控制态 */
export async function takeOver(): Promise<BrowserSessionSnapshot> {
  return invokeState('browser_take_over');
}

/** 显式将当前活动标签页共享给指定对话（或撤销共享） */
export async function shareTab(options: {
  sessionId?: string | null;
  chatSessionId: string;
  tabId?: string | null;
  tabIds?: readonly string[] | null;
  revoke?: boolean;
}): Promise<BrowserSessionSnapshot> {
  await ensureGatesOpen('browser_share_tab');
  const args: Record<string, unknown> = {
    chatSessionId: options.chatSessionId,
  };
  if (options.sessionId != null) args.sessionId = options.sessionId;
  if (options.tabId != null) args.tabId = options.tabId;
  if (options.tabIds != null) args.tabIds = [...options.tabIds];
  if (options.revoke != null) args.revoke = options.revoke;
  return invokeState('browser_share_tab', args);
}

export function parseResumeAgentControlResult(raw: unknown): BrowserResumeAgentControlResult {
  const obj = asRecord(raw) ?? {};
  return {
    resumed: pickBool(obj, 'resumed') ?? false,
    cancelled: pickBool(obj, 'cancelled') ?? false,
    handoffId: pickString(obj, 'handoffId', 'handoff_id') ?? null,
    chatSessionId: pickString(obj, 'chatSessionId', 'chat_session_id') ?? null,
    messageId: pickString(obj, 'messageId', 'message_id') ?? null,
    variantId: pickString(obj, 'variantId', 'variant_id') ?? null,
    blockId: pickString(obj, 'blockId', 'block_id') ?? null,
    toolCallId: pickString(obj, 'toolCallId', 'tool_call_id') ?? null,
    tabId: pickString(obj, 'tabId', 'tab_id') ?? null,
    origin: pickString(obj, 'origin') ?? null,
    title: pickString(obj, 'title') ?? null,
    snapshot: pickString(obj, 'snapshot') ?? null,
    state: parseBrowserSessionSnapshot(obj.state),
  };
}

/** 受信任应用 UI 显式交回控制权（「我已完成，继续」或取消交回） */
export async function resumeAgentControl(options?: {
  sessionId?: string | null;
  handoffId?: string | null;
  chatSessionId?: string | null;
  tabId?: string | null;
  cancel?: boolean;
}): Promise<BrowserResumeAgentControlResult> {
  await ensureGatesOpen('browser_resume_agent_control');
  const args: Record<string, unknown> = {};
  if (options?.sessionId != null) args.sessionId = options.sessionId;
  if (options?.handoffId != null) args.handoffId = options.handoffId;
  if (options?.chatSessionId != null) args.chatSessionId = options.chatSessionId;
  if (options?.tabId != null) args.tabId = options.tabId;
  if (options?.cancel != null) args.cancel = options.cancel;
  const raw = await invokeBrowser<unknown>('browser_resume_agent_control', args);
  return parseResumeAgentControlResult(raw);
}

export async function listDownloads(sessionId: string): Promise<BrowserDownloadObservation[]> {
  return invokeBrowser<BrowserDownloadObservation[]>('browser_list_downloads', { sessionId });
}

/** Internal byte bridge; Agent paths are authorized and materialized by Rust executor. */
export async function setInputFiles(
  sessionId: string,
  ref: string,
  files: Array<{ name: string; mimeType: string; base64: string }>,
): Promise<unknown> {
  return invokeBrowser('browser_set_input_files', { sessionId, ref, files });
}

export async function listTabs(sessionId: string): Promise<BrowserTabInfo[]> {
  const raw = await invokeBrowser<unknown>('browser_list_tabs', { sessionId });
  if (!Array.isArray(raw)) return [];
  return raw
    .map(parseBrowserTabInfo)
    .filter((tab): tab is BrowserTabInfo => tab !== null);
}

export async function newTab(
  sessionId: string,
  url: string,
  opts?: { fromAgent?: boolean },
): Promise<BrowserTabInfo> {
  const trimmed = url.trim();
  const normalized = trimmed === '' || trimmed === 'about:blank'
    ? 'about:blank'
    : normalizeNavigationInput(trimmed);
  const raw = await invokeBrowser<unknown>('browser_new_tab', {
    sessionId,
    url: normalized,
    ...(opts?.fromAgent != null ? { fromAgent: opts.fromAgent } : {}),
  });
  const tab = parseBrowserTabInfo(raw);
  if (!tab) throw new BrowserApiError('browser_new_tab', browserMessages.commandFailed('browser_new_tab'));
  return tab;
}

export async function switchTab(sessionId: string, tabId: string): Promise<BrowserTabInfo> {
  const raw = await invokeBrowser<unknown>('browser_switch_tab', { sessionId, tabId });
  const tab = parseBrowserTabInfo(raw);
  if (tab?.tabId !== tabId) {
    throw new BrowserApiError('browser_switch_tab', browserMessages.commandFailed('browser_switch_tab'));
  }
  return tab;
}

export async function closeTab(sessionId: string, tabId: string): Promise<unknown> {
  return invokeBrowser('browser_close_tab', { sessionId, tabId });
}

export async function remoteInput(
  sessionId: string,
  event: BrowserRemoteInputEvent,
): Promise<void> {
  await invokeBrowser('browser_remote_input', { sessionId, event });
}

export function parseBrowserExtractedContent(raw: unknown): BrowserExtractedContent {
  if (typeof raw === 'string') {
    return {
      url: '',
      title: '',
      markdown: raw,
      totalChars: raw.length,
      truncated: false,
    };
  }
  const obj = asRecord(raw) ?? {};
  const markdown = pickString(obj, 'markdown', 'content', 'text') ?? '';
  return {
    url: pickString(obj, 'url') ?? '',
    title: pickString(obj, 'title') ?? '',
    markdown,
    totalChars: pickNumber(obj, 'totalChars', 'total_chars') ?? markdown.length,
    truncated: pickBool(obj, 'truncated') ?? false,
  };
}

export async function readVisibleSelection(sessionId: string) {
  const raw = asRecord(await invokeBrowser<unknown>('browser_extract_content', { sessionId, selectionOnly: true }));
  if (!raw || raw.kind !== 'selection') return null;
  const text = raw.preformatted === true && typeof raw.text === 'string'
    ? raw.text : pickString(raw, 'text')?.trim();
  const url = pickString(raw, 'url');
  if (!text || !url || text.length > 8000) return null;
  return {
    selectionText: text,
    preformatted: raw.preformatted === true,
    pageOnly: raw.pageOnly === true,
    documentToken: pickString(raw, 'documentToken'),
    pageUrl: url,
    pageTitle: pickString(raw, 'title')?.slice(0, 300),
    prefix: pickString(raw, 'prefix')?.slice(-32),
    suffix: pickString(raw, 'suffix')?.slice(0, 32),
    formula: pickString(raw, 'formula')?.slice(0, 1000),
  };
}

export async function extractContent(
  sessionId: string,
  options?: BrowserExtractContentOptions,
): Promise<BrowserExtractedContent> {
  const args: Record<string, unknown> = { sessionId };
  if (options?.maxChars != null) args.maxChars = options.maxChars;
  if (options?.startIndex != null) args.startIndex = options.startIndex;
  const raw = await invokeBrowser<unknown>('browser_extract_content', args);
  return parseBrowserExtractedContent(raw);
}

/** 一键将当前网页正文与离线快照存入学习空间资料库（等待真实回执）。 */
export async function savePageToVfs(
  sessionId: string,
  folderId?: string | null,
  isCurrentPage?: () => boolean,
): Promise<BrowserSavePageResult> {
  await ensureGatesOpen('browser_save_page_to_vfs');
  // The host takes the *active* page of this session when invoked.
  if (isCurrentPage && !isCurrentPage()) {
    throw new BrowserApiError('browser_save_page_to_vfs', browserMessages.operationFailed(), 'BROWSER_PAGE_CHANGED');
  }
  const raw = await invokeBrowser<unknown>('browser_save_page_to_vfs', {
    sessionId,
    ...(folderId != null ? { folderId } : {}),
  });
  const obj = asRecord(raw) ?? {};
  const academic = asRecord(obj.academicMetadata ?? obj.academic_metadata);
  const ok =
    pickBool(obj, 'ok') ?? Boolean(pickString(obj, 'resourceId', 'resource_id', 'fileId', 'file_id'));
  return {
    ok,
    resourceId: pickString(obj, 'resourceId', 'resource_id') ?? null,
    fileId: pickString(obj, 'fileId', 'file_id') ?? null,
    path: pickString(obj, 'path', 'vfsPath', 'vfs_path') ?? null,
    title: pickString(obj, 'title'),
    url: pickString(obj, 'url'),
    bibtex:
      pickString(obj, 'bibtex') ??
      (academic ? pickString(academic, 'bibtex') : undefined) ??
      null,
    doi:
      pickString(obj, 'doi') ??
      (academic ? pickString(academic, 'doi') : undefined) ??
      null,
    pdfUrl:
      pickString(obj, 'pdfUrl', 'pdf_url') ??
      (academic ? pickString(academic, 'pdfUrl', 'pdf_url') : undefined) ??
      null,
    disposition: pickString(obj, 'disposition') ?? null,
    vectorIndexQueued:
      pickBool(obj, 'vectorIndexQueued', 'vector_index_queued', 'indexed') ?? false,
    error: pickString(obj, 'error') ?? null,
  };
}

/** 将已校验完成的学习文档下载（PDF/EPUB/DOCX/PPTX/MD/CSV/IPYNB）导入学习空间。 */
export async function importDownloadToVfs(
  downloadId: string,
  folderId?: string | null,
): Promise<BrowserImportDownloadResult> {
  await ensureGatesOpen('browser_import_download_to_vfs');
  const raw = await invokeBrowser<unknown>('browser_import_download_to_vfs', {
    downloadId,
    ...(folderId != null ? { folderId } : {}),
  });
  const obj = asRecord(raw) ?? {};
  const ok =
    pickBool(obj, 'ok') ?? Boolean(pickString(obj, 'resourceId', 'resource_id', 'fileId', 'file_id'));
  return {
    ok,
    resourceId: pickString(obj, 'resourceId', 'resource_id') ?? null,
    fileId: pickString(obj, 'fileId', 'file_id') ?? null,
    path: pickString(obj, 'path', 'vfsPath', 'vfs_path') ?? null,
    error: pickString(obj, 'error') ?? null,
  };
}

/** 显式授权指定本地/内网 origin（精确到端口）在本次或本次会话内访问。 */
export async function grantLocalAccess(
  origin: string,
  scope: BrowserLocalAccessScope,
): Promise<BrowserGrantLocalAccessResult> {
  await ensureGatesOpen('browser_grant_local_access');
  const raw = await invokeBrowser<unknown>('browser_grant_local_access', { origin, scope });
  const obj = asRecord(raw) ?? {};
  const rawScope = pickString(obj, 'scope');
  return {
    ok: pickBool(obj, 'ok') ?? true,
    origin: pickString(obj, 'grantedOrigin') ?? pickString(obj, 'origin') ?? origin,
    scope: rawScope === 'once' || rawScope === 'session' ? rawScope : scope,
    error: pickString(obj, 'error') ?? null,
  };
}

/** 显式处理网页原生 JS 对话框（alert / confirm / prompt）。 */
export async function handleDialog(
  sessionId: string | null,
  accept: boolean,
  promptText?: string | null,
): Promise<BrowserHandleDialogResult> {
  await ensureGatesOpen('browser_handle_dialog');
  const raw = await invokeBrowser<unknown>('browser_handle_dialog', {
    ...(sessionId ? { sessionId } : {}),
    accept,
    ...(promptText != null ? { promptText } : {}),
  });
  const obj = asRecord(raw) ?? {};
  return {
    ok: pickBool(obj, 'ok') ?? true,
    handled: pickBool(obj, 'handled') ?? true,
    error: pickString(obj, 'error') ?? null,
  };
}

function parseCaptureRect(raw: unknown): BrowserCaptureRegionRect | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const x = pickNumber(obj, 'x');
  const y = pickNumber(obj, 'y');
  const width = pickNumber(obj, 'width');
  const height = pickNumber(obj, 'height');
  if (x == null || y == null || width == null || height == null) return null;
  return { x, y, width, height };
}

function pickStringArray(obj: Record<string, unknown>, ...keys: string[]): string[] | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) {
      return val.filter((item): item is string => typeof item === 'string');
    }
  }
  return undefined;
}

function normalizeCaptureResult(raw: unknown): BrowserRegionCaptureResult {
  const obj = asRecord(raw) ?? {};
  const mimeType = pickString(obj, 'mimeType', 'mime_type') ?? 'image/png';
  const directDataUrl = pickString(
    obj,
    'dataUrl',
    'data_url',
    'imageDataUrl',
    'image_data_url',
  );
  const base64 = pickString(obj, 'dataBase64', 'data_base64', 'data');
  const dataUrl = directDataUrl ?? (base64 ? `data:${mimeType};base64,${base64}` : '');
  const ok = Boolean(dataUrl) && pickBool(obj, 'available') !== false && pickBool(obj, 'ok') !== false;
  const semanticMarkdown = pickString(obj, 'semanticMarkdown', 'semantic_markdown');
  const rawTexList = pickStringArray(obj, 'rawTexList', 'raw_tex_list');
  const codeBlocks = pickStringArray(obj, 'codeBlocks', 'code_blocks');
  const nodeSummary = pickString(obj, 'nodeSummary', 'node_summary') ?? null;
  const snappedRect = parseCaptureRect(obj.snappedRect ?? obj.snapped_rect);
  return {
    ok,
    dataUrl,
    mimeType,
    width: pickNumber(obj, 'width') ?? snappedRect?.width ?? 1280,
    height: pickNumber(obj, 'height') ?? snappedRect?.height ?? 720,
    url: pickString(obj, 'url'),
    title: pickString(obj, 'title'),
    ...(semanticMarkdown ? { semanticMarkdown } : {}),
    ...(rawTexList ? { rawTexList } : {}),
    ...(codeBlocks ? { codeBlocks } : {}),
    nodeSummary,
    snappedRect,
  };
}

/** 抓取当前全视口静帧供 Point & Prompt 冻结画布框选使用（直接走 browser_screenshot，避免缺 rect 崩溃）。 */
export async function captureViewportSnapshot(sessionId: string): Promise<BrowserRegionCaptureResult> {
  await ensureGatesOpen('browser_screenshot');
  const raw = await invokeBrowser<unknown>('browser_screenshot', {
    sessionId,
    fullPage: false,
    annotate: false,
  });
  return normalizeCaptureResult(raw);
}

/** 按精确矩形区域抓取页面高清截图与原生公式/代码语义（供框选确认后按需调用）。 */
export async function captureRegion(
  sessionId: string,
  rect: BrowserCaptureRegionRect,
): Promise<BrowserRegionCaptureResult> {
  await ensureGatesOpen('browser_capture_region');
  const raw = await invokeBrowser<unknown>('browser_capture_region', {
    sessionId,
    rect,
  });
  return normalizeCaptureResult(raw);
}

export function parseBrowserVideoState(raw: unknown): BrowserVideoState {
  const obj = asRecord(raw) ?? {};
  const hasVideo = pickBool(obj, 'hasVideo', 'has_video', 'found') ?? false;
  return {
    hasVideo,
    currentTime: Math.max(0, pickNumber(obj, 'currentTime', 'current_time') ?? 0),
    duration: Math.max(0, pickNumber(obj, 'duration') ?? 0),
    paused: pickBool(obj, 'paused') ?? true,
    playbackRate: Math.max(0.25, pickNumber(obj, 'playbackRate', 'playback_rate') ?? 1),
    activeCaptionText: pickString(obj, 'activeCaptionText', 'active_caption_text') ?? null,
    rect: parseCaptureRect(obj.rect),
  };
}

/** 探测或控制活跃页内的主 HTML5 <video>（inspect / seek / set_rate / toggle_play / play / pause）。 */
export async function videoControl(
  sessionId: string,
  options: BrowserVideoControlOptions,
): Promise<BrowserVideoState> {
  await ensureGatesOpen('browser_video_control');
  try {
    const raw = await invokeBrowser<unknown>('browser_video_control', {
      sessionId,
      action: options.action,
      ...(options.timeSec != null ? { timeSec: options.timeSec } : {}),
      ...(options.playbackRate != null ? { playbackRate: options.playbackRate } : {}),
    });
    return parseBrowserVideoState(raw);
  } catch (err) {
    if (
      options.action === 'inspect' &&
      ((err instanceof BrowserApiError && err.code === 'BROWSER_COMMAND_MISSING') ||
        isCommandMissingError(err))
    ) {
      return {
        hasVideo: false,
        currentTime: 0,
        duration: 0,
        paused: true,
        playbackRate: 1,
        activeCaptionText: null,
        rect: null,
      };
    }
    throw err;
  }
}

/** 瞬态遮蔽弹幕/控制栏并截取当前 HTML5 <video> 纯净板书画面 + 时间戳 + 当前句字幕。 */
export async function captureVideoMoment(
  sessionId: string,
  options?: { hideOverlayChrome?: boolean; quality?: number; maxWidth?: number },
): Promise<BrowserVideoMomentCaptureResult> {
  await ensureGatesOpen('browser_capture_video_moment');
  const raw = await invokeBrowser<unknown>('browser_capture_video_moment', {
    sessionId,
    hideOverlayChrome: options?.hideOverlayChrome ?? true,
    ...(options?.quality != null ? { quality: options.quality } : {}),
    ...(options?.maxWidth != null ? { maxWidth: options.maxWidth } : {}),
  });
  const obj = asRecord(raw) ?? {};
  const mimeType = pickString(obj, 'mimeType', 'mime_type') ?? 'image/jpeg';
  const directDataUrl = pickString(
    obj,
    'imageDataUrl',
    'image_data_url',
    'dataUrl',
    'data_url',
  );
  const base64 = pickString(obj, 'dataBase64', 'data_base64', 'data');
  const imageDataUrl = directDataUrl ?? (base64 ? `data:${mimeType};base64,${base64}` : '');
  const drmProtected = pickBool(obj, 'drmProtected', 'drm_protected') ?? false;
  const ok =
    pickBool(obj, 'ok') ?? (Boolean(imageDataUrl) || drmProtected);
  return {
    ok,
    imageDataUrl,
    currentTime: Math.max(0, pickNumber(obj, 'currentTime', 'current_time') ?? 0),
    duration: Math.max(0, pickNumber(obj, 'duration') ?? 0),
    playbackRate: pickNumber(obj, 'playbackRate', 'playback_rate'),
    pageUrl: pickString(obj, 'pageUrl', 'page_url', 'url') ?? '',
    pageTitle: pickString(obj, 'pageTitle', 'page_title', 'title') ?? '',
    canonicalTimestampUrl: pickString(
      obj,
      'canonicalTimestampUrl',
      'canonical_timestamp_url',
    ),
    activeCaptionText: pickString(obj, 'activeCaptionText', 'active_caption_text') ?? null,
    drmProtected,
    error: pickString(obj, 'error') ?? null,
  };
}

/** 向远程浏览器服务确认已消费当前帧，形成客户端背压闭环（非致命）。 */
export async function ackScreencastFrame(
  sessionId: string,
  frameTimestamp?: number,
  frameSessionId?: number,
  frameSeq?: number,
): Promise<void> {
  try {
    await invokeBrowser('browser_screencast_ack', {
      sessionId,
      ...(frameSeq != null ? { frameSeq } : {}),
      ...(frameTimestamp != null ? { timestamp: frameTimestamp } : {}),
      ...(frameSessionId != null ? { frameSessionId } : {}),
    });
  } catch (ackErr) {
    void ackErr;
  }
}

/** 远程浏览器断连后尝试重新连接。 */
export async function reconnectRemote(
  sessionId: string,
  fallbackUrl?: string,
): Promise<BrowserSessionSnapshot> {
  await ensureGatesOpen('browser_reconnect_remote');
  try {
    return await invokeState('browser_reconnect_remote', { sessionId });
  } catch (err) {
    if (
      (err instanceof BrowserApiError && err.code === 'BROWSER_COMMAND_MISSING') ||
      isCommandMissingError(err)
    ) {
      return openSession(fallbackUrl || undefined, { fromAgent: false });
    }
    throw err;
  }
}

function parseBlockedNavigationFact(raw: unknown): BrowserHostFactsBlockedNavigation | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const url = pickString(obj, 'url');
  if (!url) return null;
  return {
    url,
    reason: pickString(obj, 'reason') ?? '',
    at: pickString(obj, 'at') ?? '',
  };
}

function parseLatestScreenshotFact(raw: unknown): BrowserHostFactsScreenshot | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  return {
    path: pickString(obj, 'path') ?? null,
    locator: pickString(obj, 'locator') ?? null,
    width: pickNumber(obj, 'width') ?? 0,
    height: pickNumber(obj, 'height') ?? 0,
    capturedAt: pickString(obj, 'capturedAt', 'captured_at') ?? '',
  };
}

export function parseBrowserHostFacts(raw: unknown): BrowserHostFacts {
  const obj = asRecord(raw) ?? {};
  const modeRaw = pickString(obj, 'mode')?.toLowerCase();
  const mode: BrowserHostFacts['mode'] =
    modeRaw === 'headless' || modeRaw === 'remote' ? modeRaw : 'interactive';
  const visitedOriginsRaw = obj.visitedOrigins ?? obj.visited_origins;
  const visitedOrigins = Array.isArray(visitedOriginsRaw)
    ? visitedOriginsRaw.filter((item): item is string => typeof item === 'string')
    : [];
  const blockedRaw = obj.blockedNavigations ?? obj.blocked_navigations;
  const blockedNavigations = Array.isArray(blockedRaw)
    ? blockedRaw
        .map(parseBlockedNavigationFact)
        .filter((item): item is BrowserHostFactsBlockedNavigation => item !== null)
    : [];
  return {
    sessionId: pickString(obj, 'sessionId', 'session_id') ?? '',
    mode,
    visitedOrigins,
    blockedNavigations,
    latestScreenshot: parseLatestScreenshotFact(obj.latestScreenshot ?? obj.latest_screenshot),
    downloadsCount: pickNumber(obj, 'downloadsCount', 'downloads_count') ?? 0,
    userTakeoverCount: pickNumber(obj, 'userTakeoverCount', 'user_takeover_count') ?? 0,
    actionCount: pickNumber(obj, 'actionCount', 'action_count') ?? 0,
    finalUrl: pickString(obj, 'finalUrl', 'final_url') ?? null,
  };
}

export async function getHostFacts(sessionId?: string | null): Promise<BrowserHostFacts> {
  const args: Record<string, unknown> = {};
  if (sessionId) args.sessionId = sessionId;
  const raw = await invokeBrowser<unknown>('browser_get_host_facts', args);
  return parseBrowserHostFacts(raw);
}

export const browserApi = {
  openSession,
  closeSession,
  navigate,
  goBack,
  goForward,
  reload,
  getState,
  focusContent,
  releaseSurfaceFocus,
  setSurfaceBounds,
  setSurfaceVisibility,
  getSurfaceHostMode,
  promoteToInteractive,
  takeOver,
  shareTab,
  resumeAgentControl,
  listDownloads,
  setInputFiles,
  listTabs,
  newTab,
  switchTab,
  closeTab,
  remoteInput,
  readVisibleSelection,
  extractContent,
  savePageToVfs,
  importDownloadToVfs,
  grantLocalAccess,
  handleDialog,
  captureViewportSnapshot,
  captureRegion,
  videoControl,
  captureVideoMoment,
  ackScreencastFrame,
  reconnectRemote,
  getHostFacts,
  normalizeNavigationInput,
  parseBrowserSessionSnapshot,
  parseBrowserSurfaceHostMode,
  parseBrowserTabInfo,
  parseBrowserExtractedContent,
  parseBrowserHostFacts,
  parseBrowserVideoState,
  isCommandMissingError,
  toBrowserApiError,
  BrowserApiError,
};
