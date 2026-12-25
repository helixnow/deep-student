/**
 * In-process Chrome DevTools Protocol (CDP) engine over Electron `webContents.debugger`.
 *
 * Delegates all shared CDP automation primitives (domain allowlist, AXTree/DOMSnapshot
 * building & diffing, password/OTP/Shadow-DOM guards, occlusion checks, key/modifier
 * mapping, SoM overlays, structured content extraction, HTML5 video control, dialog
 * retry, stability/wait loops, and ring buffers) to the portable `host/platform/cdp-core`
 * engine so desktop Electron and remote WebSocket CDP share one source of truth.
 */
import {
  ALLOWED_CDP_DOMAINS,
  assertActiveElementNotPasswordOrOtp,
  assertAllowedCdpMethod,
  assertCoordinateNotPasswordOrOtp,
  assertNodeNotPasswordOrOtp,
  assertRefNotOccluded,
  buildAxSnapshotTree,
  buildCdpKeyEventParams,
  buildExtractContentScript,
  buildSomOverlayScript,
  buildSomRemoveScript,
  captureHtml5VideoMoment,
  CDP_MODIFIER_ALT,
  CDP_MODIFIER_CONTROL,
  CDP_MODIFIER_META,
  CDP_MODIFIER_SHIFT,
  CDP_PROTOCOL_VERSION,
  clampDialogText,
  computeScreenshotClip,
  computeVideoContentRect,
  controlHtml5Video,
  DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  DEFAULT_EXTRACT_MAX_CHARS,
  DEFAULT_LOG_RING_CAPACITY,
  DEFAULT_MAX_SNAPSHOT_CHARS,
  DEFAULT_SCREENSHOT_MAX_WIDTH,
  DEFAULT_SCREENSHOT_QUALITY,
  DEFAULT_WAIT_TIMEOUT_MS,
  detectNewModalDialogs,
  diffSnapshotTrees,
  dispatchCdpKeyPress,
  dispatchMouseClick,
  dispatchMouseMove,
  dispatchMouseWheel,
  extractDomSnapshotMetrics,
  formatConsoleArg,
  formatPageScrollHeader,
  getNodeForLocation as cdpGetNodeForLocation,
  handleJavaScriptDialogWithRetry,
  highlightBackendNode,
  isPasswordOrOtpAttributes,
  isPasswordOrOtpNode,
  MAX_JS_DIALOG_TEXT_CHARS,
  MAX_PENDING_REQUESTS,
  MAX_WAIT_TIMEOUT_MS,
  mouseButtonsBitmask,
  parseFlatAttributes,
  PENDING_REQUEST_TTL_MS,
  performScroll,
  performTypeTextOnRef,
  quadCenter,
  readImageDimensionsBytes,
  resolveCdpKeySpec,
  resolveElementCenter,
  resolveSelectorBackendId,
  RingBuffer,
  selectOptionOnRef,
  stripRefPrefix,
  uploadBase64FilesToRef,
  verifyRefSemantics as cdpVerifyRefSemantics,
  VIDEO_CLEAN_SHOT_CSS,
  waitForPageConditions,
  waitForPageStability,
  type CdpAxFrameInput,
  type CdpAXNode,
  type CdpAXProperty,
  type CdpAXValue,
  type CdpBase64FilePayload,
  type CdpCaptureRegionRect,
  type CdpDescribedNode,
  type CdpDomNodeMetric,
  type CdpDOMSnapshotDocument,
  type CdpDOMSnapshotResult,
  type CdpErrorFactory,
  type CdpHandleDialogResult,
  type CdpJavaScriptDialogInfo,
  type CdpJavaScriptDialogType,
  type CdpKeySpec,
  type CdpLocationNodeResult,
  type CdpModalDialogDetectionResult,
  type CdpOperationContext,
  type CdpPageScrollSummary,
  type CdpRefBox,
  type CdpRefEntry,
  type CdpRefSemanticsCheckResult,
  type CdpSessionTransport,
  type CdpSnapshotNode,
  type CdpSnapshotResult,
  type CdpVideoControlResultData,
} from '../../host/platform/cdp-core/index.ts';
import {
  BrowserBridgeError,
  messageOf,
  type BrowserCaptureVideoMomentOptions,
  type BrowserCaptureVideoMomentResult,
  type BrowserClickOptions,
  type BrowserConsoleEntry,
  type BrowserExtractOptions,
  type BrowserHoverOptions,
  type BrowserNetworkEntry,
  type BrowserPageStabilityOptions,
  type BrowserPageStabilityResult,
  type BrowserPressKeyOptions,
  type BrowserRemoteInputOptions,
  type BrowserScreenshotOptions,
  type BrowserScreenshotResult,
  type BrowserSelectOptionOptions,
  type BrowserSnapshotOptions,
  type BrowserVideoControlOptions,
  type BrowserVideoControlResult,
  type BrowserWaitOptions,
} from './browser-protocol.ts';

export {
  ALLOWED_CDP_DOMAINS,
  assertAllowedCdpMethod,
  buildAxSnapshotTree,
  buildExtractContentScript,
  buildSomOverlayScript,
  buildSomRemoveScript,
  CDP_MODIFIER_ALT,
  CDP_MODIFIER_CONTROL,
  CDP_MODIFIER_META,
  CDP_MODIFIER_SHIFT,
  CDP_PROTOCOL_VERSION,
  computeVideoContentRect,
  DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  DEFAULT_EXTRACT_MAX_CHARS,
  DEFAULT_LOG_RING_CAPACITY,
  DEFAULT_MAX_SNAPSHOT_CHARS,
  DEFAULT_SCREENSHOT_MAX_WIDTH,
  DEFAULT_SCREENSHOT_QUALITY,
  DEFAULT_WAIT_TIMEOUT_MS,
  diffSnapshotTrees,
  extractDomSnapshotMetrics,
  formatPageScrollHeader,
  isPasswordOrOtpAttributes,
  isPasswordOrOtpNode,
  MAX_JS_DIALOG_TEXT_CHARS,
  MAX_PENDING_REQUESTS,
  MAX_WAIT_TIMEOUT_MS,
  parseFlatAttributes,
  PENDING_REQUEST_TTL_MS,
  quadCenter,
  resolveCdpKeySpec,
  RingBuffer,
  stripRefPrefix,
};

export type {
  CdpAxFrameInput,
  CdpAXNode,
  CdpAXProperty,
  CdpAXValue,
  CdpBase64FilePayload,
  CdpCaptureRegionRect,
  CdpDescribedNode,
  CdpDomNodeMetric,
  CdpDOMSnapshotDocument,
  CdpDOMSnapshotResult,
  CdpHandleDialogResult,
  CdpJavaScriptDialogInfo,
  CdpJavaScriptDialogType,
  CdpKeySpec,
  CdpLocationNodeResult,
  CdpModalDialogDetectionResult,
  CdpPageScrollSummary,
  CdpRefBox,
  CdpRefEntry,
  CdpRefSemanticsCheckResult,
  CdpSnapshotNode,
  CdpSnapshotResult,
};

export type DebuggerMessageListener = (event: unknown, method: string, params: unknown, sessionId?: string) => void;
export type DebuggerDetachListener = (event: unknown, reason: string) => void;

export interface DebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  on(event: 'message', listener: DebuggerMessageListener): unknown;
  on(event: 'detach', listener: DebuggerDetachListener): unknown;
  off(event: 'message', listener: DebuggerMessageListener): unknown;
  off(event: 'detach', listener: DebuggerDetachListener): unknown;
}

export interface CdpWebContentsLike {
  readonly debugger: DebuggerLike;
  isDestroyed(): boolean;
  getURL(): string;
  getTitle(): string;
  insertCSS?(css: string, options?: { cssOrigin?: 'author' | 'user' }): Promise<string>;
  removeInsertedCSS?(key: string): Promise<void>;
}

export interface CdpImageResizeResult {
  dataBase64: string;
  width: number;
  height: number;
  mimeType: 'image/png' | 'image/jpeg';
}

export type CdpImageResizer = (
  buffer: Buffer,
  mimeType: 'image/png' | 'image/jpeg',
  maxWidth: number,
  quality: number,
) => CdpImageResizeResult;

export interface BrowserCdpSessionOptions {
  webContents: CdpWebContentsLike;
  platform?: string;
  log?: (message: string) => void;
  resizeImage?: CdpImageResizer;
  logCapacity?: number;
  commandTimeoutMs?: number;
  onDialog?: (dialog: CdpJavaScriptDialogInfo) => void;
}

export type CdpExtractMode = 'article' | 'table' | 'list' | 'formula' | 'metadata';

export interface CdpExtractOptions extends BrowserExtractOptions {
  mode?: CdpExtractMode;
}

const ELECTRON_ERROR_FACTORY: CdpErrorFactory = {
  createBridgeError(code, message, details) {
    return new BrowserBridgeError({
      code,
      message,
      ...(details !== undefined && details !== null ? { details } : {}),
    });
  },
  isBridgeError(error) {
    return error instanceof BrowserBridgeError;
  },
};

export class BrowserCdpSession {
  private readonly webContents: CdpWebContentsLike;
  private readonly platform: string;
  private readonly log: (message: string) => void;
  private readonly resizeImage: CdpImageResizer | null;
  private readonly onDialog: ((dialog: CdpJavaScriptDialogInfo) => void) | null;
  private readonly commandTimeoutMs: number;
  private readonly consoleRing: RingBuffer<BrowserConsoleEntry>;
  private readonly networkRing: RingBuffer<BrowserNetworkEntry>;
  private readonly childSessions = new Map<string, { targetId: string; frameId?: string }>();
  private readonly pendingRequests = new Map<
    string,
    { url: string; method: string; resourceType: string; startedAt: number; sessionId?: string }
  >();
  private readonly overlayEnabledSessions = new Set<string>();
  private readonly transport: CdpSessionTransport;
  private readonly opCtx: CdpOperationContext;

  private refs = new Map<string, CdpRefEntry>();
  private epoch = 0;
  private lastSnapshotUrl: string | null = null;
  private lastSnapshotTree: string | null = null;
  private pendingDialog: CdpJavaScriptDialogInfo | null = null;
  private lastDialog: CdpJavaScriptDialogInfo | null = null;
  private dialogSessionId: string | undefined = undefined;
  private listenersBound = false;
  private domainsInitialized = false;
  private attachGeneration = 0;
  private attachPromise: Promise<void> | null = null;
  private lastNetworkActivityAt = 0;
  private videoCleanShotRefCount = 0;
  private videoCleanShotCssKey: string | null = null;
  private videoCleanShotInsertPromise: Promise<void> | null = null;
  private videoCleanShotSafetyTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly onMessage: DebuggerMessageListener;
  private readonly onDetach: DebuggerDetachListener;

  constructor(options: BrowserCdpSessionOptions) {
    this.webContents = options.webContents;
    this.platform = options.platform ?? process.platform;
    this.log = options.log ?? (() => undefined);
    this.resizeImage = options.resizeImage ?? null;
    this.onDialog = options.onDialog ?? null;
    this.commandTimeoutMs = Math.max(
      100,
      Math.min(60_000, Math.trunc(options.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS)),
    );
    const capacity = options.logCapacity ?? DEFAULT_LOG_RING_CAPACITY;
    this.consoleRing = new RingBuffer<BrowserConsoleEntry>(capacity);
    this.networkRing = new RingBuffer<BrowserNetworkEntry>(capacity);

    this.transport = {
      send: <T = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string,
      ) => this.send<T>(method, params, sessionId),
      evaluate: <T = unknown>(
        expression: string,
        evalOptions?: { sessionId?: string; awaitPromise?: boolean; contextId?: number },
      ) => this.evaluateInternal<T>(expression, evalOptions?.sessionId, evalOptions?.awaitPromise ?? false),
      log: (_level, message) => {
        this.log(message);
      },
    };

    this.opCtx = {
      transport: this.transport,
      errors: ELECTRON_ERROR_FACTORY,
      platform: this.platform,
    };

    this.onMessage = (_event, method, params, sessionId) => {
      this.handleProtocolEvent(method, (params ?? {}) as Record<string, unknown>, sessionId);
    };
    this.onDetach = (_event, reason) => {
      this.attachGeneration += 1;
      this.domainsInitialized = false;
      this.attachPromise = null;
      this.childSessions.clear();
      this.pendingRequests.clear();
      this.overlayEnabledSessions.clear();
      this.pendingDialog = null;
      this.dialogSessionId = undefined;
      this.log(`[browser.cdp] debugger detached: ${reason}`);
    };
  }

  getPendingDialog(): CdpJavaScriptDialogInfo | null {
    return this.pendingDialog ? { ...this.pendingDialog } : null;
  }

  getLastDialog(): CdpJavaScriptDialogInfo | null {
    return this.lastDialog ? { ...this.lastDialog } : null;
  }

  consumeLastDialog(): CdpJavaScriptDialogInfo | null {
    if (!this.lastDialog) return null;
    const copy = { ...this.lastDialog };
    if (this.lastDialog.handled) {
      this.lastDialog = null;
    }
    return copy;
  }

  getEpoch(): number {
    return this.epoch;
  }

  hasRef(ref: string): boolean {
    return this.refs.has(ref);
  }

  isAttached(): boolean {
    if (this.webContents.isDestroyed()) return false;
    return this.webContents.debugger.isAttached();
  }

  async ensureAttached(): Promise<void> {
    if (this.webContents.isDestroyed()) {
      throw new Error('webview not found: browser-content');
    }
    if (this.domainsInitialized && this.webContents.debugger.isAttached()) {
      return;
    }
    if (this.attachPromise !== null) {
      return this.attachPromise;
    }
    const run = this.attachInternal().finally(() => {
      if (this.attachPromise === run) {
        this.attachPromise = null;
      }
    });
    this.attachPromise = run;
    return run;
  }

  private async attachInternal(): Promise<void> {
    if (this.webContents.isDestroyed()) {
      throw new Error('webview not found: browser-content');
    }
    const dbg = this.webContents.debugger;
    if (!dbg.isAttached()) {
      dbg.attach(CDP_PROTOCOL_VERSION);
      this.domainsInitialized = false;
    }
    if (!this.listenersBound) {
      dbg.on('message', this.onMessage);
      dbg.on('detach', this.onDetach);
      this.listenersBound = true;
    }
    const generation = this.attachGeneration;
    if (!this.domainsInitialized) {
      await this.sendBestEffortAttached('Page.enable');
      await this.sendBestEffortAttached('Runtime.enable');
      await this.sendBestEffortAttached('Network.enable');
      await this.sendBestEffortAttached('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      if (generation !== this.attachGeneration || this.webContents.isDestroyed()) {
        this.domainsInitialized = false;
        throw new Error('debugger detached during CDP initialization');
      }
      this.domainsInitialized = true;
    }
  }

  private async sendBestEffortAttached(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    assertAllowedCdpMethod(method);
    const stepTimeoutMs = Math.max(100, Math.min(this.commandTimeoutMs, 5_000));
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const dbg = this.webContents.debugger;
      const cmdPromise = sessionId !== undefined
        ? dbg.sendCommand(method, params, sessionId)
        : dbg.sendCommand(method, params);
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`CDP init command ${method} timed out after ${stepTimeoutMs}ms`));
        }, stepTimeoutMs);
      });
      return await Promise.race([cmdPromise, timeoutPromise]);
    } catch (error) {
      this.log(`[browser.cdp] optional command ${method} failed: ${messageOf(error)}`);
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private forceClearVideoCleanShotCss(): void {
    if (this.videoCleanShotSafetyTimer !== null) {
      clearTimeout(this.videoCleanShotSafetyTimer);
      this.videoCleanShotSafetyTimer = null;
    }
    this.videoCleanShotRefCount = 0;
    this.videoCleanShotInsertPromise = null;
    const key = this.videoCleanShotCssKey;
    this.videoCleanShotCssKey = null;
    if (
      key !== null &&
      !this.webContents.isDestroyed() &&
      typeof this.webContents.removeInsertedCSS === 'function'
    ) {
      void this.webContents.removeInsertedCSS(key).catch(() => undefined);
    }
  }

  detach(): void {
    this.attachGeneration += 1;
    this.forceClearVideoCleanShotCss();
    const destroyed = this.webContents.isDestroyed();
    const dbg = destroyed ? null : this.webContents.debugger;
    if (this.listenersBound) {
      if (dbg) {
        try {
          dbg.off('message', this.onMessage);
          dbg.off('detach', this.onDetach);
        } catch (error) {
          this.log(`[browser.cdp] failed to unbind debugger listeners: ${messageOf(error)}`);
        }
      }
      this.listenersBound = false;
    }
    this.domainsInitialized = false;
    this.attachPromise = null;
    this.childSessions.clear();
    this.pendingRequests.clear();
    this.overlayEnabledSessions.clear();
    this.pendingDialog = null;
    this.dialogSessionId = undefined;
    try {
      if (dbg && !this.webContents.isDestroyed() && dbg.isAttached()) {
        dbg.detach();
      }
    } catch (error) {
      this.log(`[browser.cdp] failed to detach debugger: ${messageOf(error)}`);
    }
  }

  private prunePendingRequests(now = Date.now()): void {
    const cutoff = now - PENDING_REQUEST_TTL_MS;
    for (const [id, req] of this.pendingRequests.entries()) {
      if (req.startedAt < cutoff) {
        this.pendingRequests.delete(id);
      }
    }
    while (this.pendingRequests.size > MAX_PENDING_REQUESTS) {
      const oldestKey = this.pendingRequests.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingRequests.delete(oldestKey);
    }
  }

  private async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T> {
    assertAllowedCdpMethod(method);
    await this.ensureAttached();
    const dbg = this.webContents.debugger;
    const cmdPromise = sessionId !== undefined
      ? dbg.sendCommand(method, params, sessionId)
      : dbg.sendCommand(method, params);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new BrowserBridgeError({
            code: 'CDP_TIMEOUT',
            message: `CDP command ${method} timed out after ${this.commandTimeoutMs}ms`,
            details: { method, timeoutMs: this.commandTimeoutMs },
          }),
        );
      }, this.commandTimeoutMs);
    });
    try {
      const result = await Promise.race([cmdPromise, timeoutPromise]);
      return result as T;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private handleProtocolEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    const normalizedSessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
    if (method === 'Page.javascriptDialogOpening') {
      const rawType = typeof params.type === 'string' ? params.type : 'alert';
      const type: CdpJavaScriptDialogType =
        rawType === 'confirm' || rawType === 'prompt' || rawType === 'beforeunload' ? rawType : 'alert';
      const clampedMessage = typeof params.message === 'string' ? clampDialogText(params.message) : '';
      const clampedDefaultPrompt = typeof params.defaultPrompt === 'string'
        ? clampDialogText(params.defaultPrompt)
        : undefined;
      const info: CdpJavaScriptDialogInfo = {
        type,
        message: clampedMessage,
        url: typeof params.url === 'string' ? params.url : this.webContents.getURL(),
        ...(clampedDefaultPrompt !== undefined ? { defaultPrompt: clampedDefaultPrompt } : {}),
        ...(typeof params.hasBrowserHandler === 'boolean' ? { hasBrowserHandler: params.hasBrowserHandler } : {}),
        openedAt: Date.now(),
        autoHandled: false,
        handled: false,
      };
      this.lastDialog = info;
      this.dialogSessionId = normalizedSessionId;
      if (type === 'alert') {
        info.autoHandled = true;
        info.handled = true;
        info.accepted = true;
        this.pendingDialog = null;
        void this.autoAcceptAlertDialog(normalizedSessionId);
      } else {
        this.pendingDialog = info;
      }
      if (this.onDialog !== null) {
        try {
          this.onDialog({ ...info });
        } catch (error) {
          this.log(`[browser.cdp] onDialog listener failed: ${messageOf(error)}`);
        }
      }
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      if (this.pendingDialog !== null) {
        this.pendingDialog.handled = true;
        if (typeof params.result === 'boolean') {
          this.pendingDialog.accepted = params.result;
        }
        if (typeof params.userInput === 'string') {
          this.pendingDialog.promptText = clampDialogText(params.userInput);
        }
        this.lastDialog = { ...this.pendingDialog };
        this.pendingDialog = null;
        this.dialogSessionId = undefined;
      }
      return;
    }
    if (method === 'Target.attachedToTarget') {
      const targetSessionId = typeof params.sessionId === 'string' ? params.sessionId : null;
      const targetInfo = (params.targetInfo ?? {}) as Record<string, unknown>;
      const targetType = typeof targetInfo.type === 'string' ? targetInfo.type : '';
      const targetId = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : '';
      if (targetSessionId !== null && (targetType === 'iframe' || targetType === 'page')) {
        this.childSessions.set(targetSessionId, { targetId, frameId: targetId || undefined });
        void this.sendBestEffortAttached('Page.enable', undefined, targetSessionId);
        void this.sendBestEffortAttached('Runtime.enable', undefined, targetSessionId);
        void this.sendBestEffortAttached('Network.enable', undefined, targetSessionId);
      }
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const targetSessionId = typeof params.sessionId === 'string' ? params.sessionId : null;
      if (targetSessionId !== null) {
        this.childSessions.delete(targetSessionId);
        this.overlayEnabledSessions.delete(targetSessionId);
        for (const [refKey, refEntry] of this.refs.entries()) {
          if (refEntry.sessionId === targetSessionId) {
            this.refs.delete(refKey);
          }
        }
        for (const [reqId, req] of this.pendingRequests.entries()) {
          if (req.sessionId === targetSessionId) {
            this.pendingRequests.delete(reqId);
          }
        }
      }
      this.lastNetworkActivityAt = Date.now();
      return;
    }
    if (method === 'Page.frameNavigated') {
      const frame = (params.frame ?? {}) as Record<string, unknown>;
      if (frame.parentId === undefined && normalizedSessionId === undefined) {
        this.refs.clear();
        this.overlayEnabledSessions.clear();
        this.lastSnapshotTree = null;
        this.pendingRequests.clear();
        this.pendingDialog = null;
        this.dialogSessionId = undefined;
        this.lastNetworkActivityAt = Date.now();
      } else if (normalizedSessionId !== undefined) {
        this.overlayEnabledSessions.delete(normalizedSessionId);
        for (const [refKey, refEntry] of this.refs.entries()) {
          if (refEntry.sessionId === normalizedSessionId) {
            this.refs.delete(refKey);
          }
        }
      }
      return;
    }
    if (method === 'Runtime.consoleAPICalled') {
      const level = typeof params.type === 'string' ? params.type : 'log';
      const args = Array.isArray(params.args) ? (params.args as Record<string, unknown>[]) : [];
      const text = args.map(formatConsoleArg).filter((item) => item !== '').join(' ').slice(0, 1_000);
      const stack = (params.stackTrace ?? {}) as { callFrames?: Array<{ url?: string; lineNumber?: number }> };
      const topFrame = stack.callFrames?.[0];
      const entry: BrowserConsoleEntry = {
        level,
        text,
        timestamp: typeof params.timestamp === 'number' ? Math.round(params.timestamp) : Date.now(),
        ...(typeof topFrame?.url === 'string' && topFrame.url !== '' ? { url: topFrame.url } : {}),
        ...(typeof topFrame?.lineNumber === 'number' ? { lineNumber: topFrame.lineNumber } : {}),
      };
      this.consoleRing.push(entry);
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : null;
      const request = (params.request ?? {}) as Record<string, unknown>;
      if (requestId !== null) {
        const now = Date.now();
        this.lastNetworkActivityAt = now;
        this.pendingRequests.set(requestId, {
          url: typeof request.url === 'string' ? request.url : '',
          method: typeof request.method === 'string' ? request.method : 'GET',
          resourceType: typeof params.type === 'string' ? params.type : 'Other',
          startedAt: now,
          ...(normalizedSessionId !== undefined ? { sessionId: normalizedSessionId } : {}),
        });
        this.prunePendingRequests(now);
      }
      return;
    }
    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = (params.response ?? {}) as Record<string, unknown>;
      const pending = this.pendingRequests.get(requestId);
      this.lastNetworkActivityAt = Date.now();
      this.networkRing.push({
        requestId,
        url: typeof response.url === 'string' ? response.url : pending?.url ?? '',
        method: pending?.method ?? 'GET',
        status: typeof response.status === 'number' ? response.status : 0,
        statusText: typeof response.statusText === 'string' ? response.statusText : '',
        resourceType: typeof params.type === 'string' ? params.type : pending?.resourceType ?? 'Other',
        failed: false,
        timestamp: Date.now(),
      });
      return;
    }
    if (method === 'Network.loadingFinished') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      this.pendingRequests.delete(requestId);
      this.lastNetworkActivityAt = Date.now();
      return;
    }
    if (method === 'Network.loadingFailed') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const pending = this.pendingRequests.get(requestId);
      this.pendingRequests.delete(requestId);
      this.lastNetworkActivityAt = Date.now();
      this.networkRing.push({
        requestId,
        url: pending?.url ?? '',
        method: pending?.method ?? 'GET',
        status: 0,
        statusText: '',
        resourceType: typeof params.type === 'string' ? params.type : pending?.resourceType ?? 'Other',
        failed: true,
        ...(typeof params.errorText === 'string' ? { errorText: params.errorText } : {}),
        timestamp: Date.now(),
      });
    }
  }

  private async evaluateInternal<T>(
    expression: string,
    sessionId?: string,
    awaitPromise = false,
  ): Promise<T> {
    const reply = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise,
      },
      sessionId,
    );
    if (reply?.exceptionDetails) {
      const msg =
        reply.exceptionDetails.exception?.description ??
        reply.exceptionDetails.text ??
        'Runtime evaluation failed';
      throw new Error(msg);
    }
    return reply?.result?.value as T;
  }

  private async getViewportAndScroll(): Promise<{
    viewport: { w: number; h: number; dpr: number };
    pageScroll: CdpPageScrollSummary | null;
  }> {
    try {
      const metrics = await this.send<{
        cssVisualViewport?: { clientWidth?: number; clientHeight?: number; pageY?: number };
        visualViewport?: { clientWidth?: number; clientHeight?: number; pageY?: number; scale?: number };
        cssContentSize?: { width?: number; height?: number };
        contentSize?: { width?: number; height?: number };
      }>('Page.getLayoutMetrics');
      const w = Math.round(metrics?.cssVisualViewport?.clientWidth ?? metrics?.visualViewport?.clientWidth ?? 0);
      const h = Math.round(metrics?.cssVisualViewport?.clientHeight ?? metrics?.visualViewport?.clientHeight ?? 0);
      if (w > 0 && h > 0) {
        const dpr = metrics?.visualViewport?.scale ?? 1;
        const rawScrollY = metrics?.cssVisualViewport?.pageY ?? metrics?.visualViewport?.pageY ?? 0;
        const rawScrollH = metrics?.cssContentSize?.height ?? metrics?.contentSize?.height ?? h;
        const scrollY = Number.isFinite(rawScrollY) ? Math.max(0, Math.round(rawScrollY)) : 0;
        const scrollHeight = Number.isFinite(rawScrollH)
          ? Math.max(h, scrollY + h, Math.round(rawScrollH))
          : Math.max(h, scrollY + h);
        return {
          viewport: { w, h, dpr },
          pageScroll: { vw: w, vh: h, scrollY, scrollHeight },
        };
      }
    } catch (error) {
      this.log(`[browser.cdp] Page.getLayoutMetrics fallback: ${messageOf(error)}`);
    }
    try {
      const vp = await this.evaluateInternal<{
        w: number;
        h: number;
        dpr: number;
        scrollY?: number;
        scrollHeight?: number;
      }>(
        '({ w: window.innerWidth || 0, h: window.innerHeight || 0, dpr: window.devicePixelRatio || 1, scrollY: window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0, scrollHeight: Math.max((document.documentElement && document.documentElement.scrollHeight) || 0, (document.body && document.body.scrollHeight) || 0) })',
      );
      if (vp && typeof vp.w === 'number' && typeof vp.h === 'number') {
        const scrollY =
          typeof vp.scrollY === 'number' && Number.isFinite(vp.scrollY) ? Math.max(0, Math.round(vp.scrollY)) : 0;
        const scrollHeight =
          typeof vp.scrollHeight === 'number' && Number.isFinite(vp.scrollHeight)
            ? Math.max(vp.h, scrollY + vp.h, Math.round(vp.scrollHeight))
            : Math.max(vp.h, scrollY + vp.h);
        return {
          viewport: { w: vp.w, h: vp.h, dpr: vp.dpr || 1 },
          pageScroll: vp.w > 0 && vp.h > 0 ? { vw: vp.w, vh: vp.h, scrollY, scrollHeight } : null,
        };
      }
    } catch (error) {
      this.log(`[browser.cdp] viewport eval fallback: ${messageOf(error)}`);
    }
    return { viewport: { w: 0, h: 0, dpr: 1 }, pageScroll: null };
  }

  private async resolveFrameViewportOffset(
    frameId: string | undefined,
  ): Promise<{ offsetX: number; offsetY: number }> {
    if (typeof frameId !== 'string' || frameId === '') {
      return { offsetX: 0, offsetY: 0 };
    }
    try {
      const owner = await this.send<{ backendNodeId?: number; nodeId?: number }>('DOM.getFrameOwner', { frameId });
      const backendNodeId = owner?.backendNodeId;
      const nodeId = owner?.nodeId;
      if (typeof backendNodeId !== 'number' && typeof nodeId !== 'number') {
        return { offsetX: 0, offsetY: 0 };
      }
      const boxModel = await this.send<{
        model?: { content?: number[]; border?: number[]; padding?: number[] };
      }>(
        'DOM.getBoxModel',
        typeof backendNodeId === 'number' && backendNodeId > 0 ? { backendNodeId } : { nodeId },
      );
      const quad = boxModel?.model?.content ?? boxModel?.model?.border ?? boxModel?.model?.padding;
      if (Array.isArray(quad) && quad.length >= 8) {
        const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
        const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
        if (xs.every(Number.isFinite) && ys.every(Number.isFinite)) {
          return {
            offsetX: Math.round(Math.min(...xs)),
            offsetY: Math.round(Math.min(...ys)),
          };
        }
      }
    } catch (error) {
      this.log(`[browser.cdp] OOPIF frame offset fallback (${frameId}): ${messageOf(error)}`);
    }
    return { offsetX: 0, offsetY: 0 };
  }

  private pendingDialogAttachment(): Record<string, unknown> {
    if (this.pendingDialog === null) return {};
    return {
      dialogOpened: true,
      jsDialog: { ...this.pendingDialog },
    };
  }

  async snapshot(options: Partial<BrowserSnapshotOptions> = {}): Promise<CdpSnapshotResult> {
    await this.ensureAttached();
    const interactiveOnly = options.interactiveOnly !== false;
    const maxChars = options.maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
    const wantsDiff = options.diff === true;

    let rootBackendNodeIds: Set<number> | null = null;
    if (typeof options.selector === 'string' && options.selector.trim() !== '') {
      const trimmedSelector = options.selector.trim();
      const backendId = await resolveSelectorBackendId(this.transport, trimmedSelector, { depth: 1 });
      if (backendId === null) {
        throw new BrowserBridgeError({
          code: 'NOT_FOUND',
          message: `selector did not match any element: ${trimmedSelector}`,
          details: { selector: trimmedSelector },
        });
      }
      rootBackendNodeIds = new Set<number>([backendId]);
    }

    const axFrames: CdpAxFrameInput[] = [];
    const mainAx = await this.send<{ nodes?: CdpAXNode[] }>('Accessibility.getFullAXTree');
    axFrames.push({ nodes: Array.isArray(mainAx?.nodes) ? mainAx.nodes : [] });

    for (const [childSessionId, info] of this.childSessions.entries()) {
      try {
        const childAx = await this.send<{ nodes?: CdpAXNode[] }>('Accessibility.getFullAXTree', {}, childSessionId);
        if (Array.isArray(childAx?.nodes) && childAx.nodes.length > 0) {
          const { offsetX, offsetY } = await this.resolveFrameViewportOffset(info.frameId);
          axFrames.push({
            nodes: childAx.nodes,
            frameId: info.frameId,
            sessionId: childSessionId,
            offsetX,
            offsetY,
          });
        }
      } catch (error) {
        this.log(`[browser.cdp] skipping OOPIF AX tree (${childSessionId}): ${messageOf(error)}`);
      }
    }

    let domSnapshot: CdpDOMSnapshotResult | null = null;
    try {
      domSnapshot = await this.send<CdpDOMSnapshotResult>('DOMSnapshot.captureSnapshot', {
        computedStyles: ['display', 'visibility', 'opacity', 'cursor', 'pointer-events'],
      });
    } catch (error) {
      this.log(`[browser.cdp] DOMSnapshot.captureSnapshot unavailable: ${messageOf(error)}`);
    }

    const url = this.webContents.getURL();
    const title = this.webContents.getTitle();
    const { viewport, pageScroll } = await this.getViewportAndScroll();

    const built = buildAxSnapshotTree({
      axFrames,
      domSnapshot,
      interactiveOnly,
      maxChars,
      rootBackendNodeIds,
      pageScroll,
    });

    this.epoch += 1;
    this.refs = built.refs;

    let tree = built.tree;
    let truncated = built.truncated;
    let diffApplied = false;

    if (wantsDiff && this.lastSnapshotTree !== null && this.lastSnapshotUrl === url) {
      const diffed = diffSnapshotTrees(this.lastSnapshotTree, built.tree, maxChars);
      tree = diffed.tree;
      truncated = diffed.truncated;
      diffApplied = true;
    }

    this.lastSnapshotUrl = url;
    this.lastSnapshotTree = built.tree;

    return {
      url,
      title,
      viewport,
      engine: 'ax-cdp',
      interactiveOnly,
      diff: diffApplied,
      truncated,
      count: built.nodes.length,
      epoch: this.epoch,
      nodes: built.nodes,
      tree,
    };
  }

  private requireRef(ref: string): CdpRefEntry {
    const entry = this.refs.get(ref);
    if (!entry) {
      throw new BrowserBridgeError({
        code: 'STALE_REF',
        message: `ref not found or detached: ${ref}`,
        details: { ref, epoch: this.epoch },
      });
    }
    return entry;
  }

  private async resolveRefCenter(entry: CdpRefEntry): Promise<{ x: number; y: number }> {
    return resolveElementCenter(this.opCtx, {
      backendNodeId: entry.backendDOMNodeId,
      ref: entry.ref,
      sessionId: entry.sessionId,
      preferBorderQuad: true,
      fallbackBox: entry.box,
    });
  }

  private async assertCoordinateSafe(x: number, y: number): Promise<void> {
    const roundedX = Math.round(x);
    const roundedY = Math.round(y);
    await assertCoordinateNotPasswordOrOtp(this.opCtx, x, y, {
      mapViewportToPageCoords: false,
      requireLocatedNode: false,
      blockedMessage: 'password/OTP fields cannot be interacted with by agent bridge',
      checkFailedMessage: 'coordinate password/OTP verification failed (fail-closed)',
      makeDetails: (reason) => ({
        reason,
        takeoverRequired: true,
        point: { x: roundedX, y: roundedY },
      }),
    });
  }

  private async assertFocusedSafe(key: string): Promise<void> {
    await assertActiveElementNotPasswordOrOtp(this.opCtx, {
      sessionIds: [undefined, ...this.childSessions.keys()],
      blockedMessage: 'password/OTP fields cannot receive key presses from agent bridge',
      checkFailedMessage: 'focused element password/OTP verification failed (fail-closed)',
      contextDetails: { key },
    });
  }

  async click(target: BrowserClickOptions): Promise<unknown> {
    await this.ensureAttached();
    let x: number;
    let y: number;
    let entry: CdpRefEntry | null = null;
    if (typeof target.ref === 'string') {
      entry = this.requireRef(target.ref);
      await assertNodeNotPasswordOrOtp(this.opCtx, {
        backendNodeId: entry.backendDOMNodeId,
        sessionId: entry.sessionId,
        blockedMessage: 'password/OTP fields cannot be interacted with by agent bridge',
        blockedDetails: { reason: 'password_field', ref: target.ref },
      });
      const center = await this.resolveRefCenter(entry);
      x = center.x;
      y = center.y;
      if (entry.sessionId === undefined) {
        await assertRefNotOccluded(this.opCtx, {
          ref: entry.ref,
          role: entry.role,
          name: entry.name,
          targetBackendNodeId: entry.backendDOMNodeId,
          x,
          y,
          mapViewportToPageCoords: false,
        });
      }
    } else if (
      typeof target.x === 'number' &&
      Number.isFinite(target.x) &&
      typeof target.y === 'number' &&
      Number.isFinite(target.y)
    ) {
      x = target.x;
      y = target.y;
      await this.assertCoordinateSafe(x, y);
    } else {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'click requires {ref} or {x,y}',
      });
    }

    const button = target.button ?? 'left';
    const doubleClick = target.doubleClick === true;
    await dispatchMouseClick(this.transport, x, y, {
      sessionId: entry?.sessionId,
      button,
      doubleClick,
      includeButtonsMask: true,
    });

    return {
      mode: entry !== null ? 'ref' : 'xy',
      ...(entry !== null ? { ref: entry.ref, role: entry.role, name: entry.name } : {}),
      point: { x: Math.round(x), y: Math.round(y) },
      button,
      doubleClick,
      engine: 'ax-cdp',
      ...this.pendingDialogAttachment(),
    };
  }

  async hover(target: BrowserHoverOptions): Promise<unknown> {
    await this.ensureAttached();
    let x: number;
    let y: number;
    let entry: CdpRefEntry | null = null;
    if (typeof target.ref === 'string') {
      entry = this.requireRef(target.ref);
      const center = await this.resolveRefCenter(entry);
      x = center.x;
      y = center.y;
    } else if (
      typeof target.x === 'number' &&
      Number.isFinite(target.x) &&
      typeof target.y === 'number' &&
      Number.isFinite(target.y)
    ) {
      x = target.x;
      y = target.y;
    } else {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'hover requires {ref} or {x,y}',
      });
    }

    await dispatchMouseMove(this.transport, x, y, {
      sessionId: entry?.sessionId,
      button: 'none',
      buttons: 0,
    });

    return {
      mode: entry !== null ? 'ref' : 'xy',
      ...(entry !== null ? { ref: entry.ref, role: entry.role, name: entry.name } : {}),
      point: { x: Math.round(x), y: Math.round(y) },
      engine: 'ax-cdp',
    };
  }

  async typeText(options: { ref: string; text: string; clear?: boolean; submit?: boolean }): Promise<unknown> {
    await this.ensureAttached();
    const entry = this.requireRef(options.ref);
    const res = await performTypeTextOnRef(this.opCtx, {
      ref: entry.ref,
      backendNodeId: entry.backendDOMNodeId,
      text: options.text,
      clear: options.clear,
      submit: options.submit,
      sessionId: entry.sessionId,
      fallbackBox: entry.box,
      blockedMessage: 'password fields cannot be typed by agent bridge',
      preferBorderQuad: true,
      includeButtonsMask: true,
    });

    return {
      mode: 'ref',
      ref: entry.ref,
      role: entry.role,
      name: entry.name,
      length: options.text.length,
      cleared: res.cleared,
      submitted: res.submitted,
      ...(res.isContentEditable ? { richText: true } : {}),
      engine: 'ax-cdp',
      ...this.pendingDialogAttachment(),
    };
  }

  async pressKey(options: BrowserPressKeyOptions): Promise<unknown> {
    await this.ensureAttached();
    await this.assertFocusedSafe(options.key);
    const spec = await dispatchCdpKeyPress(this.transport, options.key, {
      modifiers: options.modifiers,
      rawKeyDownWhenNoText: true,
    });
    return {
      key: spec.key,
      code: spec.code,
      modifiers: spec.modifiers,
      engine: 'ax-cdp',
      ...this.pendingDialogAttachment(),
    };
  }

  async selectOption(options: BrowserSelectOptionOptions): Promise<unknown> {
    await this.ensureAttached();
    const entry = this.requireRef(options.ref);
    const result = await selectOptionOnRef(this.opCtx, {
      ref: entry.ref,
      role: entry.role,
      backendNodeId: entry.backendDOMNodeId,
      values: options.values,
      sessionId: entry.sessionId,
      fallbackBox: entry.box,
      resolveErrorCode: 'STALE_REF',
      ariaNotFoundErrorCode: 'INVALID_TARGET',
      ariaExpandDelayMs: 45,
      preferBorderQuad: true,
      includeButtonsMask: true,
    });
    return {
      ref: entry.ref,
      ...(result.mode === 'aria-combobox' ? { mode: 'aria-combobox' } : {}),
      selectedValues: result.selectedValues,
      selectedLabels: result.selectedLabels,
      engine: 'ax-cdp',
      ...this.pendingDialogAttachment(),
    };
  }

  async setInputFiles(
    ref: string,
    files: readonly (string | CdpBase64FilePayload)[],
  ): Promise<unknown> {
    await this.ensureAttached();
    const entry = this.requireRef(ref);
    if (files.length === 0) {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'at least one file is required',
        details: { ref },
      });
    }
    const allPaths = files.every((item): item is string => typeof item === 'string');
    if (allPaths) {
      await this.send(
        'DOM.setFileInputFiles',
        {
          backendNodeId: entry.backendDOMNodeId,
          files: [...files],
        },
        entry.sessionId,
      );
      return {
        ref: entry.ref,
        files: [...files],
        count: files.length,
        engine: 'ax-cdp',
      };
    }

    const uploaded = await uploadBase64FilesToRef(this.opCtx, {
      ref: entry.ref,
      backendNodeId: entry.backendDOMNodeId,
      files: files as readonly CdpBase64FilePayload[],
      sessionId: entry.sessionId,
    });
    return {
      ref: entry.ref,
      files: uploaded,
      count: uploaded.length,
      submitted: false,
      engine: 'ax-cdp',
    };
  }

  async scroll(options: { direction?: string | null; amount?: number | null; ref?: string | null }): Promise<unknown> {
    await this.ensureAttached();
    const entry = typeof options.ref === 'string' && options.ref !== '' ? this.requireRef(options.ref) : undefined;
    const res = await performScroll(this.opCtx, {
      direction: options.direction,
      amount: options.amount,
      targetBackendNodeId: entry?.backendDOMNodeId,
      targetRef: entry?.ref ?? null,
      sessionId: entry?.sessionId,
      resolveDefaultCenter: async () => {
        const { viewport } = await this.getViewportAndScroll();
        return viewport.w > 0 && viewport.h > 0
          ? { x: Math.round(viewport.w / 2), y: Math.round(viewport.h / 2) }
          : { x: 200, y: 200 };
      },
      ...(entry !== undefined ? { resolveTargetCenter: () => this.resolveRefCenter(entry) } : {}),
      bottomTolerancePx: 2,
    });
    if (res.direction === 'top' || res.direction === 'bottom') {
      return {
        direction: res.direction,
        amount: 0,
        movedPx: res.movedPx,
        scrollPercent: res.scrollPercent,
        atTop: res.atTop,
        atBottom: res.atBottom,
        engine: 'ax-cdp',
      };
    }
    return {
      ...res,
      engine: 'ax-cdp',
    };
  }

  async waitFor(options: BrowserWaitOptions = {}): Promise<unknown> {
    await this.ensureAttached();
    const loadState =
      options.loadState ?? (options.text === undefined && options.selector === undefined ? 'load' : undefined);
    const { elapsedMs } = await waitForPageConditions(this.opCtx, {
      text: options.text,
      selector: options.selector,
      loadState,
      timeoutMs: options.timeoutMs,
      pollIntervalMs: 120,
      requireVisibleSelector: true,
      getInflightCount: () => this.pendingRequests.size,
      getLastNetworkActivityAt: () => this.lastNetworkActivityAt,
    });
    return {
      matched: true,
      elapsedMs,
      url: this.webContents.getURL(),
      engine: 'ax-cdp',
    };
  }

  async waitForStability(
    options: BrowserPageStabilityOptions = {},
  ): Promise<BrowserPageStabilityResult> {
    await this.ensureAttached();
    const outcome = await waitForPageStability(this.transport, {
      timeoutMs: options.timeoutMs,
      domSettleMs: options.domSettleMs,
      networkQuietMs: options.networkQuietMs,
      layoutSettleMs: options.layoutSettleMs,
      pollIntervalMs: options.pollIntervalMs,
      useDomMutationProbe: true,
      getActiveInflightCount: (now) => {
        this.prunePendingRequests(now);
        let activeInflightCount = 0;
        for (const req of this.pendingRequests.values()) {
          const rt = req.resourceType.toLowerCase();
          if (rt === 'websocket' || rt === 'eventsource') continue;
          activeInflightCount += 1;
        }
        return activeInflightCount;
      },
      getLastNetworkActivityAt: () => this.lastNetworkActivityAt,
    });
    return {
      stable: outcome.stable,
      timedOut: outcome.timedOut,
      elapsedMs: outcome.elapsedMs,
      signals: outcome.signals,
    };
  }

  async extractContent(options: CdpExtractOptions = {}): Promise<unknown> {
    await this.ensureAttached();
    const maxChars = options.maxChars ?? DEFAULT_EXTRACT_MAX_CHARS;
    const startIndex =
      typeof options.startIndex === 'number' && Number.isFinite(options.startIndex)
        ? Math.max(0, Math.round(options.startIndex))
        : 0;
    const mode: CdpExtractMode = options.mode ?? 'article';
    return this.evaluateInternal<Record<string, unknown>>(buildExtractContentScript(maxChars, startIndex, mode));
  }

  async screenshot(options: BrowserScreenshotOptions = {}): Promise<BrowserScreenshotResult> {
    await this.ensureAttached();
    const fullPage = options.fullPage === true;
    const annotate = options.annotate === true;
    const maxWidth = options.maxWidth ?? DEFAULT_SCREENSHOT_MAX_WIDTH;
    const quality = options.quality ?? DEFAULT_SCREENSHOT_QUALITY;
    const format: 'png' | 'jpeg' = quality === 100 ? 'png' : 'jpeg';
    const mimeType: 'image/png' | 'image/jpeg' = format === 'png' ? 'image/png' : 'image/jpeg';

    let overlayApplied = false;
    try {
      if (annotate) {
        const marks: Array<{ ref: string; box: CdpRefBox }> = [];
        for (const entry of this.refs.values()) {
          if (entry.box && entry.box.w >= 1 && entry.box.h >= 1) {
            marks.push({ ref: entry.ref, box: entry.box });
          }
        }
        await this.evaluateInternal<number>(buildSomOverlayScript(marks, fullPage));
        overlayApplied = true;
      }

      const { clip } = computeScreenshotClip({
        region: options.region,
        viewportWidth: 0,
        viewportHeight: 0,
        applyScaleToClip: false,
      });

      const params: Record<string, unknown> = {
        format,
        ...(format === 'jpeg' ? { quality } : {}),
        ...(fullPage && clip === undefined ? { captureBeyondViewport: true } : {}),
        ...(clip !== undefined ? { clip } : {}),
      };
      const result = await this.send<{ data?: string }>('Page.captureScreenshot', params);
      const rawBase64 = result?.data;
      if (typeof rawBase64 !== 'string' || rawBase64 === '') {
        return {
          available: false,
          capability: 'browser_visible_webview_screenshot',
          reasonCode: 'PLATFORM_API_UNAVAILABLE',
          reason: 'CDP Page.captureScreenshot returned empty image data',
        };
      }

      const buffer = Buffer.from(rawBase64, 'base64');
      if (this.resizeImage !== null) {
        const resized = this.resizeImage(buffer, mimeType, maxWidth, quality);
        return {
          available: true,
          capability: 'browser_visible_webview_screenshot',
          mimeType: resized.mimeType,
          dataBase64: resized.dataBase64,
          width: resized.width,
          height: resized.height,
          ...(annotate ? { annotated: true } : {}),
        };
      }

      const dims = readImageDimensionsBytes(buffer, mimeType);
      return {
        available: true,
        capability: 'browser_visible_webview_screenshot',
        mimeType,
        dataBase64: rawBase64,
        width: dims.width,
        height: dims.height,
        ...(annotate ? { annotated: true } : {}),
      };
    } finally {
      if (overlayApplied) {
        try {
          await this.evaluateInternal<number>(buildSomRemoveScript());
        } catch (error) {
          this.log(`[browser.cdp] failed to remove SoM overlay: ${messageOf(error)}`);
        }
      }
    }
  }

  async consoleLogs(options: { level?: string; limit?: number } = {}): Promise<BrowserConsoleEntry[]> {
    await this.ensureAttached();
    const all = this.consoleRing.toArray();
    const filtered = options.level ? all.filter((entry) => entry.level === options.level) : all;
    if (options.limit !== undefined && options.limit >= 0 && options.limit < filtered.length) {
      return filtered.slice(filtered.length - options.limit);
    }
    return filtered;
  }

  async networkLogs(options: { statusMin?: number; limit?: number } = {}): Promise<BrowserNetworkEntry[]> {
    await this.ensureAttached();
    const all = this.networkRing.toArray();
    const filtered =
      options.statusMin !== undefined
        ? all.filter((entry) => entry.failed || entry.status >= options.statusMin!)
        : all;
    if (options.limit !== undefined && options.limit >= 0 && options.limit < filtered.length) {
      return filtered.slice(filtered.length - options.limit);
    }
    return filtered;
  }

  private async autoAcceptAlertDialog(sessionId?: string): Promise<void> {
    try {
      await handleJavaScriptDialogWithRetry(this.opCtx, {
        accept: true,
        sessionId,
        retryDelayMs: 40,
      });
    } catch (error) {
      this.log(`[browser.cdp] alert auto-accept failed: ${messageOf(error)}`);
    }
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<CdpHandleDialogResult> {
    await this.ensureAttached();
    const accepted = Boolean(accept);
    const { retried } = await handleJavaScriptDialogWithRetry(this.opCtx, {
      accept: accepted,
      promptText,
      sessionId: this.dialogSessionId,
      retryDelayMs: 50,
      errorCode: 'DIALOG_HANDLE_FAILED',
    });

    let updated: CdpJavaScriptDialogInfo | null = null;
    if (this.pendingDialog !== null) {
      this.pendingDialog.handled = true;
      this.pendingDialog.accepted = accepted;
      if (promptText !== undefined) {
        this.pendingDialog.promptText = promptText;
      }
      updated = { ...this.pendingDialog };
      this.lastDialog = updated;
      this.pendingDialog = null;
      this.dialogSessionId = undefined;
    } else if (this.lastDialog !== null) {
      updated = { ...this.lastDialog };
    }

    return {
      handled: true,
      accept: accepted,
      dialog: updated,
      retried,
    };
  }

  async highlightRef(ref: string): Promise<{ ok: true; ref: string; backendDOMNodeId: number }> {
    await this.ensureAttached();
    const entry = this.requireRef(ref);
    const sessionKey = entry.sessionId ?? '__main__';
    await highlightBackendNode(this.transport, entry.backendDOMNodeId, {
      sessionId: entry.sessionId,
      ensureOverlayEnabled: async () => {
        if (!this.overlayEnabledSessions.has(sessionKey)) {
          await this.send('Overlay.enable', undefined, entry.sessionId);
          this.overlayEnabledSessions.add(sessionKey);
        }
      },
    });
    return {
      ok: true,
      ref: entry.ref,
      backendDOMNodeId: entry.backendDOMNodeId,
    };
  }

  async hideHighlight(sessionId?: string): Promise<void> {
    await this.ensureAttached();
    if (sessionId !== undefined) {
      await this.sendBestEffortAttached('Overlay.hideHighlight', undefined, sessionId);
      return;
    }
    await this.sendBestEffortAttached('Overlay.hideHighlight');
    for (const key of this.overlayEnabledSessions) {
      if (key !== '__main__') {
        await this.sendBestEffortAttached('Overlay.hideHighlight', undefined, key);
      }
    }
  }

  async verifyRefSemantics(
    ref: string,
    expectedRole: string,
    expectedName: string,
  ): Promise<CdpRefSemanticsCheckResult> {
    await this.ensureAttached();
    const entry = this.requireRef(ref);
    return cdpVerifyRefSemantics(this.opCtx, {
      ref,
      backendNodeId: entry.backendDOMNodeId,
      expectedRole,
      expectedName,
      sessionId: entry.sessionId,
    });
  }

  async hasNewModalDialog(prevDialogCount: number): Promise<CdpModalDialogDetectionResult> {
    await this.ensureAttached();
    return detectNewModalDialogs(this.transport, prevDialogCount);
  }

  async captureRegion(
    rect: CdpCaptureRegionRect,
    options: { quality?: number; maxWidth?: number } = {},
  ): Promise<BrowserScreenshotResult> {
    await this.ensureAttached();
    if (
      !rect ||
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width < 1 ||
      rect.height < 1
    ) {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'captureRegion requires finite rect with width >= 1 and height >= 1',
        details: { rect },
      });
    }
    const maxWidth = options.maxWidth ?? DEFAULT_SCREENSHOT_MAX_WIDTH;
    const quality = options.quality ?? DEFAULT_SCREENSHOT_QUALITY;
    const format: 'png' | 'jpeg' = quality === 100 ? 'png' : 'jpeg';
    const mimeType: 'image/png' | 'image/jpeg' = format === 'png' ? 'image/png' : 'image/jpeg';

    const clip = {
      x: Math.max(0, rect.x),
      y: Math.max(0, rect.y),
      width: rect.width,
      height: rect.height,
      scale: 1,
    };
    const result = await this.send<{ data?: string }>('Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? { quality } : {}),
      clip,
    });
    const rawBase64 = result?.data;
    if (typeof rawBase64 !== 'string' || rawBase64 === '') {
      return {
        available: false,
        capability: 'browser_visible_webview_screenshot',
        reasonCode: 'PLATFORM_API_UNAVAILABLE',
        reason: 'CDP Page.captureScreenshot returned empty region image data',
      };
    }

    const buffer = Buffer.from(rawBase64, 'base64');
    if (this.resizeImage !== null) {
      const resized = this.resizeImage(buffer, mimeType, maxWidth, quality);
      return {
        available: true,
        capability: 'browser_visible_webview_screenshot',
        mimeType: resized.mimeType,
        dataBase64: resized.dataBase64,
        width: resized.width,
        height: resized.height,
      };
    }

    const dims = readImageDimensionsBytes(buffer, mimeType);
    return {
      available: true,
      capability: 'browser_visible_webview_screenshot',
      mimeType,
      dataBase64: rawBase64,
      width: dims.width || Math.round(rect.width),
      height: dims.height || Math.round(rect.height),
    };
  }

  async getNodeForLocation(x: number, y: number): Promise<CdpLocationNodeResult> {
    await this.ensureAttached();
    return cdpGetNodeForLocation(this.opCtx, x, y, {
      mapViewportToPageCoords: false,
      includeAxLookup: true,
      lookupRefByBackendId: (backendId) => {
        for (const entry of this.refs.values()) {
          if (entry.backendDOMNodeId === backendId) return entry;
        }
        return undefined;
      },
    });
  }

  async remoteInput(options: BrowserRemoteInputOptions): Promise<unknown> {
    await this.ensureAttached();
    if (options.type === 'insertText') {
      await this.assertFocusedSafe('insertText');
      await this.send('Input.insertText', { text: options.text ?? '' });
      return { ok: true, type: options.type, engine: 'ax-cdp' };
    }
    if (options.type === 'keyDown' || options.type === 'keyUp') {
      await this.assertFocusedSafe(options.key ?? options.type);
      const spec = resolveCdpKeySpec(options.key ?? '', options.modifiers);
      await this.send(
        'Input.dispatchKeyEvent',
        buildCdpKeyEventParams(options.type, options.key ?? '', {
          modifiers: options.modifiers,
          rawKeyDownWhenNoText: true,
        }),
      );
      return { ok: true, type: options.type, key: spec.key, engine: 'ax-cdp' };
    }
    const x = options.x ?? 0;
    const y = options.y ?? 0;
    if (options.type === 'mouseWheel') {
      await dispatchMouseWheel(this.transport, x, y, options.deltaX ?? 0, options.deltaY ?? 0);
      return { ok: true, type: options.type, engine: 'ax-cdp' };
    }
    if (options.type === 'mousePressed' || options.type === 'mouseReleased') {
      await this.assertCoordinateSafe(x, y);
    }
    const button = options.button ?? (options.type === 'mouseMoved' ? 'none' : 'left');
    const buttons =
      options.type === 'mousePressed' && button !== 'none'
        ? mouseButtonsBitmask(button)
        : 0;
    await this.send('Input.dispatchMouseEvent', {
      type: options.type,
      x,
      y,
      button,
      buttons,
      ...(options.clickCount !== undefined ? { clickCount: options.clickCount } : {}),
    });
    return { ok: true, type: options.type, engine: 'ax-cdp' };
  }

  private async videoControlInternal(options: BrowserVideoControlOptions = {}): Promise<CdpVideoControlResultData> {
    await this.ensureAttached();
    const childIframeSessions = Array.from(this.childSessions.entries()).map(([sessionId, info]) => ({
      sessionId,
      frameId: info.frameId,
    }));
    return controlHtml5Video(this.transport, {
      action: options.action,
      timeSec: options.timeSec,
      playbackRate: options.playbackRate,
      minPlaybackRate: 0.1,
      maxPlaybackRate: 16,
      childIframeSessions,
      resolveFrameOffset: (frameId) => this.resolveFrameViewportOffset(frameId),
      fallbackUrl: this.webContents.getURL(),
      fallbackTitle: this.webContents.getTitle(),
      preferFallbackUrl: true,
      noVideoReason: 'no HTML5 <video> element found on page',
    });
  }

  async videoControl(options: BrowserVideoControlOptions = {}): Promise<BrowserVideoControlResult> {
    return this.videoControlInternal(options);
  }

  private async acquireNativeVideoCleanShotCss(): Promise<() => void> {
    this.videoCleanShotRefCount += 1;
    if (this.videoCleanShotSafetyTimer !== null) {
      clearTimeout(this.videoCleanShotSafetyTimer);
    }
    this.videoCleanShotSafetyTimer = setTimeout(() => {
      this.forceClearVideoCleanShotCss();
    }, 10_000);
    this.videoCleanShotSafetyTimer.unref?.();

    if (this.videoCleanShotCssKey === null && !this.webContents.isDestroyed()) {
      if (this.videoCleanShotInsertPromise === null) {
        const runInsert = (async () => {
          let insertTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            const key = await Promise.race([
              this.webContents.insertCSS!(VIDEO_CLEAN_SHOT_CSS, { cssOrigin: 'user' }),
              new Promise<null>((resolve) => {
                insertTimer = setTimeout(() => resolve(null), 1_500);
              }),
            ]);
            if (typeof key === 'string' && key !== '') {
              if (this.videoCleanShotRefCount > 0 && !this.webContents.isDestroyed()) {
                this.videoCleanShotCssKey = key;
              } else {
                void this.webContents.removeInsertedCSS!(key).catch(() => undefined);
              }
            }
          } catch (error) {
            this.log(`[browser.cdp] insertCSS video overlay chrome skipped: ${messageOf(error)}`);
          } finally {
            if (insertTimer !== null) clearTimeout(insertTimer);
          }
        })().finally(() => {
          if (this.videoCleanShotInsertPromise === runInsert) {
            this.videoCleanShotInsertPromise = null;
          }
        });
        this.videoCleanShotInsertPromise = runInsert;
      }
      await this.videoCleanShotInsertPromise;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.videoCleanShotRefCount = Math.max(0, this.videoCleanShotRefCount - 1);
      if (this.videoCleanShotRefCount === 0) {
        this.forceClearVideoCleanShotCss();
      }
    };
  }

  async captureVideoMoment(
    options: BrowserCaptureVideoMomentOptions = {},
  ): Promise<BrowserCaptureVideoMomentResult> {
    await this.ensureAttached();
    const childSessionsSnapshot = [...this.childSessions.keys()];
    const useNativeInsertCss =
      typeof this.webContents.insertCSS === 'function' &&
      typeof this.webContents.removeInsertedCSS === 'function';

    return captureHtml5VideoMoment<string>(this.transport, {
      inspect: () => this.videoControlInternal({ action: 'inspect' }),
      captureClip: (rect) =>
        this.captureRegion(rect, {
          quality: options.quality ?? 88,
          ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
        }),
      hideOverlayChrome: options.hideOverlayChrome,
      styleTargetSessions: useNativeInsertCss ? childSessionsSnapshot : [undefined, ...childSessionsSnapshot],
      ...(useNativeInsertCss ? { acquireMainChromeHide: () => this.acquireNativeVideoCleanShotCss() } : {}),
      emptyCaption: '',
      preferReasonCodeOnShotFail: false,
    });
  }
}
