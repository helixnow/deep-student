/**
 * WebUI Remote CDP Browser Bridge.
 *
 * Connects the self-hosted Node WebUI gateway's `browser.*` shell requests to a
 * `RemoteCdpBrowserSurface` backed by either an explicit `DS_BROWSER_CDP_URL`
 * endpoint or an optional auto-launched local headless Chromium process
 * (`DS_BROWSER_AUTO_LAUNCH=1`).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isLoopbackHost, parseIp } from '../../host/platform/net-policy/ip.ts';
import type { LocalAccessScope } from '../../host/platform/net-policy/navigation.ts';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';

import {
  RemoteCdpBrowserSurface,
  type AgentNavigationPolicy,
  type BrowserRemoteInputEvent,
  type BrowserScreencastFrame,
  type BrowserScreenshotOptions,
  type BrowserSurfaceCreateOptions,
  type BrowserTarget,
  type BrowserWaitOptions,
  type RemoteCdpSurfaceOptions,
} from '../../host/plugins/browser/api.ts';

export const BROWSER_PAGE_FINISHED_EVENT = 'dstu-browser://page-finished';
export const BROWSER_TITLE_CHANGED_EVENT = 'dstu-browser://title-changed';
export const BROWSER_NAVIGATION_BLOCKED_EVENT = 'dstu-browser://navigation-blocked';
export const BROWSER_JAVASCRIPT_DIALOG_EVENT = 'dstu-browser://javascript-dialog';
export const BROWSER_DOWNLOAD_STARTED_EVENT = 'dstu-browser://download-started';
export const BROWSER_DOWNLOAD_FINISHED_EVENT = 'dstu-browser://download-finished';
export const BROWSER_TAB_OPENED_EVENT = 'dstu-browser://tab-opened';
export const BROWSER_SURFACE_DISCONNECTED_EVENT = 'browser:surface-disconnected';
export const BROWSER_SURFACE_RECONNECTED_EVENT = 'browser:surface-reconnected';

const DEFAULT_VIEWPORT_WIDTH = 1_280;
const DEFAULT_VIEWPORT_HEIGHT = 720;
const CHROMIUM_LAUNCH_TIMEOUT_MS = 10_000;
const DNS_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_IN_FLIGHT_FRAMES = 2;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 10_000;

export type WebCdpErrorCode =
  | 'CDP_NOT_CONFIGURED'
  | 'CDP_AUTO_LAUNCH_BINARY_NOT_FOUND'
  | 'CDP_AUTO_LAUNCH_FAILED'
  | 'CDP_AUTO_LAUNCH_TIMEOUT'
  | 'CDP_CONNECTION_REFUSED'
  | 'CDP_CONNECTION_TIMEOUT'
  | 'CDP_DISCOVERY_FAILED'
  | 'CDP_CONNECTION_FAILED';

export interface StructuredCdpError extends Error {
  data: {
    code: WebCdpErrorCode;
    message: string;
    details: Record<string, unknown>;
  };
}

export interface WebScreencastPayload {
  data: string;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  timestamp: number;
  browserSessionId?: string;
  frameSeq?: number;
}

export interface WebSurfaceDisconnectedPayload {
  browserSessionId?: string;
  endpoint: string;
  reason: string;
  reconnecting: boolean;
  attempt: number;
  maxAttempts: number;
  nextRetryMs: number | null;
}

export interface WebSurfaceReconnectedPayload {
  browserSessionId?: string;
  endpoint: string;
  attempt: number;
}

export interface WebBrowserBridgeReconnectOptions {
  enabled?: boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface WebBrowserBridgeOptions {
  /** Configured CDP endpoint (`http://127.0.0.1:9222` or `ws://...`). Defaults to `DS_BROWSER_CDP_URL`. */
  cdpUrl?: string;
  /** Optional dynamic resolver for a persisted CDP endpoint setting (for example `desktop.workbenchBrowserCdpUrl`). */
  resolveConfiguredCdpUrl?: () => Promise<string | null> | string | null;
  /** Enable probing and spawning a local headless Chromium when `cdpUrl` is unset. Defaults to `DS_BROWSER_AUTO_LAUNCH=1`. */
  autoLaunch?: boolean;
  /** Explicit Chromium executable path override for auto-launch. */
  chromiumBinaryPath?: string;
  /** Isolated profile root directory for auto-launched Chromium. */
  profileRootDir?: string;
  /** Optional isolated root directory for Remote CDP quarantine downloads (`Browser.setDownloadBehavior`). */
  quarantineRootDir?: string;
  /** Maximum unacknowledged screencast frames allowed in flight before dropping stale intermediate frames. Defaults to 2. */
  maxInFlightFrames?: number;
  /** Backoff auto-reconnect configuration when the underlying CDP socket drops unexpectedly. */
  reconnect?: WebBrowserBridgeReconnectOptions;
  /** Optional factory override for creating the underlying `RemoteCdpBrowserSurface`. */
  surfaceFactory?: (options: RemoteCdpSurfaceOptions) => RemoteCdpBrowserSurface;
  /** Callback invoked for each incoming CDP screencast frame. */
  onScreencastFrame?: (frame: WebScreencastPayload) => void;
  /** Callback invoked when the underlying CDP connection drops unexpectedly. */
  onSurfaceDisconnected?: (payload: WebSurfaceDisconnectedPayload) => void;
  /** Callback invoked when an automatic CDP reconnect succeeds. */
  onSurfaceReconnected?: (payload: WebSurfaceReconnectedPayload) => void;
  /** Callback invoked for `dstu-browser://*` native frontend events forwarded to Host. */
  onNativeEvent?: (event: string, payload: unknown) => void;
  /** Structured logger. */
  log?: (message: string) => void;
}

function createStructuredCdpError(
  code: WebCdpErrorCode,
  message: string,
  details: Record<string, unknown>,
): StructuredCdpError {
  const err = new Error(message) as StructuredCdpError;
  err.data = { code, message, details };
  return err;
}

function unconfiguredCdpError(): StructuredCdpError {
  const message =
    'Remote CDP browser is not configured for WebUI mode. '
    + 'Set DS_BROWSER_CDP_URL (for example, http://127.0.0.1:9222), '
    + 'configure Remote CDP Endpoint in Workbench Browser settings (desktop.workbenchBrowserCdpUrl), '
    + 'or enable DS_BROWSER_AUTO_LAUNCH=1 with a local Chrome, Chromium, or Edge installation.';
  return createStructuredCdpError('CDP_NOT_CONFIGURED', message, {
    envVar: 'DS_BROWSER_CDP_URL',
    settingKey: 'desktop.workbenchBrowserCdpUrl',
    autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
    hints: [
      'Start Chrome/Chromium with --remote-debugging-port=9222 and set DS_BROWSER_CDP_URL=http://127.0.0.1:9222',
      'Or configure Remote CDP Endpoint in Workbench Browser settings (desktop.workbenchBrowserCdpUrl)',
      'Or start the WebUI server with DS_BROWSER_AUTO_LAUNCH=1 to auto-launch local headless Chromium',
    ],
  });
}

function autoLaunchBinaryMissingError(searchedPaths: readonly string[]): StructuredCdpError {
  const message =
    'DS_BROWSER_AUTO_LAUNCH=1 is enabled, but no local Chrome, Chromium, or Edge executable was found. '
    + 'Install a Chromium-based browser, set DS_BROWSER_CHROMIUM_PATH, or set DS_BROWSER_CDP_URL to a running remote CDP endpoint.';
  return createStructuredCdpError('CDP_AUTO_LAUNCH_BINARY_NOT_FOUND', message, {
    envVar: 'DS_BROWSER_CDP_URL',
    autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
    binaryPathEnv: 'DS_BROWSER_CHROMIUM_PATH',
    searchedPaths: [...searchedPaths],
    hints: [
      'Set DS_BROWSER_CHROMIUM_PATH=/path/to/chrome to point directly to your browser executable',
      'Or disable auto-launch and set DS_BROWSER_CDP_URL=http://127.0.0.1:9222',
    ],
  });
}

function classifyCdpConnectionError(
  error: unknown,
  endpoint: string,
  autoLaunchEnabled: boolean,
): StructuredCdpError {
  if (
    error instanceof Error &&
    typeof (error as { data?: { code?: unknown } }).data?.code === 'string'
  ) {
    return error as StructuredCdpError;
  }
  const cause = error instanceof Error ? error.message : String(error);
  let code: WebCdpErrorCode = 'CDP_CONNECTION_FAILED';
  if (/ECONNREFUSED|connection refused/i.test(cause)) {
    code = 'CDP_CONNECTION_REFUSED';
  } else if (/timed?\s*out/i.test(cause)) {
    code = 'CDP_CONNECTION_TIMEOUT';
  } else if (/\/json\/(version|list)|target discovery|attachable page target/i.test(cause)) {
    code = 'CDP_DISCOVERY_FAILED';
  }
  const message = `Failed to connect to Remote CDP endpoint (${endpoint}): ${cause}`;
  return createStructuredCdpError(code, message, {
    endpoint,
    cause,
    autoLaunchEnabled,
    envVar: 'DS_BROWSER_CDP_URL',
    settingKey: 'desktop.workbenchBrowserCdpUrl',
    autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
    hints: [
      `Verify Chromium is running with --remote-debugging-port and reachable at ${endpoint}`,
      'If running locally without a manually launched browser, start WebUI with DS_BROWSER_AUTO_LAUNCH=1',
    ],
  });
}

function candidateChromiumBinaries(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  if (platform === 'win32') {
    const programFiles = env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? '';
    const candidates = [
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    if (localAppData !== '') {
      candidates.unshift(join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    return candidates;
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
  ];
}

export function findLocalChromiumBinary(
  overridePath?: string,
  exists: (filePath: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = overridePath?.trim() || env.DS_BROWSER_CHROMIUM_PATH?.trim() || '';
  if (explicit !== '') {
    return exists(explicit) ? explicit : null;
  }
  for (const candidate of candidateChromiumBinaries(platform, env)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') {
    throw new Error(`browser shell op argument ${key} must be a string`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`browser shell op argument ${key} must be a finite number`);
  }
  return value;
}

function parseMouseButton(value: unknown): 'left' | 'middle' | 'right' | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'left' || value === 'middle' || value === 'right') return value;
  throw new Error('browser shell op argument button must be left, middle, or right');
}

function parseStringArray(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`browser shell op argument ${key} must be an array of strings`);
  }
  return value as string[];
}

function parseRect(value: unknown, key: string): { x: number; y: number; width: number; height: number } {
  if (typeof value !== 'object' || value === null) {
    throw new Error(`browser shell op argument ${key} must be a rectangle`);
  }
  const rect = value as Record<string, unknown>;
  return {
    x: requireFiniteNumber(rect.x, `${key}.x`),
    y: requireFiniteNumber(rect.y, `${key}.y`),
    width: requireFiniteNumber(rect.width, `${key}.width`),
    height: requireFiniteNumber(rect.height, `${key}.height`),
  };
}

function parseRectList(value: unknown, key: string): Array<{ x: number; y: number; width: number; height: number }> {
  if (!Array.isArray(value)) {
    throw new Error(`browser shell op argument ${key} must be an array`);
  }
  return value.map((item, idx) => parseRect(item, `${key}[${idx}]`));
}

const LOOPBACK_CDP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function assertLoopbackCdpEndpoint(endpoint: string, sourceLabel: string): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw createStructuredCdpError(
      'CDP_CONNECTION_FAILED',
      `Invalid Remote CDP endpoint from ${sourceLabel}: ${endpoint}`,
      { endpoint, source: sourceLabel },
    );
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ws:' && scheme !== 'wss:') {
    throw createStructuredCdpError(
      'CDP_CONNECTION_FAILED',
      `Unsupported Remote CDP endpoint scheme (${parsed.protocol}) from ${sourceLabel}`,
      { endpoint, source: sourceLabel },
    );
  }
  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (!LOOPBACK_CDP_HOSTS.has(host)) {
    throw createStructuredCdpError(
      'CDP_CONNECTION_FAILED',
      `Remote CDP endpoint from ${sourceLabel} must target a local loopback host (127.0.0.1, localhost, or [::1]); rejected '${host}'`,
      { endpoint, host, source: sourceLabel },
    );
  }
  return endpoint;
}

function isLoopbackOriginHost(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function parseRemoteInputEvent(args: Record<string, unknown>): BrowserRemoteInputEvent {
  const source =
    typeof args.event === 'object' && args.event !== null && !Array.isArray(args.event)
      ? (args.event as Record<string, unknown>)
      : args;

  if (typeof source.kind === 'string') {
    if (source.kind === 'mouse') {
      const action = source.action;
      if (action !== 'move' && action !== 'down' && action !== 'up' && action !== 'click' && action !== 'dblclick') {
        throw new Error(`invalid remote mouse action: ${String(action)}`);
      }
      return {
        kind: 'mouse',
        action,
        x: requireFiniteNumber(source.x, 'x'),
        y: requireFiniteNumber(source.y, 'y'),
        ...(parseMouseButton(source.button) ? { button: parseMouseButton(source.button) } : {}),
        ...(typeof source.buttons === 'number' && Number.isFinite(source.buttons) ? { buttons: source.buttons } : {}),
        ...(typeof source.modifiers === 'number' ? { modifiers: source.modifiers } : {}),
        ...(typeof source.clickCount === 'number' ? { clickCount: source.clickCount } : {}),
      };
    }
    if (source.kind === 'wheel') {
      return {
        kind: 'wheel',
        x: requireFiniteNumber(source.x, 'x'),
        y: requireFiniteNumber(source.y, 'y'),
        deltaX: requireFiniteNumber(source.deltaX, 'deltaX'),
        deltaY: requireFiniteNumber(source.deltaY, 'deltaY'),
        ...(typeof source.modifiers === 'number' ? { modifiers: source.modifiers } : {}),
      };
    }
    if (source.kind === 'key') {
      const action = source.action;
      if (action !== 'down' && action !== 'up' && action !== 'press' && action !== 'text') {
        throw new Error(`invalid remote key action: ${String(action)}`);
      }
      return {
        kind: 'key',
        action,
        ...(typeof source.key === 'string' ? { key: source.key } : {}),
        ...(typeof source.code === 'string' ? { code: source.code } : {}),
        ...(typeof source.text === 'string' ? { text: source.text } : {}),
        ...(typeof source.modifiers === 'number' ? { modifiers: source.modifiers } : {}),
      };
    }
  }

  const inputType = requireString(source, 'type');
  const allowedTypes = [
    'mouseMoved',
    'mousePressed',
    'mouseReleased',
    'mouseWheel',
    'keyDown',
    'keyUp',
    'insertText',
  ] as const;
  if (!(allowedTypes as readonly string[]).includes(inputType)) {
    throw new Error(`browser shell op argument type is invalid: ${inputType}`);
  }
  const event: Extract<BrowserRemoteInputEvent, { type: string }> = {
    type: inputType as Extract<BrowserRemoteInputEvent, { type: string }>['type'],
  };
  if (typeof source.x === 'number' && Number.isFinite(source.x)) event.x = source.x;
  if (typeof source.y === 'number' && Number.isFinite(source.y)) event.y = source.y;
  const button = parseMouseButton(source.button);
  if (button !== undefined) event.button = button;
  if (typeof source.buttons === 'number' && Number.isFinite(source.buttons)) event.buttons = source.buttons;
  if (typeof source.clickCount === 'number' && Number.isFinite(source.clickCount)) {
    event.clickCount = source.clickCount;
  }
  if (typeof source.deltaX === 'number' && Number.isFinite(source.deltaX)) event.deltaX = source.deltaX;
  if (typeof source.deltaY === 'number' && Number.isFinite(source.deltaY)) event.deltaY = source.deltaY;
  if (typeof source.key === 'string') event.key = source.key;
  if (source.modifiers !== undefined) event.modifiers = parseStringArray(source.modifiers, 'modifiers');
  if (typeof source.text === 'string') event.text = source.text;
  return event;
}

export class WebBrowserBridge {
  private readonly configuredCdpUrl: string;
  private readonly resolveConfiguredCdpUrl?: () => Promise<string | null> | string | null;
  private readonly autoLaunch: boolean;
  private readonly chromiumBinaryPath?: string;
  private readonly profileRootDir?: string;
  private readonly quarantineRootDir?: string;
  private readonly maxInFlightFrames: number;
  private readonly reconnectEnabled: boolean;
  private readonly reconnectMaxAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly surfaceFactory?: (options: RemoteCdpSurfaceOptions) => RemoteCdpBrowserSurface;
  private readonly onScreencastFrame?: (frame: WebScreencastPayload) => void;
  private readonly onSurfaceDisconnected?: (payload: WebSurfaceDisconnectedPayload) => void;
  private readonly onSurfaceReconnected?: (payload: WebSurfaceReconnectedPayload) => void;
  private readonly onNativeEvent?: (event: string, payload: unknown) => void;
  private readonly log: (message: string) => void;

  private surface: RemoteCdpBrowserSurface | null = null;
  private surfaceEndpoint: string | null = null;
  private unsubscribeSurface: (() => void) | null = null;
  private launchedProcess: ChildProcess | null = null;
  private launchedEndpoint: string | null = null;
  private launchingPromise: Promise<string> | null = null;
  private agentNavigationPolicy: AgentNavigationPolicy | null = null;
  private downloadPolicy: { agentOwned: boolean; artifactDir: string | null; quarantineDir: string } | null = null;
  private readonly localAccessGrants = new Map<string, LocalAccessScope>();

  private readonly downloadOwners = new Map<string, {
    browserSessionId: string | null;
    generation: number;
    url: string;
    filename: string;
    savePath: string | null;
  }>();
  private activeBrowserSessionId: string | null = null;
  private lastCreateOptions: BrowserSurfaceCreateOptions | null = null;
  private surfaceGeneration = 0;
  private lastSentFrameSeq = 0;
  private lastAckedFrameSeq = 0;
  private pendingLatestFrame: Omit<WebScreencastPayload, 'frameSeq'> | null = null;
  private droppedFrameCount = 0;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  constructor(options: WebBrowserBridgeOptions = {}) {
    this.configuredCdpUrl = (options.cdpUrl ?? process.env.DS_BROWSER_CDP_URL ?? '').trim();
    this.resolveConfiguredCdpUrl = options.resolveConfiguredCdpUrl;
    const envAuto = (process.env.DS_BROWSER_AUTO_LAUNCH ?? '').trim().toLowerCase();
    this.autoLaunch = options.autoLaunch ?? (envAuto === '1' || envAuto === 'true');
    this.chromiumBinaryPath = options.chromiumBinaryPath;
    this.profileRootDir = options.profileRootDir;
    this.quarantineRootDir = options.quarantineRootDir;
    this.maxInFlightFrames = Math.max(
      1,
      Math.floor(options.maxInFlightFrames ?? DEFAULT_MAX_IN_FLIGHT_FRAMES),
    );
    this.reconnectEnabled = options.reconnect?.enabled ?? true;
    this.reconnectMaxAttempts = Math.max(
      0,
      Math.floor(options.reconnect?.maxAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS),
    );
    this.reconnectBaseDelayMs = Math.max(
      10,
      Math.floor(options.reconnect?.baseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS),
    );
    this.reconnectMaxDelayMs = Math.max(
      this.reconnectBaseDelayMs,
      Math.floor(options.reconnect?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS),
    );
    this.surfaceFactory = options.surfaceFactory;
    this.onScreencastFrame = options.onScreencastFrame;
    this.onSurfaceDisconnected = options.onSurfaceDisconnected;
    this.onSurfaceReconnected = options.onSurfaceReconnected;
    this.onNativeEvent = options.onNativeEvent;
    this.log = options.log ?? (() => undefined);
  }

  hostMode(): string {
    if (this.configuredCdpUrl !== '') {
      try {
        assertLoopbackCdpEndpoint(this.configuredCdpUrl, 'DS_BROWSER_CDP_URL');
        return 'remote';
      } catch {
        return 'unsupported';
      }
    }
    if (this.launchedEndpoint !== null && this.launchedProcess !== null && this.launchedProcess.exitCode === null) {
      return 'remote';
    }
    if (this.autoLaunch) {
      return 'remote';
    }
    return 'unsupported';
  }

  private async resolveHostMode(): Promise<string> {
    if (this.configuredCdpUrl !== '') {
      try {
        assertLoopbackCdpEndpoint(this.configuredCdpUrl, 'DS_BROWSER_CDP_URL');
        return 'remote';
      } catch {
        return 'unsupported';
      }
    }
    if (this.resolveConfiguredCdpUrl !== undefined) {
      try {
        const dynamicUrl = (await this.resolveConfiguredCdpUrl())?.trim() ?? '';
        if (dynamicUrl !== '') {
          assertLoopbackCdpEndpoint(dynamicUrl, 'desktop.workbenchBrowserCdpUrl');
          return 'remote';
        }
      } catch (error) {
        this.log(
          `[web-browser] failed to validate configured CDP URL for hostMode: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (this.launchedEndpoint !== null && this.launchedProcess !== null && this.launchedProcess.exitCode === null) {
      return 'remote';
    }
    if (this.autoLaunch) {
      return 'remote';
    }
    return 'unsupported';
  }

  hasActiveSurface(): boolean {
    return this.surface !== null && this.surface.hasContentWindow();
  }

  getActiveBrowserSessionId(): string | null {
    return this.activeBrowserSessionId;
  }

  ackScreencastFrame(frameSeq: number, browserSessionId?: string): void {
    if (!Number.isFinite(frameSeq)) return;
    if (
      typeof browserSessionId === 'string' &&
      browserSessionId !== '' &&
      this.activeBrowserSessionId !== null &&
      browserSessionId !== this.activeBrowserSessionId
    ) {
      return;
    }
    const normalized = Math.floor(frameSeq);
    if (normalized > this.lastAckedFrameSeq) {
      this.lastAckedFrameSeq = normalized;
    }
    this.flushPendingScreencastFrame();
  }

  getScreencastBackpressureStats(): {
    lastSentFrameSeq: number;
    lastAckedFrameSeq: number;
    inFlight: number;
    maxInFlightFrames: number;
    hasBufferedLatest: boolean;
    droppedFrameCount: number;
  } {
    return {
      lastSentFrameSeq: this.lastSentFrameSeq,
      lastAckedFrameSeq: this.lastAckedFrameSeq,
      inFlight: Math.max(0, this.lastSentFrameSeq - this.lastAckedFrameSeq),
      maxInFlightFrames: this.maxInFlightFrames,
      hasBufferedLatest: this.pendingLatestFrame !== null,
      droppedFrameCount: this.droppedFrameCount,
    };
  }

  async handleShellRequest(op: string, rawArgs: unknown): Promise<unknown> {
    const args =
      rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

    switch (op) {
      case 'browser.hostMode': {
        return await this.resolveHostMode();
      }

      case 'browser.setDownloadPolicy': {
        if (args.agentOwned !== undefined && typeof args.agentOwned !== 'boolean') {
          throw new Error('browser shell op argument agentOwned must be a boolean');
        }
        if (args.artifactDir !== undefined && args.artifactDir !== null && typeof args.artifactDir !== 'string') {
          throw new Error('browser shell op argument artifactDir must be a string or null');
        }
        const agentOwned = typeof args.agentOwned === 'boolean' ? args.agentOwned : args.allow === true;
        const artifactDir =
          typeof args.artifactDir === 'string' && args.artifactDir.trim() !== ''
            ? args.artifactDir.trim()
            : null;
        const quarantineDir = this.ensureQuarantineDir(artifactDir);
        this.downloadPolicy = { agentOwned, artifactDir, quarantineDir };
        if (this.surface !== null) {
          await this.surface.setDownloadPolicy(this.downloadPolicy);
        }
        return null;
      }

      case 'browser.cancelDownload': {
        const { savePath, url, filename } = args;
        if (!this.surface || typeof savePath !== 'string' || !savePath
          || (url != null && typeof url !== 'string') || (filename != null && typeof filename !== 'string')) {
          return { cancelled: false };
        }
        const guid = basename(savePath);
        const owner = this.downloadOwners.get(guid);
        if (!owner || owner.savePath !== savePath || owner.generation !== this.surfaceGeneration
          || (args.nativeDownloadId != null && args.nativeDownloadId !== guid)
          || (args.browserSessionId != null && args.browserSessionId !== owner.browserSessionId)) {
          return { cancelled: false };
        }
        return { cancelled: await this.surface.cancelDownload({ guid, url, filename, savePath }) };
      }

      case 'browser.createContentWindow': {
        this.cancelReconnectTimer();
        this.surfaceGeneration += 1;
        const sessionCandidate =
          typeof args.browserSessionId === 'string' && args.browserSessionId.trim() !== ''
            ? args.browserSessionId.trim()
            : typeof args.sessionId === 'string' && args.sessionId.trim() !== ''
              ? args.sessionId.trim()
              : null;
        this.activeBrowserSessionId = sessionCandidate;
        this.resetScreencastBackpressure();
        const createOptions: BrowserSurfaceCreateOptions = {
          url: requireString(args, 'url'),
          title: typeof args.title === 'string' ? args.title : 'Browser',
          width: typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : DEFAULT_VIEWPORT_WIDTH,
          height: typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : DEFAULT_VIEWPORT_HEIGHT,
          focused: args.focused !== false,
          profileDir: typeof args.profileDir === 'string' ? args.profileDir : '',
          initializationScript: typeof args.initializationScript === 'string' ? args.initializationScript : '',
          ...(typeof args.headless === 'boolean' ? { headless: args.headless } : {}),
        };
        const surface = await this.ensureSurface(createOptions.profileDir);
        const attemptedEndpoint = this.surfaceEndpoint ?? '';
        try {
          if (this.agentNavigationPolicy !== null) {
            await surface.setAgentNavigationPolicy(this.agentNavigationPolicy);
          }
          if (this.downloadPolicy !== null) {
            await surface.setDownloadPolicy(this.downloadPolicy);
          }
          await this.syncLocalAccessGrantsToSurface(surface);
          await surface.createContentWindow(createOptions);
          this.lastCreateOptions = { ...createOptions };
          this.reconnectAttempt = 0;
          await this.startSurfaceScreencast(surface);
          return null;
        } catch (error) {
          this.detachSurface(surface);
          try {
            await surface.destroyContentWindow();
          } catch (destroyError) {
            this.log(
              `[web-browser] cleanup after createContentWindow failure ignored: ${destroyError instanceof Error ? destroyError.message : String(destroyError)}`,
            );
          }
          if (error instanceof Error && /^navigation_blocked:/i.test(error.message)) {
            throw error;
          }
          throw classifyCdpConnectionError(error, attemptedEndpoint, this.autoLaunch);
        }
      }

      case 'browser.destroyContentWindow': {
        return this.destroySurface();
      }

      case 'browser.navigate': {
        await this.requireActiveSurface().navigate(requireString(args, 'url'));
        return null;
      }

      case 'browser.goBack': {
        await this.requireActiveSurface().goBack();
        return null;
      }

      case 'browser.goForward': {
        await this.requireActiveSurface().goForward();
        return null;
      }

      case 'browser.reload': {
        await this.requireActiveSurface().reload();
        return null;
      }

      case 'browser.snapshot': {
        const snapshotOptions: { interactiveOnly: boolean; maxChars?: number; diff?: boolean; selector?: string } = {
          interactiveOnly: args.interactiveOnly !== false,
        };
        if (typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)) {
          snapshotOptions.maxChars = args.maxChars;
        }
        if (typeof args.diff === 'boolean') {
          snapshotOptions.diff = args.diff;
        }
        if (typeof args.selector === 'string' && args.selector.trim() !== '') {
          snapshotOptions.selector = args.selector;
        }
        return this.requireActiveSurface().snapshot(snapshotOptions);
      }

      case 'browser.screenshot': {
        const shotOptions: BrowserScreenshotOptions = {};
        if (typeof args.fullPage === 'boolean') shotOptions.fullPage = args.fullPage;
        if (typeof args.annotate === 'boolean') shotOptions.annotate = args.annotate;
        if (typeof args.maxWidth === 'number' && Number.isFinite(args.maxWidth)) shotOptions.maxWidth = args.maxWidth;
        if (typeof args.quality === 'number' && Number.isFinite(args.quality)) shotOptions.quality = args.quality;
        if (
          Array.isArray(args.region) &&
          args.region.length === 4 &&
          args.region.every((v) => typeof v === 'number' && Number.isFinite(v))
        ) {
          shotOptions.region = args.region as [number, number, number, number];
        }
        return this.requireActiveSurface().screenshot(shotOptions);
      }

      case 'browser.click': {
        const surface = this.requireActiveSurface();
        const clickOptions: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' } = {};
        if (typeof args.doubleClick === 'boolean') clickOptions.doubleClick = args.doubleClick;
        const button = parseMouseButton(args.button);
        if (button !== undefined) clickOptions.button = button;
        if (typeof args.ref === 'string') {
          return surface.click(args.ref, clickOptions);
        }
        if (args.x !== undefined || args.y !== undefined) {
          return surface.clickAt(
            requireFiniteNumber(args.x, 'x'),
            requireFiniteNumber(args.y, 'y'),
            clickOptions,
          );
        }
        throw new Error('browser shell op argument ref must be a string or x/y must be finite numbers');
      }

      case 'browser.typeText': {
        const ref = requireString(args, 'ref');
        const text = requireString(args, 'text');
        const typeOptions: { clear?: boolean; submit?: boolean } = {};
        if (typeof args.clear === 'boolean') typeOptions.clear = args.clear;
        if (typeof args.submit === 'boolean') typeOptions.submit = args.submit;
        return this.requireActiveSurface().typeText(ref, text, typeOptions);
      }

      case 'browser.hover': {
        const target: BrowserTarget =
          typeof args.ref === 'string'
            ? { ref: args.ref }
            : { x: requireFiniteNumber(args.x, 'x'), y: requireFiniteNumber(args.y, 'y') };
        return this.requireActiveSurface().hover(target);
      }

      case 'browser.pressKey': {
        const key = requireString(args, 'key');
        const modifiers = args.modifiers !== undefined ? parseStringArray(args.modifiers, 'modifiers') : undefined;
        return this.requireActiveSurface().pressKey(key, modifiers);
      }

      case 'browser.selectOption': {
        const ref = requireString(args, 'ref');
        const values =
          args.values !== undefined
            ? parseStringArray(args.values, 'values')
            : typeof args.value === 'string'
              ? [args.value]
              : (() => {
                  throw new Error('browser shell op argument values must be an array of strings');
                })();
        return this.requireActiveSurface().selectOption(ref, values);
      }

      case 'browser.waitFor': {
        const waitOptions: BrowserWaitOptions = {};
        if (typeof args.text === 'string') waitOptions.text = args.text;
        if (typeof args.selector === 'string') waitOptions.selector = args.selector;
        if (
          args.loadState === 'load' ||
          args.loadState === 'domcontentloaded' ||
          args.loadState === 'networkidle' ||
          args.loadState === 'stable'
        ) {
          waitOptions.loadState = args.loadState;
        } else if (args.loadState !== undefined) {
          throw new Error('browser shell op argument loadState must be load, domcontentloaded, networkidle, or stable');
        }
        if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
          waitOptions.timeoutMs = args.timeoutMs;
        }
        return this.requireActiveSurface().waitFor(waitOptions);
      }

      case 'browser.waitForStability': {
        const stabilityOptions: { timeoutMs?: number; quietMs?: number } = {};
        if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
          stabilityOptions.timeoutMs = args.timeoutMs;
        }
        if (typeof args.quietMs === 'number' && Number.isFinite(args.quietMs)) {
          stabilityOptions.quietMs = args.quietMs;
        } else if (typeof args.networkQuietMs === 'number' && Number.isFinite(args.networkQuietMs)) {
          stabilityOptions.quietMs = args.networkQuietMs;
        }
        return this.requireActiveSurface().waitForStability(stabilityOptions);
      }

      case 'browser.extractContent': {
        if (args.selectionOnly === true) {
          return this.requireActiveSurface().extractContent({ selectionOnly: true });
        }
        const extractOptions: Parameters<RemoteCdpBrowserSurface['extractContent']>[0] = {};
        if (typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)) {
          extractOptions.maxChars = args.maxChars;
        }
        if (typeof args.startIndex === 'number' && Number.isFinite(args.startIndex)) {
          extractOptions.startIndex = args.startIndex;
        }
        if (
          args.mode === 'article' ||
          args.mode === 'table' ||
          args.mode === 'list' ||
          args.mode === 'formula' ||
          args.mode === 'metadata' ||
          args.mode === 'pdf_bytes'
        ) {
          extractOptions.mode = args.mode;
        }
        return this.requireActiveSurface().extractContent(extractOptions);
      }

      case 'browser.handleDialog': {
        return this.requireActiveSurface().handleDialog({
          accept: args.accept !== false,
          ...(typeof args.promptText === 'string' ? { promptText: args.promptText } : {}),
        });
      }

      case 'browser.highlightRef':
      case 'browser.highlightNode': {
        return this.requireActiveSurface().highlightNode({
          ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
          ...(typeof args.backendNodeId === 'number' && Number.isFinite(args.backendNodeId)
            ? { backendNodeId: args.backendNodeId }
            : {}),
          ...(typeof args.durationMs === 'number' && Number.isFinite(args.durationMs)
            ? { durationMs: args.durationMs }
            : {}),
        });
      }

      case 'browser.hideHighlight': {
        if (this.surface !== null) {
          await this.surface.hideHighlight();
        }
        return null;
      }

      case 'browser.verifyRefSemantics': {
        return this.requireActiveSurface().verifyRefSemantics({
          ref: requireString(args, 'ref'),
          expectedRole: requireString(args, 'expectedRole'),
          expectedName: requireString(args, 'expectedName'),
        });
      }

      case 'browser.hasNewModalDialog': {
        const prevDialogCount =
          args.prevDialogCount === undefined
            ? 0
            : requireFiniteNumber(args.prevDialogCount, 'prevDialogCount');
        return this.requireActiveSurface().hasNewModalDialog(prevDialogCount);
      }

      case 'browser.captureRegion': {
        const rectSource = args.rect !== undefined ? args.rect : args;
        const rect = parseRect(rectSource, 'rect');
        const regionOptions: { quality?: number; maxWidth?: number } = {};
        if (typeof args.quality === 'number' && Number.isFinite(args.quality)) {
          regionOptions.quality = args.quality;
        }
        if (typeof args.maxWidth === 'number' && Number.isFinite(args.maxWidth)) {
          regionOptions.maxWidth = args.maxWidth;
        }
        return this.requireActiveSurface().captureRegion(rect, regionOptions);
      }

      case 'browser.getNodeForLocation': {
        return this.requireActiveSurface().getNodeForLocation(
          requireFiniteNumber(args.x, 'x'),
          requireFiniteNumber(args.y, 'y'),
        );
      }

      case 'browser.setModalPlaceholder': {
        return { applied: false, reason: 'webui_unsupported' };
      }

      case 'browser.grantLocalAccess': {
        const origin = requireString(args, 'origin');
        const rawScope = requireString(args, 'scope');
        let resolvedScope: LocalAccessScope;
        if (rawScope === 'loopback' || rawScope === 'local') {
          resolvedScope = rawScope;
        } else if (rawScope === 'session' || rawScope === 'once') {
          resolvedScope = isLoopbackOriginHost(origin) ? 'loopback' : 'local';
        } else {
          throw new Error('browser shell op argument scope must be loopback, local, session, or once');
        }
        if (this.surface !== null) {
          const result = await this.surface.grantLocalAccess(origin, resolvedScope);
          const grantedOrigin =
            result !== null && typeof result === 'object' && !Array.isArray(result) && typeof result.origin === 'string'
              ? result.origin
              : origin;
          this.localAccessGrants.set(grantedOrigin, resolvedScope);
          if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
            return { ...(result as Record<string, unknown>), origin: grantedOrigin, grantedOrigin };
          }
          return result;
        }
        this.localAccessGrants.set(origin, resolvedScope);
        return { ok: true, origin, grantedOrigin: origin, scope: resolvedScope };
      }

      case 'browser.revokeLocalAccess': {
        const origin = requireString(args, 'origin');
        const removedFromBridge = this.localAccessGrants.delete(origin);
        if (this.surface !== null) {
          const removedFromSurface = await this.surface.revokeLocalAccess(origin);
          return removedFromSurface || removedFromBridge;
        }
        return removedFromBridge;
      }

      case 'browser.listLocalAccessGrants': {
        if (this.surface !== null) {
          return this.surface.listLocalAccessGrants();
        }
        return Array.from(this.localAccessGrants.entries()).map(([origin, scope]) => ({ origin, scope }));
      }

      case 'browser.videoControl': {
        const rawAction = args.action === undefined ? 'inspect' : requireString(args, 'action');
        const allowedActions = ['inspect', 'seek', 'set_rate', 'toggle_play', 'play', 'pause'] as const;
        if (!(allowedActions as readonly string[]).includes(rawAction)) {
          throw new Error(
            'browser shell op argument action must be inspect, seek, set_rate, toggle_play, play, or pause',
          );
        }
        const controlOpts: NonNullable<Parameters<RemoteCdpBrowserSurface['videoControl']>[0]> = {
          action: rawAction as NonNullable<Parameters<RemoteCdpBrowserSurface['videoControl']>[0]>['action'],
        };
        if (args.timeSec !== undefined) {
          controlOpts.timeSec = requireFiniteNumber(args.timeSec, 'timeSec');
        } else if (rawAction === 'seek') {
          throw new Error('browser shell op argument timeSec must be a finite number for seek');
        }
        if (args.playbackRate !== undefined) {
          controlOpts.playbackRate = requireFiniteNumber(args.playbackRate, 'playbackRate');
        } else if (rawAction === 'set_rate') {
          throw new Error('browser shell op argument playbackRate must be a finite number for set_rate');
        }
        return this.requireActiveSurface().videoControl(controlOpts);
      }

      case 'browser.captureVideoMoment': {
        const momentOpts: NonNullable<Parameters<RemoteCdpBrowserSurface['captureVideoMoment']>[0]> = {};
        if (typeof args.hideOverlayChrome === 'boolean') {
          momentOpts.hideOverlayChrome = args.hideOverlayChrome;
        }
        if (typeof args.quality === 'number' && Number.isFinite(args.quality)) {
          momentOpts.quality = args.quality;
        }
        if (typeof args.maxWidth === 'number' && Number.isFinite(args.maxWidth)) {
          momentOpts.maxWidth = args.maxWidth;
        }
        return this.requireActiveSurface().captureVideoMoment(momentOpts);
      }

      case 'browser.screencastAck': {
        const sessionId =
          typeof args.browserSessionId === 'string' && args.browserSessionId.trim() !== ''
            ? args.browserSessionId.trim()
            : typeof args.sessionId === 'string' && args.sessionId.trim() !== ''
              ? args.sessionId.trim()
              : undefined;
        if (typeof args.frameSeq === 'number' && Number.isFinite(args.frameSeq)) {
          this.ackScreencastFrame(args.frameSeq, sessionId);
          return null;
        }
        if (typeof args.timestamp === 'number' && Number.isFinite(args.timestamp)) {
          this.ackScreencastFrame(this.lastSentFrameSeq, sessionId);
          return null;
        }
        return null;
      }

      case 'browser.setInputFiles': {
        return this.requireActiveSurface().setInputFiles(
          requireString(args, 'ref'),
          args.files as Parameters<RemoteCdpBrowserSurface['setInputFiles']>[1],
        );
      }

      case 'browser.scroll': {
        return this.requireActiveSurface().scroll({
          direction: typeof args.direction === 'string' ? args.direction : null,
          amount: typeof args.amount === 'number' && Number.isFinite(args.amount) ? args.amount : null,
          ref: typeof args.ref === 'string' ? args.ref : null,
        });
      }

      case 'browser.listTabs': {
        return this.requireActiveSurface().listTabs();
      }

      case 'browser.newTab': {
        const url = typeof args.url === 'string' && args.url.trim() !== '' ? args.url : 'about:blank';
        return this.requireActiveSurface().newTab(url);
      }

      case 'browser.switchTab': {
        return this.requireActiveSurface().switchTab(requireString(args, 'tabId'));
      }

      case 'browser.closeTab': {
        return this.requireActiveSurface().closeTab(requireString(args, 'tabId'));
      }

      case 'browser.consoleLogs': {
        const logOptions: { level?: string; limit?: number } = {};
        if (typeof args.level === 'string') logOptions.level = args.level;
        if (typeof args.limit === 'number' && Number.isFinite(args.limit)) logOptions.limit = args.limit;
        return this.requireActiveSurface().consoleLogs(logOptions);
      }

      case 'browser.networkLogs': {
        const logOptions: { statusMin?: number; limit?: number } = {};
        if (typeof args.statusMin === 'number' && Number.isFinite(args.statusMin)) logOptions.statusMin = args.statusMin;
        if (typeof args.limit === 'number' && Number.isFinite(args.limit)) logOptions.limit = args.limit;
        return this.requireActiveSurface().networkLogs(logOptions);
      }

      case 'browser.remoteInput': {
        const event = parseRemoteInputEvent(args);
        await this.requireActiveSurface().remoteInput(event);
        return null;
      }

      case 'browser.setAgentNavigationPolicy': {
        const policy: AgentNavigationPolicy = {
          agentPrivateNetworkGuard: args.agentPrivateNetworkGuard === true,
          agentAllowInsecureHttp: args.agentAllowInsecureHttp === true,
        };
        this.agentNavigationPolicy = policy;
        if (this.surface !== null) {
          await this.surface.setAgentNavigationPolicy(policy);
        }
        return null;
      }

      case 'browser.resolveAgentHost': {
        const host = requireString(args, 'host');
        return this.resolveHostAddresses(host);
      }

      case 'browser.setContentBounds': {
        const bounds = parseRect(args, 'bounds');
        if (this.surface !== null) {
          await this.surface.setContentBounds(bounds);
        }
        return null;
      }

      case 'browser.setContentOcclusions': {
        const occlusions = parseRectList(args.occlusions, 'occlusions');
        const inputOcclusions = parseRectList(args.inputOcclusions, 'inputOcclusions');
        if (this.surface !== null) {
          await this.surface.setContentOcclusions(occlusions, inputOcclusions);
        }
        return null;
      }

      case 'browser.setContentVisibility': {
        if (this.surface !== null) {
          await this.surface.setContentVisibility(args.visible === true, args.focus === true);
        }
        return null;
      }

      case 'browser.focusContentWindow': {
        if (this.surface !== null) {
          await this.surface.focusContentWindow();
        }
        return null;
      }

      case 'browser.releaseContentFocus': {
        if (this.surface !== null) {
          await this.surface.releaseContentFocus();
        }
        return null;
      }

      case 'browser.mainViewportSize': {
        if (this.surface !== null) {
          return this.surface.mainViewportSize();
        }
        return { width: DEFAULT_VIEWPORT_WIDTH, height: DEFAULT_VIEWPORT_HEIGHT };
      }

      case 'browser.promoteToInteractive': {
        return { promoted: false, headless: this.launchedProcess !== null };
      }

      default:
        throw new Error(`unknown browser shell op in WebUI: ${op}`);
    }
  }

  async invalidateSurface(): Promise<void> {
    this.surfaceGeneration += 1;
    this.cancelReconnectTimer();
    this.lastCreateOptions = null;
    await this.destroySurface();
    await this.stopLaunchedProcess();
  }

  async dispose(): Promise<void> {
    this.surfaceGeneration += 1;
    this.cancelReconnectTimer();
    this.lastCreateOptions = null;
    await this.destroySurface();
    await this.stopLaunchedProcess();
  }

  private async syncLocalAccessGrantsToSurface(surface: RemoteCdpBrowserSurface): Promise<void> {
    for (const [origin, scope] of this.localAccessGrants.entries()) {
      await surface.grantLocalAccess(origin, scope);
    }
  }

  private requireActiveSurface(): RemoteCdpBrowserSurface {
    if (this.surface === null) {
      throw new Error('Remote CDP browser session is not open');
    }
    return this.surface;
  }

  private ensureQuarantineDir(artifactDir: string | null): string {
    const resolvedDir =
      artifactDir !== null && artifactDir.trim() !== ''
        ? `${artifactDir.trim().replace(/[\\/]+$/, '')}-quarantine`
        : this.quarantineRootDir?.trim() || join(tmpdir(), `ds-browser-cdp-quarantine-${process.pid}`);
    try {
      mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      this.log(
        `[web-browser] failed to mkdir quarantineDir (${resolvedDir}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return resolvedDir;
  }

  private unlinkQuarantineFileIfContained(candidatePath: string): void {
    const activeQuarantine = this.downloadPolicy?.quarantineDir ?? this.quarantineRootDir ?? null;
    const roots = [
      activeQuarantine,
      join(tmpdir(), `ds-browser-cdp-quarantine-${process.pid}`),
    ].filter((dir): dir is string => typeof dir === 'string' && dir.trim() !== '');
    try {
      const resolvedFile = resolve(candidatePath);
      const insideQuarantine = roots.some(root => {
        const resolvedRoot = resolve(root);
        const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
        return resolvedFile.startsWith(prefix);
      });
      if (insideQuarantine && existsSync(resolvedFile)) {
        unlinkSync(resolvedFile);
      }
    } catch (err) {
      this.log(`[web-browser] failed to unlink quarantined download (${candidatePath}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async ensureSurface(requestedProfileDir: string): Promise<RemoteCdpBrowserSurface> {
    const endpoint = await this.resolveCdpEndpoint(requestedProfileDir);
    if (this.surface !== null) {
      if (this.surfaceEndpoint === endpoint && this.surface.hasContentWindow()) {
        return this.surface;
      }
      await this.destroySurface({ preserveSessionMetadata: true });
    }
    if (this.launchedProcess !== null && endpoint !== this.launchedEndpoint) {
      await this.stopLaunchedProcess();
    }
    const defaultQuarantineDir = this.downloadPolicy?.quarantineDir ?? this.ensureQuarantineDir(null);
    const surfaceOptions: RemoteCdpSurfaceOptions = {
      endpoint,
      quarantineDir: defaultQuarantineDir,
      resolveAgentHost: async (host) => {
        const answer = await this.resolveHostAddresses(host);
        if ('error' in answer) return answer.error;
        const parsedAddresses = [];
        for (const raw of answer.addresses) {
          const parsed = parseIp(raw);
          if (parsed === null) {
            return `DNS resolution failed: unexpected address ${JSON.stringify(raw)}`;
          }
          parsedAddresses.push(parsed);
        }
        return parsedAddresses;
      },
      onDisconnected: (reason) => {
        if (this.surface === surface) this.handleSurfaceDisconnected(endpoint, reason);
      },
      onDialogOpening: (dialog) => {
        this.onNativeEvent?.(BROWSER_JAVASCRIPT_DIALOG_EVENT, {
          ...dialog,
          ...(this.activeBrowserSessionId ? { browserSessionId: this.activeBrowserSessionId } : {}),
        });
      },
      log: (level, message) => {
        if (level === 'warn' || level === 'error') {
          this.log(`[web-browser:${level}] ${message}`);
        }
      },
    };
    const surface = this.surfaceFactory
      ? this.surfaceFactory(surfaceOptions)
      : new RemoteCdpBrowserSurface(surfaceOptions);

    this.detachSurface(this.surface);
    this.unsubscribeSurface = surface.subscribe({
      pageFinished: (url) => {
        this.onNativeEvent?.(BROWSER_PAGE_FINISHED_EVENT, { url });
      },
      titleChanged: (title, url) => {
        this.onNativeEvent?.(BROWSER_TITLE_CHANGED_EVENT, { title, url });
      },
      navigationBlocked: (url, reason) => {
        this.onNativeEvent?.(BROWSER_NAVIGATION_BLOCKED_EVENT, { url, reason });
      },
      downloadStarted: (url, filename, savePath, meta) => {
        if (this.surface !== surface || !meta?.guid) return;
        this.downloadOwners.set(meta.guid, {
          browserSessionId: this.activeBrowserSessionId, generation: this.surfaceGeneration, url, filename, savePath,
        });
        this.onNativeEvent?.(BROWSER_DOWNLOAD_STARTED_EVENT, {
          nativeDownloadId: meta.guid,
          url,
          filename,
          savePath: savePath ?? null,
          ...(this.activeBrowserSessionId !== null ? { browserSessionId: this.activeBrowserSessionId } : {}),
        });
      },
      downloadFinished: (url, path, success, meta) => {
        if (this.surface !== surface || !meta?.guid) return;
        const owner = this.downloadOwners.get(meta.guid);
        if (!owner && meta.state !== 'blocked_executable') return;
        this.downloadOwners.delete(meta.guid);
        const browserSessionId = owner ? owner.browserSessionId : this.activeBrowserSessionId;
        if (!success && path && path === owner?.savePath) {
          this.unlinkQuarantineFileIfContained(path);
        }
        const exposedPath = success && path === owner?.savePath ? path : null;
        this.onNativeEvent?.(BROWSER_DOWNLOAD_FINISHED_EVENT, {
          nativeDownloadId: meta.guid,
          url,
          filename: meta.filename,
          path: exposedPath,
          savePath: exposedPath,
          state: meta.state,
          success,
          receivedBytes: meta.receivedBytes ?? 0,
          ...(typeof meta.totalBytes === 'number' ? { totalBytes: meta.totalBytes } : {}),
          ...(browserSessionId !== null ? { browserSessionId } : {}),
        });
      },
      tabOpened: (payload) => {
        this.onNativeEvent?.(BROWSER_TAB_OPENED_EVENT, {
          tabId: payload.tabId,
          url: payload.url,
          title: payload.title ?? null,
          openerTabId: payload.openerTabId ?? null,
          ...(this.activeBrowserSessionId !== null ? { browserSessionId: this.activeBrowserSessionId } : {}),
        });
      },
    });
    this.surface = surface;
    this.surfaceEndpoint = endpoint;
    return surface;
  }

  private async startSurfaceScreencast(surface: RemoteCdpBrowserSurface): Promise<void> {
    if (!this.onScreencastFrame) return;
    try {
      await surface.startScreencast((frame: BrowserScreencastFrame) => {
        this.emitOrBufferScreencastFrame({
          data: frame.dataBase64,
          mimeType: frame.mimeType,
          width: frame.width,
          height: frame.height,
          timestamp: frame.timestamp ?? Date.now(),
          ...(this.activeBrowserSessionId !== null ? { browserSessionId: this.activeBrowserSessionId } : {}),
        });
      });
    } catch (error) {
      this.log(`[web-browser] screencast start skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private resetScreencastBackpressure(): void {
    this.lastSentFrameSeq = 0;
    this.lastAckedFrameSeq = 0;
    this.pendingLatestFrame = null;
    this.droppedFrameCount = 0;
  }

  private emitOrBufferScreencastFrame(frame: Omit<WebScreencastPayload, 'frameSeq'>): void {
    if (!this.onScreencastFrame) return;
    if (this.lastSentFrameSeq - this.lastAckedFrameSeq >= this.maxInFlightFrames) {
      if (this.pendingLatestFrame !== null) {
        this.droppedFrameCount += 1;
      }
      this.pendingLatestFrame = frame;
      return;
    }
    this.lastSentFrameSeq += 1;
    this.onScreencastFrame({
      ...frame,
      frameSeq: this.lastSentFrameSeq,
    });
  }

  private flushPendingScreencastFrame(): void {
    if (!this.onScreencastFrame || this.pendingLatestFrame === null) return;
    if (this.lastSentFrameSeq - this.lastAckedFrameSeq >= this.maxInFlightFrames) return;
    const next = this.pendingLatestFrame;
    this.pendingLatestFrame = null;
    this.lastSentFrameSeq += 1;
    this.onScreencastFrame({
      ...next,
      frameSeq: this.lastSentFrameSeq,
    });
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private handleSurfaceDisconnected(endpoint: string, reason: string): void {
    this.detachSurface(this.surface);
    this.resetScreencastBackpressure();

    const canReconnect =
      this.reconnectEnabled &&
      this.lastCreateOptions !== null &&
      this.reconnectAttempt < this.reconnectMaxAttempts;

    if (!canReconnect) {
      this.onSurfaceDisconnected?.({
        ...(this.activeBrowserSessionId !== null ? { browserSessionId: this.activeBrowserSessionId } : {}),
        endpoint,
        reason,
        reconnecting: false,
        attempt: this.reconnectAttempt,
        maxAttempts: this.reconnectMaxAttempts,
        nextRetryMs: null,
      });
      return;
    }

    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    const attempt = this.reconnectAttempt;

    this.onSurfaceDisconnected?.({
      ...(this.activeBrowserSessionId !== null ? { browserSessionId: this.activeBrowserSessionId } : {}),
      endpoint,
      reason,
      reconnecting: true,
      attempt,
      maxAttempts: this.reconnectMaxAttempts,
      nextRetryMs: delayMs,
    });

    const expectedGeneration = this.surfaceGeneration;
    this.cancelReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptReconnect(endpoint, attempt, expectedGeneration);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async attemptReconnect(
    previousEndpoint: string,
    attempt: number,
    expectedGeneration: number,
  ): Promise<void> {
    const isStale = (): boolean =>
      this.lastCreateOptions === null || this.surfaceGeneration !== expectedGeneration;
    if (isStale()) return;
    const createOptions = { ...this.lastCreateOptions! };

    let createdSurface: RemoteCdpBrowserSurface | null = null;
    const discardOrphanSurface = async (surface: RemoteCdpBrowserSurface | null): Promise<void> => {
      if (surface === null) return;
      this.detachSurface(surface);
      try {
        await surface.destroyContentWindow();
      } catch (destroyError) {
        this.log(
          `[web-browser] stale reconnect surface cleanup ignored: ${destroyError instanceof Error ? destroyError.message : String(destroyError)}`,
        );
      }
    };

    try {
      const surface = await this.ensureSurface(createOptions.profileDir);
      createdSurface = surface;
      if (isStale()) {
        await discardOrphanSurface(surface);
        return;
      }
      const activeEndpoint = this.surfaceEndpoint ?? previousEndpoint;
      if (this.agentNavigationPolicy !== null) {
        await surface.setAgentNavigationPolicy(this.agentNavigationPolicy);
        if (isStale()) {
          await discardOrphanSurface(surface);
          return;
        }
      }
      if (this.downloadPolicy !== null) {
        await surface.setDownloadPolicy(this.downloadPolicy);
        if (isStale()) {
          await discardOrphanSurface(surface);
          return;
        }
      }
      await this.syncLocalAccessGrantsToSurface(surface);
      if (isStale()) {
        await discardOrphanSurface(surface);
        return;
      }
      await surface.createContentWindow(createOptions);
      if (isStale()) {
        await discardOrphanSurface(surface);
        return;
      }
      await this.startSurfaceScreencast(surface);
      if (isStale()) {
        await discardOrphanSurface(surface);
        return;
      }
      this.reconnectAttempt = 0;
      this.onSurfaceReconnected?.({
        ...(this.activeBrowserSessionId !== null ? { browserSessionId: this.activeBrowserSessionId } : {}),
        endpoint: activeEndpoint,
        attempt,
      });
    } catch (error) {
      if (isStale()) {
        await discardOrphanSurface(createdSurface);
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      this.log(`[web-browser] reconnect attempt ${attempt}/${this.reconnectMaxAttempts} failed: ${reason}`);
      this.handleSurfaceDisconnected(previousEndpoint, reason);
    }
  }

  private detachSurface(surface: RemoteCdpBrowserSurface | null): void {
    if (!surface || this.surface !== surface) return;
    this.surface = null;
    this.surfaceEndpoint = null;
    this.unsubscribeSurface?.();
    this.unsubscribeSurface = null;

    // Drain before notifying listeners. A lost connection cannot confirm cancellation or file ownership.
    const pending = [...this.downloadOwners];
    this.downloadOwners.clear();
    for (const [nativeDownloadId, { browserSessionId, url, filename }] of pending) {
      try {
        this.onNativeEvent?.(BROWSER_DOWNLOAD_FINISHED_EVENT, {
          nativeDownloadId, url, filename, path: null, savePath: null,
          state: 'interrupted', success: false, receivedBytes: 0,
          ...(browserSessionId !== null ? { browserSessionId } : {}),
        });
      } catch {
        this.log('[web-browser] interrupted download notification failed');
      }
    }
  }

  private async destroySurface(options?: { preserveSessionMetadata?: boolean }): Promise<boolean> {
    const hadSession = this.lastCreateOptions !== null;
    if (!options?.preserveSessionMetadata) {
      this.surfaceGeneration += 1;
      this.cancelReconnectTimer();
      this.lastCreateOptions = null;
      this.activeBrowserSessionId = null;
      this.reconnectAttempt = 0;
    }
    this.resetScreencastBackpressure();
    const surface = this.surface;
    if (surface === null) return hadSession;
    this.detachSurface(surface);
    try {
      return await surface.destroyContentWindow();
    } catch (error) {
      this.log(`[web-browser] destroyContentWindow error: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private async resolveCdpEndpoint(requestedProfileDir: string): Promise<string> {
    if (this.configuredCdpUrl !== '') {
      return assertLoopbackCdpEndpoint(this.configuredCdpUrl, 'DS_BROWSER_CDP_URL');
    }
    if (this.resolveConfiguredCdpUrl !== undefined) {
      let dynamicUrl = '';
      try {
        dynamicUrl = (await this.resolveConfiguredCdpUrl())?.trim() ?? '';
      } catch (error) {
        this.log(
          `[web-browser] failed to resolve configured CDP URL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (dynamicUrl !== '') {
        return assertLoopbackCdpEndpoint(dynamicUrl, 'desktop.workbenchBrowserCdpUrl');
      }
    }
    if (this.launchedEndpoint !== null && this.launchedProcess !== null && this.launchedProcess.exitCode === null) {
      return this.launchedEndpoint;
    }
    if (!this.autoLaunch) {
      throw unconfiguredCdpError();
    }
    if (this.launchingPromise !== null) {
      return this.launchingPromise;
    }
    const binary = findLocalChromiumBinary(this.chromiumBinaryPath);
    if (binary === null) {
      const searched = this.chromiumBinaryPath?.trim()
        ? [this.chromiumBinaryPath.trim()]
        : candidateChromiumBinaries();
      throw autoLaunchBinaryMissingError(searched);
    }
    const launchPromise = this.launchHeadlessChromium(binary, requestedProfileDir).finally(() => {
      if (this.launchingPromise === launchPromise) {
        this.launchingPromise = null;
      }
    });
    this.launchingPromise = launchPromise;
    return launchPromise;
  }

  private launchHeadlessChromium(binary: string, requestedProfileDir: string): Promise<string> {
    const profileDir =
      requestedProfileDir.trim() !== ''
        ? requestedProfileDir.trim()
        : this.profileRootDir ?? join(process.cwd(), '.browser-remote-profile');
    mkdirSync(profileDir, { recursive: true });

    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-gpu',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--enforce-webrtc-ip-permission-check',
      'about:blank',
    ];

    this.log(`[web-browser] auto-launching headless Chromium (${binary})`);
    const child = spawn(binary, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    this.launchedProcess = child;

    return new Promise<string>((resolveEndpoint, rejectEndpoint) => {
      let settled = false;
      let stderrBuf = '';

      const cleanupStartupListeners = () => {
        child.stderr?.off('data', onData);
        child.off('exit', onStartupExit);
        child.off('error', onError);
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupStartupListeners();
        void this.stopLaunchedProcess();
        rejectEndpoint(error);
      };

      const succeed = (wsUrl: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupStartupListeners();
        this.launchedEndpoint = wsUrl;
        child.once('exit', () => {
          if (this.launchedProcess === child) {
            this.launchedProcess = null;
            this.launchedEndpoint = null;
          }
        });
        resolveEndpoint(wsUrl);
      };

      const onData = (chunk: Buffer | string) => {
        stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const match = /DevTools listening on (wss?:\/\/[^\s]+)/.exec(stderrBuf);
        if (match && match[1]) {
          succeed(match[1]);
        }
      };

      const onStartupExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.launchedProcess === child) {
          this.launchedProcess = null;
          this.launchedEndpoint = null;
        }
        const message =
          `Auto-launched Chromium exited before exposing a CDP endpoint (code=${String(code)}, signal=${String(signal)}). `
          + 'Check DS_BROWSER_AUTO_LAUNCH=1 environment permissions or specify DS_BROWSER_CDP_URL.';
        fail(
          createStructuredCdpError('CDP_AUTO_LAUNCH_FAILED', message, {
            binary,
            exitCode: code,
            signal,
            autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
            envVar: 'DS_BROWSER_CDP_URL',
            hints: [
              'Ensure the Chromium binary can run headless in this environment (e.g. sandbox/shared memory limits)',
              'Or launch Chrome manually with --remote-debugging-port=9222 and set DS_BROWSER_CDP_URL',
            ],
          }),
        );
      };

      const onError = (error: Error) => {
        if (this.launchedProcess === child) {
          this.launchedProcess = null;
          this.launchedEndpoint = null;
        }
        const message =
          `Failed to auto-launch Chromium (${binary}): ${error.message}. `
          + 'Verify DS_BROWSER_CHROMIUM_PATH or disable DS_BROWSER_AUTO_LAUNCH=1 and set DS_BROWSER_CDP_URL.';
        fail(
          createStructuredCdpError('CDP_AUTO_LAUNCH_FAILED', message, {
            binary,
            cause: error.message,
            autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
            binaryPathEnv: 'DS_BROWSER_CHROMIUM_PATH',
            envVar: 'DS_BROWSER_CDP_URL',
            hints: [
              'Verify execute permissions on the Chromium binary',
              'Or set DS_BROWSER_CDP_URL to an externally managed Chromium CDP endpoint',
            ],
          }),
        );
      };

      const timer = setTimeout(() => {
        const message =
          `Timed out after ${CHROMIUM_LAUNCH_TIMEOUT_MS}ms waiting for auto-launched Chromium CDP endpoint (DS_BROWSER_AUTO_LAUNCH=1).`;
        fail(
          createStructuredCdpError('CDP_AUTO_LAUNCH_TIMEOUT', message, {
            binary,
            timeoutMs: CHROMIUM_LAUNCH_TIMEOUT_MS,
            autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
            envVar: 'DS_BROWSER_CDP_URL',
            hints: [
              'Check if Chromium is blocked by OS firewall/sandbox dialogs on first launch',
              'Or start Chrome manually with --remote-debugging-port=9222 and set DS_BROWSER_CDP_URL',
            ],
          }),
        );
      }, CHROMIUM_LAUNCH_TIMEOUT_MS);
      timer.unref?.();

      child.stderr?.on('data', onData);
      child.once('exit', onStartupExit);
      child.once('error', onError);
    });
  }

  private async stopLaunchedProcess(): Promise<void> {
    const child = this.launchedProcess;
    this.launchedProcess = null;
    this.launchedEndpoint = null;
    if (child === null || child.exitCode !== null) return;

    await new Promise<void>((resolveStop) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(forceTimer);
        child.off('exit', finish);
        child.off('close', finish);
        resolveStop();
      };

      const forceTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch (error) {
            this.log(`[web-browser] SIGKILL Chromium ignored: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        finish();
      }, 2_000);
      forceTimer.unref?.();

      child.once('exit', finish);
      child.once('close', finish);
      try {
        child.kill('SIGTERM');
      } catch (error) {
        this.log(`[web-browser] failed to terminate Chromium process: ${error instanceof Error ? error.message : String(error)}`);
        finish();
      }
    });
  }

  private async resolveHostAddresses(host: string): Promise<{ addresses: string[] } | { error: string }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const records = await Promise.race([
        lookup(host, { all: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('DNS resolution timed out')), DNS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      return { addresses: records.map((record) => record.address) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}
