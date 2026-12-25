/**
 * Portable CDP transport contract, domain allowlist, bounded ring buffer, and geometry/media helpers.
 * Zero Electron imports and zero Node.js imports/globals.
 */

export const CDP_PROTOCOL_VERSION = '1.3';
export const DEFAULT_LOG_RING_CAPACITY = 50;
export const DEFAULT_MAX_SNAPSHOT_CHARS = 40_000;
export const DEFAULT_EXTRACT_MAX_CHARS = 24_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
export const MAX_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 15_000;
export const MAX_PENDING_REQUESTS = 500;
export const PENDING_REQUEST_TTL_MS = 30_000;
export const MAX_JS_DIALOG_TEXT_CHARS = 300;
export const DEFAULT_SCREENSHOT_MAX_WIDTH = 1280;
export const DEFAULT_SCREENSHOT_QUALITY = 80;
export const MAX_BASE64_UPLOAD_FILES = 20;
export const MAX_BASE64_UPLOAD_TOTAL_CHARS = 36_000_000;

/** Core CDP domains for in-process automation; dangerous domains (Storage/SystemInfo/FileSystem/etc.) excluded. */
export const CORE_ALLOWED_CDP_DOMAINS: ReadonlySet<string> = new Set([
  'Accessibility', 'DOM', 'DOMSnapshot', 'Input', 'Overlay', 'Page', 'Target', 'Runtime', 'Network',
]);

/** Alias matching historical Electron export (`ALLOWED_CDP_DOMAINS`). */
export const ALLOWED_CDP_DOMAINS: ReadonlySet<string> = CORE_ALLOWED_CDP_DOMAINS;

/** Remote WebSocket CDP allowlist: extends core domains only with off-host transport/security domains. */
export const REMOTE_ALLOWED_CDP_DOMAINS: ReadonlySet<string> = new Set([
  ...CORE_ALLOWED_CDP_DOMAINS, 'Browser', 'Emulation', 'Fetch', 'Log', 'ServiceWorker',
]);

export function extractCdpDomain(method: string): string {
  const dot = method.indexOf('.');
  return dot > 0 ? method.slice(0, dot) : '';
}

export function isAllowedCdpMethod(method: string, allowedDomains: ReadonlySet<string> = CORE_ALLOWED_CDP_DOMAINS): boolean {
  const domain = extractCdpDomain(method);
  return domain !== '' && allowedDomains.has(domain);
}

export function assertAllowedCdpMethod(method: string, allowedDomains: ReadonlySet<string> = CORE_ALLOWED_CDP_DOMAINS): void {
  const domain = extractCdpDomain(method);
  if (!allowedDomains.has(domain)) {
    throw new Error(`CDP domain "${domain || method}" is not whitelisted`);
  }
}

export interface CdpEvaluateOptions {
  sessionId?: string;
  awaitPromise?: boolean;
  contextId?: number;
}

/** Narrow transport port implemented by both Electron (`webContents.debugger`) and Remote (`WebSocket`) CDP sessions. */
export interface CdpSessionTransport {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  evaluate<T = unknown>(expression: string, options?: CdpEvaluateOptions): Promise<T | undefined>;
  log?(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

export interface CdpErrorFactory {
  createBridgeError(code: string, message: string, details?: Record<string, unknown> | null): unknown;
  createTimeoutError?(timeoutMs: number, details?: Record<string, unknown> | null): unknown;
  isBridgeError(error: unknown): boolean;
}

export interface CdpOperationContext {
  readonly transport: CdpSessionTransport;
  readonly errors: CdpErrorFactory;
  readonly defaultSessionId?: string;
  readonly platform?: string;
}

export interface CdpRefBox { x: number; y: number; w: number; h: number; }
export interface CdpCaptureRegionRect { x: number; y: number; width: number; height: number; }
export interface CdpBase64FilePayload { name: string; base64: string; mimeType?: string; lastModified?: number; }
export type CdpJavaScriptDialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';

export interface CdpRefEntry {
  ref: string;
  backendDOMNodeId: number;
  frameId?: string;
  sessionId?: string;
  role: string;
  name: string;
  box?: CdpRefBox;
}

export interface CdpJavaScriptDialogInfo {
  type: CdpJavaScriptDialogType;
  message: string;
  url: string;
  defaultPrompt?: string;
  hasBrowserHandler?: boolean;
  openedAt: number;
  autoHandled: boolean;
  handled: boolean;
  accepted?: boolean;
  promptText?: string;
}

export interface CdpHandleDialogResult {
  handled: boolean;
  accept: boolean;
  dialog: CdpJavaScriptDialogInfo | null;
  retried: boolean;
}

export interface CdpRefSemanticsCheckResult {
  ok: boolean;
  ref: string;
  expectedRole: string;
  expectedName: string;
  actualRole: string;
  actualName: string;
}

export interface CdpModalDialogDetectionResult {
  hasNewModal: boolean;
  currentCount: number;
  prevCount: number;
  dialogs: Array<{ role: string; label: string }>;
}

export interface CdpLocationNodeResult {
  found: boolean;
  x: number;
  y: number;
  backendDOMNodeId?: number;
  nodeId?: number;
  frameId?: string;
  tagName?: string;
  role?: string;
  name?: string;
  text?: string;
  box?: CdpRefBox;
  matchedRef?: string;
}

export class RingBuffer<T> {
  private readonly capacity: number;
  private readonly items: T[] = [];

  constructor(capacity = DEFAULT_LOG_RING_CAPACITY) {
    this.capacity = Math.max(1, capacity);
  }

  push(item: T): void {
    if (this.items.length >= this.capacity) this.items.shift();
    this.items.push(item);
  }

  toArray(limit?: number): T[] {
    if (limit === undefined || limit >= this.items.length) return [...this.items];
    if (limit <= 0) return [];
    return this.items.slice(this.items.length - limit);
  }

  find(predicate: (item: T) => boolean): T | undefined {
    return this.items.find(predicate);
  }

  clear(): void { this.items.length = 0; }
  get size(): number { return this.items.length; }
}

export function clampDialogText(text: string): string {
  return text.slice(0, MAX_JS_DIALOG_TEXT_CHARS);
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function quadCenter(quad: readonly number[]): { x: number; y: number } | null {
  if (quad.length < 8) return null;
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  if (xs.some((v) => !Number.isFinite(v)) || ys.some((v) => !Number.isFinite(v))) return null;
  if (Math.max(...xs) - Math.min(...xs) < 0.5 || Math.max(...ys) - Math.min(...ys) < 0.5) return null;
  const x = (xs[0]! + xs[1]! + xs[2]! + xs[3]!) / 4;
  const y = (ys[0]! + ys[1]! + ys[2]! + ys[3]!) / 4;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function quadBoundingBox(quad: readonly number[]): CdpRefBox | null {
  if (quad.length < 8) return null;
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  if (xs.some((v) => !Number.isFinite(v)) || ys.some((v) => !Number.isFinite(v))) return null;
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: Math.round(minX), y: Math.round(minY), w: Math.round(Math.max(...xs) - minX), h: Math.round(Math.max(...ys) - minY) };
}

export function mouseButtonsBitmask(button: 'left' | 'right' | 'middle'): number {
  return button === 'right' ? 2 : button === 'middle' ? 4 : 1;
}

export function formatConsoleArg(arg: Record<string, unknown>): string {
  if (typeof arg.value === 'string') return arg.value;
  if (arg.value !== undefined) {
    try { return JSON.stringify(arg.value); }
    catch { return String(arg.value); }
  }
  if (typeof arg.description === 'string') return arg.description;
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  return typeof arg.type === 'string' ? `[${arg.type}]` : '';
}

const u16be = (b: Uint8Array, o: number): number => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u32be = (b: Uint8Array, o: number): number => ((((b[o] ?? 0) << 24) >>> 0) + ((b[o + 1] ?? 0) << 16) + ((b[o + 2] ?? 0) << 8) + (b[o + 3] ?? 0));

/** Portable PNG/JPEG header dimension reader operating purely on `Uint8Array`. */
export function readImageDimensionsBytes(bytes: Uint8Array, mimeType: 'image/png' | 'image/jpeg'): { width: number; height: number } {
  if (mimeType === 'image/png' && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (mimeType === 'image/jpeg' && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length && bytes[offset] === 0xff) {
      const marker = bytes[offset + 1]!;
      const len = u16be(bytes, offset + 2);
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
        return { height: u16be(bytes, offset + 5), width: u16be(bytes, offset + 7) };
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  }
  return { width: 0, height: 0 };
}

export interface ScreenshotClipComputation {
  clip?: { x: number; y: number; width: number; height: number; scale: number };
  baseWidth: number;
  baseHeight: number;
  hasRegion: boolean;
}

export function computeScreenshotClip(options: {
  region?: readonly [number, number, number, number] | CdpCaptureRegionRect;
  viewportWidth: number;
  viewportHeight: number;
  maxWidth?: number | null;
  applyScaleToClip?: boolean;
}): ScreenshotClipComputation {
  const maxW = typeof options.maxWidth === 'number' && Number.isFinite(options.maxWidth) && options.maxWidth > 0 ? options.maxWidth : null;
  const applyScale = options.applyScaleToClip === true;
  const scaleFor = (w: number): number => (applyScale && maxW !== null && maxW < w ? maxW / w : 1);

  if (Array.isArray(options.region) && options.region.length === 4 && options.region.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    const [rx0, ry0, rx1, ry1] = options.region;
    const width = Math.max(1, Math.abs(rx1 - rx0));
    const height = Math.max(1, Math.abs(ry1 - ry0));
    return { clip: { x: Math.max(0, Math.min(rx0, rx1)), y: Math.max(0, Math.min(ry0, ry1)), width, height, scale: scaleFor(width) }, baseWidth: width, baseHeight: height, hasRegion: true };
  }
  if (options.region !== undefined && options.region !== null && !Array.isArray(options.region)) {
    const r = options.region as CdpCaptureRegionRect;
    if (Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width >= 1 && r.height >= 1) {
      return { clip: { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height, scale: scaleFor(r.width) }, baseWidth: r.width, baseHeight: r.height, hasRegion: true };
    }
  }
  if (applyScale && maxW !== null && options.viewportWidth > 0 && maxW < options.viewportWidth) {
    return { clip: { x: 0, y: 0, width: options.viewportWidth, height: options.viewportHeight, scale: maxW / options.viewportWidth }, baseWidth: options.viewportWidth, baseHeight: options.viewportHeight, hasRegion: false };
  }
  return { baseWidth: options.viewportWidth, baseHeight: options.viewportHeight, hasRegion: false };
}
