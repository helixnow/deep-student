/**
 * Remote Chrome DevTools Protocol (CDP) BrowserSurfaceHost implementation.
 *
 * Connects to any CDP endpoint (`http://127.0.0.1:9222` or `ws://...`) using ONLY
 * Web-standard APIs (`globalThis.WebSocket`, `globalThis.fetch`, `URL`, `TextDecoder`,
 * `setTimeout`/`clearTimeout`) so this module is 100% portable with ZERO Node imports
 * or globals.
 */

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

interface TrackedRef {
  backendDOMNodeId: number;
  role: string;
  name: string;
  isPassword: boolean;
}

interface CdpAXProperty {
  name?: string;
  value?: { value?: unknown };
}

interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  description?: { value?: string };
  properties?: CdpAXProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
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

const WS_OPEN = 1;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_OBSERVE_BUFFER = 200;

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton',
  'listbox', 'treeitem', 'textarea',
]);

const STRUCTURAL_ROLES = new Set([
  'RootWebArea', 'WebArea', 'document', 'main', 'navigation', 'banner', 'contentinfo',
  'complementary', 'form', 'region', 'dialog', 'alertdialog', 'heading', 'list',
  'listitem', 'table', 'row', 'cell', 'columnheader', 'rowheader', 'article', 'section',
  'Iframe', 'IframePresentational',
]);

const PASSWORD_PATTERN = /password|passwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|验证码|密码/i;

const KEY_CODE_MAP: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
};

function makeBridgeError(code: string, message: string, details: JsonValue | null = null): BridgeError {
  return { kind: 'Bridge', code, message, details };
}

function makeTimeoutError(milliseconds: number): BridgeError {
  return { kind: 'Timeout', milliseconds };
}

function modifierBitmask(modifiers?: readonly string[]): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    switch (mod.toLowerCase()) {
      case 'alt': mask |= 1; break;
      case 'control':
      case 'ctrl': mask |= 2; break;
      case 'meta':
      case 'cmd':
      case 'command': mask |= 4; break;
      case 'shift': mask |= 8; break;
      default: break;
    }
  }
  return mask;
}

function parseAttributes(raw: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(raw)) return map;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const key = raw[i];
    const value = raw[i + 1];
    if (typeof key === 'string') {
      map.set(key.toLowerCase(), typeof value === 'string' ? value : '');
    }
  }
  return map;
}

function isSensitiveNodeAttributes(nodeName: string, attrs: Map<string, string>): boolean {
  const type = (attrs.get('type') ?? '').trim().toLowerCase();
  if (type === 'password') return true;
  const autocomplete = (attrs.get('autocomplete') ?? '').trim().toLowerCase();
  if (autocomplete.includes('current-password')
    || autocomplete.includes('new-password')
    || autocomplete.includes('one-time-code')) {
    return true;
  }
  const tag = nodeName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    const probes = [
      attrs.get('name') ?? '',
      attrs.get('id') ?? '',
      attrs.get('aria-label') ?? '',
      attrs.get('placeholder') ?? '',
    ];
    for (const probe of probes) {
      if (probe !== '' && PASSWORD_PATTERN.test(probe)) return true;
    }
  }
  return false;
}

function stripSnapshotRefTokens(line: string): string {
  return line
    .replace(/\s*\[ref=e\d+\]/g, '')
    .replace(/^\s*\[e\d+\]\s*/, match => match.replace(/\[e\d+\]\s*/, ''))
    .trimEnd();
}

function computeLineDiff(previous: string, current: string): string {
  if (previous === current) return '(no changes)';
  const prevLines = previous.split('\n');
  const nextLines = current.split('\n');
  const prevNorm = prevLines.map(stripSnapshotRefTokens);
  const nextNorm = nextLines.map(stripSnapshotRefTokens);
  if (prevNorm.length === nextNorm.length && prevNorm.every((val, idx) => val === nextNorm[idx])) {
    return '(no changes)';
  }
  const prevSet = new Set(prevNorm);
  const nextSet = new Set(nextNorm);
  const out: string[] = [];
  let unchangedStreak = 0;
  const flushUnchanged = (): void => {
    if (unchangedStreak > 0) {
      out.push(`  ... (${unchangedStreak} unchanged lines)`);
      unchangedStreak = 0;
    }
  };
  let i = 0;
  let j = 0;
  while (i < prevLines.length || j < nextLines.length) {
    const p = i < prevLines.length ? prevLines[i]! : null;
    const n = j < nextLines.length ? nextLines[j]! : null;
    const pKey = i < prevNorm.length ? prevNorm[i]! : null;
    const nKey = j < nextNorm.length ? nextNorm[j]! : null;
    if (p !== null && n !== null && pKey === nKey) {
      unchangedStreak += 1;
      i += 1;
      j += 1;
    } else if (p !== null && pKey !== null && !nextSet.has(pKey)) {
      flushUnchanged();
      out.push(`- ${p}`);
      i += 1;
    } else if (n !== null && nKey !== null && !prevSet.has(nKey)) {
      flushUnchanged();
      out.push(`+ ${n}`);
      j += 1;
    } else if (p !== null && n !== null) {
      flushUnchanged();
      out.push(`- ${p}`);
      out.push(`+ ${n}`);
      i += 1;
      j += 1;
    } else if (p !== null) {
      flushUnchanged();
      out.push(`- ${p}`);
      i += 1;
    } else if (n !== null) {
      flushUnchanged();
      out.push(`+ ${n}`);
      j += 1;
    }
  }
  flushUnchanged();
  return out.length === 0 ? '(no changes)' : out.join('\n');
}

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
    if (a === 0) return true; // 0.0.0.0/8 unspecified network
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    if ((a & 0xf0) === 0xe0) return true; // 224.0.0.0/4 multicast
    if (a === 255 && b === 255 && c === 255 && d === 255) return true;
    return false;
  }
  const [s0, s1, s2, s3, s4, s5, s6, s7] = address.segments;
  if ((s0 & 0xffc0) === 0xfe80) return true; // IPv6 link-local fe80::/10
  if ((s0 & 0xff00) === 0xff00) return true; // IPv6 multicast ff00::/8
  if (s0 === 0xfd00 && s1 === 0x0ec2 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0 && s6 === 0 && s7 === 0x0254) {
    return true; // AWS IMDSv2 IPv6 fd00:ec2::254
  }
  // IPv4-mapped IPv6 ::ffff:a.b.c.d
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

function buildCanonicalVideoTimestampUrl(rawUrl: string, timeSec: number): string {
  const sec = Math.max(0, Math.floor(Number.isFinite(timeSec) ? timeSec : 0));
  if (!rawUrl || rawUrl === 'about:blank') return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();

  // Preserve SPA hash routers such as icourse163.org (#/learn/content?...) and Canvas LMS untouched.
  if (host.includes('icourse163.org') || path.includes('/courses/')) {
    return parsed.toString();
  }
  if (host.includes('youtube.com') || host === 'youtu.be') {
    parsed.searchParams.set('t', `${sec}s`);
    return parsed.toString();
  }
  if (host.includes('bilibili.com')) {
    parsed.searchParams.set('t', String(sec));
    return parsed.toString();
  }
  if (/\.(?:mp4|webm|ogg|mov)(?:$)/i.test(path)) {
    parsed.hash = `t=${sec}`;
    return parsed.toString();
  }
  if (host.includes('coursera.org') && (parsed.hash === '' || /^#t=\d+/i.test(parsed.hash))) {
    parsed.hash = `t=${sec}`;
    return parsed.toString();
  }
  return parsed.toString();
}

interface DomSnapshotNodeMetric {
  backendDOMNodeId: number;
  tagName: string;
  isPassword: boolean;
  isContentEditable: boolean;
  hasLayout: boolean;
  visible: boolean;
  cursorPointer: boolean;
  scrollable: boolean;
  text: string;
  box: { x: number; y: number; w: number; h: number };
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
  private readonly refMap = new Map<string, TrackedRef>();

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

  private readonly consoleBuffer: ConsoleEntry[] = [];
  private readonly networkBuffer: NetworkEntry[] = [];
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
        // Always open `about:blank` first so `attachTarget` + `Fetch.enable` (Request & Response stages)
        // are armed before any network request fires for `options.url`.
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
      if (this.isBrowserLevelWs) {
        const guardedTypes = new Set(['service_worker', 'shared_worker', 'worker', 'iframe', 'page']);
        const sessionIds = new Set<string>(this.targetSessions.values());
        if (this.activeSessionId !== null) sessionIds.add(this.activeSessionId);
        for (const [sid, info] of this.attachedChildSessions.entries()) {
          if (guardedTypes.has(info.type)) {
            sessionIds.add(sid);
          }
        }
        for (const sid of sessionIds) {
          await this.syncFetchInterceptionForSession(sid);
        }
      } else if (this.present) {
        const guardedTypes = new Set(['service_worker', 'shared_worker', 'worker', 'iframe', 'page']);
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
    return Array.from(this.localAccessGrants.values()).map(grant => ({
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

    // Capture DOMSnapshot with full visibility/cursor/scroll computed styles.
    const passwordBackendIds = new Set<number>();
    const domMetrics = new Map<number, DomSnapshotNodeMetric>();
    let extraDocuments = 0;
    try {
      const domSnap = await this.sendSessionCdp<{
        documents?: Array<{
          nodes?: {
            backendNodeId?: number[];
            nodeName?: number[];
            attributes?: number[][];
          };
          layout?: {
            nodeIndex?: number[];
            bounds?: number[][];
            styles?: number[][];
            text?: number[];
          };
        }>;
        strings?: string[];
      }>('DOMSnapshot.captureSnapshot', {
        computedStyles: ['display', 'visibility', 'opacity', 'cursor', 'pointer-events', 'overflow-y'],
      });
      const strings = Array.isArray(domSnap.strings) ? domSnap.strings : [];
      const readStr = (idx: number | undefined): string =>
        typeof idx === 'number' && idx >= 0 && idx < strings.length ? (strings[idx] ?? '') : '';
      const documents = Array.isArray(domSnap.documents) ? domSnap.documents : [];
      if (documents.length > 1) extraDocuments = documents.length - 1;
      for (const doc of documents) {
        const backendIds = doc.nodes?.backendNodeId ?? [];
        const nodeNames = doc.nodes?.nodeName ?? [];
        const attrLists = doc.nodes?.attributes ?? [];
        const layout = doc.layout;
        const layoutByNodeIndex = new Map<number, number>();
        if (layout && Array.isArray(layout.nodeIndex)) {
          for (let lIdx = 0; lIdx < layout.nodeIndex.length; lIdx += 1) {
            const nIdx = layout.nodeIndex[lIdx];
            if (typeof nIdx === 'number' && !layoutByNodeIndex.has(nIdx)) {
              layoutByNodeIndex.set(nIdx, lIdx);
            }
          }
        }
        const docHasLayout = layoutByNodeIndex.size > 0;
        for (let idx = 0; idx < backendIds.length; idx += 1) {
          const backendId = backendIds[idx];
          if (typeof backendId !== 'number' || backendId <= 0) continue;
          const pairs = attrLists[idx];
          const attrMap = new Map<string, string>();
          if (Array.isArray(pairs)) {
            for (let p = 0; p + 1 < pairs.length; p += 2) {
              const k = readStr(pairs[p]);
              const v = readStr(pairs[p + 1]);
              if (k !== '') attrMap.set(k.toLowerCase(), v);
            }
          }
          const nameIdx = nodeNames[idx];
          const realNodeName = typeof nameIdx === 'number' ? (readStr(nameIdx) || 'DIV') : 'DIV';
          const isPassword = isSensitiveNodeAttributes(realNodeName, attrMap);
          if (isPassword) {
            passwordBackendIds.add(backendId);
          }
          const ceAttr = attrMap.get('contenteditable');
          const isContentEditable = ceAttr !== undefined && ceAttr.trim().toLowerCase() !== 'false';

          const layoutIdx = layoutByNodeIndex.get(idx);
          let box = { x: 0, y: 0, w: 0, h: 0 };
          let visible = !docHasLayout;
          let cursorPointer = false;
          let scrollable = false;
          let text = '';
          if (layoutIdx !== undefined && layout) {
            const bounds = layout.bounds?.[layoutIdx];
            if (Array.isArray(bounds) && bounds.length >= 4) {
              box = {
                x: Math.round(bounds[0] ?? 0),
                y: Math.round(bounds[1] ?? 0),
                w: Math.round(bounds[2] ?? 0),
                h: Math.round(bounds[3] ?? 0),
              };
            }
            const styleIdx = layout.styles?.[layoutIdx];
            const display = readStr(styleIdx?.[0]).toLowerCase();
            const visibility = readStr(styleIdx?.[1]).toLowerCase();
            const opacityRaw = readStr(styleIdx?.[2]);
            const cursor = readStr(styleIdx?.[3]).toLowerCase();
            const pointerEvents = readStr(styleIdx?.[4]).toLowerCase();
            const overflowY = readStr(styleIdx?.[5]).toLowerCase();
            const opacity = opacityRaw === '' ? 1 : Number(opacityRaw);
            const hasArea = box.w >= 1 && box.h >= 1;
            visible =
              hasArea &&
              display !== 'none' &&
              visibility !== 'hidden' &&
              visibility !== 'collapse' &&
              !(Number.isFinite(opacity) && opacity <= 0.01);
            cursorPointer = visible && cursor === 'pointer' && pointerEvents !== 'none';
            scrollable = visible && (overflowY === 'auto' || overflowY === 'scroll');
            text = readStr(layout.text?.[layoutIdx]).replace(/\s+/g, ' ').trim();
          } else if (docHasLayout) {
            visible = false;
          }

          domMetrics.set(backendId, {
            backendDOMNodeId: backendId,
            tagName: realNodeName.toLowerCase(),
            isPassword,
            isContentEditable,
            hasLayout: docHasLayout,
            visible,
            cursorPointer,
            scrollable,
            text,
            box,
          });
        }
      }
    } catch (error) {
      this.log('debug', `[remote-cdp] DOMSnapshot.captureSnapshot optional step skipped: ${String(error)}`);
    }

    let scopedBackendId: number | null = null;
    if (typeof options.selector === 'string' && options.selector.trim() !== '') {
      try {
        const doc = await this.sendSessionCdp<{ root?: { nodeId?: number } }>('DOM.getDocument', {
          depth: -1,
          pierce: true,
        });
        const rootId = doc.root?.nodeId;
        if (typeof rootId === 'number') {
          const queried = await this.sendSessionCdp<{ nodeId?: number }>('DOM.querySelector', {
            nodeId: rootId,
            selector: options.selector.trim(),
          });
          if (typeof queried.nodeId === 'number' && queried.nodeId > 0) {
            const desc = await this.sendSessionCdp<{ node?: { backendNodeId?: number } }>('DOM.describeNode', {
              nodeId: queried.nodeId,
              pierce: true,
            });
            if (typeof desc.node?.backendNodeId === 'number') {
              scopedBackendId = desc.node.backendNodeId;
            }
          }
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] selector scoping skipped: ${String(error)}`);
      }
    }

    const telemetry = await this.readScrollTelemetry();
    const maxScroll = Math.max(0, telemetry.scrollHeight - telemetry.clientHeight);
    const pagesAbove = telemetry.clientHeight > 0 ? (telemetry.scrollTop / telemetry.clientHeight).toFixed(1) : '0.0';
    const pagesBelow = telemetry.clientHeight > 0
      ? (Math.max(0, maxScroll - telemetry.scrollTop) / telemetry.clientHeight).toFixed(1)
      : '0.0';

    const byId = new Map<string, CdpAXNode>();
    for (const node of nodes) byId.set(node.nodeId, node);

    let rootNodes = nodes.filter(node => !node.parentId || !byId.has(node.parentId));
    if (scopedBackendId !== null) {
      const matched = nodes.find(node => node.backendDOMNodeId === scopedBackendId);
      if (matched !== undefined) rootNodes = [matched];
    }

    this.refMap.clear();
    let refCounter = 0;
    const emittedBackendIds = new Set<number>();
    const lines: string[] = [
      `[page: scroll ${telemetry.scrollPercent}% (${pagesAbove}p above, ${pagesBelow}p below) | viewport ${this.viewportWidth}x${telemetry.clientHeight}]`,
    ];
    const visited = new Set<string>();

    const visit = (node: CdpAXNode, depth: number): void => {
      if (visited.has(node.nodeId)) return;
      visited.add(node.nodeId);
      const rawRole = typeof node.role?.value === 'string' ? node.role.value : '';
      const metric = typeof node.backendDOMNodeId === 'number'
        ? domMetrics.get(node.backendDOMNodeId)
        : undefined;
      const isFocused = Boolean(node.properties?.some(p => p.name === 'focused' && p.value?.value === true));
      const confirmedHidden = metric !== undefined && metric.hasLayout && !metric.visible && !isFocused;

      const isClickableNonAria = !INTERACTIVE_ROLES.has(rawRole) && metric?.cursorPointer === true;
      const isRichEditable = !INTERACTIVE_ROLES.has(rawRole) && metric?.isContentEditable === true && metric.visible;
      const isScrollableContainer = !INTERACTIVE_ROLES.has(rawRole) && metric?.scrollable === true;
      const role = isRichEditable
        ? 'textbox'
        : isClickableNonAria
          ? (metric?.tagName && metric.tagName !== 'div' && metric.tagName !== 'span' ? metric.tagName : 'clickable')
          : (rawRole || (isScrollableContainer ? 'region' : ''));

      const rawName = typeof node.name?.value === 'string' ? node.name.value.replace(/\s+/g, ' ').trim() : '';
      const name = rawName || metric?.text || '';
      const rawValue = typeof node.value?.value === 'string' ? node.value.value : '';
      const isInteractive = INTERACTIVE_ROLES.has(role) || isClickableNonAria || isRichEditable || isScrollableContainer;
      const isStructural = STRUCTURAL_ROLES.has(role);
      const isText = role === 'StaticText' || role === 'InlineTextBox';

      let isPassword = typeof node.backendDOMNodeId === 'number'
        && passwordBackendIds.has(node.backendDOMNodeId);
      if (!isPassword && (role === 'textbox' || role === 'searchbox') && PASSWORD_PATTERN.test(name)) {
        isPassword = true;
      }

      const shouldEmit = !confirmedHidden && (!node.ignored || isClickableNonAria || isRichEditable) && (
        isInteractive
        || (!options.interactiveOnly && (isStructural || (isText && name !== '')))
        || (options.interactiveOnly && isStructural && name !== '')
      );

      let nextDepth = depth;
      if (shouldEmit) {
        const parts: string[] = [role || 'node'];
        if (name !== '') parts.push(JSON.stringify(name));
        if (rawValue !== '') {
          parts.push(`value=${JSON.stringify(isPassword ? '[REDACTED]' : rawValue)}`);
        }
        if (metric?.scrollable) {
          parts.push('scrollable');
        }
        if (node.properties) {
          for (const prop of node.properties) {
            if (prop.name === 'focused' && prop.value?.value === true) parts.push('focused');
            if (prop.name === 'disabled' && prop.value?.value === true) parts.push('disabled');
            if (prop.name === 'checked') {
              if (prop.value?.value === true || prop.value?.value === 'true') parts.push('checked');
              else if (prop.value?.value === 'mixed') parts.push('checked=mixed');
            }
            if (prop.name === 'expanded' && typeof prop.value?.value === 'boolean') {
              parts.push(`expanded=${String(prop.value.value)}`);
            }
          }
        }
        if (isInteractive && typeof node.backendDOMNodeId === 'number') {
          refCounter += 1;
          const ref = `e${refCounter}`;
          emittedBackendIds.add(node.backendDOMNodeId);
          this.refMap.set(ref, {
            backendDOMNodeId: node.backendDOMNodeId,
            role,
            name,
            isPassword,
          });
          parts.push(`[ref=${ref}]`);
        }
        lines.push(`${'  '.repeat(Math.min(depth, 10))}${parts.join(' ')}`);
        nextDepth = depth + 1;
      }

      if (Array.isArray(node.childIds)) {
        for (const childId of node.childIds) {
          const child = byId.get(childId);
          if (child !== undefined) visit(child, nextDepth);
        }
      }
    };

    for (const root of rootNodes) visit(root, 0);

    // Supplement visible clickable, contenteditable, or scrollable elements omitted from AXTree
    if (scopedBackendId === null) {
      for (const metric of domMetrics.values()) {
        if (!metric.visible || emittedBackendIds.has(metric.backendDOMNodeId)) continue;
        if (!metric.cursorPointer && !metric.isContentEditable && !metric.scrollable) continue;
        refCounter += 1;
        const ref = `e${refCounter}`;
        emittedBackendIds.add(metric.backendDOMNodeId);
        const role = metric.isContentEditable
          ? 'textbox'
          : metric.cursorPointer
            ? (metric.tagName !== 'div' && metric.tagName !== 'span' && metric.tagName !== '' ? metric.tagName : 'clickable')
            : 'region';
        const name = metric.text.slice(0, 120);
        this.refMap.set(ref, {
          backendDOMNodeId: metric.backendDOMNodeId,
          role,
          name,
          isPassword: metric.isPassword,
        });
        const parts: string[] = [role];
        if (name !== '') parts.push(JSON.stringify(name));
        if (metric.scrollable) parts.push('scrollable');
        parts.push(`[ref=${ref}]`);
        lines.push(`  ${parts.join(' ')}`);
      }
    }

    if (extraDocuments > 0) {
      lines.push(`[frames/shadow_documents=${extraDocuments}]`);
    }

    const fullText = lines.join('\n');
    let outputText = fullText;
    const usedDiff = options.diff === true && this.lastSnapshotText !== null;
    if (usedDiff) {
      outputText = computeLineDiff(this.lastSnapshotText!, fullText);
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
    await this.assertNotOccludedAt(ref, entry.backendDOMNodeId, x, y);
    await this.dispatchMouseClick(x, y, options);
    return { ok: true, ref, x, y };
  }

  // DOM.getNodeForLocation uses CSS page coordinates. The input protocol and
  // elementFromPoint use viewport coordinates. Inspect the *same* point after
  // scrolling. Missing geometry is not permission to dispatch a click.
  private async nodeAtViewportPoint(x: number, y: number) {
    type Viewport = { pageX?: number; pageY?: number; scale?: number };
    const metrics = await this.sendSessionCdp<{ cssVisualViewport?: Viewport; cssLayoutViewport?: Viewport }>(
      'Page.getLayoutMetrics', {},
    );
    const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
    const dx = viewport?.pageX;
    const dy = viewport?.pageY;
    if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy) ||
        (viewport?.scale !== undefined && viewport.scale !== 1)) {
      throw new Error('unable to map the visible viewport to page coordinates');
    }
    return this.sendSessionCdp<{ backendNodeId?: number; nodeId?: number; frameId?: string }>('DOM.getNodeForLocation', {
      x: Math.round(x + dx), y: Math.round(y + dy),
      includeUserAgentShadowDOM: true, ignorePointerEventsNone: false,
    });
  }

  private async assertNotOccludedAt(ref: string, targetBackendNodeId: number, x: number, y: number): Promise<void> {
    let hitBackendId: number | null = null;
    try {
      const located = await this.nodeAtViewportPoint(x, y);
      if (typeof located.backendNodeId === 'number') {
        hitBackendId = located.backendNodeId;
      }
    } catch {
      return;
    }
    if (hitBackendId === null || hitBackendId === targetBackendNodeId) return;
    try {
      const resolvedTarget = await this.sendSessionCdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
        backendNodeId: targetBackendNodeId,
      });
      const resolvedHit = await this.sendSessionCdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
        backendNodeId: hitBackendId,
      });
      if (typeof resolvedTarget.object?.objectId === 'string' && typeof resolvedHit.object?.objectId === 'string') {
        const rel = await this.sendSessionCdp<{ result?: { value?: { related?: boolean; blockerTag?: string } } }>('Runtime.callFunctionOn', {
          objectId: resolvedTarget.object.objectId,
          arguments: [{ objectId: resolvedHit.object.objectId }],
          returnByValue: true,
          functionDeclaration: `function(hitNode) {
            if (!this || !hitNode) return { related: true };
            if (this === hitNode || this.contains(hitNode) || hitNode.contains(this)) return { related: true };
            if (this.tagName === 'INPUT' || this.tagName === 'SELECT' || this.tagName === 'TEXTAREA') {
              const id = this.getAttribute && this.getAttribute('id');
              if (id && hitNode.closest && hitNode.closest('label[for="' + CSS.escape(id) + '"]')) return { related: true };
            }
            return { related: false, blockerTag: (hitNode.tagName || '').toLowerCase() };
          }`,
        });
        if (rel.result?.value?.related === false) {
          throw makeBridgeError(
            'ELEMENT_OCCLUDED',
            `[ELEMENT_OCCLUDED] target ${ref} at (${Math.round(x)},${Math.round(y)}) is covered by <${rel.result.value.blockerTag || 'overlay'}>; dismiss the dialog/overlay first`,
            { ref, x: Math.round(x), y: Math.round(y), blockerTag: rel.result.value.blockerTag ?? null },
          );
        }
      }
    } catch (err) {
      if (err !== null && typeof err === 'object' && 'kind' in err && (err as { kind?: unknown }).kind === 'Bridge') {
        throw err;
      }
    }
  }

  private containsSensitiveDescribedSubtree(rawNode: unknown, depth = 0): boolean {
    if (!rawNode || typeof rawNode !== 'object' || depth > 8) return false;
    const node = rawNode as {
      nodeName?: string;
      attributes?: unknown;
      children?: unknown[];
      shadowRoots?: unknown[];
    };
    const nodeName = typeof node.nodeName === 'string' ? node.nodeName : '';
    const attrs = parseAttributes(node.attributes);
    if (isSensitiveNodeAttributes(nodeName, attrs)) return true;
    for (const sr of Array.isArray(node.shadowRoots) ? node.shadowRoots : []) {
      if (this.containsSensitiveDescribedSubtree(sr, depth + 1)) return true;
    }
    if (nodeName.toUpperCase() === 'LABEL' || depth > 0) {
      for (const child of Array.isArray(node.children) ? node.children : []) {
        if (this.containsSensitiveDescribedSubtree(child, depth + 1)) return true;
      }
    }
    return false;
  }

  private async assertCoordinateNotPasswordOrOtp(x: number, y: number): Promise<void> {
    const session = this.activeSessionId;
    const epoch = this.snapshotEpoch;
    const rx = Math.round(x);
    const ry = Math.round(y);
    let hitBackendId: number | null = null;
    try {
      const located = await this.nodeAtViewportPoint(rx, ry);
      if (typeof located.backendNodeId !== 'number' || located.backendNodeId <= 0) {
        throw new Error('no node at the visible point');
      }
      hitBackendId = located.backendNodeId;
    } catch (error) {
      this.log('warn', `[remote-cdp] DOM.getNodeForLocation failed (fail-closed): ${String(error)}`);
      throw makeBridgeError(
        'BLOCKED',
        'failed to verify target coordinate is not a password or OTP field (fail-closed)',
        { reason: 'password_check_failed', takeoverRequired: true, x: rx, y: ry },
      );
    }

    if (hitBackendId !== null) {
      let described: { node?: { nodeName?: string; attributes?: unknown; children?: unknown[]; shadowRoots?: unknown[] } };
      try {
        described = await this.sendSessionCdp('DOM.describeNode', {
          backendNodeId: hitBackendId,
          pierce: true,
          depth: 4,
        });
      } catch (error) {
        this.log('warn', `[remote-cdp] DOM.describeNode failed during coordinate guard (fail-closed): ${String(error)}`);
        throw makeBridgeError(
          'BLOCKED',
          'failed to inspect target node for password or OTP field (fail-closed)',
          { reason: 'password_check_failed', takeoverRequired: true, x: rx, y: ry },
        );
      }
      if (this.containsSensitiveDescribedSubtree(described.node)) {
        throw makeBridgeError(
          'BLOCKED',
          'password or OTP fields cannot be accessed by agent bridge',
          { reason: 'password_field', takeoverRequired: true, x: rx, y: ry },
        );
      }
      const nodeName = (described.node?.nodeName ?? '').toUpperCase();
      const attrs = parseAttributes(described.node?.attributes);
      if (nodeName === 'LABEL') {
        const htmlFor = attrs.get('for');
        if (htmlFor) {
          const linkedSensitive = await this.evalValue<boolean>(`(() => {
            const target = document.getElementById(${JSON.stringify(htmlFor)});
            if (!target) return false;
            const type = (target.getAttribute('type') || '').trim().toLowerCase();
            const ac = (target.getAttribute('autocomplete') || '').trim().toLowerCase();
            const re = /password|passwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|验证码|密码/i;
            const probes = [
              target.getAttribute('name') || '',
              target.getAttribute('id') || '',
              target.getAttribute('aria-label') || '',
              target.getAttribute('placeholder') || '',
            ];
            return type === 'password'
              || ac.includes('password')
              || ac.includes('one-time-code')
              || probes.some(p => p !== '' && re.test(p));
          })()`).catch(() => true);
          if (linkedSensitive === true) {
            throw makeBridgeError(
              'BLOCKED',
              'password or OTP label cannot be clicked by agent bridge',
              { reason: 'password_field', takeoverRequired: true, x: rx, y: ry },
            );
          }
        }
      }
    }

    // Supplement with live DOM / open Shadow DOM / ancestor label / split single-char OTP group hit check.
    let pageHit: { sensitive?: boolean; reason?: string } | undefined;
    try {
      pageHit = await this.evalValue<{ sensitive?: boolean; reason?: string }>(`(() => {
        if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
          return { sensitive: false };
        }
        let el = document.elementFromPoint(${rx}, ${ry});
        while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
          const inner = el.shadowRoot.elementFromPoint(${rx}, ${ry});
          if (!inner || inner === el) break;
          el = inner;
        }
        if (!el || el.nodeType !== 1) return { sensitive: false };
        const re = /password|passwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|验证码|密码/i;
        const isSensitiveInput = (node) => {
          if (!node || node.nodeType !== 1) return false;
          const tag = (node.tagName || '').toUpperCase();
          const type = (node.getAttribute && (node.getAttribute('type') || '') || '').trim().toLowerCase();
          const ac = (node.getAttribute && (node.getAttribute('autocomplete') || '') || '').trim().toLowerCase();
          if (type === 'password' || ac.includes('current-password') || ac.includes('new-password') || ac.includes('one-time-code')) {
            return true;
          }
          if (tag === 'INPUT' || tag === 'TEXTAREA') {
            const probes = [
              node.getAttribute('name') || '',
              node.getAttribute('id') || '',
              node.getAttribute('aria-label') || '',
              node.getAttribute('placeholder') || '',
            ];
            if (probes.some(p => p !== '' && re.test(p))) return true;
            if (tag === 'INPUT' && Number(node.getAttribute('maxlength')) === 1) {
              const scope = node.closest('form, [role="group"], fieldset, div') || node.parentElement;
              if (scope && scope.querySelectorAll) {
                const singleCharInputs = scope.querySelectorAll('input[maxlength="1"]');
                if (singleCharInputs.length >= 4) return true;
              }
            }
          }
          return false;
        };
        if (isSensitiveInput(el)) return { sensitive: true };
        const label = el.closest ? el.closest('label') : null;
        if (label) {
          if (label.control && isSensitiveInput(label.control)) return { sensitive: true };
          const htmlFor = label.getAttribute('for');
          if (htmlFor) {
            const linked = document.getElementById(htmlFor);
            if (linked && isSensitiveInput(linked)) return { sensitive: true };
          }
          const nested = label.querySelector ? label.querySelector('input, textarea') : null;
          if (nested && isSensitiveInput(nested)) return { sensitive: true };
        }
        return { sensitive: false };
      })()`);
    } catch (error) {
      this.log('warn', `[remote-cdp] page hit password/OTP check failed (fail-closed): ${String(error)}`);
      throw makeBridgeError(
        'BLOCKED',
        'failed to verify click coordinate is not a password or OTP field (fail-closed)',
        { reason: 'password_check_failed', takeoverRequired: true, x: rx, y: ry },
      );
    }
    if (!this.present || this.activeSessionId !== session || this.snapshotEpoch !== epoch) {
      throw makeBridgeError('BLOCKED', 'page changed while checking the input target', { x: rx, y: ry });
    }
    if (pageHit?.sensitive === true) {
      throw makeBridgeError(
        'BLOCKED',
        'password or OTP fields cannot be accessed by agent bridge',
        { reason: 'password_field', takeoverRequired: true, x: rx, y: ry },
      );
    }
  }

  async clickAt(
    x: number,
    y: number,
    options?: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' },
  ): Promise<JsonValue> {
    this.ensureSessionReady();
    await this.assertCoordinateNotPasswordOrOtp(x, y);
    await this.dispatchMouseClick(x, y, options);
    return { ok: true, x, y };
  }

  async typeText(
    ref: string,
    text: string,
    options?: { clear?: boolean; submit?: boolean },
  ): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(ref);
    const isContentEditable = await this.assertNotPasswordOrOtp(ref, entry);
    await this.scrollIntoViewBestEffort(entry.backendDOMNodeId);
    let clickedEditable = false;
    if (isContentEditable) {
      try {
        const center = await this.resolveElementCenter(entry.backendDOMNodeId);
        await this.dispatchMouseClick(center.x, center.y);
        clickedEditable = true;
      } catch (clickErr) {
        this.log('debug', `[remote-cdp] contenteditable pre-focus click skipped: ${String(clickErr)}`);
      }
    }
    if (!clickedEditable) {
      await this.sendSessionCdp('DOM.focus', { backendNodeId: entry.backendDOMNodeId });
    }

    if (options?.clear === true) {
      await this.clearElementValue(entry.backendDOMNodeId);
    }
    if (isContentEditable && text.includes('\n')) {
      const lines = text.split('\n');
      for (let idx = 0; idx < lines.length; idx += 1) {
        if (lines[idx] !== '') {
          await this.sendSessionCdp('Input.insertText', { text: lines[idx] });
        }
        if (idx < lines.length - 1) {
          await this.dispatchKeySequence('Enter', ['Shift']);
        }
      }
    } else {
      await this.sendSessionCdp('Input.insertText', { text });
    }
    if (options?.submit === true) {
      await this.dispatchKeySequence('Enter');
    }
    return {
      ok: true,
      ref,
      length: text.length,
      cleared: options?.clear === true,
      submitted: options?.submit === true,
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
    await this.sendSessionCdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      modifiers: 0,
    });
    return { ok: true, x, y };
  }

  async pressKey(key: string, modifiers?: string[]): Promise<JsonValue> {
    this.ensureSessionReady();
    await this.assertActiveElementNotPasswordOrOtp({ key });
    await this.dispatchKeySequence(key, modifiers);
    return { ok: true, key, modifiers: modifiers ?? [] };
  }

  async selectOption(ref: string, values: string[]): Promise<JsonValue> {
    this.ensureSessionReady();
    const entry = this.requireRefEntry(ref);
    const resolved = await this.sendSessionCdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
      backendNodeId: entry.backendDOMNodeId,
    });
    const objectId = resolved.object?.objectId;
    if (typeof objectId !== 'string') {
      throw makeBridgeError('NOT_INTERACTABLE', `could not resolve DOM object for ${ref}`, { ref });
    }
    const callResult = await this.sendSessionCdp<{ result?: { value?: JsonValue } }>('Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: values }],
      returnByValue: true,
      functionDeclaration: `function(targetValues) {
        if (!this) {
          return { ok: false, code: 'NOT_INTERACTABLE', error: 'missing target element' };
        }
        if (this.tagName !== 'SELECT') {
          const role = (this.getAttribute && (this.getAttribute('role') || '') || '').trim().toLowerCase();
          const hasPopup = (this.getAttribute && (this.getAttribute('aria-haspopup') || '') || '').trim().toLowerCase();
          const hasAriaExpand = this.hasAttribute && (this.hasAttribute('aria-expanded') || this.hasAttribute('aria-controls'));
          if (role === 'combobox' || role === 'listbox' || hasPopup === 'listbox' || hasPopup === 'menu' || hasPopup === 'true' || hasAriaExpand) {
            return {
              ok: false,
              code: 'ARIA_COMBOBOX_FALLBACK',
              expanded: this.getAttribute && this.getAttribute('aria-expanded') === 'true',
            };
          }
          return { ok: false, code: 'INVALID_TARGET', error: 'not a select element' };
        }
        const wanted = new Set(targetValues.map(String));
        const selected = [];
        for (const opt of Array.from(this.options)) {
          const match = wanted.has(opt.value) || wanted.has((opt.textContent || '').trim());
          if (match) {
            opt.selected = true;
            selected.push(opt.value);
            if (!this.multiple) break;
          } else if (this.multiple) {
            opt.selected = false;
          }
        }
        if (selected.length === 0) {
          return { ok: false, code: 'NOT_FOUND', error: 'no matching option found' };
        }
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, selected, selectedValues: selected };
      }`,
    });
    const value = callResult.result?.value;
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value.code === 'ARIA_COMBOBOX_FALLBACK' ||
        (value.ok === false && (entry.role === 'combobox' || entry.role === 'listbox')))
    ) {
      const alreadyExpanded = value.expanded === true;
      if (!alreadyExpanded) {
        const triggerCenter = await this.resolveElementCenter(entry.backendDOMNodeId);
        await this.dispatchMouseClick(triggerCenter.x, triggerCenter.y);
        await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 120); });
      }
      const optionMatch = await this.evalValue<{
        found: boolean;
        x?: number;
        y?: number;
        label?: string;
        value?: string;
        availableOptions?: string[];
      }>(`(() => {
        const wanted = new Set(${JSON.stringify(values)}.map(v => String(v).trim().toLowerCase()));
        const candidates = [];
        const collect = (root) => {
          if (!root || !root.querySelectorAll) return;
          const nodes = root.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="listbox"] li');
          for (const el of Array.from(nodes)) candidates.push(el);
          for (const host of Array.from(root.querySelectorAll('*'))) {
            if (host.shadowRoot) collect(host.shadowRoot);
          }
        };
        collect(document);
        const visibleLabels = [];
        for (const opt of candidates) {
          if (opt.hasAttribute && opt.hasAttribute('hidden')) continue;
          if (opt.getAttribute && opt.getAttribute('aria-hidden') === 'true') continue;
          const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(opt) : null;
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity || '1') <= 0.01)) continue;
          const label = ((opt.getAttribute && opt.getAttribute('aria-label')) || opt.textContent || '').replace(/\\s+/g, ' ').trim();
          const dataVal = (opt.getAttribute && (opt.getAttribute('data-value') || opt.getAttribute('value'))) || '';
          if (label) visibleLabels.push(label);
          if (wanted.has(label.toLowerCase()) || (dataVal && wanted.has(String(dataVal).trim().toLowerCase()))) {
            if (typeof opt.scrollIntoView === 'function') {
              opt.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
            const rect = opt.getBoundingClientRect();
            if (rect && rect.width > 0 && rect.height > 0) {
              return {
                found: true,
                x: Math.round(rect.left + rect.width / 2),
                y: Math.round(rect.top + rect.height / 2),
                label,
                value: dataVal || label,
              };
            }
          }
        }
        return { found: false, availableOptions: visibleLabels.slice(0, 12) };
      })()`);
      if (optionMatch?.found === true && typeof optionMatch.x === 'number' && typeof optionMatch.y === 'number') {
        await this.dispatchMouseClick(optionMatch.x, optionMatch.y);
        const chosen = [optionMatch.value ?? optionMatch.label ?? values[0] ?? ''];
        return {
          ok: true,
          mode: 'aria-combobox',
          selected: chosen,
          selectedValues: chosen,
          selectedLabels: [optionMatch.label ?? values[0] ?? ''],
        };
      }
      throw makeBridgeError('NOT_FOUND', `no matching ARIA combobox option found for ${ref}`, {
        ref,
        values,
        availableOptions: (optionMatch?.availableOptions ?? []) as unknown as JsonValue,
      });
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && value.ok === false) {
      const code = typeof value.code === 'string' ? value.code : 'NOT_INTERACTABLE';
      const message = typeof value.error === 'string' ? value.error : `selectOption failed for ${ref}`;
      throw makeBridgeError(code, message, { ref, values });
    }
    return value ?? { ok: true, ref, values };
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

  private async readScrollTelemetry(targetRef?: string | null): Promise<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    scrollPercent: number;
    atTop: boolean;
    atBottom: boolean;
  }> {
    let scrollTop = 0;
    let scrollHeight = this.viewportHeight;
    let clientHeight = this.viewportHeight;
    let resolved = false;

    if (typeof targetRef === 'string' && targetRef !== '' && this.refMap.has(targetRef)) {
      try {
        const entry = this.requireRefEntry(targetRef);
        const obj = await this.sendSessionCdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
          backendNodeId: entry.backendDOMNodeId,
        });
        if (typeof obj.object?.objectId === 'string') {
          const res = await this.sendSessionCdp<{
            result?: { value?: { scrollTop?: number; scrollHeight?: number; clientHeight?: number } };
          }>('Runtime.callFunctionOn', {
            objectId: obj.object.objectId,
            returnByValue: true,
            functionDeclaration: `function() {
              return {
                scrollTop: Number(this.scrollTop || 0),
                scrollHeight: Number(this.scrollHeight || 0),
                clientHeight: Number(this.clientHeight || 0),
              };
            }`,
          });
          const val = res.result?.value;
          if (val && typeof val.scrollHeight === 'number' && val.scrollHeight > 0) {
            scrollTop = Math.max(0, val.scrollTop ?? 0);
            clientHeight = Math.max(1, val.clientHeight ?? this.viewportHeight);
            scrollHeight = Math.max(clientHeight, val.scrollHeight);
            resolved = true;
          }
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] element scroll telemetry skipped: ${String(error)}`);
      }
    }

    if (!resolved) {
      try {
        const metrics = await this.sendSessionCdp<{
          cssVisualViewport?: { pageY?: number; clientHeight?: number };
          cssLayoutViewport?: { pageY?: number; clientHeight?: number };
          cssContentSize?: { height?: number };
        }>('Page.getLayoutMetrics');
        const vpHeight = metrics.cssVisualViewport?.clientHeight ?? metrics.cssLayoutViewport?.clientHeight;
        const pageY = metrics.cssVisualViewport?.pageY ?? metrics.cssLayoutViewport?.pageY;
        const contentH = metrics.cssContentSize?.height;
        if (typeof vpHeight === 'number' && vpHeight > 0) {
          clientHeight = Math.max(1, Math.round(vpHeight));
        }
        if (typeof pageY === 'number' && Number.isFinite(pageY) && typeof contentH === 'number' && contentH > 0) {
          scrollTop = Math.max(0, Math.round(pageY));
          scrollHeight = Math.max(clientHeight, Math.round(contentH));
          resolved = true;
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] getLayoutMetrics scroll telemetry skipped: ${String(error)}`);
      }
    }

    if (!resolved) {
      try {
        const winMetrics = await this.evalValue<{
          scrollTop?: number;
          scrollHeight?: number;
          clientHeight?: number;
        }>(`(() => {
          const doc = document.scrollingElement || document.documentElement || document.body;
          const scrollTop = window.scrollY || (doc ? doc.scrollTop : 0) || 0;
          const clientHeight = window.innerHeight || (doc ? doc.clientHeight : 0) || 720;
          const scrollHeight = Math.max(
            clientHeight,
            doc ? doc.scrollHeight : 0,
            document.body ? document.body.scrollHeight : 0,
          );
          return { scrollTop, scrollHeight, clientHeight };
        })()`);
        if (winMetrics && typeof winMetrics.scrollHeight === 'number' && winMetrics.scrollHeight > 0) {
          scrollTop = Math.max(0, Math.round(winMetrics.scrollTop ?? 0));
          clientHeight = Math.max(1, Math.round(winMetrics.clientHeight ?? clientHeight));
          scrollHeight = Math.max(clientHeight, Math.round(winMetrics.scrollHeight));
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] window scroll telemetry fallback skipped: ${String(error)}`);
      }
    }

    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const scrollPercent = maxScroll <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((scrollTop / maxScroll) * 100)));
    const atTop = scrollTop <= 1;
    const atBottom = scrollTop + clientHeight >= scrollHeight - 1;
    return { scrollTop, scrollHeight, clientHeight, scrollPercent, atTop, atBottom };
  }

  async scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<JsonValue> {
    this.ensureSessionReady();
    const direction = (options.direction ?? 'down').toLowerCase();
    const before = await this.readScrollTelemetry(options.ref);

    if (direction === 'top' || direction === 'bottom') {
      if (options.ref !== null && options.ref !== '') {
        const entry = this.requireRefEntry(options.ref);
        const resolved = await this.sendSessionCdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
          backendNodeId: entry.backendDOMNodeId,
        });
        const objectId = resolved.object?.objectId;
        if (typeof objectId !== 'string') {
          throw makeBridgeError('NOT_INTERACTABLE', `could not resolve DOM object for ${options.ref}`, { ref: options.ref });
        }
        await this.sendSessionCdp('Runtime.callFunctionOn', {
          objectId,
          arguments: [{ value: direction }],
          functionDeclaration: `function(dir) {
            this.scrollTop = dir === 'top' ? 0 : this.scrollHeight;
          }`,
        });
      } else {
        await this.evalValue(
          direction === 'top'
            ? 'window.scrollTo(0, 0)'
            : 'window.scrollTo(0, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))',
        );
      }
      const after = await this.readScrollTelemetry(options.ref);
      return {
        ok: true,
        direction,
        amount: null,
        ref: options.ref,
        movedPx: Math.round(after.scrollTop - before.scrollTop),
        scrollPercent: after.scrollPercent,
        atTop: after.atTop,
        atBottom: after.atBottom,
      };
    }

    let x = Math.round(this.viewportWidth / 2);
    let y = Math.round(this.viewportHeight / 2);
    if (options.ref !== null && options.ref !== '') {
      const entry = this.requireRefEntry(options.ref);
      const center = await this.resolveElementCenter(entry.backendDOMNodeId);
      x = center.x;
      y = center.y;
    }
    const magnitude = typeof options.amount === 'number' && Number.isFinite(options.amount) && options.amount > 0
      ? options.amount
      : 480;
    let deltaX = 0;
    let deltaY = 0;
    switch (direction) {
      case 'up': deltaY = -magnitude; break;
      case 'left': deltaX = -magnitude; break;
      case 'right': deltaX = magnitude; break;
      case 'down':
      default: deltaY = magnitude; break;
    }
    await this.sendSessionCdp('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
    const after = await this.readScrollTelemetry(options.ref);
    return {
      ok: true,
      direction,
      amount: magnitude,
      ref: options.ref,
      movedPx: Math.round(after.scrollTop - before.scrollTop),
      scrollPercent: after.scrollPercent,
      atTop: after.atTop,
      atBottom: after.atBottom,
    };
  }

  // ---------------------------------------------------------------- HTML5 course video primitives

  private async evaluateVideoProbe(
    options: BrowserVideoControlOptions,
    sessionId?: string,
  ): Promise<{
    hasVideo: boolean;
    score?: number;
    currentTime?: number;
    duration?: number | null;
    paused?: boolean;
    playbackRate?: number;
    muted?: boolean;
    videoWidth?: number;
    videoHeight?: number;
    rect?: { x: number; y: number; width: number; height: number };
    contentRect?: { x: number; y: number; width: number; height: number };
    activeCaptionText?: string | null;
    pageUrl?: string;
    pageTitle?: string;
  } | null> {
    const action = options.action ?? 'inspect';
    const timeSec = typeof options.timeSec === 'number' && Number.isFinite(options.timeSec)
      ? Math.max(0, options.timeSec)
      : null;
    const playbackRate = typeof options.playbackRate === 'number' && Number.isFinite(options.playbackRate)
      ? Math.max(0.25, Math.min(4, options.playbackRate))
      : null;

    const expr = `(async () => {
      const action = ${JSON.stringify(action)};
      const targetTime = ${JSON.stringify(timeSec)};
      const targetRate = ${JSON.stringify(playbackRate)};
      const videos = [];
      const walk = (root) => {
        if (!root || !root.querySelectorAll) return;
        for (const v of Array.from(root.querySelectorAll('video'))) videos.push(v);
        for (const el of Array.from(root.querySelectorAll('*'))) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      if (videos.length === 0) {
        return { hasVideo: false, pageUrl: location.href, pageTitle: document.title || '' };
      }

      let best = null;
      let bestScore = -1;
      let bestRect = null;
      for (const v of videos) {
        const r = typeof v.getBoundingClientRect === 'function'
          ? v.getBoundingClientRect()
          : { left: 0, top: 0, width: v.videoWidth || 640, height: v.videoHeight || 360 };
        const w = Number(r.width || 0);
        const h = Number(r.height || 0);
        const isTiny = w < 160 || h < 90;
        if (isTiny && videos.length > 1) continue;
        if (v.readyState === 0 && !v.currentSrc && !v.src && videos.length > 1) continue;
        const score = (!v.paused ? 1000000 : 0) + (v.currentTime > 0 ? 100000 : 0) + Math.min(w * h, 400000);
        if (score > bestScore) {
          bestScore = score;
          best = v;
          bestRect = { x: Math.round(r.left || 0), y: Math.round(r.top || 0), width: Math.round(w), height: Math.round(h) };
        }
      }
      if (!best || !bestRect) {
        return { hasVideo: false, pageUrl: location.href, pageTitle: document.title || '' };
      }

      if (action === 'seek' && typeof targetTime === 'number') {
        best.currentTime = targetTime;
      } else if (action === 'set_rate' && typeof targetRate === 'number') {
        best.playbackRate = targetRate;
      } else if (action === 'toggle_play') {
        if (best.paused) {
          try { await best.play(); } catch (_playErr) { best.paused; }
        } else {
          best.pause();
        }
      } else if (action === 'play') {
        if (best.paused) {
          try { await best.play(); } catch (_playErr) { best.paused; }
        }
      } else if (action === 'pause') {
        best.pause();
      }

      let contentRect = { ...bestRect };
      const vw = Number(best.videoWidth || 0);
      const vh = Number(best.videoHeight || 0);
      if (vw > 0 && vh > 0 && bestRect.width > 0 && bestRect.height > 0) {
        const elemRatio = bestRect.width / bestRect.height;
        const videoRatio = vw / vh;
        if (Math.abs(elemRatio - videoRatio) > 0.02) {
          if (videoRatio > elemRatio) {
            const ch = Math.max(1, Math.round(bestRect.width / videoRatio));
            contentRect = {
              x: bestRect.x,
              y: Math.round(bestRect.y + (bestRect.height - ch) / 2),
              width: bestRect.width,
              height: ch,
            };
          } else {
            const cw = Math.max(1, Math.round(bestRect.height * videoRatio));
            contentRect = {
              x: Math.round(bestRect.x + (bestRect.width - cw) / 2),
              y: bestRect.y,
              width: cw,
              height: bestRect.height,
            };
          }
        }
      }

      let caption = '';
      if (best.textTracks && best.textTracks.length > 0) {
        for (let i = 0; i < best.textTracks.length; i += 1) {
          const track = best.textTracks[i];
          if (track && (track.mode === 'showing' || track.mode === 'hidden') && track.activeCues && track.activeCues.length > 0) {
            const texts = [];
            for (let c = 0; c < track.activeCues.length; c += 1) {
              const cue = track.activeCues[c];
              if (cue && cue.text) texts.push(String(cue.text).trim());
            }
            if (texts.length > 0) {
              caption = texts.join(' ');
              break;
            }
          }
        }
      }
      if (!caption) {
        const capSelectors = [
          '.bpx-player-subtitle-panel-text',
          '.ytp-caption-segment',
          '.rc-Phrase.active',
          '.vjs-text-track-display',
          '[class*="subtitle-panel"] span',
        ];
        for (const sel of capSelectors) {
          const els = Array.from(document.querySelectorAll(sel));
          const text = els.map(e => (e.textContent || '').trim()).filter(Boolean).join(' ');
          if (text) {
            caption = text;
            break;
          }
        }
      }

      const rawDur = Number(best.duration);
      const duration = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 100) / 100 : null;
      const currentTime = Math.round(Number(best.currentTime || 0) * 100) / 100;
      return {
        hasVideo: true,
        score: bestScore,
        currentTime,
        duration,
        paused: Boolean(best.paused),
        playbackRate: Number(best.playbackRate || 1),
        muted: Boolean(best.muted),
        videoWidth: vw,
        videoHeight: vh,
        rect: bestRect,
        contentRect,
        activeCaptionText: caption ? caption.slice(0, 500) : null,
        pageUrl: location.href,
        pageTitle: document.title || '',
      };
    })()`;

    const res = await this.sendCdp<{ result?: { value?: unknown } }>(
      'Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true },
      sessionId ?? this.activeSessionId ?? undefined,
    );
    const val = res.result?.value;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      return val as {
        hasVideo: boolean;
        score?: number;
        currentTime?: number;
        duration?: number | null;
        paused?: boolean;
        playbackRate?: number;
        muted?: boolean;
        videoWidth?: number;
        videoHeight?: number;
        rect?: { x: number; y: number; width: number; height: number };
        contentRect?: { x: number; y: number; width: number; height: number };
        activeCaptionText?: string | null;
        pageUrl?: string;
        pageTitle?: string;
      };
    }
    return null;
  }

  async videoControl(options: BrowserVideoControlOptions = {}): Promise<JsonValue> {
    this.ensureSessionReady();
    const action = options.action ?? 'inspect';
    let bestProbe = await this.evaluateVideoProbe(options, this.activeSessionId ?? undefined);
    const topPageUrl = bestProbe?.pageUrl ?? this.currentUrl;
    const topPageTitle = bestProbe?.pageTitle ?? this.currentTitle;

    if (!bestProbe?.hasVideo) {
      for (const [childSessionId, info] of this.attachedChildSessions.entries()) {
        if (info.type !== 'iframe') continue;
        try {
          const childProbe = await this.evaluateVideoProbe(options, childSessionId);
          if (childProbe?.hasVideo && (childProbe.score ?? 0) > (bestProbe?.score ?? -1)) {
            bestProbe = childProbe;
          }
        } catch (error) {
          this.log('debug', `[remote-cdp] videoControl iframe probe skipped (${childSessionId}): ${String(error)}`);
        }
      }
    }

    if (!bestProbe?.hasVideo) {
      return {
        ok: false,
        found: false,
        hasVideo: false,
        action,
        currentTime: 0,
        duration: null,
        paused: true,
        playbackRate: 1,
        muted: false,
        videoWidth: 0,
        videoHeight: 0,
        rect: null,
        contentRect: null,
        activeCaptionText: '',
        pageUrl: topPageUrl,
        pageTitle: topPageTitle,
        canonicalTimestampUrl: topPageUrl,
        reason: 'no_video_element',
      };
    }

    const currentTime = bestProbe.currentTime ?? 0;
    return {
      ok: true,
      found: true,
      hasVideo: true,
      action,
      currentTime,
      duration: bestProbe.duration ?? null,
      paused: bestProbe.paused ?? true,
      playbackRate: bestProbe.playbackRate ?? 1,
      muted: bestProbe.muted ?? false,
      videoWidth: bestProbe.videoWidth ?? bestProbe.rect?.width ?? 0,
      videoHeight: bestProbe.videoHeight ?? bestProbe.rect?.height ?? 0,
      rect: (bestProbe.rect ?? null) as unknown as JsonValue,
      contentRect: (bestProbe.contentRect ?? bestProbe.rect ?? null) as unknown as JsonValue,
      activeCaptionText: bestProbe.activeCaptionText ?? null,
      pageUrl: topPageUrl,
      pageTitle: topPageTitle,
      canonicalTimestampUrl: buildCanonicalVideoTimestampUrl(topPageUrl, currentTime),
    };
  }

  async captureVideoMoment(options: BrowserCaptureVideoMomentOptions = {}): Promise<JsonValue> {
    this.ensureSessionReady();
    const hideOverlayChrome = options.hideOverlayChrome !== false;
    const inspected = await this.videoControl({ action: 'inspect' }) as Record<string, unknown>;
    if (inspected.hasVideo !== true) {
      return {
        ok: false,
        hasVideo: false,
        imageDataUrl: '',
        currentTime: 0,
        duration: null,
        pageUrl: (inspected.pageUrl ?? this.currentUrl) as JsonValue,
        pageTitle: (inspected.pageTitle ?? this.currentTitle) as JsonValue,
        canonicalTimestampUrl: (inspected.canonicalTimestampUrl ?? this.currentUrl) as JsonValue,
        activeCaptionText: null,
        reason: 'no_video_element',
        error: 'No active HTML5 video element found on the current page.',
      };
    }

    const rawRect = (inspected.contentRect ?? inspected.rect) as
      | { x: number; y: number; width: number; height: number }
      | null;
    const clipRegion: [number, number, number, number] | undefined =
      rawRect && rawRect.width >= 1 && rawRect.height >= 1
        ? [
            Math.max(0, rawRect.x),
            Math.max(0, rawRect.y),
            Math.max(0, rawRect.x) + rawRect.width,
            Math.max(0, rawRect.y) + rawRect.height,
          ]
        : undefined;

    const targetSessions: Array<string | undefined> = [
      this.activeSessionId ?? undefined,
      ...Array.from(this.attachedChildSessions.entries())
        .filter(([, info]) => info.type === 'iframe')
        .map(([sid]) => sid),
    ];

    const injectHideChromeExpr = `(() => {
      if (document.getElementById('__dstu_video_clean_shot_style')) return true;
      const st = document.createElement('style');
      st.id = '__dstu_video_clean_shot_style';
      st.textContent = '.bpx-player-row-dm-wrap,.bpx-player-dm-wrap,.bpx-player-control-wrap,.bpx-player-top-wrap,.ytp-chrome-bottom,.ytp-chrome-top,.ytp-gradient-bottom,.vjs-control-bar,.u-edu-h5player-controlwrap{opacity:0 !important;visibility:hidden !important;transition:none !important;}';
      (document.head || document.documentElement).appendChild(st);
      return true;
    })()`;

    const removeHideChromeExpr = `(() => {
      const st = document.getElementById('__dstu_video_clean_shot_style');
      if (st) st.remove();
      return true;
    })()`;

    try {
      if (hideOverlayChrome) {
        for (const sid of targetSessions) {
          try {
            await this.sendCdp('Runtime.evaluate', { expression: injectHideChromeExpr, returnByValue: true }, sid);
          } catch (error) {
            this.log('debug', `[remote-cdp] hide video overlay style skipped: ${String(error)}`);
          }
        }
        await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 60); });
      }

      const shot = await this.screenshot({
        ...(clipRegion !== undefined ? { region: clipRegion } : {}),
        quality: options.quality ?? 88,
        ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
      });
      if (!shot.available) {
        return {
          ok: false,
          hasVideo: true,
          imageDataUrl: '',
          currentTime: (inspected.currentTime ?? 0) as JsonValue,
          duration: (inspected.duration ?? null) as JsonValue,
          pageUrl: (inspected.pageUrl ?? this.currentUrl) as JsonValue,
          pageTitle: (inspected.pageTitle ?? this.currentTitle) as JsonValue,
          canonicalTimestampUrl: (inspected.canonicalTimestampUrl ?? this.currentUrl) as JsonValue,
          activeCaptionText: (inspected.activeCaptionText ?? null) as JsonValue,
          reason: shot.reasonCode,
          error: shot.reason,
        };
      }

      return {
        ok: true,
        hasVideo: true,
        imageDataUrl: `data:${shot.mimeType};base64,${shot.dataBase64}`,
        dataBase64: shot.dataBase64,
        mimeType: shot.mimeType,
        width: shot.width,
        height: shot.height,
        currentTime: (inspected.currentTime ?? 0) as JsonValue,
        duration: (inspected.duration ?? null) as JsonValue,
        paused: (inspected.paused ?? true) as JsonValue,
        playbackRate: (inspected.playbackRate ?? 1) as JsonValue,
        pageUrl: (inspected.pageUrl ?? this.currentUrl) as JsonValue,
        pageTitle: (inspected.pageTitle ?? this.currentTitle) as JsonValue,
        canonicalTimestampUrl: (inspected.canonicalTimestampUrl ?? this.currentUrl) as JsonValue,
        activeCaptionText: (inspected.activeCaptionText ?? null) as JsonValue,
      };
    } finally {
      if (hideOverlayChrome) {
        for (const sid of targetSessions) {
          try {
            await this.sendCdp('Runtime.evaluate', { expression: removeHideChromeExpr, returnByValue: true }, sid);
          } catch (error) {
            this.log('debug', `[remote-cdp] restore video overlay style skipped: ${String(error)}`);
          }
        }
      }
    }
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
        overlayApplied = await this.injectAnnotationOverlay();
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

      const hasValidRegion = Array.isArray(options.region)
        && options.region.length === 4
        && options.region.every(v => typeof v === 'number' && Number.isFinite(v));
      const requestedMaxWidth = typeof options.maxWidth === 'number'
        && Number.isFinite(options.maxWidth)
        && options.maxWidth > 0
        ? options.maxWidth
        : null;

      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      let baseWidth = width;
      let baseHeight = height;
      if (hasValidRegion) {
        const [rx0, ry0, rx1, ry1] = options.region!;
        const x = Math.max(0, Math.min(rx0, rx1));
        const y = Math.max(0, Math.min(ry0, ry1));
        const clipWidth = Math.max(1, Math.abs(rx1 - rx0));
        const clipHeight = Math.max(1, Math.abs(ry1 - ry0));
        const scale = requestedMaxWidth !== null && requestedMaxWidth < clipWidth
          ? requestedMaxWidth / clipWidth
          : 1;
        clip = { x, y, width: clipWidth, height: clipHeight, scale };
        baseWidth = clipWidth;
        baseHeight = clipHeight;
      } else if (requestedMaxWidth !== null && width > 0 && requestedMaxWidth < width) {
        const scale = requestedMaxWidth / width;
        clip = { x: 0, y: 0, width, height, scale };
      }

      const captureParams: Record<string, unknown> = {
        format,
        ...(quality === undefined ? {} : { quality }),
        ...(options.fullPage === true && !hasValidRegion ? { captureBeyondViewport: true } : {}),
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
    const timeoutMs = Math.max(100, Math.min(30_000, options.timeoutMs ?? 10_000));
    const started = Date.now();
    const deadline = started + timeoutMs;
    let quietSince: number | null = null;

    for (;;) {
      let matched = true;
      if (options.loadState !== undefined) {
        const ready = await this.evalValue<string>('document.readyState');
        if (options.loadState === 'networkidle' || options.loadState === 'stable') {
          const isQuietNow = ready === 'complete' && this.inflightRequests.size === 0;
          if (isQuietNow) {
            const nowMs = Date.now();
            if (quietSince === null) quietSince = nowMs;
            const quietMs = nowMs - Math.max(quietSince, this.lastNetworkActivityAt);
            matched = matched && quietMs >= 400;
          } else {
            quietSince = null;
            matched = false;
          }
        } else if (options.loadState === 'load') {
          matched = matched && ready === 'complete';
        } else {
          matched = matched && (ready === 'interactive' || ready === 'complete');
        }
      }
      if (matched && typeof options.selector === 'string' && options.selector !== '') {
        const found = await this.evalValue<boolean>(
          `Boolean(document.querySelector(${JSON.stringify(options.selector)}))`,
        );
        matched = matched && found === true;
      }
      if (matched && typeof options.text === 'string' && options.text !== '') {
        const found = await this.evalValue<boolean>(
          `Boolean(document.body && (document.body.innerText || '').includes(${JSON.stringify(options.text)}))`,
        );
        matched = matched && found === true;
      }
      if (matched) {
        return { ok: true, matched: true, elapsedMs: Date.now() - started };
      }
      if (Date.now() >= deadline) {
        throw makeTimeoutError(timeoutMs);
      }
      await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 100); });
    }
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
    const extracted = await this.evalValue<{
      url?: string;
      title?: string;
      markdown?: string;
      metadata?: Record<string, JsonValue>;
      isPdf?: boolean;
      pdfUrl?: string | null;
    }>(`(() => {
      const mode = ${JSON.stringify(mode)};
      const root = document.querySelector('main, article, [role="main"]') || document.body;
      const baseUrl = location.href;
      const pageTitle = document.title || '';
      if (!root) return { url: baseUrl, title: pageTitle, markdown: '' };

      const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return true;
        if (el.hasAttribute && el.hasAttribute('hidden')) return false;
        if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
        let display = '';
        if (typeof window.getComputedStyle === 'function') {
          const cs = window.getComputedStyle(el);
          if (cs) {
            display = cs.display || '';
            if (display === 'none') return false;
            if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
            const opacity = Number.parseFloat(cs.opacity || '1');
            if (Number.isFinite(opacity) && opacity <= 0) return false;
            const fontSize = Number.parseFloat(cs.fontSize || '16');
            if (Number.isFinite(fontSize) && fontSize <= 0) return false;
          }
        }
        if (display !== 'contents' && typeof el.getBoundingClientRect === 'function') {
          const rect = el.getBoundingClientRect();
          if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
        }
        return true;
      };

      const visibleText = (node) => {
        const parts = [];
        const collect = (n) => {
          if (!n) return;
          if (n.nodeType === 3) {
            const t = (n.textContent || '').replace(/\\s+/g, ' ').trim();
            if (t) parts.push(t);
            return;
          }
          if (n.nodeType !== 1) return;
          if (skip.has(n.tagName) || !isVisible(n)) return;
          for (const c of n.childNodes) collect(c);
        };
        collect(node);
        return parts.join(' ').replace(/\\s+/g, ' ').trim();
      };

      if (mode === 'metadata') {
        const cap = (v) => String(v || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
        const metaVal = (selectors) => {
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            const content = el && el.getAttribute ? el.getAttribute('content') : '';
            if (content && content.trim()) return cap(content);
          }
          return '';
        };
        const authorEls = Array.from(document.querySelectorAll('meta[name="citation_author"], meta[name="DC.creator"], meta[name="author"]'));
        const authors = authorEls
          .map(el => cap(el.getAttribute('content')))
          .filter(Boolean)
          .slice(0, 12);
        const metadata = {
          title: metaVal(['meta[name="citation_title"]', 'meta[name="DC.title"]', 'meta[property="og:title"]']) || cap(pageTitle),
          authors,
          doi: metaVal(['meta[name="citation_doi"]', 'meta[name="DC.identifier"][scheme="doi"]', 'meta[name="prism.doi"]']),
          year: metaVal(['meta[name="citation_publication_date"]', 'meta[name="citation_date"]', 'meta[name="DC.date"]']),
          venue: metaVal(['meta[name="citation_journal_title"]', 'meta[name="citation_conference_title"]', 'meta[name="citation_publisher"]']),
        };
        const mdLines = [
          metadata.title ? ('Title: ' + metadata.title) : '',
          metadata.authors.length ? ('Authors: ' + metadata.authors.join(', ')) : '',
          metadata.doi ? ('DOI: ' + metadata.doi) : '',
          metadata.year ? ('Year: ' + metadata.year) : '',
          metadata.venue ? ('Venue: ' + metadata.venue) : '',
        ].filter(Boolean);
        return { url: baseUrl, title: pageTitle, markdown: mdLines.join('\\n'), metadata };
      }

      if (mode === 'pdf_bytes') {
        const embed = document.querySelector('embed[type="application/pdf"], iframe[src*=".pdf"], object[type="application/pdf"]');
        const embedSrc = embed && (embed.getAttribute('src') || embed.getAttribute('data')) || null;
        const isPdf = (document.contentType || '').toLowerCase() === 'application/pdf'
          || /\\.pdf(?:$|[?#])/i.test(baseUrl)
          || Boolean(embedSrc);
        const pdfUrl = embedSrc ? new URL(embedSrc, baseUrl).href : (isPdf ? baseUrl : null);
        return {
          url: baseUrl,
          title: pageTitle,
          isPdf,
          pdfUrl,
          markdown: pdfUrl ? ('[PDF](' + pdfUrl + ')') : '',
        };
      }

      if (mode === 'table') {
        const tables = Array.from(root.querySelectorAll('table')).filter(isVisible);
        const out = [];
        for (const table of tables) {
          const rows = Array.from(table.querySelectorAll('tr')).filter(isVisible);
          if (rows.length === 0) continue;
          const matrix = rows.map(row =>
            Array.from(row.querySelectorAll('th, td'))
              .filter(isVisible)
              .map(cell => visibleText(cell).replace(/\\|/g, '\\\\|')),
          ).filter(r => r.length > 0);
          if (matrix.length === 0) continue;
          const colCount = Math.max(...matrix.map(r => r.length));
          const norm = (r) => Array.from({ length: colCount }, (_, i) => r[i] || '');
          const header = norm(matrix[0]);
          out.push('| ' + header.join(' | ') + ' |');
          out.push('| ' + header.map(() => '---').join(' | ') + ' |');
          for (let i = 1; i < matrix.length; i += 1) {
            out.push('| ' + norm(matrix[i]).join(' | ') + ' |');
          }
          out.push('');
        }
        return { url: baseUrl, title: pageTitle, markdown: out.join('\\n').trim() };
      }

      if (mode === 'list') {
        const items = Array.from(root.querySelectorAll('li')).filter(isVisible);
        const out = items.map(li => visibleText(li)).filter(Boolean).map(t => '- ' + t);
        return { url: baseUrl, title: pageTitle, markdown: out.join('\\n') };
      }

      if (mode === 'formula') {
        const formulas = [];
        const seen = new Set();
        const pushFormula = (tex) => {
          const cleaned = String(tex || '').trim();
          if (cleaned && !seen.has(cleaned)) {
            seen.add(cleaned);
            formulas.push('$$' + cleaned + '$$');
          }
        };
        for (const ann of Array.from(root.querySelectorAll('annotation[encoding="application/x-tex"], annotation[encoding="application/x-latex"]'))) {
          const container = ann.closest('.katex, .MathJax, math');
          if (!container || isVisible(container)) pushFormula(ann.textContent);
        }
        for (const scriptEl of Array.from(root.querySelectorAll('script[type^="math/tex"]'))) {
          pushFormula(scriptEl.textContent);
        }
        return { url: baseUrl, title: pageTitle, markdown: formulas.join('\\n\\n') };
      }

      const lines = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const text = (node.textContent || '').replace(/\\s+/g, ' ').trim();
          if (text) lines.push(text);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.tagName;
        if (skip.has(tag) || !isVisible(node)) return;
        if (/^H[1-6]$/.test(tag)) {
          const text = visibleText(node);
          if (text) lines.push('#'.repeat(Number(tag[1])) + ' ' + text);
          return;
        }
        if (tag === 'LI') {
          const text = visibleText(node);
          if (text) lines.push('- ' + text);
          return;
        }
        if (tag === 'PRE') {
          const text = visibleText(node);
          if (text) lines.push('\`\`\`\\n' + text + '\\n\`\`\`');
          return;
        }
        if (tag === 'A' && node.getAttribute('href')) {
          const text = visibleText(node);
          if (text) lines.push('[' + text + '](' + node.href + ')');
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(root);
      return { url: baseUrl, title: pageTitle, markdown: lines.join('\\n\\n') };
    })()`);

    const fullMarkdown = typeof extracted?.markdown === 'string' ? extracted.markdown : '';
    const startIndex = Math.max(0, options?.startIndex ?? 0);
    const maxChars = Math.max(500, Math.min(24_000, options?.maxChars ?? 8_000));
    const chars = [...fullMarkdown];
    const totalChars = chars.length;
    const slice = startIndex >= totalChars ? '' : chars.slice(startIndex, startIndex + maxChars).join('');
    const truncated = startIndex + slice.length < totalChars;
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
    const params: Record<string, unknown> = {
      accept: options.accept === true,
      ...(typeof options.promptText === 'string' ? { promptText: options.promptText } : {}),
    };
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.sendSessionCdp('Page.handleJavaScriptDialog', params);
        const handledDialog = this.pendingDialog;
        this.pendingDialog = null;
        return {
          ok: true,
          handled: true,
          accept: options.accept === true,
          ...(handledDialog ? { dialog: handledDialog as unknown as JsonValue } : {}),
        };
      } catch (error) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        if (attempt === 0 && /No dialog is showing/i.test(msg)) {
          await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 80); });
          continue;
        }
        break;
      }
    }
    throw makeBridgeError(
      'DIALOG_ERROR',
      `Page.handleJavaScriptDialog failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      { accept: options.accept === true },
    );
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
    await this.sendSessionCdp('Overlay.highlightNode', {
      backendNodeId,
      highlightConfig: {
        showInfo: false,
        showStyles: false,
        contentColor: { r: 59, g: 130, b: 246, a: 0.14 },
        borderColor: { r: 59, g: 130, b: 246, a: 0.9 },
      },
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

  /** 别名转发至 `highlightNode`，兼容直接按 ref 高亮的调用方。 */
  async highlightRef(ref: string, durationMs?: number): Promise<JsonValue> {
    return this.highlightNode({ ref, durationMs });
  }

  /**
   * 基于 `document.readyState === 'complete'` 与 `this.inflightRequests.size === 0` 的真实页面稳定等待器。
   */
  async waitForStability(options: { timeoutMs?: number; quietMs?: number } = {}): Promise<JsonValue> {
    this.ensureSessionReady();
    const timeoutMs = Math.max(100, Math.min(30_000, options.timeoutMs ?? 5_000));
    const quietTargetMs = Math.max(50, Math.min(5_000, options.quietMs ?? 400));
    const started = Date.now();
    const deadline = started + timeoutMs;
    let quietSince: number | null = null;

    for (;;) {
      const ready = await this.evalValue<string>('document.readyState');
      const inflight = this.inflightRequests.size;
      const isQuietNow = ready === 'complete' && inflight === 0;
      if (isQuietNow) {
        const nowMs = Date.now();
        if (quietSince === null) quietSince = nowMs;
        const quietElapsed = nowMs - Math.max(quietSince, this.lastNetworkActivityAt);
        if (quietElapsed >= quietTargetMs) {
          return {
            ok: true,
            stable: true,
            elapsedMs: nowMs - started,
            inflightRequests: inflight,
            readyState: ready ?? null,
          };
        }
      } else {
        quietSince = null;
      }
      if (Date.now() >= deadline) {
        return {
          ok: true,
          stable: false,
          timedOut: true,
          elapsedMs: Date.now() - started,
          inflightRequests: this.inflightRequests.size,
          readyState: ready ?? null,
        };
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 60));
    }
  }

  async verifyRefSemantics(options: {
    ref: string;
    expectedRole: string;
    expectedName: string;
  }): Promise<JsonValue> {
    this.ensureSessionReady();
    const { ref, expectedRole, expectedName } = options;
    const entry = this.requireRefEntry(ref);
    let actualRole = '';
    let actualName = '';
    let resolved = false;

    try {
      const partial = await this.sendSessionCdp<{ nodes?: CdpAXNode[] }>('Accessibility.getPartialAXTree', {
        backendNodeId: entry.backendDOMNodeId,
        fetchRelatives: false,
      });
      const nodes = Array.isArray(partial?.nodes) ? partial.nodes : [];
      const matched =
        nodes.find((n) => n.backendDOMNodeId === entry.backendDOMNodeId) ??
        nodes.find((n) => n.ignored !== true) ??
        nodes[0];
      if (matched) {
        actualRole = typeof matched.role?.value === 'string' ? matched.role.value : '';
        actualName = typeof matched.name?.value === 'string' ? matched.name.value : '';
        resolved = true;
      }
    } catch (error) {
      this.log('debug', `[remote-cdp] getPartialAXTree fallback during verifyRefSemantics: ${String(error)}`);
    }

    if (!resolved) {
      try {
        const described = await this.sendSessionCdp<{ node?: { nodeName?: string; attributes?: unknown } }>(
          'DOM.describeNode',
          { backendNodeId: entry.backendDOMNodeId, pierce: true },
        );
        if (described?.node) {
          const attrs = parseAttributes(described.node.attributes);
          actualRole = (attrs.get('role') ?? described.node.nodeName ?? '').toLowerCase();
          actualName = (attrs.get('aria-label') ?? attrs.get('title') ?? attrs.get('placeholder') ?? '').trim();
          resolved = true;
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] describeNode failed during verifyRefSemantics: ${String(error)}`);
      }
    }

    const normRole = (value: string): string => value.trim().toLowerCase();
    const normName = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();
    const roleMatches = normRole(expectedRole) === '' || normRole(actualRole) === normRole(expectedRole);
    const nameMatches = normName(actualName) === normName(expectedName);

    if (!resolved || !roleMatches || !nameMatches) {
      throw makeBridgeError(
        'STALE_SEMANTIC_TARGET',
        `semantic target drifted for ${ref}: expected (${expectedRole}, "${expectedName}"), got (${actualRole}, "${actualName}")`,
        {
          ref,
          expectedRole,
          expectedName,
          actualRole,
          actualName,
          resolved,
        },
      );
    }

    return {
      ok: true,
      ref,
      expectedRole,
      expectedName,
      actualRole,
      actualName,
    };
  }

  async hasNewModalDialog(prevDialogCount: number): Promise<JsonValue> {
    this.ensureSessionReady();
    const safePrev = Math.max(0, Math.round(Number.isFinite(prevDialogCount) ? prevDialogCount : 0));
    const dialogs = await this.evalValue<Array<{ role: string; label: string }>>(
      `(function(){
        var els = document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]');
        var out = [];
        for (var i = 0; i < els.length; i += 1) {
          var el = els[i];
          if (!el) continue;
          if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') continue;
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            var style = window.getComputedStyle(el);
            if (style) {
              if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue;
              var op = parseFloat(style.opacity);
              if (!Number.isNaN(op) && op <= 0.01) continue;
            }
          }
          if (typeof el.getBoundingClientRect === 'function') {
            var r = el.getBoundingClientRect();
            if (r && (r.width < 1 || r.height < 1)) continue;
          }
          var role = (typeof el.getAttribute === 'function' && el.getAttribute('role')) || 'dialog';
          var label = (typeof el.getAttribute === 'function' && el.getAttribute('aria-label')) || '';
          if (!label && typeof el.getAttribute === 'function') {
            var labelledBy = el.getAttribute('aria-labelledby');
            if (labelledBy) {
              var lblEl = document.getElementById(labelledBy);
              if (lblEl && lblEl.textContent) label = lblEl.textContent.replace(/\\s+/g, ' ').trim();
            }
          }
          if (!label && el.textContent) {
            label = el.textContent.replace(/\\s+/g, ' ').trim().slice(0, 80);
          }
          out.push({ role: String(role).toLowerCase(), label: label.slice(0, 120) });
        }
        return out;
      })()`,
    );
    const list = Array.isArray(dialogs) ? dialogs : [];
    return {
      hasNewModal: list.length > safePrev,
      currentCount: list.length,
      prevCount: safePrev,
      dialogs: list as unknown as JsonValue,
    };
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
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw makeBridgeError(
        'INVALID_ARGS',
        'getNodeForLocation requires finite x and y coordinates',
        { x, y },
      );
    }
    const roundedX = Math.round(x);
    const roundedY = Math.round(y);
    const located = await this.nodeAtViewportPoint(roundedX, roundedY);
    const backendDOMNodeId = located?.backendNodeId;
    if (typeof backendDOMNodeId !== 'number' || backendDOMNodeId <= 0) {
      return { found: false, x: roundedX, y: roundedY };
    }

    let tagName: string | undefined;
    let role: string | undefined;
    let name: string | undefined;
    let box: { x: number; y: number; width: number; height: number } | undefined;

    try {
      const described = await this.sendSessionCdp<{ node?: { nodeName?: string; attributes?: unknown } }>(
        'DOM.describeNode',
        { backendNodeId: backendDOMNodeId, pierce: true },
      );
      if (described?.node) {
        if (typeof described.node.nodeName === 'string' && described.node.nodeName !== '') {
          tagName = described.node.nodeName.toLowerCase();
        }
        const attrs = parseAttributes(described.node.attributes);
        role = attrs.get('role') || undefined;
        name = (attrs.get('aria-label') ?? attrs.get('title') ?? attrs.get('placeholder') ?? '').trim() || undefined;
      }
    } catch (error) {
      this.log('debug', `[remote-cdp] describeNode in getNodeForLocation skipped: ${String(error)}`);
    }

    try {
      const model = await this.sendSessionCdp<{ model?: { content?: number[]; border?: number[] } }>(
        'DOM.getBoxModel',
        { backendNodeId: backendDOMNodeId },
      );
      const quad = model.model?.border ?? model.model?.content;
      if (Array.isArray(quad) && quad.length >= 8) {
        const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
        const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        box = {
          x: Math.round(minX),
          y: Math.round(minY),
          width: Math.round(Math.max(...xs) - minX),
          height: Math.round(Math.max(...ys) - minY),
        };
      }
    } catch (error) {
      this.log('debug', `[remote-cdp] getBoxModel in getNodeForLocation skipped: ${String(error)}`);
    }

    return {
      found: true,
      x: roundedX,
      y: roundedY,
      backendDOMNodeId,
      ...(tagName !== undefined ? { tagName } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(box !== undefined ? { box } : {}),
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
      // Open `about:blank` first and arm `attachTarget` + `Fetch.enable` (Request & Response) before navigating.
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
    const matched = tabs.find(tab => tab.tabId === tabId);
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
      activeTab = remaining.find(tab => tab.tabId === this.activeTargetId) ?? remaining[0] ?? null;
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
    const filtered = levelFilter === ''
      ? this.consoleBuffer
      : this.consoleBuffer.filter(entry => entry.level.toLowerCase() === levelFilter);
    return filtered.slice(-limit) as unknown as JsonValue;
  }

  async networkLogs(options?: { statusMin?: number; limit?: number }): Promise<JsonValue> {
    const statusMin = typeof options?.statusMin === 'number' ? options.statusMin : null;
    const limit = Math.max(1, Math.min(MAX_OBSERVE_BUFFER, options?.limit ?? 50));
    const filtered = statusMin === null
      ? this.networkBuffer
      : this.networkBuffer.filter(entry => (entry.status !== null && entry.status >= statusMin) || entry.failed);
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
      // Navigating away from a new blank tab can deactivate its first renderer.
      // Only reactivate a managed tab while it is still the requested surface.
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

  private buildKeyEventParams(
    type: 'keyDown' | 'keyUp',
    key: string,
    modifiers: number,
    explicitCode?: string,
    explicitText?: string,
  ): Record<string, unknown> {
    const mapped = KEY_CODE_MAP[key];
    const code = explicitCode !== undefined && explicitCode !== ''
      ? explicitCode
      : (mapped?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key));
    const keyCode = mapped?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const text = type === 'keyDown'
      ? (explicitText !== undefined
        ? explicitText
        : (mapped?.text ?? (key.length === 1 && modifiers === 0 ? key : undefined)))
      : undefined;
    return {
      type,
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
      ...(text !== undefined ? { text, unmodifiedText: text } : {}),
    };
  }

  async remoteInput(event: BrowserRemoteInputEvent): Promise<void> {
    this.ensureSessionReady();
    if ('type' in event) {
      if (event.type === 'insertText') {
        await this.assertActiveElementNotPasswordOrOtp({ action: 'insertText' });
        await this.sendSessionCdp('Input.insertText', { text: event.text ?? '' });
      } else if (event.type === 'keyDown' || event.type === 'keyUp') {
        await this.assertActiveElementNotPasswordOrOtp({ key: event.key ?? event.type });
        const mask = modifierBitmask(event.modifiers);
        await this.sendSessionCdp(
          'Input.dispatchKeyEvent',
          this.buildKeyEventParams(event.type, event.key ?? '', mask, undefined, event.text),
        );
      } else if (event.type === 'mouseWheel') {
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: event.x ?? 0,
          y: event.y ?? 0,
          deltaX: event.deltaX ?? 0,
          deltaY: event.deltaY ?? 0,
          modifiers: modifierBitmask(event.modifiers),
        });
      } else {
        const mx = event.x ?? 0;
        const my = event.y ?? 0;
        if (event.type === 'mousePressed' || event.type === 'mouseReleased') {
          await this.assertCoordinateNotPasswordOrOtp(mx, my);
        }
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: event.type,
          x: mx,
          y: my,
          button: event.type === 'mouseMoved' ? (event.button ?? 'none') : (event.button ?? 'left'),
          ...(typeof event.buttons === 'number' && Number.isFinite(event.buttons) ? { buttons: event.buttons } : {}),
          clickCount: event.clickCount ?? 1,
          modifiers: modifierBitmask(event.modifiers),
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
        await this.assertCoordinateNotPasswordOrOtp(event.x, event.y);
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: event.x, y: event.y, button, ...buttonsField, modifiers, clickCount: event.clickCount ?? 1,
        });
      } else if (event.action === 'up') {
        await this.assertCoordinateNotPasswordOrOtp(event.x, event.y);
        await this.sendSessionCdp('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: event.x, y: event.y, button, ...buttonsField, modifiers, clickCount: event.clickCount ?? 1,
        });
      } else {
        await this.assertCoordinateNotPasswordOrOtp(event.x, event.y);
        await this.dispatchMouseClick(event.x, event.y, {
          doubleClick: event.action === 'dblclick',
          button,
        });
      }
      return;
    }
    if (event.kind === 'wheel') {
      await this.sendSessionCdp('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: event.x,
        y: event.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        modifiers: event.modifiers ?? 0,
      });
      return;
    }
    if (event.kind === 'key') {
      await this.assertActiveElementNotPasswordOrOtp({ key: event.key ?? event.action });
      const modifiers = event.modifiers ?? 0;
      if (event.action === 'text') {
        await this.sendSessionCdp('Input.insertText', { text: event.text ?? '' });
      } else if (event.action === 'down') {
        await this.sendSessionCdp(
          'Input.dispatchKeyEvent',
          this.buildKeyEventParams('keyDown', event.key ?? '', modifiers, event.code, event.text),
        );
      } else if (event.action === 'up') {
        await this.sendSessionCdp(
          'Input.dispatchKeyEvent',
          this.buildKeyEventParams('keyUp', event.key ?? '', modifiers, event.code),
        );
      } else {
        await this.dispatchKeySequence(event.key ?? '', undefined, modifiers);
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
      ? listJson.find(item => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string')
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
          // A renderer-initiated refresh can commit a new document at
          // exactly the same URL, independent of our own navigation commands.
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
        // Immediately acknowledge frame on the emitting CDP session so Chrome keeps streaming.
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
          .map(item => {
            if (item !== null && typeof item === 'object') {
              const obj = item as { value?: unknown; description?: string };
              if (obj.value !== undefined) return String(obj.value);
              if (typeof obj.description === 'string') return obj.description;
            }
            return String(item);
          })
          .join(' ');
        this.pushConsole({ level, text, timestamp: new Date().toISOString() });
        break;
      }
      case 'Log.entryAdded': {
        if (isOtherTabSession) break;
        const entry = params.entry as { level?: string; text?: string; url?: string } | undefined;
        if (entry) {
          this.pushConsole({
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
          this.pushNetwork({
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
                const existingEntry = this.networkBuffer.find(entry => entry.requestId === reqId);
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

              // Unconditionally abort in-flight streams and isolate the session regardless of whether
              // Fetch.enable is active, because Chromium emits Network.responseReceived AFTER
              // Response-stage Fetch.requestPaused has already continued.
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
        const existing = this.networkBuffer.find(entry => entry.requestId === requestId);
        if (existing) {
          existing.status = typeof resp?.status === 'number' ? resp.status : existing.status;
          existing.statusText = typeof resp?.statusText === 'string' ? resp.statusText : existing.statusText;
        } else if (requestId !== '') {
          this.pushNetwork({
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
        const existing = this.networkBuffer.find(entry => entry.requestId === requestId);
        const errorText = typeof params.errorText === 'string' ? params.errorText : 'loading failed';
        if (existing) {
          existing.failed = true;
          existing.errorText = errorText;
        } else if (requestId !== '') {
          this.pushNetwork({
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
        if (resolved.some(addr => isLinkLocalOrMetadataIp(addr))) {
          return 'DNS resolved to link-local or cloud metadata address (hard-blocked)';
        }
        if (matchedGrant === null) {
          if (resolved.some(addr => isInternalIp(addr))) {
            return 'DNS resolved to private/internal address';
          }
        } else if (matchedGrant.scope === 'loopback') {
          if (!resolved.every(addr => isLoopbackIp(addr))) {
            return 'DNS for granted loopback origin resolved to non-loopback address';
          }
        } else if (matchedGrant.scope === 'local') {
          if (resolved.some(addr => isLoopbackIp(addr))) {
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
            .find(h => typeof h?.name === 'string' && h.name.toLowerCase() === 'location');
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
      if (!this.pausedFetchByNetworkId.has(networkId)) {
        // Already failed concurrently by Network.responseReceived while awaiting redirect policy.
        return;
      }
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
    if (!this.pausedFetchByNetworkId.has(networkId)) {
      return;
    }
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

  private pushConsole(entry: ConsoleEntry): void {
    if (this.consoleBuffer.length >= MAX_OBSERVE_BUFFER) this.consoleBuffer.shift();
    this.consoleBuffer.push(entry);
  }

  private pushNetwork(entry: NetworkEntry): void {
    if (this.networkBuffer.length >= MAX_OBSERVE_BUFFER) this.networkBuffer.shift();
    this.networkBuffer.push(entry);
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

    // Dedicated WebWorkers (`targetType === 'worker'`) have no `Fetch` domain in Chromium CDP
    // and their network requests are intercepted by their owning Page/Frame session's `Fetch.enable`.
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
    const candidatePath = reportedFilePath ?? tracked?.savePath ?? null;
    const finalPath = state === 'completed' ? candidatePath : candidatePath;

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

  private sendSessionCdp<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    return this.sendCdp<T>(method, params, this.activeSessionId ?? undefined, timeoutMs);
  }

  private sendCdp<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T> {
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

  private requireRefEntry(ref: string): TrackedRef {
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

  private async assertActiveElementNotPasswordOrOtp(context: Record<string, JsonValue>): Promise<void> {
    // 1. Pierce Closed Shadow DOM / Web Components via Accessibility + DOM.describeNode({ pierce: true })
    try {
      const axTree = await this.sendSessionCdp<{ nodes?: CdpAXNode[] }>('Accessibility.getFullAXTree', {});
      const nodes = Array.isArray(axTree.nodes) ? axTree.nodes : [];
      const focusedAxNode = nodes.find(
        (n) =>
          typeof n.backendDOMNodeId === 'number' &&
          n.properties?.some((p) => p.name === 'focused' && p.value?.value === true),
      );
      if (focusedAxNode && typeof focusedAxNode.backendDOMNodeId === 'number') {
        const described = await this.sendSessionCdp<{
          node?: { nodeName?: string; attributes?: unknown };
        }>('DOM.describeNode', { backendNodeId: focusedAxNode.backendDOMNodeId, pierce: true });
        const nodeName = described.node?.nodeName ?? '';
        const attrs = parseAttributes(described.node?.attributes);
        if (isSensitiveNodeAttributes(nodeName, attrs)) {
          throw makeBridgeError(
            'BLOCKED',
            'password or OTP fields cannot be accessed by agent bridge; user takeover required',
            { reason: 'password_field', takeoverRequired: true, ...context },
          );
        }
      }
    } catch (axCheckErr) {
      if (
        axCheckErr !== null &&
        typeof axCheckErr === 'object' &&
        'kind' in axCheckErr &&
        (axCheckErr as { kind?: unknown }).kind === 'Bridge'
      ) {
        throw axCheckErr;
      }
      this.log('debug', `[remote-cdp] AX focused node probe fell back to activeElement: ${String(axCheckErr)}`);
    }

    // 2. Verify document/open-ShadowDOM/same-origin-iframe activeElement (Fail-Closed on evaluation failure)
    let activeInfo: { sensitive?: boolean; tagName?: string; inputType?: string } | null | undefined;
    try {
      activeInfo = await this.evalValue<{ sensitive?: boolean; tagName?: string; inputType?: string }>(`(() => {
        let el = document.activeElement;
        while (el) {
          if (el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
            continue;
          }
          if (el.tagName === 'IFRAME') {
            try {
              if (el.contentDocument && el.contentDocument.activeElement) {
                el = el.contentDocument.activeElement;
                continue;
              }
            } catch (_crossOriginFrameErr) {
              break;
            }
          }
          break;
        }
        if (!el || el.nodeType !== 1) return { sensitive: false };
        const tag = (el.tagName || '').toUpperCase();
        const type = (el.getAttribute && (el.getAttribute('type') || '') || '').trim().toLowerCase();
        const ac = (el.getAttribute && (el.getAttribute('autocomplete') || '') || '').trim().toLowerCase();
        if (type === 'password' || ac.includes('current-password') || ac.includes('new-password') || ac.includes('one-time-code')) {
          return { sensitive: true, tagName: tag, inputType: type };
        }
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          const re = /password|passwd|passcode|otp|one[-_ ]?time|totp|2fa|mfa|verification[-_ ]?code|验证码|密码/i;
          const probes = [
            el.getAttribute('name') || '',
            el.getAttribute('id') || '',
            el.getAttribute('aria-label') || '',
            el.getAttribute('placeholder') || '',
          ];
          if (probes.some(p => p !== '' && re.test(p))) {
            return { sensitive: true, tagName: tag, inputType: type };
          }
          if (tag === 'INPUT' && Number(el.getAttribute('maxlength')) === 1) {
            const scope = el.closest ? (el.closest('form, [role="group"], fieldset, div') || el.parentElement) : el.parentElement;
            if (scope && scope.querySelectorAll && scope.querySelectorAll('input[maxlength="1"]').length >= 4) {
              return { sensitive: true, tagName: tag, inputType: 'otp-single-char' };
            }
          }
        }
        return { sensitive: false, tagName: tag, inputType: type };
      })()`);
    } catch (error) {
      this.log('warn', `[remote-cdp] activeElement password/OTP check failed (fail-closed): ${String(error)}`);
      throw makeBridgeError(
        'BLOCKED',
        'failed to verify active element is not a password or OTP field; blocking keystroke (fail-closed)',
        { reason: 'password_check_failed', takeoverRequired: true, ...context },
      );
    }
    if (activeInfo?.sensitive === true) {
      throw makeBridgeError(
        'BLOCKED',
        'password or OTP fields cannot be accessed by agent bridge; user takeover required',
        { reason: 'password_field', takeoverRequired: true, ...context },
      );
    }
  }

  private async assertNotPasswordOrOtp(ref: string, entry: TrackedRef): Promise<boolean> {
    if (entry.isPassword) {
      throw makeBridgeError(
        'BLOCKED',
        'password or OTP fields cannot be accessed by agent bridge',
        { reason: 'password_field', ref },
      );
    }
    const described = await this.sendSessionCdp<{
      node?: { nodeName?: string; attributes?: unknown };
    }>('DOM.describeNode', { backendNodeId: entry.backendDOMNodeId, pierce: true });
    const nodeName = described.node?.nodeName ?? '';
    const attrs = parseAttributes(described.node?.attributes);
    if (isSensitiveNodeAttributes(nodeName, attrs)) {
      entry.isPassword = true;
      throw makeBridgeError(
        'BLOCKED',
        'password or OTP fields cannot be accessed by agent bridge',
        { reason: 'password_field', ref },
      );
    }
    const ceAttr = attrs.get('contenteditable');
    return ceAttr !== undefined && ceAttr.trim().toLowerCase() !== 'false';
  }

  private async scrollIntoViewBestEffort(backendNodeId: number): Promise<void> {
    try {
      await this.sendSessionCdp('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    } catch (error) {
      this.log('debug', `[remote-cdp] scrollIntoViewIfNeeded skipped: ${String(error)}`);
    }
  }

  private async resolveElementCenter(backendNodeId: number): Promise<{ x: number; y: number }> {
    await this.scrollIntoViewBestEffort(backendNodeId);
    const box = await this.sendSessionCdp<{
      model?: { content?: number[]; border?: number[] };
    }>('DOM.getBoxModel', { backendNodeId });
    const quad = box.model?.content ?? box.model?.border;
    if (!Array.isArray(quad) || quad.length < 8) {
      throw makeBridgeError('NOT_INTERACTABLE', 'target element has no layout box model', null);
    }
    const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
    const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
    const width = Math.max(...xs) - Math.min(...xs);
    const height = Math.max(...ys) - Math.min(...ys);
    if (width <= 0 || height <= 0) {
      throw makeBridgeError('NOT_INTERACTABLE', 'target element has zero layout area', null);
    }
    const x = Math.round((Math.min(...xs) + Math.max(...xs)) / 2);
    const y = Math.round((Math.min(...ys) + Math.max(...ys)) / 2);
    return { x, y };
  }

  private async dispatchMouseClick(
    x: number,
    y: number,
    options?: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' },
  ): Promise<void> {
    const button = options?.button ?? 'left';
    const clicks = options?.doubleClick === true ? 2 : 1;
    await this.sendSessionCdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x, y, button: 'none', modifiers: 0,
    });
    for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
      await this.sendSessionCdp('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button, modifiers: 0, clickCount,
      });
      await this.sendSessionCdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button, modifiers: 0, clickCount,
      });
    }
  }

  private async clearElementValue(backendNodeId: number): Promise<void> {
    try {
      const resolved = await this.sendSessionCdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
        backendNodeId,
      });
      if (typeof resolved.object?.objectId === 'string') {
        const clearRes = await this.sendSessionCdp<{ result?: { value?: { mode?: string } } }>('Runtime.callFunctionOn', {
          objectId: resolved.object.objectId,
          returnByValue: true,
          functionDeclaration: `function() {
            if ('value' in this && !this.isContentEditable) {
              this.value = '';
              this.dispatchEvent(new Event('input', { bubbles: true }));
              return { mode: 'input_value' };
            }
            const ceAttr = this.getAttribute ? this.getAttribute('contenteditable') : null;
            if (this.isContentEditable || (ceAttr !== null && ceAttr !== 'false')) {
              if (typeof this.focus === 'function') this.focus();
              const doc = this.ownerDocument || document;
              const win = doc.defaultView || window;
              if (doc.createRange && win.getSelection) {
                const range = doc.createRange();
                range.selectNodeContents(this);
                const sel = win.getSelection();
                if (sel) {
                  sel.removeAllRanges();
                  sel.addRange(range);
                  return { mode: 'selection_ready' };
                }
              }
              return { mode: 'fallback_keys' };
            }
            return { mode: 'fallback_keys' };
          }`,
        });
        const mode = clearRes.result?.value?.mode;
        if (mode === 'input_value' || mode === undefined) {
          return;
        }
        if (mode === 'selection_ready') {
          await this.dispatchKeySequence('Backspace');
          return;
        }
      }
    } catch (error) {
      this.log('debug', `[remote-cdp] clear via callFunctionOn fell back to Backspace: ${String(error)}`);
    }
    await this.dispatchKeySequence('a', ['Control']);
    await this.dispatchKeySequence('Backspace');
  }

  private async dispatchKeySequence(key: string, modifiers?: string[], explicitMask?: number): Promise<void> {
    const mask = explicitMask ?? modifierBitmask(modifiers);
    const mapped = KEY_CODE_MAP[key];
    const code = mapped?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key);
    const keyCode = mapped?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const text = mapped?.text ?? (key.length === 1 && mask === 0 ? key : undefined);

    await this.sendSessionCdp('Input.dispatchKeyEvent', {
      type: text !== undefined ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers: mask,
      ...(text === undefined ? {} : { text, unmodifiedText: text }),
    });
    await this.sendSessionCdp('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers: mask,
    });
  }

  private async evalValue<T>(expression: string): Promise<T | undefined> {
    const res = await this.sendSessionCdp<{ result?: { value?: T } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return res.result?.value;
  }

  private async injectAnnotationOverlay(): Promise<boolean> {
    const entries: Array<{ ref: string; x: number; y: number }> = [];
    for (const [ref, tracked] of this.refMap.entries()) {
      if (entries.length >= 60) break;
      try {
        const box = await this.sendSessionCdp<{ model?: { content?: number[] } }>('DOM.getBoxModel', {
          backendNodeId: tracked.backendDOMNodeId,
        });
        const quad = box.model?.content;
        if (Array.isArray(quad) && quad.length >= 2) {
          entries.push({ ref, x: Math.round(quad[0]!), y: Math.round(quad[1]!) });
        }
      } catch (error) {
        this.log('debug', `[remote-cdp] skip unmeasured node ${ref} in SoM overlay: ${String(error)}`);
      }
    }
    if (entries.length === 0) return false;
    try {
      await this.evalValue(`(() => {
        const old = document.getElementById('__dstu_som_overlay');
        if (old) old.remove();
        const root = document.createElement('div');
        root.id = '__dstu_som_overlay';
        root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        for (const item of ${JSON.stringify(entries)}) {
          const badge = document.createElement('div');
          badge.textContent = item.ref;
          badge.style.cssText = 'position:fixed;left:' + item.x + 'px;top:' + item.y + 'px;background:#111;color:#fff;font:bold 11px monospace;padding:1px 4px;border-radius:3px;border:1px solid #fff;';
          root.appendChild(badge);
        }
        document.documentElement.appendChild(root);
        return true;
      })()`);
      return true;
    } catch (error) {
      this.log('debug', `[remote-cdp] SoM overlay injection skipped: ${String(error)}`);
      return false;
    }
  }

  private async removeAnnotationOverlay(): Promise<void> {
    try {
      await this.evalValue(`(() => { const el = document.getElementById('__dstu_som_overlay'); if (el) el.remove(); })()`);
    } catch (error) {
      this.log('debug', `[remote-cdp] SoM overlay cleanup skipped: ${String(error)}`);
    }
  }
}
