/**
 * Learning OS 内置浏览器 — 公共出口（B2a）
 *
 * 仅导出 session API / 类型 / content 窗协调；勿经此拖入 chat store。
 */

export {
  BROWSER_APP_TYPE_ID,
  BROWSER_CONTENT_LABEL,
  type BrowserCaptureRegionRect,
  type BrowserCommandName,
  type BrowserContextMenuLearningAction,
  type BrowserContextMenuLearningPayload,
  type BrowserControlMode,
  type BrowserHistoryEntry,
  type BrowserLaunchPayload,
  type BrowserLocalAccessScope,
  type BrowserPendingHandoffInfo,
  type BrowserRegionCaptureResult,
  type BrowserRemoteInputEvent,
  type BrowserResumeAgentControlResult,
  type BrowserSavePageResult,
  type BrowserScreencastFrame,
  type BrowserSessionSnapshot,
  type BrowserSessionState,
  type BrowserSharedTabInfo,
  type BrowserSurfaceBounds,
  type BrowserSurfaceHostMode,
  type BrowserSurfaceOcclusion,
  type BrowserTabInfo,
} from './types';

export {
  browserApi,
  BrowserApiError,
  closeSession as closeBrowserSessionApi,
  closeTab as closeBrowserTabApi,
  focusContent as focusBrowserContentApi,
  getState as getBrowserStateApi,
  goBack as browserGoBackApi,
  goForward as browserGoForwardApi,
  isCommandMissingError,
  listTabs as listBrowserTabsApi,
  localizeBrowserGateMessage,
  navigate as navigateBrowserApi,
  newTab as newBrowserTabApi,
  normalizeNavigationInput,
  openSession as openBrowserSessionApi,
  parseBrowserSessionSnapshot,
  parseBrowserSurfaceHostMode,
  parseBrowserTabInfo,
  parseControlMode,
  promoteToInteractive as promoteBrowserToInteractiveApi,
  reload as reloadBrowserApi,
  releaseSurfaceFocus as releaseBrowserSurfaceFocusApi,
  remoteInput as browserRemoteInputApi,
  resumeAgentControl as resumeBrowserAgentControlApi,
  shareTab as shareBrowserTabApi,
  switchTab as switchBrowserTabApi,
  takeOver as takeOverBrowserApi,
  toBrowserApiError,
} from './browserApi';

export {
  BROWSER_CONTROL_MODE_CHANGED_EVENT,
  BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
  BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
  BROWSER_NAVIGATED_EVENT,
  BROWSER_NAVIGATION_BLOCKED_EVENT,
  BROWSER_TITLE_CHANGED_EVENT,
  BROWSER_CLOSED_EVENT,
  BROWSER_CONTENT_USER_INPUT_EVENT,
  BROWSER_SCREENCAST_FRAME_EVENT,
  BROWSER_SURFACE_DISCONNECTED_EVENT,
  ensureBrowserControlModeSync,
  type BrowserControlModeChangedPayload,
} from './controlModeSync';

export {
  browserSurfaceBoundsFromRect,
  browserSurfaceOcclusionsFromRects,
  shouldShowBrowserSurface,
  shouldSuspendBrowserSurfaceForShellMotion,
  type BrowserSurfaceShellMotionState,
  type BrowserSurfaceViewport,
  type BrowserSurfaceVisibilityState,
} from './nativeSurface';

export {
  closeBrowserContentWindow,
  ensureBrowserContentWindow,
  hideBrowserContentWindow,
  isBrowserContentWindowOpen,
  showBrowserContentWindow,
} from './contentWindow';

export {
  BROWSER_HANDBACK_RESUME_CHAT_EVENT,
  getBrowserSessionState,
  INITIAL_BROWSER_SESSION_STATE,
  PENDING_HANDOFF_STORAGE_KEY,
  useBrowserSessionStore,
  type BrowserSessionStore,
} from './sessionStore';

export { useBrowserSession } from './hooks/useBrowserSession';

export {
  allowNavigation,
  BROWSER_SETTING_KEYS,
  isBlockedForAgent,
  isLoopbackHost,
  isValidBrowserCdpUrl,
  type BrowserNetworkMode,
  type NavigationDecision,
  type NavigationDenyReason,
} from './navigationPolicy';

export { browserMessages } from './browserMessages';

export {
  __resetWorkbenchModeCacheForTest,
  activateBrowserCoVision,
  assertBrowserGatesOpen,
  assertBrowserLaunchable,
  BROWSER_AGENT_FEATURE_FLAG,
  BrowserGateClosedError,
  deriveEffectiveBrowserCapability,
  evaluateBrowserSettingsGates,
  getCachedWorkbenchModeEnabled,
  interpretBrowserChildGateEnabled,
  interpretWorkbenchModeEnabled,
  peekBrowserParentGateFromCache,
  resolveBrowserGates,
  resolveBrowserLaunchability,
  resolveEffectiveBrowserCapability,
  resolveWorkbenchModeEnabled,
  setCachedWorkbenchModeEnabled,
  WORKBENCH_BROWSER_FEATURE_FLAG,
  WORKBENCH_MODE_MIGRATED_KEY,
  WORKBENCH_MODE_SETTING_KEY,
  type BrowserCapabilityStatus,
  type BrowserEffectiveCapabilitySnapshot,
  type BrowserGatesSnapshot,
  type WorkbenchModeResolveResult,
} from './gates';
