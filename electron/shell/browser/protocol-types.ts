/**
 * Shared types, constants, and bridge error definitions for the Electron browser surface protocol.
 *
 * Intentionally free of `electron` imports so Node/Vitest tests and CDP modules can import directly.
 */
import type { ShellErrorData } from '../../../host/kernel/api.ts';

/** Only a decoded bridge error body supplies structured data to the shell reply. */
export class BrowserBridgeError extends Error {
  readonly data: ShellErrorData;

  constructor(data: ShellErrorData) {
    super(`bridge error ${data.code}: ${data.message}`);
    this.data = data;
  }
}

export const BROWSER_CONTENT_LABEL = 'browser-content';
export const MAIN_WINDOW_LABEL = 'main';
export const SURFACE_HOST_EMBEDDED = 'embedded';
export const SURFACE_HOST_DETACHED = 'detached';
export const SURFACE_HOST_HEADLESS = 'headless';
export const SURFACE_HOST_UNSUPPORTED = 'unsupported';

export const DEFAULT_READY_TIMEOUT_MS = 2_000;
export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 5_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 3_000;
export const DEFAULT_FILE_ACTION_TIMEOUT_MS = 15_000;
export const DEFAULT_EVAL_TIMEOUT_MS = 10_000;

export const BRIDGE_GLOBAL = '__dsBrowserBridge';

export const CONTEXT_MENU_LEARNING_ACTION_EVENT = 'dstu-browser://context-menu-learning-action';
export const TAB_OPENED_EVENT = 'dstu-browser://tab-opened';
export const DOWNLOAD_STARTED_EVENT = 'dstu-browser://download-started';
export const DOWNLOAD_FINISHED_EVENT = 'dstu-browser://download-finished';

export type BrowserLearningAction = 'ask_ai' | 'save_to_note' | 'create_flashcard';

export interface BrowserLearningActionPayload {
  action: BrowserLearningAction;
  selectionText: string;
  selectionMarkdown?: string;
  highlightUrl?: string;
  pageUrl: string;
  pageTitle: string;
}

export type BrowserVideoControlAction = 'inspect' | 'seek' | 'set_rate' | 'toggle_play' | 'play' | 'pause';

export interface BrowserVideoControlOptions {
  action?: BrowserVideoControlAction;
  timeSec?: number;
  playbackRate?: number;
}

export interface BrowserVideoControlResult {
  ok: boolean;
  found: boolean;
  hasVideo: boolean;
  action: BrowserVideoControlAction;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  playbackRate: number;
  muted?: boolean;
  videoWidth: number;
  videoHeight: number;
  rect?: { x: number; y: number; width: number; height: number } | null;
  contentRect?: { x: number; y: number; width: number; height: number } | null;
  activeCaptionText: string;
  pageUrl?: string;
  pageTitle?: string;
  canonicalTimestampUrl?: string;
  reason?: string;
}

export interface BrowserCaptureVideoMomentOptions {
  quality?: number;
  maxWidth?: number;
  hideOverlayChrome?: boolean;
}

export interface BrowserCaptureVideoMomentResult {
  ok: boolean;
  hasVideo?: boolean;
  imageDataUrl: string;
  dataBase64?: string;
  mimeType?: 'image/png' | 'image/jpeg';
  currentTime: number;
  duration: number | null;
  paused?: boolean;
  playbackRate?: number;
  pageUrl: string;
  pageTitle: string;
  canonicalTimestampUrl?: string;
  activeCaptionText: string;
  width?: number;
  height?: number;
  reason?: string;
  error?: string;
}

export type WindowOpenMode = 'managed_tab' | 'preserve_opener';

export interface WindowOpenClassifyInput {
  url: string;
  disposition?: string;
  frameName?: string;
  features?: string;
  postBody?: unknown;
}

export interface BrowserModalPlaceholderOptions {
  active: boolean;
  modalOnly?: boolean;
}

export interface BrowserModalPlaceholderResult {
  active: boolean;
  applied: boolean;
  dataBase64?: string;
  mimeType?: 'image/png' | 'image/jpeg';
  width?: number;
  height?: number;
  reason?: string;
}

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LogicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserCreateOptions {
  url: string;
  title: string;
  width: number;
  height: number;
  focused: boolean;
  profileDir: string;
  initializationScript: string;
  headless?: boolean;
  ephemeral?: boolean;
}

export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  isLoading?: boolean;
}

export interface BrowserConsoleEntry {
  level: string;
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
}

export interface BrowserNetworkEntry {
  requestId: string;
  url: string;
  method: string;
  status: number;
  statusText: string;
  resourceType: string;
  failed: boolean;
  errorText?: string;
  timestamp: number;
}

export type BrowserScreenshotRegion =
  | [number, number, number, number]
  | { x: number; y: number; width: number; height: number };

export interface BrowserScreenshotOptions {
  fullPage?: boolean;
  annotate?: boolean;
  maxWidth?: number;
  quality?: number;
  region?: BrowserScreenshotRegion;
}

export interface BrowserPageStabilityOptions {
  timeoutMs?: number;
  domSettleMs?: number;
  networkQuietMs?: number;
  layoutSettleMs?: number;
  pollIntervalMs?: number;
}

export interface BrowserPageStabilityResult {
  stable: boolean;
  timedOut: boolean;
  elapsedMs: number;
  signals: {
    domSettled: boolean;
    inflightNetworkSettled: boolean;
    layoutSettled: boolean;
  };
}

export interface BrowserWaitOptions {
  text?: string;
  selector?: string;
  loadState?: 'load' | 'domcontentloaded' | 'networkidle';
  timeoutMs?: number;
}

export interface BrowserCloseTabResult {
  closed: boolean;
  activeTabId: string | null;
  remainingCount: number;
  activeTab: BrowserTabInfo | null;
}

export interface BrowserDownloadPolicy {
  agentOwned: boolean;
  artifactDir: string | null;
}

export interface BrowserDownloadCancelOptions {
  nativeDownloadId: string;
  url?: string | null;
  filename?: string | null;
  savePath?: string | null;
}

export interface BrowserExtractOptions {
  maxChars?: number;
  startIndex?: number;
  mode?: 'article' | 'table' | 'list' | 'formula' | 'metadata';
}

export interface BrowserSnapshotOptions {
  interactiveOnly: boolean;
  maxChars?: number;
  diff?: boolean;
  selector?: string;
}

export interface BrowserClickOptions {
  ref?: string;
  x?: number;
  y?: number;
  doubleClick?: boolean;
  button?: 'left' | 'right' | 'middle';
}

export interface BrowserTypeOptions {
  clear?: boolean;
  submit?: boolean;
}

export interface BrowserHoverOptions {
  ref?: string;
  x?: number;
  y?: number;
}

export interface BrowserPressKeyOptions {
  key: string;
  modifiers?: string[];
}

export interface BrowserSelectOptionOptions {
  ref: string;
  values: string[];
}

export interface BrowserRemoteInputOptions {
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'insertText';
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  key?: string;
  modifiers?: string[];
  text?: string;
}

export interface BrowserBase64FilePayload {
  name: string;
  base64: string;
  mimeType?: string;
  lastModified?: number;
}

/**
 * `browser.screenshot` 的结果。成功时是 browser-content surface 的真实可见像素
 * （PNG/JPEG base64，不含窗口装饰）；无可见像素/平台 API 不可用时保持 Rust
 * `browser_screenshot` 的 `PLATFORM_API_UNAVAILABLE` 形状，绝不用 DOM 快照或合成图代替。
 */
export type BrowserScreenshotResult =
  | {
      available: true;
      capability: 'browser_visible_webview_screenshot';
      mimeType: 'image/png' | 'image/jpeg';
      dataBase64: string;
      width: number;
      height: number;
      annotated?: boolean;
    }
  | {
      available: false;
      capability: 'browser_visible_webview_screenshot';
      reasonCode: 'PLATFORM_API_UNAVAILABLE';
      reason: string;
    };

/** `BrowserContentSurface` 中 `browser.*` 分派实际使用的方法子集（测试可传替身）。 */
export interface BrowserSurfaceLike {
  hostMode(): string;
  createContentWindow(options: BrowserCreateOptions): Promise<void>;
  destroyContentWindow(): Promise<boolean>;
  navigate(url: string): Promise<void>;
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  reload(): Promise<void>;
  focusContentWindow(): Promise<void>;
  releaseContentFocus(): Promise<void>;
  mainViewportSize(): Promise<{ width: number; height: number }>;
  setContentBounds(bounds: PhysicalRect): Promise<void>;
  setContentOcclusions(
    occlusions: readonly PhysicalRect[],
    inputOcclusions: readonly PhysicalRect[],
  ): Promise<void>;
  setContentVisibility(visible: boolean, focus: boolean): Promise<void>;
  /** 原生 surface 截图；不可用时返回 `PLATFORM_API_UNAVAILABLE` 形状，不伪造 DOM 快照。 */
  screenshot(options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult>;
  snapshot(options: BrowserSnapshotOptions): Promise<unknown>;
  click(target: string | BrowserClickOptions): Promise<unknown>;
  typeText(ref: string, text: string, options?: BrowserTypeOptions): Promise<unknown>;
  setInputFiles(ref: string, files: unknown): Promise<unknown>;
  scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<unknown>;
  hover?(options: BrowserHoverOptions): Promise<unknown>;
  pressKey?(options: BrowserPressKeyOptions): Promise<unknown>;
  selectOption?(options: BrowserSelectOptionOptions): Promise<unknown>;
  waitFor?(options: BrowserWaitOptions): Promise<unknown>;
  waitForStability?(options?: BrowserPageStabilityOptions): Promise<BrowserPageStabilityResult>;
  extractContent?(options: BrowserExtractOptions): Promise<unknown>;
  listTabs?(): Promise<BrowserTabInfo[]>;
  newTab?(options: { url?: string; active?: boolean }): Promise<BrowserTabInfo>;
  switchTab?(tabId: string): Promise<BrowserTabInfo>;
  closeTab?(tabId: string): Promise<BrowserCloseTabResult | boolean>;
  consoleLogs?(options: { level?: string; limit?: number }): Promise<BrowserConsoleEntry[]>;
  networkLogs?(options: { statusMin?: number; limit?: number }): Promise<BrowserNetworkEntry[]>;
  promoteToInteractive?(): Promise<{ promoted: boolean; headless: boolean }>;
  remoteInput?(options: BrowserRemoteInputOptions): Promise<unknown>;
  setDownloadPolicy?(policy: BrowserDownloadPolicy): void;
  cancelDownload?(options: BrowserDownloadCancelOptions): boolean;
  /** Windows 模态弹窗专用静帧占位钩子（仅限 `modalOnly: true`，不用于轻量菜单）。 */
  setModalPlaceholder?(options: BrowserModalPlaceholderOptions): Promise<BrowserModalPlaceholderResult>;
  /** CDP 能力转发：JS 对话框处置、Overlay 目标高亮、语义校验、模态框检测、区域截图与坐标反查。 */
  handleDialog?(options: { accept: boolean; promptText?: string }): Promise<unknown>;
  highlightRef?(ref: string): Promise<unknown>;
  hideHighlight?(sessionId?: string): Promise<void>;
  verifyRefSemantics?(options: { ref: string; expectedRole: string; expectedName: string }): Promise<unknown>;
  hasNewModalDialog?(prevDialogCount?: number): Promise<unknown>;
  captureRegion?(rect: LogicalRect, options?: { quality?: number; maxWidth?: number }): Promise<BrowserScreenshotResult>;
  getNodeForLocation?(x: number, y: number): Promise<unknown>;
  /** 私网防护能力转发：端口级 Loopback / 精确内网 origin 授权管理。 */
  grantLocalAccess?(origin: string, scope: 'loopback' | 'local'): unknown;
  revokeLocalAccess?(origin: string): boolean;
  listLocalAccessGrants?(): unknown[];
  /** HTML5 `<video>` 零反爬网课控制与去弹幕纯净截帧原语。 */
  videoControl?(options: BrowserVideoControlOptions): Promise<BrowserVideoControlResult>;
  captureVideoMoment?(options?: BrowserCaptureVideoMomentOptions): Promise<BrowserCaptureVideoMomentResult>;
  /** browser 插件推送的 Agent 控制开关与 http 策略（形状非法时抛错）。 */
  setAgentNavigationPolicy(policy: unknown): void;
  /** 插件侧 preflight 的 DNS：与外壳导航拦截共用同一解析器、超时与 busy 语义。 */
  resolveAgentHost(host: string): Promise<{ addresses: string[] } | { error: string }>;
}
