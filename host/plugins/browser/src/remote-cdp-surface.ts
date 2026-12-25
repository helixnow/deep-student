/**
 * Remote Chrome DevTools Protocol (CDP) BrowserSurfaceHost implementation.
 *
 * Connects to any CDP endpoint (`http://127.0.0.1:9222` or `ws://...`) using ONLY
 * Web-standard APIs (`globalThis.WebSocket`, `globalThis.fetch`, `URL`, `TextDecoder`,
 * `setTimeout`/`clearTimeout`) and delegates shared CDP automation primitives,
 * domain allowlisting, and password/OTP/Shadow-DOM security guards to
 * `host/platform/cdp-core` so this module stays 100% portable with ZERO Node imports.
 */

import {
  assertActiveElementNotPasswordOrOtp,
  assertAllowedCdpMethod,
  assertCoordinateNotPasswordOrOtp,
  assertNodeNotPasswordOrOtp,
  assertRefNotOccluded,
  buildCdpKeyEventParams,
  buildCompactAxSnapshot,
  buildExtractContentScript,
  buildSomOverlayScript,
  buildSomRemoveScript,
  captureHtml5VideoMoment,
  computeScreenshotClip,
  controlHtml5Video,
  detectNewModalDialogs,
  diffCompactSnapshotLines,
  dispatchCdpKeyPress,
  dispatchMouseClick,
  dispatchMouseMove,
  dispatchMouseWheel,
  getNodeForLocation as cdpGetNodeForLocation,
  handleJavaScriptDialogWithRetry,
  highlightBackendNode,
  modifiersToBitmask,
  performScroll,
  performTypeTextOnRef,
  quadBoundingBox,
  readScrollTelemetry as cdpReadScrollTelemetry,
  REMOTE_ALLOWED_CDP_DOMAINS,
  resolveElementCenter,
  resolveSelectorBackendId,
  RingBuffer,
  selectOptionOnRef,
  verifyRefSemantics as cdpVerifyRefSemantics,
  waitForPageConditions,
  waitForPageStability,
  type CdpAXNode,
  type CdpDOMSnapshotResult,
  type CdpErrorFactory,
  type CdpOperationContext,
  type CdpRefBox,
  type CdpSessionTransport,
  type CdpVideoControlResultData,
  type CompactTrackedRef,
} from '../../../platform/cdp-core/index.ts';
import type { IpAddress } from '../../../platform/net-policy/api.ts';
import {
  isInternalIp, isLoopbackHost, isLoopbackIp, isUnspecifiedIp, parseIp,
} from '../../../platform/net-policy/ip.ts';
import {
  allowNavigationWithOptions,
  checkCrossAddressSpaceAccess,
  isBlockedForAgent,
  matchesLocalAccessGrant,
  navigationDenyMessage,
  validateLocalAccessGrant,
  type LocalAccessGrant,
  type LocalAccessScope,
} from '../../../platform/net-policy/navigation.ts';
import type {
  AgentNavigationPolicy, BrowserSurfaceCreateOptions, BrowserSurfaceHost, SurfaceEventCallbacks,
} from '../api.ts';
import type { BridgeError, JsonValue } from './command-result.ts';
import { isBlockedExecutableFilename } from './download-runtime.ts';
import { READ_VISIBLE_SELECTION } from './visible-selection.ts';
import { MAX_BROWSER_DOWNLOAD_BYTES } from './service.ts';

export { REMOTE_ALLOWED_CDP_DOMAINS };

export interface BrowserScreencastFrame {
  dataBase64: string;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  sessionId: number;
  timestamp?: number;
}

export type BrowserRemoteInputEvent =
  | {
      kind: 'mouse';
      action: 'move' | 'down' | 'up' | 'click' | 'dblclick';
      x: number;
      y: number;
      button?: 'left' | 'middle' | 'right';
      buttons?: number;
      modifiers?: number;
      clickCount?: number;
    }
  | {
      kind: 'wheel';
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      modifiers?: number;
    }
  | {
      kind: 'key';
      action: 'down' | 'up' | 'press' | 'text';
      key?: string;
      code?: string;
      text?: string;
      modifiers?: number;
    }
  | {
      type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'insertText';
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
    };

export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  isLoading?: boolean;
}

export interface BrowserScreenshotOptions {
  fullPage?: boolean;
  annotate?: boolean;
  maxWidth?: number;
  quality?: number;
  region?: [number, number, number, number];
}

export type BrowserExtractContentMode =
  | 'article'
  | 'table'
  | 'list'
  | 'formula'
  | 'metadata'
  | 'pdf_bytes';

export interface BrowserJavaScriptDialogInfo {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | string;
  message: string;
  url: string;
  defaultPrompt?: string;
  hasBrowserHandler?: boolean;
  openedAt: number;
}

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

export type BrowserTarget =
  | { ref: string }
  | { x: number; y: number };

export interface BrowserWaitOptions {
  text?: string;
  selector?: string;
  loadState?: 'load' | 'domcontentloaded' | 'networkidle' | 'stable';
  timeoutMs?: number;
}

export interface RemoteCdpWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void;
  removeEventListener?(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void;
}

export interface BrowserVideoControlOptions {
  action?: 'inspect' | 'seek' | 'set_rate' | 'toggle_play' | 'play' | 'pause';
  timeSec?: number;
  playbackRate?: number;
}

export interface BrowserCaptureVideoMomentOptions {
  hideOverlayChrome?: boolean;
  quality?: number;
  maxWidth?: number;
}

export interface RemoteCdpDownloadFinishedMeta {
  guid: string;
  filename: string;
  state: 'completed' | 'canceled' | 'blocked_executable' | 'size_exceeded';
  receivedBytes?: number;
  totalBytes?: number;
}

export type RemoteCdpSurfaceCallbacks = Omit<SurfaceEventCallbacks, 'downloadFinished'> & {
  tabOpened?(payload: {
    tabId: string;
    url: string;
    title?: string | null;
    openerTabId?: string | null;
  }): void;
  downloadFinished?(
    url: string,
    path: string | null,
    success: boolean,
    meta?: RemoteCdpDownloadFinishedMeta,
  ): void;
};

export interface RemoteCdpSurfaceOptions {
  /** HTTP endpoint (e.g. `http://127.0.0.1:9222`) or WebSocket URL (`ws://...`). */
  endpoint: string;
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Default isolated quarantine directory for `Browser.setDownloadBehavior` (`allowAndName`). */
  quarantineDir?: string | null;
  webSocketFactory?: (url: string) => RemoteCdpWebSocketLike;
  fetchImpl?: typeof globalThis.fetch;
  resolveAgentHost?: (host: string, port: number) => Promise<IpAddress[] | string> | IpAddress[] | string;
  onDisconnected?: (reason: string) => void;
  onDialogOpening?: (dialog: BrowserJavaScriptDialogInfo) => void;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
}

interface PendingCommand {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof globalThis.setTimeout>;
}

interface ConsoleEntry {
  level: string;
  text: string;
  timestamp: string;
  url?: string;
}

interface NetworkEntry {
  requestId: string;
  url: string;
  method: string;
  status: number | null;
  statusText: string | null;
  failed: boolean;
  errorText: string | null;
  timestamp: string;
}

interface AttachedChildTargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  openerId?: string;
  parentSessionId?: string;
}

interface TrackedCdpDownload {
  guid: string;
  url: string;
  filename: string;
  savePath: string | null;
}

interface AttachedSocketListeners {
  socket: RemoteCdpWebSocketLike;
  onOpen: () => void;
  onError: (event: unknown) => void;
  onClose: () => void;
  onMessage: (event: unknown) => void;
}

const WS_OPEN = 1;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_OBSERVE_BUFFER = 200;

function makeBridgeError(code: string, message: string, details: JsonValue | null = null): BridgeError {
  return { kind: 'Bridge', code, message, details };
}

function makeTimeoutError(milliseconds: number): BridgeError {
  return { kind: 'Timeout', milliseconds };
}

const REMOTE_ERROR_FACTORY: CdpErrorFactory = {
  createBridgeError(code, message, details) {
    return makeBridgeError(code, message, (details ?? null) as JsonValue | null);
  },
  createTimeoutError(timeoutMs) {
    return makeTimeoutError(timeoutMs);
  },
  isBridgeError(error) {
    return (
      error !== null &&
      typeof error === 'object' &&
      'kind' in error &&
      ((error as { kind?: unknown }).kind === 'Bridge' || (error as { kind?: unknown }).kind === 'Timeout')
    );
  },
};

function decodeWsMessage(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  return null;
}

function defaultWebSocketFactory(url: string): RemoteCdpWebSocketLike {
  const Ctor = globalThis.WebSocket;
  if (typeof Ctor !== 'function') {
    throw new Error('globalThis.WebSocket is not available in this runtime');
  }
  return new Ctor(url) as unknown as RemoteCdpWebSocketLike;
}

const CLOUD_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

function isLinkLocalOrMetadataIp(address: IpAddress): boolean {
  if (isUnspecifiedIp(address)) return true;
  if (address.version === 4) {
    const [a, b, c, d] = address.octets;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    if ((a & 0xf0) === 0xe0) return true;
    if (a === 255 && b === 255 && c === 255 && d === 255) return true;
    return false;
  }
  const [s0, s1, s2, s3, s4, s5, s6, s7] = address.segments;
  if ((s0 & 0xffc0) === 0xfe80) return true;
  if ((s0 & 0xff00) === 0xff00) return true;
  if (s0 === 0xfd00 && s1 === 0x0ec2 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0 && s6 === 0 && s7 === 0x0254) {
    return true;
  }
  if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0xffff) {
    const a = (s6 >> 8) & 0xff;
    const b = s6 & 0xff;
    const c = (s7 >> 8) & 0xff;
    const d = s7 & 0xff;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    if ((a & 0xf0) === 0xe0) return true;
    if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  }
  return false;
}

function isLinkLocalOrMetadataHost(host: string): boolean {
  const normalized = host.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (CLOUD_METADATA_HOSTS.has(normalized)) return true;
  const parsed = parseIp(normalized);
  return parsed !== null && isLinkLocalOrMetadataIp(parsed);
}

export class RemoteCdpBrowserSurface implements BrowserSurfaceHost {
  private readonly endpoint: string;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly defaultQuarantineDir: string | null;
  private readonly webSocketFactory: (url: string) => RemoteCdpWebSocketLike;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly resolveAgentHostFn: ((host: string, port: number) => Promise<IpAddress[] | string> | IpAddress[] | string) | null;
  private readonly onDisconnectedFn: ((reason: string) => void) | null;
  private readonly onDialogOpeningFn: ((dialog: BrowserJavaScriptDialogInfo) => void) | null;
  private readonly log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  private readonly transport: CdpSessionTransport;

  private ws: RemoteCdpWebSocketLike | null = null;
  private wsListeners: AttachedSocketListeners | null = null;
  private isBrowserLevelWs = false;
  private present = false;
  private activeTargetId: string | null = null;
  private activeSessionId: string | null = null;
  private readonly targetSessions = new Map<string, string>();
  private readonly attachedChildSessions = new Map<string, AttachedChildTargetInfo>();
  private readonly managedPageTargets = new Map<string, { tabId: string; url: string; title: string; openerTabId?: string }>();
  private readonly autoAttachSessions = new Set<string>();
  private creatingPageTargetDepth = 0;
  private nextCommandId = 1;
  private readonly pending = new Map<number, PendingCommand>();

  private viewportWidth = 1_280;
  private viewportHeight = 720;
  private currentUrl = 'about:blank';
  private currentTitle = '';
  private snapshotEpoch = 0;
  private lastSnapshotText: string | null = null;
  private refMap = new Map<string, CompactTrackedRef>();

  private subscriber: RemoteCdpSurfaceCallbacks | null = null;
  private screencastListener: ((frame: BrowserScreencastFrame) => void) | null = null;
  private screencastFormat: 'jpeg' | 'png' = 'jpeg';
  private screencastOptions: { format?: 'jpeg' | 'png'; quality?: number; maxWidth?: number; maxHeight?: number } | null = null;
  private navigationPolicy: AgentNavigationPolicy = {
    agentPrivateNetworkGuard: false,
    agentAllowInsecureHttp: false,
  };
  private downloadPolicy: { agentOwned: boolean; artifactDir: string | null; quarantineDir: string | null } = {
    agentOwned: false,
    artifactDir: null,
    quarantineDir: null,
  };
  private readonly activeDownloads = new Map<string, TrackedCdpDownload>();
  private readonly blockedDownloadGuids = new Set<string>();
  private readonly localAccessGrants = new Map<string, LocalAccessGrant>();
  private readonly fetchEnabledSessions = new Set<string>();
  private fetchInterceptionFailed = false;
  private pendingDialog: BrowserJavaScriptDialogInfo | null = null;
  private highlightClearTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  private readonly consoleRing = new RingBuffer<ConsoleEntry>(MAX_OBSERVE_BUFFER);
  private readonly networkRing = new RingBuffer<NetworkEntry>(MAX_OBSERVE_BUFFER);
  private readonly inflightRequests = new Set<string>();
  private readonly committedOriginByFrameId = new Map<string, string>();
  private readonly committedOriginBySessionId = new Map<string, string>();
  private readonly mainFrameIdBySessionId = new Map<string, string>();
  private readonly hostNavigationTokens = new Map<string, { targetKey: string; expiresAt: number }>();
  private readonly responseIpByNetworkId = new Map<string, string>();
  private readonly pausedFetchByNetworkId = new Map<string, { requestId: string; sessionId?: string }>();
  private lastNetworkActivityAt = 0;

  constructor(options: RemoteCdpSurfaceOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, '');
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.defaultQuarantineDir =
      typeof options.quarantineDir === 'string' && options.quarantineDir.trim() !== ''
        ? options.quarantineDir.trim()
        : null;
    this.downloadPolicy.quarantineDir = this.defaultQuarantineDir;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.resolveAgentHostFn = options.resolveAgentHost ?? null;
    this.onDisconnectedFn = options.onDisconnected ?? null;
    this.onDialogOpeningFn = options.onDialogOpening ?? null;
    this.log = options.log ?? (() => undefined);

    this.transport = {
      send: <T = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string,
      ) => this.sendCdp<Record<string, unknown>>(method, params, sessionId) as Promise<T>,
      evaluate: async <T = unknown>(
        expression: string,
        evalOptions?: { sessionId?: string; awaitPromise?: boolean; contextId?: number },
      ): Promise<T | undefined> => {
        const sid = evalOptions?.sessionId !== undefined ? evalOptions.sessionId : (this.activeSessionId ?? undefined);
        const res = await this.sendCdp<{
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(
          'Runtime.evaluate',
          {
            expression,
            returnByValue: true,
            awaitPromise: evalOptions?.awaitPromise ?? true,
            ...(evalOptions?.contextId !== undefined ? { contextId: evalOptions.contextId } : {}),
          },
          sid,
        );
        if (res.exceptionDetails) {
          const msg =
            res.exceptionDetails.exception?.description ??
            res.exceptionDetails.text ??
            'Runtime evaluation failed';
          throw new Error(msg);
        }
        return res.result?.value;
      },
      log: (level, message) => {
        this.log(level, message);
      },
    };
  }

  private opCtx(): CdpOperationContext {
    return {
      transport: this.transport,
      errors: REMOTE_ERROR_FACTORY,
      defaultSessionId: this.activeSessionId ?? undefined,
    };
  }

  hostMode(): string {
    return 'remote';
  }

  hasContentWindow(): boolean {
    return this.present;
  }

  async createContentWindow(options: BrowserSurfaceCreateOptions): Promise<void> {
    await this.assertUrlAllowed(options.url, true);
    this.viewportWidth = options.width;
    this.viewportHeight = options.height;
    await this.ensureConnected();

    const trimmedUrl = options.url.trim();
    const isBlankTarget = trimmedUrl === '' || trimmedUrl.toLowerCase() === 'about:blank';

    if (this.isBrowserLevelWs) {
      await this.syncDownloadBehavior();
      this.creatingPageTargetDepth += 1;
      let created: { targetId?: string };
      try {
        created = await this.sendCdp<{ targetId?: string }>('Target.createTarget', {
          url: 'about:blank',
        });
      } finally {
        this.creatingPageTargetDepth -= 1;
      }
      if (typeof created.targetId !== 'string' || created.targetId === '') {
        throw new Error('CDP Target.createTarget did not return a targetId');
      }
      this.activeTargetId = created.targetId;
      this.managedPageTargets.set(created.targetId, {
        tabId: created.targetId,
        url: options.url,
        title: options.title,
      });
      await this.attachTarget(created.targetId);
      await this.applyViewportMetrics(this.viewportWidth, this.viewportHeight);
      if (typeof options.initializationScript === 'string' && options.initializationScript.trim() !== '') {
        try {
          await this.sendSessionCdp('Page.addScriptToEvaluateOnNewDocument', {
            source: options.initializationScript,
          });
        } catch (scriptErr) {
          this.log('debug', `[remote-cdp] addScriptToEvaluateOnNewDocument skipped: ${String(scriptErr)}`);
        }
      }
      if (!isBlankTarget) {
        this.allowHostInitiatedNavigation(this.activeSessionId ?? undefined, options.url);
        await this.sendSessionCdp('Page.navigate', { url: options.url });
      }
    } else {
      await this.enablePageDomains();
      await this.enableAutoAttachForSession(undefined);
      await this.applyViewportMetrics(this.viewportWidth, this.viewportHeight);
      if (!isBlankTarget) {
        this.allowHostInitiatedNavigation(this.activeSessionId ?? undefined, options.url);
        await this.sendSessionCdp('Page.navigate', { url: options.url });
      }
    }

    this.currentUrl = options.url;
    this.currentTitle = options.title;
    this.recordCommittedOriginForSession(this.activeSessionId ?? undefined, options.url, true);
    this.lastSnapshotText = null;
    this.refMap.clear();
    this.inflightRequests.clear();
    this.lastNetworkActivityAt = Date.now();
    this.present = true;
  }

  async destroyContentWindow(): Promise<boolean> {
    await this.stopScreencast();
    if (this.ws !== null && this.isBrowserLevelWs && this.activeTargetId !== null) {
      const targetId = this.activeTargetId;
      try {
        await this.sendCdp('Target.closeTarget', { targetId });
      } catch (error) {
        this.log('warn', `[remote-cdp] closeTarget during destroy failed: ${String(error)}`);
      }
    }
    this.closeSocket('destroyContentWindow');
    this.clearHighlightTimer();
    this.pendingDialog = null;
    this.present = false;
    this.activeTargetId = null;
    this.activeSessionId = null;
    this.targetSessions.clear();
    this.attachedChildSessions.clear();
    this.managedPageTargets.clear();
    this.autoAttachSessions.clear();
    this.activeDownloads.clear();
    this.blockedDownloadGuids.clear();
    this.fetchEnabledSessions.clear();
    this.committedOriginByFrameId.clear();
    this.committedOriginBySessionId.clear();
    this.mainFrameIdBySessionId.clear();
    this.hostNavigationTokens.clear();
    this.responseIpByNetworkId.clear();
    this.pausedFetchByNetworkId.clear();
    this.inflightRequests.clear();
    this.refMap.clear();
    this.lastSnapshotText = null;
    return true;
  }

  async navigate(url: string): Promise<void> {
    this.ensureSessionReady();
    if (url.endsWith('#__ds_download=1')) {
      const cleanUrl = url.slice(0, -'#__ds_download=1'.length);
      await this.assertUrlAllowed(cleanUrl, false);
      await this.evalValue(`(() => {
        const a = document.createElement('a');
        a.href = ${JSON.stringify(cleanUrl)};
        a.setAttribute('download', '');
        a.style.display = 'none';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        a.remove();
        return true;
      })()`);
      return;
    }
    await this.assertUrlAllowed(url, false);
    this.inflightRequests.clear();
    this.lastNetworkActivityAt = Date.now();
    this.allowHostInitiatedNavigation(this.activeSessionId ?? undefined, url);
    await this.sendSessionCdp('Page.navigate', { url });
    this.currentUrl = url;
    if (this.activeTargetId !== null) {
      const managed = this.managedPageTargets.get(this.activeTargetId);
      if (managed !== undefined) managed.url = url;
    }
    this.recordCommittedOriginForSession(this.activeSessionId ?? undefined, url, true);
    this.refMap.clear();
    this.snapshotEpoch += 1;
  }

  async goBack(): Promise<void> {
    this.ensureSessionReady();
    const history = await this.sendSessionCdp<{
      currentIndex?: number;
      entries?: Array<{ id: number; url?: string }>;
    }>('Page.getNavigationHistory');
    const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0;
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const target = entries[index - 1];
    if (target === undefined) throw new Error('cannot go back in remote CDP history');
    await this.sendSessionCdp('Page.navigateToHistoryEntry', { entryId: target.id });
    if (typeof target.url === 'string') this.currentUrl = target.url;
    this.refMap.clear();
    this.snapshotEpoch += 1;
  }

  async goForward(): Promise<void> {
    this.ensureSessionReady();
    const history = await this.sendSessionCdp<{
      currentIndex?: number;
      entries?: Array<{ id: number; url?: string }>;
    }>('Page.getNavigationHistory');
    const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0;
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const target = entries[index + 1];
    if (target === undefined) throw new Error('cannot go forward in remote CDP history');
    await this.sendSessionCdp('Page.navigateToHistoryEntry', { entryId: target.id });
    if (typeof target.url === 'string') this.currentUrl = target.url;
    this.refMap.clear();
    this.snapshotEpoch += 1;
  }

  async reload(): Promise<void> {
    this.ensureSessionReady();
    await this.sendSessionCdp('Page.reload', {});
    this.refMap.clear();
    this.snapshotEpoch += 1;
  }

  async focusContentWindow(): Promise<void> {
    if (!this.present) return;
    try {
      await this.sendSessionCdp('Page.bringToFront', {});
    } catch (error) {
      this.log('debug', `[remote-cdp] bringToFront ignored: ${String(error)}`);
    }
  }

  async releaseContentFocus(): Promise<void> {
    // Remote CDP sessions have no local host focus to release.
  }

  async mainViewportSize(): Promise<{ width: number; height: number }> {
    return { width: this.viewportWidth, height: this.viewportHeight };
  }

  async setContentBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<void> {
    if (bounds.width > 0 && bounds.height > 0) {
      this.viewportWidth = Math.round(bounds.width);
      this.viewportHeight = Math.round(bounds.height);
      if (this.present) {
        await this.applyViewportMetrics(this.viewportWidth, this.viewportHeight);
      }
    }
  }

  async setContentOcclusions(
    _occlusions: readonly { x: number; y: number; width: number; height: number }[],
    _inputOcclusions: readonly { x: number; y: number; width: number; height: number }[],
  ): Promise<void> {
    // Remote CDP pages are rendered off-host; local CSS occlusions do not apply.
  }

  async setContentVisibility(_visible: boolean, _focus: boolean): Promise<void> {
    // Remote CDP pages remain live regardless of local pane visibility.
  }

  async setAgentNavigationPolicy(policy: AgentNavigationPolicy): Promise<void> {
    this.navigationPolicy = {
      agentPrivateNetworkGuard: policy.agentPrivateNetworkGuard,
      agentAllowInsecureHttp: policy.agentAllowInsecureHttp,
    };
    if (this.ws !== null && this.ws.readyState === WS_OPEN) {
      const guardedTypes = new Set(['service_worker', 'shared_worker', 'worker', 'iframe', 'page']);
      if (this.isBrowserLevelWs) {
        const sessionIds = new Set<string>(this.targetSessions.values());
        if (this.activeSessionId !== null) sessionIds.add(this.activeSessionId);
        for (const [sid, info] of this.attachedChildSessions.entries()) {
          if (guardedTypes.has(info.type)) sessionIds.add(sid);
        }
        for (const sid of sessionIds) {
          await this.syncFetchInterceptionForSession(sid);
        }
      } else if (this.present) {
        await this.syncFetchInterceptionForSession(undefined);
        for (const [sid, info] of this.attachedChildSessions.entries()) {
          if (guardedTypes.has(info.type)) {
            await this.syncFetchInterceptionForSession(sid);
          }
        }
      }
    }
  }

  getAgentNavigationPolicy(): AgentNavigationPolicy {
    return { ...this.navigationPolicy };
  }

  async setDownloadPolicy(policy: {
    agentOwned: boolean;
    artifactDir: string | null;
    quarantineDir?: string | null;
  }): Promise<void> {
    const normalizedArtifactDir =
      typeof policy.artifactDir === 'string' && policy.artifactDir.trim() !== ''
        ? policy.artifactDir.trim()
        : null;
    const explicitQuarantine =
      typeof policy.quarantineDir === 'string' && policy.quarantineDir.trim() !== ''
        ? policy.quarantineDir.trim()
        : null;
    const derivedQuarantine =
      explicitQuarantine
      ?? (normalizedArtifactDir !== null ? `${normalizedArtifactDir.replace(/\/+$/, '')}-quarantine` : null)
      ?? this.defaultQuarantineDir;
    this.downloadPolicy = {
      agentOwned: policy.agentOwned === true,
      artifactDir: normalizedArtifactDir,
      quarantineDir: derivedQuarantine,
    };
    if (this.ws !== null && this.ws.readyState === WS_OPEN && this.isBrowserLevelWs) {
      await this.syncDownloadBehavior();
    }
  }

  async grantLocalAccess(origin: string, scope: LocalAccessScope): Promise<JsonValue> {
    const validated = validateLocalAccessGrant(origin, scope);
    if (!validated.ok) {
      const code = /hard-blocked|forbidden|metadata|link-local/i.test(validated.reason)
        ? 'BLOCKED'
        : 'INVALID_ARGS';
      throw makeBridgeError(code, validated.reason, { origin, scope });
    }
    if (isLinkLocalOrMetadataHost(validated.grant.host)) {
      throw makeBridgeError(
        'BLOCKED',
        `link-local or cloud metadata host '${validated.grant.host}' cannot be granted local access`,
        { origin, scope },
      );
    }
    this.localAccessGrants.set(validated.grant.origin, validated.grant);
    return {
      ok: true,
      origin: validated.grant.origin,
      scope: validated.grant.scope,
      scheme: validated.grant.scheme,
      host: validated.grant.host,
      port: validated.grant.port,
    };
  }

  async revokeLocalAccess(origin: string): Promise<boolean> {
    const trimmed = origin.trim();
    if (trimmed === '') return false;
    if (this.localAccessGrants.delete(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      const scheme = parsed.protocol.slice(0, -1).toLowerCase();
      const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
      const port = parsed.port !== '' ? Number(parsed.port) : scheme === 'http' ? 80 : 443;
      const defaultPort = scheme === 'http' ? 80 : 443;
      const normalized = port === defaultPort ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
      return this.localAccessGrants.delete(normalized);
    } catch (error) {
      this.log('debug', `[remote-cdp] revokeLocalAccess invalid URL ignored: ${String(error)}`);
      return false;
    }
  }

  async listLocalAccessGrants(): Promise<JsonValue> {
    return Array.from(this.localAccessGrants.values()).map((grant) => ({
      origin: grant.origin,
      scope: grant.scope,
      scheme: grant.scheme,
      host: grant.host,
      port: grant.port,
    }));
  }

  subscribe(callbacks: RemoteCdpSurfaceCallbacks): () => void {
    this.subscriber = callbacks;
    return () => {
      if (this.subscriber === callbacks) this.subscriber = null;
    };
  }

  // ---------------------------------------------------------------- ax-cdp snapshot

  async snapshot(options: {
    interactiveOnly: boolean;
    maxChars?: number;
    diff?: boolean;
    selector?: string;
  }): Promise<JsonValue> {
    this.ensureSessionReady();
    const axTree = await this.sendSessionCdp<{ nodes?: CdpAXNode[] }>('Accessibility.getFullAXTree', {});
    const nodes = Array.isArray(axTree.nodes) ? axTree.nodes : [];

    let domSnapshot: CdpDOMSnapshotResult | null = null;
    try {
      domSnapshot = await this.sendSessionCdp<CdpDOMSnapshotResult>('DOMSnapshot.captureSnapshot', {
        computedStyles: ['display', 'visibility', 'opacity', 'cursor', 'pointer-events', 'overflow-y'],
      });
    } catch (error) {
      this.log('debug', `[remote-cdp] DOMSnapshot.captureSnapshot optional step skipped: ${String(error)}`);
    }

    let scopedBackendId: number | null = null;
    if (typeof options.selector === 'string' && options.selector.trim() !== '') {
      try {
        scopedBackendId = await resolveSelectorBackendId(this.transport, options.selector.trim(), {
          sessionId: this.activeSessionId ?? undefined,
          depth: -1,
        });
      } catch (error) {
        this.log('debug', `[remote-cdp] selector scoping skipped: ${String(error)}`);
      }
    }

    const telemetry = await cdpReadScrollTelemetry(this.transport, {
      sessionId: this.activeSessionId ?? undefined,
      defaultViewportHeight: this.viewportHeight,
      preferLayoutMetricsFirst: true,
    });

    const built = buildCompactAxSnapshot({
      nodes,
      domSnapshot,
      interactiveOnly: options.interactiveOnly,
      scopedBackendId,
      viewportWidth: this.viewportWidth,
      telemetry,
    });

    this.refMap = built.refs;
    const fullText = built.text;
    let outputText = fullText;
    const usedDiff = options.diff === true && this.lastSnapshotText !== null;
    if (usedDiff) {
      outputText = diffCompactSnapshotLines(this.lastSnapshotText!, fullText);
    }
    this.lastSnapshotText = fullText;
    this.snapshotEpoch += 1;

    if (typeof options.maxChars === 'number' && options.maxChars > 0 && outputText.length > options.maxChars) {
      outputText = outputText.slice(0, options.maxChars);
    }

    return {
      text: outputText,
      epoch: this.snapshotEpoch,
      mode: 'ax-cdp',
      diff: usedDiff,
      scrollPercent: telemetry.scrollPercent,
    };
  }

  // ---------------------------------------------------------------- trusted input

  async click(
    ref: string,
    options?: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' },
  ): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(ref);
    await this.assertNotPasswordOrOtp(ref, entry);
    const { x, y } = await this.resolveElementCenter(entry.backendDOMNodeId);
    await assertRefNotOccluded(this.opCtx(), {
      ref,
      role: entry.role,
      name: entry.name,
      targetBackendNodeId: entry.backendDOMNodeId,
      x,
      y,
      mapViewportToPageCoords: true,
    });
    await dispatchMouseClick(this.transport, x, y, {
      sessionId: this.activeSessionId ?? undefined,
      button: options?.button,
      doubleClick: options?.doubleClick,
      modifiers: 0,
    });
    return { ok: true, ref, x, y };
  }

  private async assertCoordinateSafe(x: number, y: number): Promise<void> {
    const session = this.activeSessionId;
    const epoch = this.snapshotEpoch;
    const rx = Math.round(x);
    const ry = Math.round(y);
    await assertCoordinateNotPasswordOrOtp(this.opCtx(), x, y, {
      mapViewportToPageCoords: true,
      requireLocatedNode: true,
      blockedMessage: 'password or OTP fields cannot be accessed by agent bridge',
      checkFailedMessage: 'failed to verify target coordinate is not a password or OTP field (fail-closed)',
      makeDetails: (reason) => ({
        reason,
        takeoverRequired: true,
        x: rx,
        y: ry,
      }),
      isContextStillValid: () => this.present && this.activeSessionId === session && this.snapshotEpoch === epoch,
      contextChangedMessage: 'page changed while checking the input target',
      contextChangedDetails: { x: rx, y: ry },
    });
  }

  async clickAt(
    x: number,
    y: number,
    options?: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' },
  ): Promise<JsonValue> {
    this.ensureSessionReady();
    await this.assertCoordinateSafe(x, y);
    await dispatchMouseClick(this.transport, x, y, {
      sessionId: this.activeSessionId ?? undefined,
      button: options?.button,
      doubleClick: options?.doubleClick,
      modifiers: 0,
    });
    return { ok: true, x, y };
  }

  async typeText(
    ref: string,
    text: string,
    options?: { clear?: boolean; submit?: boolean },
  ): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(ref);
    const res = await performTypeTextOnRef(this.opCtx(), {
      ref,
      backendNodeId: entry.backendDOMNodeId,
      text,
      clear: options?.clear,
      submit: options?.submit,
      cachedIsPassword: entry.isPassword,
      onDetectedPassword: () => {
        entry.isPassword = true;
      },
      blockedMessage: 'password or OTP fields cannot be accessed by agent bridge',
      preferBorderQuad: false,
      roundCenter: true,
    });
    return {
      ok: true,
      ref,
      length: text.length,
      cleared: res.cleared,
      submitted: res.submitted,
    };
  }

  async hover(target: BrowserTarget): Promise<JsonValue> {
    this.ensureSessionReady();
    let x: number;
    let y: number;
    if ('ref' in target) {
      const entry = this.requireRefEntry(target.ref);
      const center = await this.resolveElementCenter(entry.backendDOMNodeId);
      x = center.x;
      y = center.y;
    } else {
      x = target.x;
      y = target.y;
    }
    await dispatchMouseMove(this.transport, x, y, {
      sessionId: this.activeSessionId ?? undefined,
      button: 'none',
      modifiers: 0,
    });
    return { ok: true, x, y };
  }

  async pressKey(key: string, modifiers?: string[]): Promise<JsonValue> {
    this.ensureSessionReady();
    await this.assertActiveElementSafe({ key });
    await dispatchCdpKeyPress(this.transport, key, {
      modifiers,
      sessionId: this.activeSessionId ?? undefined,
      rawKeyDownWhenNoText: true,
      includeNativeVirtualKeyCode: true,
    });
    return { ok: true, key, modifiers: modifiers ?? [] };
  }

  async selectOption(ref: string, values: string[]): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(ref);
    const result = await selectOptionOnRef(this.opCtx(), {
      ref,
      role: entry.role,
      backendNodeId: entry.backendDOMNodeId,
      values,
      resolveErrorCode: 'NOT_INTERACTABLE',
      ariaNotFoundErrorCode: 'NOT_FOUND',
      ariaExpandDelayMs: 120,
      preferBorderQuad: false,
      roundCenter: true,
    });
    if (result.mode === 'aria-combobox') {
      return {
        ok: true,
        mode: 'aria-combobox',
        selected: result.selected,
        selectedValues: result.selectedValues,
        selectedLabels: result.selectedLabels,
      };
    }
    return (result.rawNativeValue as JsonValue | undefined) ?? { ok: true, ref, values };
  }

  async setInputFiles(ref: string, files: JsonValue): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(ref);
    await this.assertNotPasswordOrOtp(ref, entry);
    const paths: string[] = [];
    if (Array.isArray(files)) {
      for (const item of files) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.path === 'string') {
          paths.push(item.path);
        }
      }
    }
    if (paths.length === 0) {
      throw makeBridgeError('INVALID_ARGS', 'setInputFiles requires file entries with path for remote CDP', { ref });
    }
    await this.sendSessionCdp('DOM.setFileInputFiles', {
      backendNodeId: entry.backendDOMNodeId,
      files: paths,
    });
    return { ok: true, ref, count: paths.length };
  }

  async scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = typeof options.ref === 'string' && options.ref !== '' ? this.requireRefEntry(options.ref) : undefined;
    const res = await performScroll(this.opCtx(), {
      direction: options.direction,
      amount: options.amount,
      targetBackendNodeId: entry?.backendDOMNodeId,
      targetRef: options.ref,
      resolveDefaultCenter: async () => ({
        x: Math.round(this.viewportWidth / 2),
        y: Math.round(this.viewportHeight / 2),
      }),
      ...(entry !== undefined ? { resolveTargetCenter: () => this.resolveElementCenter(entry.backendDOMNodeId) } : {}),
      defaultViewportHeight: this.viewportHeight,
      preferLayoutMetricsFirst: true,
    });
    const isJump = res.direction === 'top' || res.direction === 'bottom';
    return {
      ok: true,
      direction: res.direction,
      amount: isJump ? null : res.amount,
      ref: options.ref,
      movedPx: res.movedPx,
      scrollPercent: res.scrollPercent,
      atTop: res.atTop,
      atBottom: res.atBottom,
    };
  }

  // ---------------------------------------------------------------- HTML5 course video primitives

  private async videoControlInternal(options: BrowserVideoControlOptions = {}): Promise<CdpVideoControlResultData> {
    this.ensureSessionReady();
    const childIframeSessions = this.getActiveTabIframeSessions().map((sessionId) => ({ sessionId }));
    return controlHtml5Video(this.transport, {
      action: options.action,
      timeSec: options.timeSec,
      playbackRate: options.playbackRate,
      minPlaybackRate: 0.25,
      maxPlaybackRate: 4,
      mainSessionId: this.activeSessionId ?? undefined,
      childIframeSessions,
      fallbackUrl: this.currentUrl,
      fallbackTitle: this.currentTitle,
      preferFallbackUrl: false,
      noVideoReason: 'no_video_element',
    });
  }

  async videoControl(options: BrowserVideoControlOptions = {}): Promise<JsonValue> {
    const res = await this.videoControlInternal(options);
    if (!res.hasVideo) {
      return res as unknown as JsonValue;
    }
    return {
      ...res,
      videoWidth: res.videoWidth || res.rect?.width || 0,
      videoHeight: res.videoHeight || res.rect?.height || 0,
      activeCaptionText: res.activeCaptionText !== '' ? res.activeCaptionText : null,
    } as unknown as JsonValue;
  }

  async captureVideoMoment(options: BrowserCaptureVideoMomentOptions = {}): Promise<JsonValue> {
    this.ensureSessionReady();
    const styleTargetSessions: Array<string | undefined> = [
      this.activeSessionId ?? undefined,
      ...this.getActiveTabIframeSessions(),
    ];
    const moment = await captureHtml5VideoMoment<string | null>(this.transport, {
      inspect: () => this.videoControlInternal({ action: 'inspect' }),
      captureClip: (rect) =>
        this.screenshot({
          region: [
            Math.max(0, rect.x),
            Math.max(0, rect.y),
            Math.max(0, rect.x) + rect.width,
            Math.max(0, rect.y) + rect.height,
          ],
          quality: options.quality ?? 88,
          ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
        }),
      hideOverlayChrome: options.hideOverlayChrome,
      styleTargetSessions,
      emptyCaption: null,
      preferReasonCodeOnShotFail: true,
    });
    return moment as unknown as JsonValue;
  }

  // ---------------------------------------------------------------- screenshot / wait / extract

  async screenshot(options: BrowserScreenshotOptions = {}): Promise<BrowserScreenshotResult> {
    if (!this.present || this.ws === null || this.ws.readyState !== WS_OPEN) {
      return {
        available: false,
        capability: 'browser_visible_webview_screenshot',
        reasonCode: 'PLATFORM_API_UNAVAILABLE',
        reason: 'remote CDP browser session is not connected',
      };
    }

    const useJpeg = typeof options.quality === 'number' && options.quality < 100;
    const format: 'jpeg' | 'png' = useJpeg ? 'jpeg' : 'png';
    const quality = useJpeg ? Math.max(10, Math.min(99, Math.round(options.quality!))) : undefined;
    let overlayApplied = false;

    try {
      if (options.annotate === true && this.refMap.size > 0) {
        overlayApplied = await this.injectAnnotationOverlay(options.fullPage === true);
      }
      let width = this.viewportWidth;
      let height = this.viewportHeight;
      try {
        const metrics = await this.sendSessionCdp<{
          cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
          cssContentSize?: { width?: number; height?: number };
        }>('Page.getLayoutMetrics');
        if (options.fullPage === true && metrics.cssContentSize) {
          width = Math.round(metrics.cssContentSize.width ?? width);
          height = Math.round(metrics.cssContentSize.height ?? height);
        } else if (metrics.cssLayoutViewport) {
          width = Math.round(metrics.cssLayoutViewport.clientWidth ?? width);
          height = Math.round(metrics.cssLayoutViewport.clientHeight ?? height);
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] layout metrics fallback to cached viewport: ${String(error)}`);
      }

      const { clip, baseWidth, baseHeight, hasRegion } = computeScreenshotClip({
        region: options.region,
        viewportWidth: width,
        viewportHeight: height,
        maxWidth: options.maxWidth,
        applyScaleToClip: true,
      });

      const captureParams: Record<string, unknown> = {
        format,
        ...(quality === undefined ? {} : { quality }),
        ...(options.fullPage === true && !hasRegion ? { captureBeyondViewport: true } : {}),
        ...(clip === undefined ? {} : { clip }),
      };
      const shot = await this.sendSessionCdp<{ data?: string }>('Page.captureScreenshot', captureParams);
      if (typeof shot.data !== 'string' || shot.data === '') {
        return {
          available: false,
          capability: 'browser_visible_webview_screenshot',
          reasonCode: 'PLATFORM_API_UNAVAILABLE',
          reason: 'Page.captureScreenshot returned empty payload',
        };
      }
      const outScale = clip?.scale ?? 1;
      const outWidth = Math.max(1, Math.round(baseWidth * outScale));
      const outHeight = Math.max(1, Math.round(baseHeight * outScale));
      return {
        available: true,
        capability: 'browser_visible_webview_screenshot',
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        dataBase64: shot.data,
        width: outWidth,
        height: outHeight,
        ...(overlayApplied ? { annotated: true } : {}),
      };
    } finally {
      if (overlayApplied) {
        await this.removeAnnotationOverlay();
      }
    }
  }

  async waitFor(options: BrowserWaitOptions): Promise<JsonValue> {
    this.ensureSessionReady();
    const { elapsedMs } = await waitForPageConditions(this.opCtx(), {
      text: options.text,
      selector: options.selector,
      loadState: options.loadState,
      timeoutMs: options.timeoutMs,
      pollIntervalMs: 100,
      requireVisibleSelector: false,
      getInflightCount: () => this.inflightRequests.size,
      getLastNetworkActivityAt: () => this.lastNetworkActivityAt,
    });
    return { ok: true, matched: true, elapsedMs };
  }

  async extractContent(options?: {
    maxChars?: number;
    startIndex?: number;
    mode?: BrowserExtractContentMode;
    selectionOnly?: boolean;
  }): Promise<JsonValue> {
    this.ensureSessionReady();
    if (options?.selectionOnly === true) {
      const sid = this.activeSessionId;
      const epoch = this.snapshotEpoch;
      const tab = this.activeTargetId;
      const sameTab = () => this.present && sid === this.activeSessionId && tab === this.activeTargetId && epoch === this.snapshotEpoch;
      const tree = await this.sendSessionCdp<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {});
      const frameId = tree.frameTree?.frame?.id;
      if (!frameId || !sameTab()) return null;
      const world = await this.sendSessionCdp<{ executionContextId?: number }>('Page.createIsolatedWorld', {
        frameId, worldName: 'deepstudent-user-selection',
      });
      if (!world.executionContextId || !sameTab()) return null;
      const result = await this.sendSessionCdp<{ result?: { value?: JsonValue } }>('Runtime.evaluate', {
        contextId: world.executionContextId, expression: READ_VISIBLE_SELECTION, returnByValue: true,
      });
      return sameTab() ? result.result?.value ?? null : null;
    }

    const mode: BrowserExtractContentMode = options?.mode ?? 'article';
    const startIndex = Math.max(0, options?.startIndex ?? 0);
    const maxChars = Math.max(500, Math.min(24_000, options?.maxChars ?? 8_000));
    const extracted = await this.evalValue<{
      url?: string;
      title?: string;
      markdown?: string;
      totalChars?: number;
      truncated?: boolean;
      metadata?: Record<string, JsonValue>;
      isPdf?: boolean;
      pdfUrl?: string | null;
    }>(buildExtractContentScript(maxChars, startIndex, mode));

    const rawMarkdown = typeof extracted?.markdown === 'string' ? extracted.markdown : '';
    let slice: string;
    let totalChars: number;
    let truncated: boolean;
    if (typeof extracted?.totalChars === 'number' && typeof extracted?.truncated === 'boolean') {
      slice = rawMarkdown;
      totalChars = extracted.totalChars;
      truncated = extracted.truncated;
    } else {
      const chars = [...rawMarkdown];
      totalChars = chars.length;
      const sliceChars = startIndex >= totalChars ? [] : chars.slice(startIndex, startIndex + maxChars);
      slice = sliceChars.join('');
      truncated = startIndex + sliceChars.length < totalChars;
    }

    return {
      url: typeof extracted?.url === 'string' ? extracted.url : this.currentUrl,
      title: typeof extracted?.title === 'string' ? extracted.title : this.currentTitle,
      markdown: slice,
      totalChars,
      truncated,
      mode,
      ...(extracted?.metadata ? { metadata: extracted.metadata } : {}),
      ...(typeof extracted?.isPdf === 'boolean' ? { isPdf: extracted.isPdf, pdfUrl: extracted.pdfUrl ?? null } : {}),
    };
  }

  getPendingDialog(): BrowserJavaScriptDialogInfo | null {
    return this.pendingDialog ? { ...this.pendingDialog } : null;
  }

  async handleDialog(options: { accept: boolean; promptText?: string }): Promise<JsonValue> {
    this.ensureSessionReady();
    await handleJavaScriptDialogWithRetry(this.opCtx(), {
      accept: options.accept === true,
      promptText: options.promptText,
      retryDelayMs: 80,
      retryOnlyOnNoDialogError: true,
      errorCode: 'DIALOG_ERROR',
    });
    const handledDialog = this.pendingDialog;
    this.pendingDialog = null;
    return {
      ok: true,
      handled: true,
      accept: options.accept === true,
      ...(handledDialog ? { dialog: handledDialog as unknown as JsonValue } : {}),
    };
  }

  async highlightNode(options: {
    ref?: string;
    backendNodeId?: number;
    durationMs?: number;
  }): Promise<JsonValue> {
    this.ensureSessionReady();
    let backendNodeId: number;
    if (typeof options.backendNodeId === 'number' && Number.isFinite(options.backendNodeId)) {
      backendNodeId = Math.round(options.backendNodeId);
    } else if (typeof options.ref === 'string' && options.ref !== '') {
      backendNodeId = this.requireRefEntry(options.ref).backendDOMNodeId;
    } else {
      throw makeBridgeError('INVALID_ARGS', 'highlightNode requires ref or backendNodeId', null);
    }
    this.clearHighlightTimer();
    await highlightBackendNode(this.transport, backendNodeId, {
      sessionId: this.activeSessionId ?? undefined,
    });
    const durationMs = typeof options.durationMs === 'number' && Number.isFinite(options.durationMs)
      ? options.durationMs
      : 1_200;
    if (durationMs > 0) {
      this.highlightClearTimer = globalThis.setTimeout(() => {
        this.highlightClearTimer = null;
        void this.hideHighlight();
      }, durationMs);
    }
    return {
      ok: true,
      backendNodeId,
      ...(typeof options.ref === 'string' ? { ref: options.ref } : {}),
      zeroDomInjection: true,
    };
  }

  async highlightRef(ref: string, durationMs?: number): Promise<JsonValue> {
    return this.highlightNode({ ref, durationMs });
  }

  async waitForStability(options: { timeoutMs?: number; quietMs?: number } = {}): Promise<JsonValue> {
    this.ensureSessionReady();
    const quietMs = Math.max(50, Math.min(5_000, options.quietMs ?? 400));
    const outcome = await waitForPageStability(this.transport, {
      timeoutMs: options.timeoutMs ?? 5_000,
      networkQuietMs: quietMs,
      pollIntervalMs: 60,
      useDomMutationProbe: false,
      sessionId: this.activeSessionId ?? undefined,
      getActiveInflightCount: () => this.inflightRequests.size,
      getLastNetworkActivityAt: () => this.lastNetworkActivityAt,
    });
    return {
      ok: true,
      stable: outcome.stable,
      ...(outcome.timedOut ? { timedOut: true } : {}),
      elapsedMs: outcome.elapsedMs,
      inflightRequests: outcome.inflightRequests,
      readyState: outcome.readyState,
    };
  }

  async verifyRefSemantics(options: {
    ref: string;
    expectedRole: string;
    expectedName: string;
  }): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(options.ref);
    const result = await cdpVerifyRefSemantics(this.opCtx(), {
      ref: options.ref,
      backendNodeId: entry.backendDOMNodeId,
      expectedRole: options.expectedRole,
      expectedName: options.expectedName,
    });
    return result as unknown as JsonValue;
  }

  async hasNewModalDialog(prevDialogCount: number): Promise<JsonValue> {
    this.ensureSessionReady();
    const result = await detectNewModalDialogs(
      this.transport,
      prevDialogCount,
      this.activeSessionId ?? undefined,
    );
    return result as unknown as JsonValue;
  }

  async captureRegion(
    rect: { x: number; y: number; width: number; height: number },
    options: { quality?: number; maxWidth?: number } = {},
  ): Promise<BrowserScreenshotResult> {
    this.ensureSessionReady();
    if (
      !rect ||
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width < 1 ||
      rect.height < 1
    ) {
      throw makeBridgeError(
        'INVALID_ARGS',
        'captureRegion requires finite rect with width >= 1 and height >= 1',
        { rect: rect as unknown as JsonValue },
      );
    }
    const x = Math.max(0, rect.x);
    const y = Math.max(0, rect.y);
    return this.screenshot({
      region: [x, y, x + rect.width, y + rect.height],
      ...(typeof options.quality === 'number' ? { quality: options.quality } : {}),
      ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
    });
  }

  async getNodeForLocation(x: number, y: number): Promise<JsonValue> {
    this.ensureSessionReady();
    const res = await cdpGetNodeForLocation(this.opCtx(), x, y, {
      mapViewportToPageCoords: true,
      includeAxLookup: false,
    });
    if (!res.found) {
      return { found: false, x: res.x, y: res.y };
    }
    return {
      found: true,
      x: res.x,
      y: res.y,
      backendDOMNodeId: res.backendDOMNodeId ?? 0,
      ...(res.tagName !== undefined ? { tagName: res.tagName } : {}),
      ...(res.role !== undefined ? { role: res.role } : {}),
      ...(res.name !== undefined ? { name: res.name } : {}),
      ...(res.box !== undefined
        ? { box: { x: res.box.x, y: res.box.y, width: res.box.w, height: res.box.h } }
        : {}),
    };
  }

  async hideHighlight(): Promise<void> {
    this.clearHighlightTimer();
    if (!this.present || this.ws === null || this.ws.readyState !== WS_OPEN) return;
    try {
      await this.sendSessionCdp('Overlay.hideHighlight', {});
    } catch (error) {
      this.log('debug', `[remote-cdp] Overlay.hideHighlight ignored: ${String(error)}`);
    }
  }

  // ---------------------------------------------------------------- tabs

  async listTabs(): Promise<BrowserTabInfo[]> {
    this.ensureSessionReady();
    if (!this.isBrowserLevelWs) {
      return [{
        tabId: this.activeTargetId ?? 'default',
        url: this.currentUrl,
        title: this.currentTitle,
        active: true,
      }];
    }
    const res = await this.sendCdp<{
      targetInfos?: Array<{ targetId: string; type: string; url?: string; title?: string }>;
    }>('Target.getTargets');
    const infos = Array.isArray(res.targetInfos) ? res.targetInfos : [];
    const byId = new Map<string, BrowserTabInfo>();
    for (const info of infos) {
      if (info.type !== 'page') continue;
      const existingManaged = this.managedPageTargets.get(info.targetId);
      const rawInfoUrl = info.url ?? '';
      const resolvedUrl = (rawInfoUrl !== '' && rawInfoUrl !== 'about:blank')
        ? rawInfoUrl
        : (existingManaged?.url && existingManaged.url !== '' ? existingManaged.url : (rawInfoUrl || 'about:blank'));
      const resolvedTitle = (info.title && info.title !== '')
        ? info.title
        : (existingManaged?.title ?? info.title ?? '');
      const tab: BrowserTabInfo = {
        tabId: info.targetId,
        url: resolvedUrl,
        title: resolvedTitle,
        active: info.targetId === this.activeTargetId,
      };
      byId.set(info.targetId, tab);
      if (existingManaged !== undefined) {
        existingManaged.url = tab.url;
        existingManaged.title = tab.title;
      }
    }
    for (const [tabId, managed] of this.managedPageTargets.entries()) {
      if (!byId.has(tabId)) {
        byId.set(tabId, {
          tabId,
          url: managed.url,
          title: managed.title,
          active: tabId === this.activeTargetId,
        });
      }
    }
    return Array.from(byId.values());
  }

  async newTab(url: string): Promise<BrowserTabInfo> {
    this.ensureSessionReady();
    await this.assertUrlAllowed(url, true);
    if (!this.isBrowserLevelWs) {
      await this.navigate(url);
      return { tabId: this.activeTargetId ?? 'default', url, title: '', active: true };
    }
    const previousSessionId = this.activeSessionId;
    this.creatingPageTargetDepth += 1;
    let created: { targetId?: string };
    try {
      created = await this.sendCdp<{ targetId?: string }>('Target.createTarget', { url: 'about:blank' });
    } finally {
      this.creatingPageTargetDepth -= 1;
    }
    if (typeof created.targetId !== 'string' || created.targetId === '') {
      throw new Error('CDP Target.createTarget did not return a targetId');
    }
    this.managedPageTargets.set(created.targetId, {
      tabId: created.targetId,
      url,
      title: '',
    });
    await this.attachTarget(created.targetId);
    await this.sendCdp('Target.activateTarget', { targetId: created.targetId });
    this.activeTargetId = created.targetId;
    await this.applyViewportMetrics(this.viewportWidth, this.viewportHeight);
    const trimmedUrl = url.trim();
    if (trimmedUrl !== '' && trimmedUrl.toLowerCase() !== 'about:blank') {
      this.allowHostInitiatedNavigation(this.activeSessionId ?? undefined, url);
      await this.sendSessionCdp('Page.navigate', { url });
    }
    this.currentUrl = url;
    this.currentTitle = '';
    this.recordCommittedOriginForSession(this.activeSessionId ?? undefined, url, true);
    this.refMap.clear();
    this.lastSnapshotText = null;
    this.inflightRequests.clear();
    this.lastNetworkActivityAt = Date.now();
    this.snapshotEpoch += 1;
    await this.migrateScreencast(previousSessionId, this.activeSessionId);
    return { tabId: created.targetId, url, title: '', active: true };
  }

  async switchTab(tabId: string): Promise<BrowserTabInfo> {
    this.ensureSessionReady();
    if (!this.isBrowserLevelWs) {
      return { tabId: this.activeTargetId ?? tabId, url: this.currentUrl, title: this.currentTitle, active: true };
    }
    const previousSessionId = this.activeSessionId;
    await this.sendCdp('Target.activateTarget', { targetId: tabId });
    await this.attachTarget(tabId);
    this.activeTargetId = tabId;
    await this.applyViewportMetrics(this.viewportWidth, this.viewportHeight);
    this.refMap.clear();
    this.lastSnapshotText = null;
    this.inflightRequests.clear();
    this.lastNetworkActivityAt = Date.now();
    this.snapshotEpoch += 1;
    await this.migrateScreencast(previousSessionId, this.activeSessionId);
    const tabs = await this.listTabs();
    const matched = tabs.find((tab) => tab.tabId === tabId);
    if (matched) {
      this.currentUrl = matched.url;
      this.currentTitle = matched.title;
      return matched;
    }
    return { tabId, url: this.currentUrl, title: this.currentTitle, active: true };
  }

  async closeTab(tabId: string): Promise<JsonValue> {
    this.ensureSessionReady();
    if (!this.isBrowserLevelWs) {
      return {
        closed: false,
        tabId,
        activeTabId: this.activeTargetId ?? 'default',
        remainingCount: 1,
        activeTab: {
          tabId: this.activeTargetId ?? 'default',
          url: this.currentUrl,
          title: this.currentTitle,
          active: true,
        },
        reason: 'single page target mode',
      };
    }
    const closingSessionId = this.targetSessions.get(tabId) ?? null;
    const wasActive = this.activeTargetId === tabId;
    if (wasActive && this.screencastListener !== null && closingSessionId !== null) {
      try {
        await this.sendCdp('Page.stopScreencast', {}, closingSessionId);
      } catch (error) {
        this.log('debug', `[remote-cdp] stopScreencast before closeTab ignored: ${String(error)}`);
      }
    }
    await this.sendCdp('Target.closeTarget', { targetId: tabId });
    this.targetSessions.delete(tabId);
    this.managedPageTargets.delete(tabId);
    if (closingSessionId !== null) {
      this.fetchEnabledSessions.delete(closingSessionId);
      this.autoAttachSessions.delete(closingSessionId);
      this.attachedChildSessions.delete(closingSessionId);
    }
    if (wasActive) {
      this.activeTargetId = null;
      this.activeSessionId = null;
    }
    const remaining = await this.listTabs();
    if (remaining.length === 0) {
      this.present = false;
      this.activeTargetId = null;
      this.activeSessionId = null;
      this.refMap.clear();
      this.lastSnapshotText = null;
      this.inflightRequests.clear();
      return {
        closed: true,
        tabId,
        activeTabId: null,
        remainingCount: 0,
        activeTab: null,
      };
    }
    let activeTab: BrowserTabInfo | null = null;
    if (wasActive) {
      const next = remaining[0]!;
      activeTab = await this.switchTab(next.tabId);
    } else {
      activeTab = remaining.find((tab) => tab.tabId === this.activeTargetId) ?? remaining[0] ?? null;
    }
    return {
      closed: true,
      tabId,
      activeTabId: activeTab?.tabId ?? null,
      remainingCount: remaining.length,
      activeTab: activeTab as unknown as JsonValue,
    };
  }

  // ---------------------------------------------------------------- observe

  async consoleLogs(options?: { level?: string; limit?: number }): Promise<JsonValue> {
    const levelFilter = options?.level?.trim().toLowerCase() ?? '';
    const limit = Math.max(1, Math.min(MAX_OBSERVE_BUFFER, options?.limit ?? 50));
    const all = this.consoleRing.toArray();
    const filtered = levelFilter === ''
      ? all
      : all.filter((entry) => entry.level.toLowerCase() === levelFilter);
    return filtered.slice(-limit) as unknown as JsonValue;
  }

  async networkLogs(options?: { statusMin?: number; limit?: number }): Promise<JsonValue> {
    const statusMin = typeof options?.statusMin === 'number' ? options.statusMin : null;
    const limit = Math.max(1, Math.min(MAX_OBSERVE_BUFFER, options?.limit ?? 50));
    const all = this.networkRing.toArray();
    const filtered = statusMin === null
      ? all
      : all.filter((entry) => (entry.status !== null && entry.status >= statusMin) || entry.failed);
    return filtered.slice(-limit) as unknown as JsonValue;
  }

  // ---------------------------------------------------------------- screencast & remote input

  async startScreencast(
    onFrame: (frame: BrowserScreencastFrame) => void,
    options?: { format?: 'jpeg' | 'png'; quality?: number; maxWidth?: number; maxHeight?: number },
  ): Promise<void> {
    this.ensureSessionReady();
    this.screencastListener = onFrame;
    this.screencastFormat = options?.format ?? 'jpeg';
    this.screencastOptions = options ? { ...options } : {};
    const target = this.activeTargetId;
    const session = this.activeSessionId;
    const start = () => this.sendSessionCdp('Page.startScreencast', {
      format: this.screencastFormat,
      quality: options?.quality ?? 60,
      maxWidth: options?.maxWidth ?? this.viewportWidth,
      maxHeight: options?.maxHeight ?? this.viewportHeight,
      everyNthFrame: 1,
    });
    try {
      await start();
    } catch (error) {
      const current = () => this.activeTargetId === target && this.activeSessionId === session &&
        this.screencastListener === onFrame;
      if (!target || !current() || !this.managedPageTargets.has(target) ||
          !String(error).includes('Not attached to an active page')) throw error;
      await this.sendCdp('Target.activateTarget', { targetId: target });
      if (current()) await start();
    }
  }

  async stopScreencast(): Promise<void> {
    this.screencastListener = null;
    this.screencastOptions = null;
    if (!this.present || this.ws === null || this.ws.readyState !== WS_OPEN) return;
    try {
      await this.sendSessionCdp('Page.stopScreencast', {});
    } catch (error) {
      this.log('debug', `[remote-cdp] stopScreencast ignored: ${String(error)}`);
    }
  }

  private async migrateScreencast(previousSessionId: string | null, nextSessionId: string | null): Promise<void> {
    if (this.screencastListener === null) return;
    if (previousSessionId !== null && previousSessionId !== nextSessionId) {
      try {
        await this.sendCdp('Page.stopScreencast', {}, previousSessionId);
      } catch (error) {
        this.log('debug', `[remote-cdp] stopScreencast on previous tab ignored: ${String(error)}`);
      }
    }
    if (nextSessionId !== null && nextSessionId !== previousSessionId &&
        this.activeSessionId === nextSessionId && this.screencastListener) {
      try {
        await this.startScreencast(this.screencastListener, this.screencastOptions ?? undefined);
      } catch (error) {
        this.log('warn', `[remote-cdp] startScreencast on switched tab failed: ${String(error)}`);
      }
    }
  }

  async remoteInput(event: BrowserRemoteInputEvent): Promise<void> {
    this.ensureSessionReady();
    if ('type' in event) {
      if (event.type === 'insertText') {
        await this.assertActiveElementSafe({ action: 'insertText' });
        await this.sendSessionCdp('Input.insertText', { text: event.text ?? '' });
      } else if (event.type === 'keyDown' || event.type === 'keyUp') {
        await this.assertActiveElementSafe({ key: event.key ?? event.type });
        await this.sendSessionCdp(
          'Input.dispatchKeyEvent',
          buildCdpKeyEventParams(event.type, event.key ?? '', {
            modifiers: event.modifiers,
            explicitText: event.text,
            rawKeyDownWhenNoText: false,
            includeNativeVirtualKeyCode: true,
          }),
        );
      } else if (event.type === 'mouseWheel') {
        await dispatchMouseWheel(
          this.transport,
          event.x ?? 0,
          event.y ?? 0,
          event.deltaX ?? 0,
          event.deltaY ?? 0,
          {
            sessionId: this.activeSessionId ?? undefined,
            modifiers: modifiersToBitmask(event.modifiers),
          },
        );
      } else {
        const mx = event.x ?? 0;
        const my = event.y ?? 0;
        if (event.type === 'mousePressed' || event.type === 'mouseReleased') {
          await this.assertCoordinateSafe(mx, my);
        }
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: event.type,
          x: mx,
          y: my,
          button: event.type === 'mouseMoved' ? (event.button ?? 'none') : (event.button ?? 'left'),
          ...(typeof event.buttons === 'number' && Number.isFinite(event.buttons) ? { buttons: event.buttons } : {}),
          clickCount: event.clickCount ?? 1,
          modifiers: modifiersToBitmask(event.modifiers),
        });
      }
      return;
    }
    if (event.kind === 'mouse') {
      const button = event.button ?? 'left';
      const modifiers = event.modifiers ?? 0;
      const buttonsField =
        typeof event.buttons === 'number' && Number.isFinite(event.buttons)
          ? { buttons: event.buttons }
          : {};
      if (event.action === 'move') {
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: event.x, y: event.y, button: event.button ?? 'none', ...buttonsField, modifiers,
        });
      } else if (event.action === 'down') {
        await this.assertCoordinateSafe(event.x, event.y);
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: event.x, y: event.y, button, ...buttonsField, modifiers, clickCount: event.clickCount ?? 1,
        });
      } else if (event.action === 'up') {
        await this.assertCoordinateSafe(event.x, event.y);
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: event.x, y: event.y, button, ...buttonsField, modifiers, clickCount: event.clickCount ?? 1,
        });
      } else {
        await this.assertCoordinateSafe(event.x, event.y);
        await dispatchMouseClick(this.transport, event.x, event.y, {
          sessionId: this.activeSessionId ?? undefined,
          doubleClick: event.action === 'dblclick',
          button,
          modifiers: 0,
        });
      }
      return;
    }
    if (event.kind === 'wheel') {
      await dispatchMouseWheel(this.transport, event.x, event.y, event.deltaX, event.deltaY, {
        sessionId: this.activeSessionId ?? undefined,
        modifiers: event.modifiers ?? 0,
      });
      return;
    }
    if (event.kind === 'key') {
      await this.assertActiveElementSafe({ key: event.key ?? event.action });
      const modifiers = event.modifiers ?? 0;
      if (event.action === 'text') {
        await this.sendSessionCdp('Input.insertText', { text: event.text ?? '' });
      } else if (event.action === 'down' || event.action === 'up') {
        await this.sendSessionCdp(
          'Input.dispatchKeyEvent',
          buildCdpKeyEventParams(event.action === 'down' ? 'keyDown' : 'keyUp', event.key ?? '', {
            modifierMask: modifiers,
            explicitCode: event.code,
            explicitText: event.action === 'down' ? event.text : undefined,
            rawKeyDownWhenNoText: false,
            includeNativeVirtualKeyCode: true,
          }),
        );
      } else {
        await dispatchCdpKeyPress(this.transport, event.key ?? '', {
          modifierMask: modifiers,
          sessionId: this.activeSessionId ?? undefined,
          rawKeyDownWhenNoText: true,
          includeNativeVirtualKeyCode: true,
        });
      }
    }
  }

  // ---------------------------------------------------------------- CDP transport internals

  private async ensureConnected(): Promise<void> {
    if (this.ws !== null && this.ws.readyState === WS_OPEN) return;
    const { wsUrl, browserLevel } = await this.resolveWebSocketUrl();
    await this.openSocket(wsUrl, browserLevel);
    if (this.isBrowserLevelWs) {
      await this.enableAutoAttachForSession(undefined);
    }
  }

  private assertLoopbackCdpUrl(rawUrl: string, label: string): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid ${label}: ${rawUrl}`);
    }
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error(`${label} must target a loopback host (127.0.0.1, [::1], or localhost), got '${parsed.hostname}'`);
    }
    return rawUrl;
  }

  private assertLoopbackDebuggerWsUrl(rawWsUrl: string): string {
    let parsed: URL;
    try {
      parsed = new URL(rawWsUrl);
    } catch {
      throw new Error(`Invalid webSocketDebuggerUrl returned by CDP endpoint: ${rawWsUrl}`);
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error(`Unsupported webSocketDebuggerUrl scheme '${parsed.protocol}': ${rawWsUrl}`);
    }
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error(`CDP webSocketDebuggerUrl must point to a loopback host, got '${parsed.hostname}'`);
    }
    return rawWsUrl;
  }

  private async resolveWebSocketUrl(): Promise<{ wsUrl: string; browserLevel: boolean }> {
    if (this.endpoint.startsWith('ws://') || this.endpoint.startsWith('wss://')) {
      this.assertLoopbackDebuggerWsUrl(this.endpoint);
      const isPage = this.endpoint.includes('/devtools/page/');
      return { wsUrl: this.endpoint, browserLevel: !isPage };
    }
    if (!this.endpoint.startsWith('http://') && !this.endpoint.startsWith('https://')) {
      throw new Error(`Unsupported CDP endpoint scheme: ${this.endpoint}`);
    }
    this.assertLoopbackCdpUrl(this.endpoint, 'CDP endpoint');

    let versionWsRejection: Error | null = null;
    try {
      const versionResp = await this.fetchImpl(`${this.endpoint}/json/version`, { redirect: 'error' });
      if (versionResp.redirected) {
        throw new Error('CDP /json/version redirect is forbidden');
      }
      if (versionResp.ok) {
        const versionJson = await versionResp.json() as { webSocketDebuggerUrl?: unknown };
        if (typeof versionJson.webSocketDebuggerUrl === 'string' && versionJson.webSocketDebuggerUrl !== '') {
          let validatedWs: string;
          try {
            validatedWs = this.assertLoopbackDebuggerWsUrl(versionJson.webSocketDebuggerUrl);
          } catch (wsErr) {
            versionWsRejection = wsErr instanceof Error ? wsErr : new Error(String(wsErr));
            throw versionWsRejection;
          }
          return { wsUrl: validatedWs, browserLevel: true };
        }
      }
    } catch (error) {
      if (versionWsRejection !== null) throw versionWsRejection;
      if (error instanceof Error && /redirect/i.test(error.message)) {
        throw error;
      }
      this.log('debug', `[remote-cdp] /json/version lookup fell back to /json/list: ${String(error)}`);
    }

    const listResp = await this.fetchImpl(`${this.endpoint}/json/list`, { redirect: 'error' });
    if (listResp.redirected) {
      throw new Error('CDP /json/list redirect is forbidden');
    }
    if (!listResp.ok) {
      throw new Error(`CDP target discovery failed: HTTP ${listResp.status}`);
    }
    const listJson = await listResp.json() as Array<{ type?: string; id?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = Array.isArray(listJson)
      ? listJson.find((item) => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string')
      : undefined;
    if (pageTarget === undefined || typeof pageTarget.webSocketDebuggerUrl !== 'string') {
      throw new Error('CDP /json/list returned no attachable page target');
    }
    const validatedPageWs = this.assertLoopbackDebuggerWsUrl(pageTarget.webSocketDebuggerUrl);
    if (typeof pageTarget.id === 'string') this.activeTargetId = pageTarget.id;
    return { wsUrl: validatedPageWs, browserLevel: false };
  }

  private detachSocketListeners(socket?: RemoteCdpWebSocketLike | null): void {
    const attached = this.wsListeners;
    if (attached === null) return;
    if (socket !== undefined && socket !== null && attached.socket !== socket) return;
    this.wsListeners = null;
    try {
      attached.socket.removeEventListener?.('open', attached.onOpen);
      attached.socket.removeEventListener?.('error', attached.onError);
      attached.socket.removeEventListener?.('close', attached.onClose);
      attached.socket.removeEventListener?.('message', attached.onMessage);
    } catch (error) {
      this.log('debug', `[remote-cdp] removeEventListener ignored: ${String(error)}`);
    }
  }

  private openSocket(wsUrl: string, browserLevel: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = this.webSocketFactory(wsUrl);
      let settled = false;

      const detachLocal = (): void => {
        try {
          socket.removeEventListener?.('open', onOpen);
          socket.removeEventListener?.('error', onError);
          socket.removeEventListener?.('close', onClose);
          socket.removeEventListener?.('message', onMessage);
        } catch (error) {
          this.log('debug', `[remote-cdp] socket listener cleanup ignored: ${String(error)}`);
        }
      };

      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        detachLocal();
        try { socket.close(); } catch (error) { this.log('debug', `[remote-cdp] timed-out socket close ignored: ${String(error)}`); }
        reject(new Error(`CDP WebSocket connect timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);

      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        if (this.ws !== null && this.ws !== socket) {
          this.detachSocketListeners(this.ws);
        }
        this.ws = socket;
        this.wsListeners = { socket, onOpen, onError, onClose, onMessage };
        this.isBrowserLevelWs = browserLevel;
        resolve();
      };

      const onError = (event: unknown): void => {
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          detachLocal();
          reject(new Error(`CDP WebSocket connection error: ${String(event)}`));
        }
      };

      const onClose = (): void => {
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          detachLocal();
          reject(new Error('CDP WebSocket closed before opening'));
          return;
        }
        if (this.ws !== socket) return;
        this.handleSocketClosed('remote peer closed');
      };

      const onMessage = (event: unknown): void => {
        if (this.ws !== socket) return;
        const raw = event !== null && typeof event === 'object' && 'data' in event
          ? (event as { data: unknown }).data
          : event;
        const text = decodeWsMessage(raw);
        if (text !== null) this.handleMessage(text);
      };

      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);
      socket.addEventListener('message', onMessage);

      if (socket.readyState === WS_OPEN) {
        onOpen();
      }
    });
  }

  private closeSocket(reason: string): void {
    const socket = this.ws;
    this.ws = null;
    this.detachSocketListeners(socket);
    this.rejectAllPending(new Error(`CDP connection closed: ${reason}`));
    if (socket !== null) {
      try { socket.close(1000, reason); }
      catch (error) { this.log('debug', `[remote-cdp] socket close ignored: ${String(error)}`); }
    }
  }

  private handleSocketClosed(reason: string): void {
    const socket = this.ws;
    this.ws = null;
    this.detachSocketListeners(socket);
    this.present = false;
    this.clearHighlightTimer();
    this.pendingDialog = null;
    this.autoAttachSessions.clear();
    this.attachedChildSessions.clear();
    this.activeDownloads.clear();
    this.blockedDownloadGuids.clear();
    this.fetchEnabledSessions.clear();
    this.inflightRequests.clear();
    this.rejectAllPending(new Error(`CDP connection closed: ${reason}`));
    this.onDisconnectedFn?.(reason);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      globalThis.clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch (error) {
      this.log('warn', `[remote-cdp] ignored malformed JSON frame: ${String(error)}`);
      return;
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (pending === undefined) return;
      this.pending.delete(msg.id);
      globalThis.clearTimeout(pending.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const errObj = msg.error as { message?: string; code?: number };
        pending.reject(new Error(`CDP ${pending.method} failed: ${errObj.message ?? JSON.stringify(msg.error)}`));
      } else {
        pending.resolve((msg.result ?? {}) as Record<string, unknown>);
      }
      return;
    }

    if (typeof msg.method === 'string') {
      const msgSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
      this.handleCdpEvent(msg.method, (msg.params ?? {}) as Record<string, unknown>, msgSessionId);
    }
  }

  private handleCdpEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (method === 'Fetch.requestPaused') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (requestId !== '') {
        void this.handleFetchRequestPaused(params, sessionId);
      }
      return;
    }

    if (method === 'Target.attachedToTarget') {
      void this.handleTargetAttached(params, sessionId);
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      const detachedSessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      if (detachedSessionId !== '') {
        const info = this.attachedChildSessions.get(detachedSessionId);
        this.attachedChildSessions.delete(detachedSessionId);
        this.fetchEnabledSessions.delete(detachedSessionId);
        this.autoAttachSessions.delete(detachedSessionId);
        this.committedOriginBySessionId.delete(detachedSessionId);
        this.mainFrameIdBySessionId.delete(detachedSessionId);
        this.hostNavigationTokens.delete(detachedSessionId);
        if (info?.type === 'page' && info.targetId !== '') {
          this.targetSessions.delete(info.targetId);
          this.managedPageTargets.delete(info.targetId);
        }
      }
      return;
    }

    if (method === 'Target.targetDestroyed') {
      const destroyedTargetId = typeof params.targetId === 'string' ? params.targetId : '';
      if (destroyedTargetId !== '') {
        const sid = this.targetSessions.get(destroyedTargetId);
        this.targetSessions.delete(destroyedTargetId);
        this.managedPageTargets.delete(destroyedTargetId);
        if (sid !== undefined) {
          this.attachedChildSessions.delete(sid);
          this.fetchEnabledSessions.delete(sid);
          this.autoAttachSessions.delete(sid);
          this.committedOriginBySessionId.delete(sid);
          this.mainFrameIdBySessionId.delete(sid);
          this.hostNavigationTokens.delete(sid);
        }
      }
      return;
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as { targetId?: string; type?: string; url?: string; title?: string } | undefined;
      if (info && info.type === 'page' && typeof info.targetId === 'string') {
        const managed = this.managedPageTargets.get(info.targetId);
        if (managed !== undefined) {
          if (typeof info.url === 'string' && info.url !== '') managed.url = info.url;
          if (typeof info.title === 'string') managed.title = info.title;
        }
        if (info.targetId === this.activeTargetId && typeof info.title === 'string' && info.title !== this.currentTitle) {
          this.currentTitle = info.title;
          this.subscriber?.titleChanged(info.title, info.url ?? this.currentUrl);
        }
      }
      return;
    }

    if (method === 'Inspector.targetReloadedAfterCrash') {
      void this.sendCdp('Runtime.runIfWaitingForDebugger', {}, sessionId).catch((error: unknown) => {
        this.log('debug', `[remote-cdp] runIfWaitingForDebugger after crash skipped: ${String(error)}`);
      });
      return;
    }

    if (method === 'Browser.downloadWillBegin') {
      this.handleDownloadWillBegin(params);
      return;
    }

    if (method === 'Browser.downloadProgress') {
      this.handleDownloadProgress(params);
      return;
    }

    const isOtherTabSession = this.isBrowserLevelWs
      && this.activeSessionId !== null
      && sessionId !== undefined
      && sessionId !== this.activeSessionId;

    switch (method) {
      case 'Page.javascriptDialogOpening': {
        if (isOtherTabSession) break;
        const dialog: BrowserJavaScriptDialogInfo = {
          type: typeof params.type === 'string' ? params.type : 'alert',
          message: typeof params.message === 'string' ? params.message : '',
          url: typeof params.url === 'string' ? params.url : this.currentUrl,
          ...(typeof params.defaultPrompt === 'string' ? { defaultPrompt: params.defaultPrompt } : {}),
          ...(typeof params.hasBrowserHandler === 'boolean' ? { hasBrowserHandler: params.hasBrowserHandler } : {}),
          openedAt: Date.now(),
        };
        this.pendingDialog = dialog;
        this.onDialogOpeningFn?.(dialog);
        if (dialog.type === 'alert') {
          void this.handleDialog({ accept: true }).catch(() => {
            this.pendingDialog = null;
          });
        }
        break;
      }
      case 'Page.javascriptDialogClosed': {
        if (isOtherTabSession) break;
        this.pendingDialog = null;
        break;
      }
      case 'Page.frameNavigated': {
        const frame = params.frame as { id?: string; parentId?: string; url?: string; securityOrigin?: string } | undefined;
        if (frame && typeof frame.url === 'string') {
          const isMainFrame = !frame.parentId;
          const sessionKey = sessionId ?? '__default__';
          if (typeof frame.id === 'string' && frame.id !== '') {
            if (isMainFrame) {
              this.mainFrameIdBySessionId.set(sessionKey, frame.id);
            }
            const derivedOrigin = this.deriveCommittedOrigin(frame.url, frame.securityOrigin);
            if (derivedOrigin !== null) {
              this.committedOriginByFrameId.set(frame.id, derivedOrigin);
            }
          }
          if (isMainFrame) {
            this.recordCommittedOriginForSession(sessionId, frame.url, false, frame.securityOrigin);
            for (const [tid, sid] of this.targetSessions.entries()) {
              if (sid === sessionId) {
                const managed = this.managedPageTargets.get(tid);
                if (managed !== undefined && frame.url !== '') {
                  managed.url = frame.url;
                }
              }
            }
          }
        }
        if (isOtherTabSession) break;
        if (frame && !frame.parentId && typeof frame.url === 'string') {
          this.snapshotEpoch += 1;
          this.currentUrl = frame.url;
          this.refMap.clear();
          this.subscriber?.pageFinished(frame.url);
        }
        break;
      }
      case 'Page.loadEventFired': {
        if (isOtherTabSession) break;
        this.subscriber?.pageFinished(this.currentUrl);
        break;
      }
      case 'Page.screencastFrame': {
        const frameSessionId = typeof params.sessionId === 'number' ? params.sessionId : 0;
        const dataBase64 = typeof params.data === 'string' ? params.data : '';
        const meta = (params.metadata ?? {}) as {
          deviceWidth?: number; deviceHeight?: number; timestamp?: number;
        };
        const ackSessionId = sessionId ?? this.activeSessionId ?? undefined;
        void this.sendCdp('Page.screencastFrameAck', { sessionId: frameSessionId }, ackSessionId)
          .catch((error: unknown) => {
            this.log('debug', `[remote-cdp] screencastFrameAck failed: ${String(error)}`);
          });
        if (!isOtherTabSession && this.screencastListener !== null && dataBase64 !== '') {
          this.screencastListener({
            dataBase64,
            mimeType: this.screencastFormat === 'png' ? 'image/png' : 'image/jpeg',
            width: Math.round(meta.deviceWidth ?? this.viewportWidth),
            height: Math.round(meta.deviceHeight ?? this.viewportHeight),
            sessionId: frameSessionId,
            ...(typeof meta.timestamp === 'number' ? { timestamp: meta.timestamp } : {}),
          });
        }
        break;
      }
      case 'Runtime.consoleAPICalled': {
        if (isOtherTabSession) break;
        const level = typeof params.type === 'string' ? params.type : 'log';
        const args = Array.isArray(params.args) ? params.args : [];
        const text = args
          .map((item) => {
            if (item !== null && typeof item === 'object') {
              const obj = item as { value?: unknown; description?: string };
              if (obj.value !== undefined) return String(obj.value);
              if (typeof obj.description === 'string') return obj.description;
            }
            return String(item);
          })
          .join(' ');
        this.consoleRing.push({ level, text, timestamp: new Date().toISOString() });
        break;
      }
      case 'Log.entryAdded': {
        if (isOtherTabSession) break;
        const entry = params.entry as { level?: string; text?: string; url?: string } | undefined;
        if (entry) {
          this.consoleRing.push({
            level: entry.level ?? 'info',
            text: entry.text ?? '',
            timestamp: new Date().toISOString(),
            ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
          });
        }
        break;
      }
      case 'Network.requestWillBeSent': {
        if (isOtherTabSession) break;
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        const req = params.request as { url?: string; method?: string } | undefined;
        if (requestId !== '') {
          this.inflightRequests.add(requestId);
          this.lastNetworkActivityAt = Date.now();
          this.networkRing.push({
            requestId,
            url: req?.url ?? '',
            method: req?.method ?? 'GET',
            status: null,
            statusText: null,
            failed: false,
            errorText: null,
            timestamp: new Date().toISOString(),
          });
        }
        break;
      }
      case 'Network.responseReceived': {
        const resp = params.response as { status?: number; statusText?: string; url?: string; remoteIPAddress?: string } | undefined;
        const reqId = typeof params.requestId === 'string' ? params.requestId : '';
        if (typeof resp?.remoteIPAddress === 'string' && resp.remoteIPAddress.trim() !== '') {
          const rawIp = resp.remoteIPAddress.trim().replace(/^\[|\]$/g, '');
          if (reqId !== '') {
            if (this.responseIpByNetworkId.size >= 1024) {
              const oldest = this.responseIpByNetworkId.keys().next().value;
              if (oldest !== undefined) this.responseIpByNetworkId.delete(oldest);
            }
            this.responseIpByNetworkId.set(reqId, rawIp);
          }
          if (this.navigationPolicy.agentPrivateNetworkGuard) {
            const respUrl = typeof resp.url === 'string' ? resp.url : '';
            const rebindReason = this.checkRemoteIpRebinding(respUrl, rawIp);
            if (rebindReason !== null) {
              if (reqId !== '') {
                this.responseIpByNetworkId.delete(reqId);
                this.inflightRequests.delete(reqId);
                const existingEntry = this.networkRing.find((entry) => entry.requestId === reqId);
                if (existingEntry) {
                  existingEntry.failed = true;
                  existingEntry.errorText = rebindReason;
                }
              }
              this.committedOriginBySessionId.delete(sessionId ?? '__default__');
              this.subscriber?.navigationBlocked(respUrl || this.currentUrl, rebindReason);

              const pausedFetch = reqId !== '' ? this.pausedFetchByNetworkId.get(reqId) : undefined;
              if (pausedFetch !== undefined) {
                this.pausedFetchByNetworkId.delete(reqId);
                void this.sendCdp(
                  'Fetch.failRequest',
                  { requestId: pausedFetch.requestId, errorReason: 'BlockedByClient' },
                  pausedFetch.sessionId ?? sessionId,
                ).catch((err: unknown) => {
                  this.log('debug', `[remote-cdp] Fetch.failRequest on responseReceived failed: ${String(err)}`);
                });
              }

              const attachedChild = sessionId !== undefined ? this.attachedChildSessions.get(sessionId) : undefined;
              if (
                sessionId !== undefined
                && attachedChild !== undefined
                && (attachedChild.type === 'service_worker'
                  || attachedChild.type === 'shared_worker'
                  || attachedChild.type === 'worker')
              ) {
                void this.terminateWorkerSession(
                  attachedChild.targetId,
                  sessionId,
                  attachedChild.type,
                  attachedChild.parentSessionId,
                ).catch((err: unknown) => {
                  this.log('debug', `[remote-cdp] worker isolation on responseReceived failed: ${String(err)}`);
                });
              } else {
                void this.sendCdp('Page.stopLoading', {}, sessionId).catch((err: unknown) => {
                  this.log('debug', `[remote-cdp] Page.stopLoading isolation failed: ${String(err)}`);
                });
                void this.sendCdp('Page.navigate', { url: 'about:blank' }, sessionId).catch((err: unknown) => {
                  this.log('debug', `[remote-cdp] about:blank isolation failed: ${String(err)}`);
                });
              }
              break;
            }
          }
        }
        if (isOtherTabSession) break;
        const requestId = reqId;
        const existing = this.networkRing.find((entry) => entry.requestId === requestId);
        if (existing) {
          existing.status = typeof resp?.status === 'number' ? resp.status : existing.status;
          existing.statusText = typeof resp?.statusText === 'string' ? resp.statusText : existing.statusText;
        } else if (requestId !== '') {
          this.networkRing.push({
            requestId,
            url: resp?.url ?? '',
            method: 'GET',
            status: typeof resp?.status === 'number' ? resp.status : null,
            statusText: typeof resp?.statusText === 'string' ? resp.statusText : null,
            failed: false,
            errorText: null,
            timestamp: new Date().toISOString(),
          });
        }
        break;
      }
      case 'Network.loadingFinished': {
        const netReqId = typeof params.requestId === 'string' ? params.requestId : '';
        if (netReqId !== '') {
          this.responseIpByNetworkId.delete(netReqId);
          this.pausedFetchByNetworkId.delete(netReqId);
        }
        if (isOtherTabSession) break;
        if (netReqId !== '') {
          this.inflightRequests.delete(netReqId);
          this.lastNetworkActivityAt = Date.now();
        }
        break;
      }
      case 'Network.loadingFailed': {
        const failedReqId = typeof params.requestId === 'string' ? params.requestId : '';
        if (failedReqId !== '') {
          this.responseIpByNetworkId.delete(failedReqId);
          this.pausedFetchByNetworkId.delete(failedReqId);
        }
        if (isOtherTabSession) break;
        const requestId = failedReqId;
        this.inflightRequests.delete(requestId);
        this.lastNetworkActivityAt = Date.now();
        const existing = this.networkRing.find((entry) => entry.requestId === requestId);
        const errorText = typeof params.errorText === 'string' ? params.errorText : 'loading failed';
        if (existing) {
          existing.failed = true;
          existing.errorText = errorText;
        } else if (requestId !== '') {
          this.networkRing.push({
            requestId,
            url: '',
            method: 'GET',
            status: null,
            statusText: null,
            failed: true,
            errorText,
            timestamp: new Date().toISOString(),
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private async evaluateUrlPolicy(url: string, allowBlankForNonAgent: boolean): Promise<string | null> {
    if (allowBlankForNonAgent && !this.navigationPolicy.agentPrivateNetworkGuard && url === 'about:blank') {
      return null;
    }
    const matchedGrant = matchesLocalAccessGrant(url, this.localAccessGrants.values());
    const effectiveAllowHttp = !this.navigationPolicy.agentPrivateNetworkGuard
      || this.navigationPolicy.agentAllowInsecureHttp
      || (matchedGrant !== null && matchedGrant.scheme === 'http');
    const denial = allowNavigationWithOptions(url, effectiveAllowHttp);
    if (denial !== null) {
      return navigationDenyMessage(denial);
    }
    if (this.navigationPolicy.agentPrivateNetworkGuard) {
      if (this.fetchInterceptionFailed) {
        return 'Fetch subresource interception failed to enable (fail-closed)';
      }
      let parsed: URL;
      try { parsed = new URL(url); }
      catch { return 'invalid URL'; }
      const host = parsed.hostname;
      if (isLinkLocalOrMetadataHost(host)) {
        return 'link-local or cloud metadata address is hard-blocked for agent navigation';
      }
      const literal = host.startsWith('[') && host.endsWith(']')
        ? parseIp(host.slice(1, -1))
        : parseIp(host);
      if (matchedGrant === null) {
        if (isBlockedForAgent(url)) {
          return 'private/internal address literal is blocked for agent navigation';
        }
      } else if (literal !== null) {
        if (isLinkLocalOrMetadataIp(literal)) {
          return 'link-local or cloud metadata address is hard-blocked for agent navigation';
        }
        if (matchedGrant.scope === 'loopback' && !isLoopbackIp(literal)) {
          return 'loopback local access grant does not allow non-loopback IP';
        }
        if (matchedGrant.scope === 'local' && isLoopbackIp(literal)) {
          return 'local access grant with scope "local" does not allow loopback IP';
        }
      }
      if (this.resolveAgentHostFn !== null && literal === null && host !== '') {
        const port = parsed.port !== ''
          ? Number(parsed.port)
          : parsed.protocol === 'http:' ? 80 : 443;
        let resolved: IpAddress[] | string;
        try {
          resolved = await this.resolveAgentHostFn(host, port);
        } catch (error) {
          return `DNS resolver unavailable: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (typeof resolved === 'string') return resolved;
        if (resolved.length === 0) return 'DNS resolution returned no addresses';
        if (resolved.some((addr) => isLinkLocalOrMetadataIp(addr))) {
          return 'DNS resolved to link-local or cloud metadata address (hard-blocked)';
        }
        if (matchedGrant === null) {
          if (resolved.some((addr) => isInternalIp(addr))) {
            return 'DNS resolved to private/internal address';
          }
        } else if (matchedGrant.scope === 'loopback') {
          if (!resolved.every((addr) => isLoopbackIp(addr))) {
            return 'DNS for granted loopback origin resolved to non-loopback address';
          }
        } else if (matchedGrant.scope === 'local') {
          if (resolved.some((addr) => isLoopbackIp(addr))) {
            return 'DNS for granted local origin resolved to loopback address';
          }
        }
      }
    }
    return null;
  }

  private async assertUrlAllowed(url: string, allowBlankForNonAgent: boolean): Promise<void> {
    const reason = await this.evaluateUrlPolicy(url, allowBlankForNonAgent);
    if (reason !== null) {
      this.subscriber?.navigationBlocked(url, reason);
      throw new Error(`navigation_blocked: ${reason}`);
    }
  }

  private deriveCommittedOrigin(rawUrl: string, securityOrigin?: string): string | null {
    const trimmed = rawUrl.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'about:blank') {
      if (securityOrigin === 'null') return 'null';
      return null;
    }
    if (trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) {
      return 'null';
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return securityOrigin === 'null' ? 'null' : parsed.origin;
      }
      return 'null';
    } catch {
      return null;
    }
  }

  private recordCommittedOriginForSession(
    sessionId: string | undefined,
    rawUrl: string,
    clearOnBlank: boolean,
    securityOrigin?: string,
  ): void {
    const key = sessionId ?? '__default__';
    const derived = this.deriveCommittedOrigin(rawUrl, securityOrigin);
    if (derived !== null) {
      this.committedOriginBySessionId.set(key, derived);
    } else if (clearOnBlank) {
      this.committedOriginBySessionId.delete(key);
    }
  }

  private normalizeHostNavigationKey(rawUrl: string): string | null {
    const trimmed = rawUrl.trim();
    if (trimmed === '') return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin.toLowerCase();
      }
      return parsed.href;
    } catch {
      return trimmed;
    }
  }

  private allowHostInitiatedNavigation(sessionId: string | undefined, url: string, ttlMs = 15_000): void {
    const targetKey = this.normalizeHostNavigationKey(url);
    if (targetKey === null) return;
    this.hostNavigationTokens.set(sessionId ?? '__default__', {
      targetKey,
      expiresAt: Date.now() + Math.max(500, ttlMs),
    });
  }

  private consumeHostInitiatedNavigation(sessionId: string | undefined, url: string): boolean {
    const key = sessionId ?? '__default__';
    const token = this.hostNavigationTokens.get(key);
    if (token === undefined) return false;
    if (Date.now() > token.expiresAt) {
      this.hostNavigationTokens.delete(key);
      return false;
    }
    const reqKey = this.normalizeHostNavigationKey(url);
    if (reqKey !== null && reqKey === token.targetKey) {
      this.hostNavigationTokens.delete(key);
      return true;
    }
    return false;
  }

  private resolveFrameInitiatorOrigin(
    frameId: string | undefined,
    sessionId: string | undefined,
    requestHeaders?: Record<string, unknown>,
  ): string | null {
    if (typeof frameId === 'string' && frameId !== '') {
      const byFrame = this.committedOriginByFrameId.get(frameId);
      if (byFrame !== undefined) return byFrame;
    }
    const sessionKey = sessionId ?? '__default__';
    const bySession = this.committedOriginBySessionId.get(sessionKey);
    if (bySession !== undefined) return bySession;

    if (sessionId !== undefined) {
      const childInfo = this.attachedChildSessions.get(sessionId);
      if (childInfo !== undefined) {
        if (childInfo.url !== '' && childInfo.url !== 'about:blank') {
          const fromChildUrl = this.deriveCommittedOrigin(childInfo.url);
          if (fromChildUrl !== null) return fromChildUrl;
        }
        if (childInfo.parentSessionId !== undefined) {
          const fromParent = this.committedOriginBySessionId.get(childInfo.parentSessionId);
          if (fromParent !== undefined) return fromParent;
        }
      }
    }

    if (requestHeaders && typeof requestHeaders === 'object') {
      for (const [k, v] of Object.entries(requestHeaders)) {
        const lk = k.toLowerCase();
        if (lk === 'origin' && typeof v === 'string' && v.trim() !== '') {
          return v.trim();
        }
      }
      for (const [k, v] of Object.entries(requestHeaders)) {
        const lk = k.toLowerCase();
        if (lk === 'referer' && typeof v === 'string' && v.trim() !== '') {
          try {
            return new URL(v.trim()).origin;
          } catch (refErr) {
            this.log('debug', `[remote-cdp] invalid Referer header ignored: ${String(refErr)}`);
          }
        }
      }
    }
    return null;
  }

  private checkRemoteIpRebinding(url: string, rawIp: string): string | null {
    const cleanedIp = rawIp.trim().replace(/^\[|\]$/g, '');
    if (cleanedIp === '') return null;
    const parsedRemoteIp = parseIp(cleanedIp);
    if (parsedRemoteIp === null) return null;
    if (!isLinkLocalOrMetadataIp(parsedRemoteIp) && !isInternalIp(parsedRemoteIp)) {
      return null;
    }
    const matchedGrant = url !== '' ? matchesLocalAccessGrant(url, this.localAccessGrants.values()) : null;
    const grantAllows = matchedGrant !== null
      && !isLinkLocalOrMetadataIp(parsedRemoteIp)
      && (matchedGrant.scope === 'loopback' ? isLoopbackIp(parsedRemoteIp) : !isLoopbackIp(parsedRemoteIp));
    if (grantAllows) return null;
    return `DNS rebinding / private remote IP blocked (${cleanedIp})`;
  }

  private async syncFetchInterceptionForSession(sessionId?: string): Promise<void> {
    if (this.ws === null || this.ws.readyState !== WS_OPEN) return;
    const key = sessionId ?? '__default__';
    if (this.navigationPolicy.agentPrivateNetworkGuard) {
      if (this.fetchEnabledSessions.has(key)) return;
      try {
        await this.sendCdp('Fetch.enable', {
          patterns: [
            { urlPattern: '*', requestStage: 'Request' },
            { urlPattern: '*', requestStage: 'Response' },
          ],
        }, sessionId);
        this.fetchEnabledSessions.add(key);
        this.fetchInterceptionFailed = false;
      } catch (error) {
        this.fetchInterceptionFailed = true;
        this.log('warn', `[remote-cdp] Fetch.enable failed (fail-closed): ${String(error)}`);
        throw makeBridgeError(
          'FETCH_INTERCEPTION_UNAVAILABLE',
          `Fetch.enable failed while agentPrivateNetworkGuard is active: ${error instanceof Error ? error.message : String(error)}`,
          null,
        );
      }
      return;
    }
    this.fetchInterceptionFailed = false;
    if (this.fetchEnabledSessions.has(key)) {
      this.fetchEnabledSessions.delete(key);
      try {
        await this.sendCdp('Fetch.disable', {}, sessionId);
      } catch (error) {
        this.log('debug', `[remote-cdp] Fetch.disable skipped: ${String(error)}`);
      }
    }
  }

  private async handleFetchRequestPaused(
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<void> {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (requestId === '') return;
    const req = (params.request ?? {}) as { url?: string; headers?: Record<string, unknown> };
    const url = typeof req.url === 'string' ? req.url : '';
    const resourceType = typeof params.resourceType === 'string' ? params.resourceType : undefined;
    const frameId = typeof params.frameId === 'string' ? params.frameId : undefined;
    const networkId = typeof params.networkId === 'string' && params.networkId !== '' ? params.networkId : requestId;
    const isRedirect = typeof params.redirectedRequestId === 'string' && params.redirectedRequestId !== '';
    const responseStatusCode = typeof params.responseStatusCode === 'number' ? params.responseStatusCode : undefined;
    const isResponseStage = responseStatusCode !== undefined
      || params.responseErrorReason !== undefined
      || Array.isArray(params.responseHeaders);

    const sessionKey = sessionId ?? '__default__';
    const childInfo = sessionId !== undefined ? this.attachedChildSessions.get(sessionId) : undefined;
    const knownMainFrameId = this.mainFrameIdBySessionId.get(sessionKey);
    const isChildNonPage = childInfo !== undefined && childInfo.type !== 'page';
    const isTopLevelDocument = resourceType === 'Document'
      && !isChildNonPage
      && (knownMainFrameId === undefined || frameId === undefined || frameId === knownMainFrameId);

    if (isResponseStage) {
      if (this.pausedFetchByNetworkId.size >= 1024) {
        const oldest = this.pausedFetchByNetworkId.keys().next().value;
        if (oldest !== undefined) this.pausedFetchByNetworkId.delete(oldest);
      }
      this.pausedFetchByNetworkId.set(networkId, { requestId, ...(sessionId !== undefined ? { sessionId } : {}) });
      let responseDenyReason: string | null = null;
      if (this.navigationPolicy.agentPrivateNetworkGuard) {
        const rawRemoteIp = this.responseIpByNetworkId.get(networkId);
        this.responseIpByNetworkId.delete(networkId);
        if (typeof rawRemoteIp === 'string' && rawRemoteIp !== '') {
          responseDenyReason = this.checkRemoteIpRebinding(url, rawRemoteIp);
        }
        if (
          responseDenyReason === null
          && responseStatusCode !== undefined
          && (responseStatusCode === 301 || responseStatusCode === 302 || responseStatusCode === 303
            || responseStatusCode === 307 || responseStatusCode === 308)
          && Array.isArray(params.responseHeaders)
        ) {
          const locHeader = (params.responseHeaders as Array<{ name?: string; value?: string }>)
            .find((h) => typeof h?.name === 'string' && h.name.toLowerCase() === 'location');
          if (typeof locHeader?.value === 'string' && locHeader.value.trim() !== '') {
            try {
              const redirectTarget = new URL(locHeader.value.trim(), url).href;
              const redirectGrant = matchesLocalAccessGrant(redirectTarget, this.localAccessGrants.values());
              responseDenyReason = checkCrossAddressSpaceAccess({
                targetUrl: redirectTarget,
                targetAddressSpace: redirectGrant?.scope,
                initiator: url,
                isMainFrame: isTopLevelDocument,
                isRedirect: true,
                matchedGrant: redirectGrant,
              }) ?? await this.evaluateUrlPolicy(redirectTarget, false);
            } catch {
              responseDenyReason = 'invalid redirect Location URL';
            }
          }
        }
      }
      if (!this.pausedFetchByNetworkId.has(networkId)) return;
      this.pausedFetchByNetworkId.delete(networkId);
      if (responseDenyReason !== null) {
        this.subscriber?.navigationBlocked(url, responseDenyReason);
        try {
          await this.sendCdp('Fetch.failRequest', {
            requestId,
            errorReason: 'BlockedByClient',
          }, sessionId);
        } catch (error) {
          this.log('debug', `[remote-cdp] Fetch.failRequest (Response stage) failed: ${String(error)}`);
        }
        return;
      }
      try {
        await this.sendCdp('Fetch.continueResponse', { requestId }, sessionId);
      } catch (error) {
        this.log('debug', `[remote-cdp] Fetch.continueResponse (Response stage) failed: ${String(error)}`);
      }
      return;
    }

    if (this.pausedFetchByNetworkId.size >= 1024) {
      const oldest = this.pausedFetchByNetworkId.keys().next().value;
      if (oldest !== undefined) this.pausedFetchByNetworkId.delete(oldest);
    }
    this.pausedFetchByNetworkId.set(networkId, { requestId, ...(sessionId !== undefined ? { sessionId } : {}) });

    let reason: string | null = null;
    if (this.navigationPolicy.agentPrivateNetworkGuard) {
      if (!isTopLevelDocument && (url.startsWith('data:') || url.startsWith('blob:'))) {
        reason = null;
      } else {
        const normalizedUrl = url.startsWith('ws://')
          ? `http://${url.slice(5)}`
          : url.startsWith('wss://')
            ? `https://${url.slice(6)}`
            : url;
        const isHostTopLevel = isTopLevelDocument
          && !isRedirect
          && this.consumeHostInitiatedNavigation(sessionId, normalizedUrl);
        const matchedGrant = matchesLocalAccessGrant(normalizedUrl, this.localAccessGrants.values());
        if (!isHostTopLevel) {
          const initiatorOrigin = this.resolveFrameInitiatorOrigin(frameId, sessionId, req.headers);
          if (!isTopLevelDocument || isRedirect || matchedGrant !== null || initiatorOrigin !== null) {
            reason = checkCrossAddressSpaceAccess({
              targetUrl: normalizedUrl,
              targetAddressSpace: matchedGrant?.scope,
              initiator: initiatorOrigin,
              isMainFrame: isTopLevelDocument,
              isRedirect: isRedirect || (isTopLevelDocument && initiatorOrigin !== null),
              matchedGrant,
            });
          }
        }
        if (reason === null) {
          reason = await this.evaluateUrlPolicy(normalizedUrl, false);
        }
      }
    }
    if (!this.pausedFetchByNetworkId.has(networkId)) return;
    this.pausedFetchByNetworkId.delete(networkId);
    if (reason !== null) {
      this.subscriber?.navigationBlocked(url, reason);
      try {
        await this.sendCdp('Fetch.failRequest', {
          requestId,
          errorReason: 'BlockedByClient',
        }, sessionId);
      } catch (error) {
        this.log('debug', `[remote-cdp] Fetch.failRequest failed: ${String(error)}`);
      }
      return;
    }
    try {
      await this.sendCdp('Fetch.continueRequest', { requestId }, sessionId);
    } catch (error) {
      this.log('debug', `[remote-cdp] Fetch.continueRequest failed: ${String(error)}`);
    }
  }

  private async enableAutoAttachForSession(sessionId?: string): Promise<void> {
    if (this.ws === null || this.ws.readyState !== WS_OPEN) return;
    const key = sessionId ?? '__browser__';
    if (this.autoAttachSessions.has(key)) return;
    try {
      await this.sendCdp(
        'Target.setAutoAttach',
        {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        },
        sessionId,
      );
      this.autoAttachSessions.add(key);
    } catch (error) {
      this.log('debug', `[remote-cdp] Target.setAutoAttach skipped (${key}): ${String(error)}`);
    }
  }

  private async handleTargetAttached(
    params: Record<string, unknown>,
    parentSessionId?: string,
  ): Promise<void> {
    const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (childSessionId === '') return;

    const targetInfo = (params.targetInfo ?? {}) as {
      targetId?: string;
      type?: string;
      url?: string;
      title?: string;
      openerId?: string;
    };
    const targetId = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : '';
    const targetType = typeof targetInfo.type === 'string' ? targetInfo.type : '';
    const targetUrl = typeof targetInfo.url === 'string' ? targetInfo.url : '';
    const targetTitle = typeof targetInfo.title === 'string' ? targetInfo.title : '';
    const openerId = typeof targetInfo.openerId === 'string' && targetInfo.openerId !== ''
      ? targetInfo.openerId
      : undefined;

    this.attachedChildSessions.set(childSessionId, {
      targetId,
      type: targetType,
      url: targetUrl,
      title: targetTitle,
      ...(openerId !== undefined ? { openerId } : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    });

    const fetchRequiredTypes = new Set(['service_worker', 'shared_worker', 'iframe', 'page']);
    const isPopupPage =
      targetType === 'page' &&
      this.creatingPageTargetDepth === 0 &&
      targetId !== '' &&
      !this.managedPageTargets.has(targetId) &&
      targetId !== this.activeTargetId;

    try {
      if (isPopupPage) {
        let popupCount = 0;
        for (const entry of this.managedPageTargets.values()) {
          if (entry.openerTabId !== undefined) popupCount += 1;
        }
        if (popupCount >= 4) {
          this.log('warn', `[remote-cdp] blocked popup target ${targetId} exceeding max popup limit (4)`);
          await this.closeTargetFailClosed(targetId, childSessionId, targetType, parentSessionId);
          return;
        }
        const openerTargetId = openerId ?? this.activeTargetId ?? undefined;
        const openerSessionId = openerTargetId !== undefined ? this.targetSessions.get(openerTargetId) : undefined;
        const inheritedOrigin =
          (openerSessionId !== undefined ? this.committedOriginBySessionId.get(openerSessionId) : undefined)
          ?? (parentSessionId !== undefined ? this.committedOriginBySessionId.get(parentSessionId) : undefined)
          ?? this.committedOriginBySessionId.get(this.activeSessionId ?? '__default__');
        if (inheritedOrigin !== undefined) {
          this.committedOriginBySessionId.set(childSessionId, inheritedOrigin);
        }
      }

      if (isPopupPage && this.navigationPolicy.agentPrivateNetworkGuard && targetUrl !== '' && targetUrl !== 'about:blank') {
        const inheritedInitiator = this.committedOriginBySessionId.get(childSessionId) ?? null;
        const matchedPopupGrant = matchesLocalAccessGrant(targetUrl, this.localAccessGrants.values());
        const lnaReason = checkCrossAddressSpaceAccess({
          targetUrl,
          targetAddressSpace: matchedPopupGrant?.scope,
          initiator: inheritedInitiator,
          isMainFrame: true,
          isRedirect: true,
          matchedGrant: matchedPopupGrant,
        });
        const navDenyReason = lnaReason ?? await this.evaluateUrlPolicy(targetUrl, false);
        if (navDenyReason !== null) {
          this.subscriber?.navigationBlocked(targetUrl, navDenyReason);
          await this.closeTargetFailClosed(targetId, childSessionId, targetType, parentSessionId);
          return;
        }
      }

      if (fetchRequiredTypes.has(targetType) && this.navigationPolicy.agentPrivateNetworkGuard) {
        try {
          await this.sendCdp(
            'Fetch.enable',
            {
              patterns: [
                { urlPattern: '*', requestStage: 'Request' },
                { urlPattern: '*', requestStage: 'Response' },
              ],
            },
            childSessionId,
          );
          this.fetchEnabledSessions.add(childSessionId);
        } catch (fetchError) {
          const reason = `Fetch.enable failed on attached ${targetType} target (fail-closed): ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`;
          this.log('warn', `[remote-cdp] ${reason}`);
          this.subscriber?.navigationBlocked(targetUrl || `target://${targetType}/${targetId}`, reason);
          await this.closeTargetFailClosed(targetId, childSessionId, targetType, parentSessionId);
          return;
        }
      }

      if (targetType === 'service_worker' || targetType === 'shared_worker') {
        try {
          await this.sendCdp('Network.enable', {}, childSessionId);
        } catch (netError) {
          this.log('debug', `[remote-cdp] worker Network.enable skipped (${childSessionId}): ${String(netError)}`);
        }
      }

      if (targetType === 'page' || targetType === 'iframe') {
        await this.enableAutoAttachForSession(childSessionId);
      }

      if (targetType === 'iframe') {
        if (targetUrl !== '' && targetUrl !== 'about:blank') {
          this.recordCommittedOriginForSession(childSessionId, targetUrl, false);
        } else if (parentSessionId !== undefined) {
          const parentOrigin = this.committedOriginBySessionId.get(parentSessionId);
          if (parentOrigin !== undefined) {
            this.committedOriginBySessionId.set(childSessionId, parentOrigin);
          }
        }
        for (const domain of ['Runtime.enable', 'DOM.enable', 'Accessibility.enable', 'Page.enable']) {
          try {
            await this.sendCdp(domain, {}, childSessionId);
          } catch (error) {
            this.log('debug', `[remote-cdp] iframe domain ${domain} skipped (${childSessionId}): ${String(error)}`);
          }
        }
      } else if (targetType === 'page') {
        if (targetId !== '') {
          this.targetSessions.set(targetId, childSessionId);
        }
        await this.enableDomainsForSession(childSessionId);
        if (isPopupPage) {
          const resolvedUrl = targetUrl || 'about:blank';
          const resolvedOpener = openerId ?? this.activeTargetId ?? undefined;
          this.managedPageTargets.set(targetId, {
            tabId: targetId,
            url: resolvedUrl,
            title: targetTitle,
            ...(resolvedOpener !== undefined ? { openerTabId: resolvedOpener } : {}),
          });
          this.subscriber?.tabOpened?.({
            tabId: targetId,
            url: resolvedUrl,
            title: targetTitle || null,
            openerTabId: resolvedOpener ?? null,
          });
        }
      }
    } finally {
      try {
        await this.sendCdp('Runtime.runIfWaitingForDebugger', {}, childSessionId);
      } catch (resumeError) {
        this.log(
          'debug',
          `[remote-cdp] Runtime.runIfWaitingForDebugger ignored for ${childSessionId}: ${String(resumeError)}`,
        );
      }
    }
  }

  private async terminateWorkerSession(
    targetId: string,
    sessionId: string,
    targetType: string,
    parentSessionId?: string,
  ): Promise<boolean> {
    this.attachedChildSessions.delete(sessionId);
    this.fetchEnabledSessions.delete(sessionId);
    this.autoAttachSessions.delete(sessionId);
    if (targetId !== '') {
      this.targetSessions.delete(targetId);
    }

    let terminated = false;
    if (targetId !== '' && targetType !== 'worker') {
      try {
        await this.sendCdp('Target.closeTarget', { targetId });
        return true;
      } catch (closeErr) {
        this.log('debug', `[remote-cdp] Target.closeTarget unsupported/failed for ${targetType}: ${String(closeErr)}`);
      }
    }

    if (targetType === 'service_worker') {
      const swSession = parentSessionId ?? this.activeSessionId ?? undefined;
      try {
        await this.sendCdp('ServiceWorker.enable', {}, swSession).catch(() => undefined);
        await this.sendCdp('ServiceWorker.stopAllWorkers', {}, swSession);
        terminated = true;
      } catch {
        try {
          await this.sendCdp('ServiceWorker.stopAllWorkers', {});
          terminated = true;
        } catch (swErr) {
          this.log('debug', `[remote-cdp] ServiceWorker.stopAllWorkers fallback failed: ${String(swErr)}`);
        }
      }
    }

    try {
      await this.sendCdp('Runtime.evaluate', { expression: 'self.close()' }, sessionId);
      terminated = true;
    } catch (evalErr) {
      this.log('debug', `[remote-cdp] Runtime.evaluate("self.close()") fallback failed: ${String(evalErr)}`);
    }

    return terminated;
  }

  private async closeTargetFailClosed(
    targetId: string,
    sessionId: string,
    targetType?: string,
    parentSessionId?: string,
  ): Promise<void> {
    if (targetType === 'worker') {
      await this.terminateWorkerSession(targetId, sessionId, targetType, parentSessionId);
      return;
    }
    if (targetType === 'service_worker' || targetType === 'shared_worker') {
      const terminated = await this.terminateWorkerSession(targetId, sessionId, targetType, parentSessionId);
      if (terminated) return;
      this.fetchInterceptionFailed = true;
      return;
    }
    this.attachedChildSessions.delete(sessionId);
    this.fetchEnabledSessions.delete(sessionId);
    this.autoAttachSessions.delete(sessionId);
    if (targetId !== '') {
      this.targetSessions.delete(targetId);
      this.managedPageTargets.delete(targetId);
      try {
        await this.sendCdp('Target.closeTarget', { targetId });
        return;
      } catch (closeErr) {
        this.log('warn', `[remote-cdp] Target.closeTarget fail-closed fallback triggered: ${String(closeErr)}`);
      }
    }
    this.fetchInterceptionFailed = true;
  }

  private async syncDownloadBehavior(): Promise<void> {
    if (this.ws === null || this.ws.readyState !== WS_OPEN || !this.isBrowserLevelWs) return;
    const quarantineDir = this.downloadPolicy.quarantineDir ?? this.defaultQuarantineDir;
    if (quarantineDir === null || quarantineDir === '') return;
    try {
      await this.sendCdp('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: quarantineDir,
        eventsEnabled: true,
      });
    } catch (error) {
      this.log('warn', `[remote-cdp] Browser.setDownloadBehavior skipped: ${String(error)}`);
    }
  }

  private handleDownloadWillBegin(params: Record<string, unknown>): void {
    const guid = typeof params.guid === 'string' ? params.guid : '';
    const url = typeof params.url === 'string' ? params.url : this.currentUrl;
    const rawSuggested = typeof params.suggestedFilename === 'string' ? params.suggestedFilename.trim() : '';
    const filename = rawSuggested !== '' ? rawSuggested : (guid !== '' ? guid : 'download');
    if (guid === '') return;

    if (isBlockedExecutableFilename(filename)) {
      this.blockedDownloadGuids.add(guid);
      this.log('warn', `[remote-cdp] blocked executable download before completion: ${filename} (${url})`);
      void this.sendCdp('Browser.cancelDownload', { guid }).catch((cancelErr: unknown) => {
        this.log('warn', `[remote-cdp] Browser.cancelDownload failed for ${guid}: ${String(cancelErr)}`);
      });
      this.subscriber?.downloadFinished?.(url, null, false, {
        guid,
        filename,
        state: 'blocked_executable',
        receivedBytes: 0,
      });
      return;
    }

    const safeGuidSegment = guid.replace(/[^a-zA-Z0-9._-]/g, '_');
    const quarantineDir = this.downloadPolicy.quarantineDir ?? this.defaultQuarantineDir;
    const normalizedQuarantine = quarantineDir !== null && quarantineDir !== ''
      ? quarantineDir.replace(/[\\/]+$/, '')
      : null;
    const savePath = normalizedQuarantine !== null
      ? `${normalizedQuarantine}/${safeGuidSegment}`
      : null;

    this.activeDownloads.set(guid, {
      guid,
      url,
      filename,
      savePath,
    });
    this.subscriber?.downloadStarted?.(url, filename, savePath);
  }

  async cancelDownload(options: {
    guid?: string | null;
    url?: string | null;
    filename?: string | null;
    savePath?: string | null;
  }): Promise<boolean> {
    let cancelledAny = false;
    for (const [guid, tracked] of [...this.activeDownloads.entries()]) {
      const matchGuid = options.guid != null && options.guid !== '' && guid === options.guid;
      const matchSavePath = options.savePath != null && options.savePath !== '' && tracked.savePath === options.savePath;
      const matchUrl = options.url != null && options.url !== '' && tracked.url === options.url;
      const matchFilename = options.filename != null && options.filename !== '' && tracked.filename === options.filename;
      if (matchGuid || matchSavePath || matchUrl || (options.url == null && matchFilename)) {
        this.activeDownloads.delete(guid);
        this.blockedDownloadGuids.add(guid);
        cancelledAny = true;
        try {
          await this.sendCdp('Browser.cancelDownload', { guid });
        } catch (cancelErr) {
          this.log('warn', `[remote-cdp] Browser.cancelDownload failed for ${guid}: ${String(cancelErr)}`);
        }
        this.subscriber?.downloadFinished?.(tracked.url, tracked.savePath, false, {
          guid,
          filename: tracked.filename,
          state: 'canceled',
          receivedBytes: 0,
        });
      }
    }
    return cancelledAny;
  }

  private handleDownloadProgress(params: Record<string, unknown>): void {
    const guid = typeof params.guid === 'string' ? params.guid : '';
    const state = typeof params.state === 'string' ? params.state : '';
    if (guid === '') return;

    if (this.blockedDownloadGuids.has(guid)) {
      if (state === 'completed' || state === 'canceled') {
        this.blockedDownloadGuids.delete(guid);
      }
      return;
    }

    const receivedBytes = typeof params.receivedBytes === 'number' && Number.isFinite(params.receivedBytes)
      ? params.receivedBytes
      : undefined;
    const totalBytes = typeof params.totalBytes === 'number' && Number.isFinite(params.totalBytes)
      ? params.totalBytes
      : undefined;
    const reportedFilePath =
      typeof params.filePath === 'string' && params.filePath.trim() !== ''
        ? params.filePath.trim()
        : null;

    if (
      (receivedBytes !== undefined && receivedBytes > MAX_BROWSER_DOWNLOAD_BYTES)
      || (totalBytes !== undefined && totalBytes > 0 && totalBytes > MAX_BROWSER_DOWNLOAD_BYTES)
    ) {
      const tracked = this.activeDownloads.get(guid);
      this.activeDownloads.delete(guid);
      this.blockedDownloadGuids.add(guid);
      const url = tracked?.url ?? this.currentUrl;
      const filename = tracked?.filename ?? guid;
      const quarantinePath = reportedFilePath ?? tracked?.savePath ?? null;
      this.log(
        'warn',
        `[remote-cdp] aborted download exceeding ${MAX_BROWSER_DOWNLOAD_BYTES} bytes (rx=${String(receivedBytes)}, total=${String(totalBytes)}): ${filename}`,
      );
      void this.sendCdp('Browser.cancelDownload', { guid }).catch((cancelErr: unknown) => {
        this.log('warn', `[remote-cdp] Browser.cancelDownload on size_exceeded failed for ${guid}: ${String(cancelErr)}`);
      });
      this.subscriber?.downloadFinished?.(url, quarantinePath, false, {
        guid,
        filename,
        state: 'size_exceeded',
        ...(receivedBytes !== undefined ? { receivedBytes } : {}),
        ...(totalBytes !== undefined ? { totalBytes } : {}),
      });
      return;
    }

    if (state !== 'completed' && state !== 'canceled') {
      return;
    }

    const tracked = this.activeDownloads.get(guid);
    this.activeDownloads.delete(guid);
    const url = tracked?.url ?? this.currentUrl;
    const filename = tracked?.filename ?? guid;
    const finalPath = reportedFilePath ?? tracked?.savePath ?? null;

    this.subscriber?.downloadFinished?.(url, finalPath, state === 'completed', {
      guid,
      filename,
      state,
      ...(receivedBytes !== undefined ? { receivedBytes } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
    });
  }

  private async attachTarget(targetId: string): Promise<void> {
    const existing = this.targetSessions.get(targetId);
    if (existing !== undefined) {
      this.activeSessionId = existing;
      await this.enableDomainsForSession(existing);
      await this.enableAutoAttachForSession(existing);
      return;
    }
    const attached = await this.sendCdp<{ sessionId?: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    if (typeof attached.sessionId !== 'string' || attached.sessionId === '') {
      throw new Error(`CDP Target.attachToTarget did not return sessionId for ${targetId}`);
    }
    this.targetSessions.set(targetId, attached.sessionId);
    this.activeSessionId = attached.sessionId;
    await this.enableDomainsForSession(attached.sessionId);
    await this.enableAutoAttachForSession(attached.sessionId);
  }

  private async enablePageDomains(): Promise<void> {
    await this.enableDomainsForSession(this.activeSessionId ?? undefined);
  }

  private async enableDomainsForSession(sessionId?: string): Promise<void> {
    const domains = [
      'Page.enable', 'DOM.enable', 'Runtime.enable', 'Accessibility.enable',
      'Network.enable', 'Log.enable', 'Overlay.enable',
    ];
    for (const method of domains) {
      try {
        await this.sendCdp(method, {}, sessionId);
      } catch (error) {
        this.log('debug', `[remote-cdp] optional domain ${method} skipped: ${String(error)}`);
      }
    }
    await this.syncFetchInterceptionForSession(sessionId);
  }

  private async applyViewportMetrics(width: number, height: number): Promise<void> {
    try {
      await this.sendSessionCdp('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    } catch (error) {
      this.log('debug', `[remote-cdp] setDeviceMetricsOverride skipped: ${String(error)}`);
    }
  }

  private ensureSessionReady(): void {
    if (!this.present || this.ws === null || this.ws.readyState !== WS_OPEN) {
      throw makeBridgeError('NOT_READY', 'remote CDP browser session is not open');
    }
  }

  private sendSessionCdp<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    return this.sendCdp<T>(method, params, this.activeSessionId ?? undefined, timeoutMs);
  }

  private sendCdp<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T> {
    try {
      assertAllowedCdpMethod(method, REMOTE_ALLOWED_CDP_DOMAINS);
    } catch (error) {
      return Promise.reject(error);
    }
    const socket = this.ws;
    if (socket === null || socket.readyState !== WS_OPEN) {
      return Promise.reject(new Error(`CDP socket is not open for ${method}`));
    }
    const id = this.nextCommandId;
    this.nextCommandId += 1;
    const effectiveTimeout = timeoutMs ?? this.commandTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        this.pending.delete(id);
        reject(makeTimeoutError(effectiveTimeout));
      }, effectiveTimeout);

      this.pending.set(id, {
        method,
        resolve: resolve as (value: Record<string, unknown>) => void,
        reject,
        timer,
      });

      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) payload.params = params;
      if (sessionId !== undefined) payload.sessionId = sessionId;
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        globalThis.clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private requireRefEntry(ref: string): CompactTrackedRef {
    const entry = this.refMap.get(ref);
    if (entry === undefined) {
      throw makeBridgeError('REF_NOT_FOUND', `ref ${ref} was not found in the latest snapshot`, { ref });
    }
    return entry;
  }

  private clearHighlightTimer(): void {
    if (this.highlightClearTimer !== null) {
      globalThis.clearTimeout(this.highlightClearTimer);
      this.highlightClearTimer = null;
    }
  }

  private getActiveTabIframeSessions(includeUnparentedInMultiTab = false): string[] {
    const activeSid = this.activeSessionId;
    const result: string[] = [];
    for (const [sid, info] of this.attachedChildSessions.entries()) {
      if (info.type !== 'iframe') continue;
      if (this.isSessionOwnedByActiveTab(sid, activeSid, includeUnparentedInMultiTab)) {
        result.push(sid);
      }
    }
    return result;
  }

  private isSessionOwnedByActiveTab(
    sessionId: string,
    activeSid: string | null,
    includeUnparentedInMultiTab: boolean,
  ): boolean {
    const visited = new Set<string>([sessionId]);
    let parentSid = this.attachedChildSessions.get(sessionId)?.parentSessionId;
    while (parentSid !== undefined && parentSid !== '') {
      if (activeSid !== null && parentSid === activeSid) return true;
      if (visited.has(parentSid)) return false;
      visited.add(parentSid);
      const parentInfo = this.attachedChildSessions.get(parentSid);
      if (parentInfo === undefined || parentInfo.type === 'page') {
        return false;
      }
      parentSid = parentInfo.parentSessionId;
    }
    return includeUnparentedInMultiTab || activeSid === null || this.targetSessions.size <= 1;
  }

  private async assertActiveElementSafe(context: Record<string, JsonValue>): Promise<void> {
    const iframeSessions = this.getActiveTabIframeSessions(true);
    await assertActiveElementNotPasswordOrOtp(this.opCtx(), {
      sessionIds: [this.activeSessionId ?? undefined, ...iframeSessions],
      checkAxFocusedNode: true,
      blockedMessage: 'password or OTP fields cannot be accessed by agent bridge; user takeover required',
      checkFailedMessage: 'failed to verify active element is not a password or OTP field; blocking keystroke (fail-closed)',
      contextDetails: context,
    });
  }

  private async assertNotPasswordOrOtp(ref: string, entry: CompactTrackedRef): Promise<boolean> {
    if (entry.isPassword) {
      throw makeBridgeError(
        'BLOCKED',
        'password or OTP fields cannot be accessed by agent bridge',
        { reason: 'password_field', ref },
      );
    }
    try {
      const inspected = await assertNodeNotPasswordOrOtp(this.opCtx(), {
        backendNodeId: entry.backendDOMNodeId,
        blockedMessage: 'password or OTP fields cannot be accessed by agent bridge',
        blockedDetails: { reason: 'password_field', ref },
      });
      return inspected.isContentEditable;
    } catch (error) {
      if (REMOTE_ERROR_FACTORY.isBridgeError(error)) {
        entry.isPassword = true;
      }
      throw error;
    }
  }

  private async resolveElementCenter(backendNodeId: number): Promise<{ x: number; y: number }> {
    return resolveElementCenter(this.opCtx(), {
      backendNodeId,
      preferBorderQuad: false,
      roundResult: true,
      errorCode: 'NOT_INTERACTABLE',
      errorMessage: 'target element has zero or missing layout box model',
    });
  }

  private async evalValue<T>(expression: string): Promise<T | undefined> {
    return this.transport.evaluate<T>(expression, {
      sessionId: this.activeSessionId ?? undefined,
      awaitPromise: true,
    });
  }

  private async injectAnnotationOverlay(fullPage = false): Promise<boolean> {
    const marks: Array<{ ref: string; box: CdpRefBox }> = [];
    for (const [ref, tracked] of this.refMap.entries()) {
      if (marks.length >= 60) break;
      try {
        const boxRes = await this.sendSessionCdp<{ model?: { content?: number[]; border?: number[] } }>(
          'DOM.getBoxModel',
          { backendNodeId: tracked.backendDOMNodeId },
        );
        const quad = boxRes.model?.content ?? boxRes.model?.border;
        if (Array.isArray(quad)) {
          const box = quadBoundingBox(quad);
          if (box !== null && box.w >= 1 && box.h >= 1) {
            marks.push({ ref, box });
          }
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] skip unmeasured node ${ref} in SoM overlay: ${String(error)}`);
      }
    }
    if (marks.length === 0) return false;
    try {
      await this.evalValue(buildSomOverlayScript(marks, { fullPage, coordSpace: 'viewport' }));
      return true;
    } catch (error) {
      this.log('debug', `[remote-cdp] SoM overlay injection skipped: ${String(error)}`);
      return false;
    }
  }

  private async removeAnnotationOverlay(): Promise<void> {
    try {
      await this.evalValue(buildSomRemoveScript());
    } catch (error) {
      this.log('debug', `[remote-cdp] SoM overlay cleanup skipped: ${String(error)}`);
    }
  }
}
