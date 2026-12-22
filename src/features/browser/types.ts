/**
 * Learning OS 内置浏览器 — 前端类型契约（B2a）
 *
 * 历史权威在 Rust；本模块类型描述 chrome 镜像与 launch 载荷。
 * content 窗 label 一期固定，见 design §1.1。
 */

export const BROWSER_APP_TYPE_ID = 'browser' as const;

/** 独立 content WebviewWindow 固定 label（不进 windowStore） */
export const BROWSER_CONTENT_LABEL = 'browser-content' as const;

export type BrowserControlMode = 'user' | 'agent';

/** Native page host selected by the backend for the current platform. */
export type BrowserSurfaceHostMode =
  | 'embedded'
  | 'detached'
  | 'remote'
  | 'headless'
  | 'unsupported';

export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  faviconUrl?: string | null;
  loading?: boolean;
}

export interface BrowserSavePageResult {
  ok: boolean;
  resourceId?: string | null;
  fileId?: string | null;
  path?: string | null;
  title?: string;
  url?: string;
  bibtex?: string | null;
  doi?: string | null;
  pdfUrl?: string | null;
  disposition?: string | null;
  vectorIndexQueued?: boolean;
  error?: string | null;
}

export interface BrowserCaptureRegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserRegionCaptureResult {
  ok: boolean;
  dataUrl: string;
  mimeType: string;
  width: number;
  height: number;
  url?: string;
  title?: string;
  semanticMarkdown?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
  snappedRect?: BrowserCaptureRegionRect | null;
}

export type BrowserVideoAction =
  | 'inspect'
  | 'seek'
  | 'set_rate'
  | 'toggle_play'
  | 'play'
  | 'pause';

export interface BrowserVideoState {
  hasVideo: boolean;
  currentTime: number;
  duration: number;
  paused: boolean;
  playbackRate: number;
  activeCaptionText?: string | null;
  rect?: BrowserCaptureRegionRect | null;
}

export interface BrowserVideoControlOptions {
  action: BrowserVideoAction;
  timeSec?: number;
  playbackRate?: number;
}

export interface BrowserVideoMomentCaptureResult {
  ok: boolean;
  imageDataUrl: string;
  currentTime: number;
  duration: number;
  playbackRate?: number;
  pageUrl: string;
  pageTitle: string;
  canonicalTimestampUrl?: string;
  activeCaptionText?: string | null;
  drmProtected?: boolean;
  error?: string | null;
}

export interface BrowserPendingAnchorReveal {
  mode: 'video' | 'webpage';
  url: string;
  highlightUrl?: string;
  quote?: string;
  timeSec?: number;
  createdAt: number;
}

export interface BrowserImportDownloadResult {
  ok: boolean;
  resourceId?: string | null;
  fileId?: string | null;
  path?: string | null;
  error?: string | null;
}

export type BrowserLocalAccessScope = 'session' | 'once';

export interface BrowserGrantLocalAccessResult {
  ok: boolean;
  origin?: string;
  scope?: BrowserLocalAccessScope;
  error?: string | null;
}

export interface BrowserHandleDialogResult {
  ok: boolean;
  handled?: boolean;
  error?: string | null;
}

export interface BrowserDownloadFinishedNotification {
  downloadId: string;
  browserSessionId?: string | null;
  filename: string;
  extension: string;
  url?: string;
  sizeBytes?: number | null;
  finishedAt?: string | null;
}

export interface BrowserBlockedLocalOriginPrompt {
  origin: string;
  url: string;
  reason: string;
  sessionId?: string | null;
}

export type BrowserContextMenuLearningAction =
  | 'explain'
  | 'translate'
  | 'ask_ai'
  | 'save_to_note'
  | 'create_flashcard';

export interface BrowserContextMenuLearningPayload {
  action: BrowserContextMenuLearningAction;
  selectionText: string;
  semanticMarkdown?: string;
  highlightUrl?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
  pageUrl: string;
  pageTitle: string;
  sessionId?: string | null;
}

export interface BrowserExtractContentOptions {
  maxChars?: number;
  startIndex?: number;
}

export interface BrowserExtractedContent {
  url: string;
  title: string;
  markdown: string;
  totalChars: number;
  truncated: boolean;
}

export interface BrowserHostFactsBlockedNavigation {
  url: string;
  reason: string;
  at: string;
}

export interface BrowserHostFactsScreenshot {
  path: string | null;
  locator: string | null;
  width: number;
  height: number;
  capturedAt: string;
}

export interface BrowserHostFacts {
  sessionId: string;
  mode: 'interactive' | 'headless' | 'remote';
  visitedOrigins: string[];
  blockedNavigations: BrowserHostFactsBlockedNavigation[];
  latestScreenshot: BrowserHostFactsScreenshot | null;
  downloadsCount: number;
  userTakeoverCount: number;
  actionCount: number;
  finalUrl: string | null;
}

export interface BrowserScreencastFrame {
  data: string;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  timestamp: number;
  frameSeq?: number;
  sessionId?: number;
}

export interface BrowserRemoteInputEvent {
  type:
    | 'mouseMoved'
    | 'mousePressed'
    | 'mouseReleased'
    | 'mouseWheel'
    | 'keyDown'
    | 'keyUp'
    | 'insertText';
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right';
  buttons?: number;
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  key?: string;
  modifiers?: string[];
  text?: string;
}

/** A CSS-pixel rectangle where the native browser surface must yield to DOM UI. */
export interface BrowserSurfaceOcclusion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Logical (CSS-pixel) bounds of the page slot inside the main window. */
export interface BrowserSurfaceBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Non-overlapping DOM regions that sit above this native surface. */
  occlusions?: BrowserSurfaceOcclusion[];
  /**
   * Regions where pointer input must return to the DOM even if the browser
   * remains visually visible. This preserves modal/menu outside-click
   * behavior without hiding the whole native page.
   */
  inputOcclusions?: BrowserSurfaceOcclusion[];
}

/** Workbench launch / Agent open 载荷 */
export interface BrowserLaunchPayload {
  /** 打开或导航到的 URL */
  url?: string;
  /** chrome 挂载后聚焦地址栏 */
  focusAddress?: boolean;
  /** 显示/聚焦 content 浮窗 */
  showContent?: boolean;
  /** 立即接管控制权（打断 agent） */
  takeOver?: boolean;
  /**
   * 导航是否来自 Agent。未显式标记的带 URL Workbench launch 按 Agent 处理，
   * 防止 open_app/fallbackLaunch 丢失来源后绕过私网策略。
   */
  fromAgent?: boolean;
}

/** 历史栈条目（Rust 镜像；前端不权威写入） */
export interface BrowserHistoryEntry {
  url: string;
  title?: string | null;
  visitedAt?: string | null;
  seq?: number;
}

export interface BrowserSharedTabInfo {
  kind: 'user_tab' | 'agent_session';
  chatSessionId: string;
  browserSessionId: string;
  tabId: string;
  origin: string;
  title: string;
  grantedAt: string;
  refEpoch: number;
}

export interface BrowserPendingHandoffInfo {
  handoffId: string;
  browserSessionId: string;
  chatSessionId: string | null;
  messageId: string | null;
  variantId: string | null;
  blockId: string | null;
  toolCallId: string | null;
  tabId: string | null;
  origin: string | null;
  reason: string;
  createdAt: string;
}

export interface BrowserResumeAgentControlResult {
  resumed: boolean;
  cancelled: boolean;
  handoffId: string | null;
  chatSessionId: string | null;
  messageId: string | null;
  variantId: string | null;
  blockId: string | null;
  toolCallId: string | null;
  tabId: string | null;
  origin: string | null;
  title: string | null;
  snapshot: string | null;
  state: BrowserSessionSnapshot;
}

/**
 * `browser_get_state` / 导航回执的归一化快照。
 * 字段同时兼容 camelCase / snake_case 原始载荷（见 browserApi.parse）。
 */
export interface BrowserSessionSnapshot {
  sessionId: string | null;
  currentUrl: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  controlMode: BrowserControlMode;
  loading: boolean;
  history: BrowserHistoryEntry[];
  historyIndex: number;
  /** 当前平台是否支持带结果回执的 Agent 浏览器自动化。 */
  agentAutomationSupported: boolean;
  error: string | null;
  /** 是否处于显式用户接管锁定态（状态机，不因超时自动解除） */
  userTakeover?: boolean;
  takeoverReason?: string | null;
  activeTabId?: string | null;
  refEpoch?: number;
  sharedTab?: BrowserSharedTabInfo | null;
  pendingHandoff?: BrowserPendingHandoffInfo | null;
}

export interface BrowserSessionState extends BrowserSessionSnapshot {
  /** Client-side invalidation counter, including same-address document commits. */
  documentRevision?: number;
  /** content 窗是否视为可见（TS 侧协调；真源仍在 Rust 窗生命周期） */
  contentVisible: boolean;
  /** 地址栏草稿（仅 UI；提交后走 navigate） */
  addressDraft: string;
  /** Only unsubmitted edits in other open tabs of this session, never persisted. */
  inactiveAddressDrafts: ReadonlyMap<string, { url: string; draft: string }>;
  /** 最近一次 API/导航错误（友好文案） */
  lastError: string | null;
  /** 当前会话打开的标签页列表 */
  tabs: BrowserTabInfo[];
  /** 当前激活标签页 ID */
  activeTabId: string | null;
  /** 远程 CDP 模式下最近一帧画面 */
  screencastFrame: BrowserScreencastFrame | null;
  /** 是否处于持久化 USER_TAKEOVER 状态 */
  userTakeover: boolean;
  takeoverReason: string | null;
  sharedTab: BrowserSharedTabInfo | null;
  pendingHandoff: BrowserPendingHandoffInfo | null;
  /** 冷重载或进程退出后，若此前有未交回接管而会话已结束，如实提示学习者 */
  endedHandoffNotice: boolean;
  /** 交回/取消操作进行中防重入锁 */
  handbackBusy: boolean;
  /** 远程浏览器连接是否已断开（供 WebUI 顶部重连条展示） */
  remoteDisconnected: boolean;
  remoteDisconnectReason: string | null;
  /** 最近完成的安全学习文档下载（供顶部单行一键入库提示条展示） */
  pendingDownloadNotice: BrowserDownloadFinishedNotification | null;
  /** 被私网策略拦截的本地/内网来源（供按需授权弹窗展示） */
  pendingLocalOriginPrompt: BrowserBlockedLocalOriginPrompt | null;
  /** 当前活跃标签页检测到的 HTML5 <video> 状态（供网课伴读条展示） */
  activeVideo: BrowserVideoState | null;
  /** 跨插件语义锚点唤起后的待执行跳转/精准进度定位 */
  pendingAnchorReveal: BrowserPendingAnchorReveal | null;
  /** 缓存的视口静帧替身 DataURL（供模态框/浮层遮挡时零闪烁切换） */
  cachedSurfaceSnapshotUrl: string | null;
}

export interface BrowserDownloadObservation {
  id: string;
  browserSessionId: string;
  chatSessionId: string;
  url: string;
  filename: string;
  state: 'started' | 'processing' | 'completed' | 'failed';
  rootId: 'artifacts';
  relativePath: string;
  locator: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  error?: string | null;
  startedAt: string;
  finishedAt?: string | null;
  objectHandle?: Record<string, unknown> | null;
}

export type BrowserCommandName =
  | 'browser_open_session'
  | 'browser_close'
  | 'browser_navigate'
  | 'browser_back'
  | 'browser_forward'
  | 'browser_reload'
  | 'browser_get_state'
  | 'browser_focus'
  | 'browser_release_surface_focus'
  | 'browser_take_over'
  | 'browser_share_tab'
  | 'browser_resume_agent_control'
  | 'browser_set_surface_bounds'
  | 'browser_set_surface_visibility'
  | 'browser_get_surface_host_mode'
  | 'browser_snapshot'
  | 'browser_click'
  | 'browser_type'
  | 'browser_set_input_files'
  | 'browser_list_downloads'
  | 'browser_scroll'
  | 'browser_screenshot'
  | 'browser_list_tabs'
  | 'browser_new_tab'
  | 'browser_switch_tab'
  | 'browser_close_tab'
  | 'browser_extract_content'
  | 'browser_remote_input'
  | 'browser_get_host_facts'
  | 'browser_promote_to_interactive'
  | 'browser_save_page_to_vfs'
  | 'browser_import_download_to_vfs'
  | 'browser_grant_local_access'
  | 'browser_handle_dialog'
  | 'browser_capture_region'
  | 'browser_video_control'
  | 'browser_capture_video_moment'
  | 'browser_screencast_ack'
  | 'browser_reconnect_remote';
