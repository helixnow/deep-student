/**
 * browser 窗口面的纯协议层门面：桥脚本、信封解析、策略判定、文本片段深链、CSS 遮挡与 `browser.*` shell 分派。
 *
 * 不导入 `electron`，便于在 Node/vitest 下直接测试；原生窗口实现见 `browser-surface.ts`，
 * 具体子职责已拆分至 `electron/shell/browser/` 下的高内聚纯模块。
 */
export {
  BRIDGE_GLOBAL,
  BROWSER_CONTENT_LABEL,
  BrowserBridgeError,
  CONTEXT_MENU_LEARNING_ACTION_EVENT,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_EVAL_TIMEOUT_MS,
  DEFAULT_FILE_ACTION_TIMEOUT_MS,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
  MAIN_WINDOW_LABEL,
  SURFACE_HOST_DETACHED,
  SURFACE_HOST_EMBEDDED,
  SURFACE_HOST_HEADLESS,
  SURFACE_HOST_UNSUPPORTED,
  TAB_OPENED_EVENT,
} from './browser/protocol-types.ts';
export type {
  BrowserBase64FilePayload,
  BrowserCaptureVideoMomentOptions,
  BrowserCaptureVideoMomentResult,
  BrowserClickOptions,
  BrowserCloseTabResult,
  BrowserConsoleEntry,
  BrowserCreateOptions,
  BrowserDownloadPolicy,
  BrowserExtractOptions,
  BrowserHoverOptions,
  BrowserLearningAction,
  BrowserLearningActionPayload,
  BrowserModalPlaceholderOptions,
  BrowserModalPlaceholderResult,
  BrowserNetworkEntry,
  BrowserPageStabilityOptions,
  BrowserPageStabilityResult,
  BrowserPressKeyOptions,
  BrowserRemoteInputOptions,
  BrowserScreenshotOptions,
  BrowserScreenshotRegion,
  BrowserScreenshotResult,
  BrowserSelectOptionOptions,
  BrowserSnapshotOptions,
  BrowserSurfaceLike,
  BrowserTabInfo,
  BrowserTypeOptions,
  BrowserVideoControlAction,
  BrowserVideoControlOptions,
  BrowserVideoControlResult,
  BrowserWaitOptions,
  LogicalRect,
  PhysicalRect,
  WindowOpenClassifyInput,
  WindowOpenMode,
} from './browser/protocol-types.ts';

export {
  BLOCKED_EXECUTABLE_EXTENSIONS,
  buildNativeChromeUserAgent,
  classifyWindowOpenMode,
  extractDirectDownloadUrl,
  isBlockedExecutableFilename,
  isBrowserPermissionAllowed,
  isHttpOrHttpsUrl,
  isLoopbackOriginHost,
  sanitizeDownloadFilename,
} from './browser/browser-policy.ts';

export {
  buildLearningContextMenuPayload,
  buildW3cTextFragmentUrl,
  encodeTextFragmentComponent,
  resolveContextMenuLabels,
} from './browser/text-fragment.ts';
export type { BrowserContextMenuLabels } from './browser/text-fragment.ts';

export {
  buildCallScript,
  buildSetInputFilesScript,
  buildTypeScript,
  durationDebug,
  extractBase64FilePayloads,
  extractCanonicalFilePaths,
  messageOf,
  parseBridgeEnvelope,
  translateAxLiteScrollOptions,
} from './browser/bridge-protocol.ts';

export {
  buildEarlyOcclusionCss,
  buildEvenOddClipPath,
  buildOcclusionScript,
  isFullSlotModalOcclusion,
  toLogicalRect,
  toRoundedLogicalBounds,
  toViewRelativeLogicalRects,
} from './browser/occlusion-scripts.ts';

export { handleBrowserShellRequest } from './browser/shell-request-router.ts';
