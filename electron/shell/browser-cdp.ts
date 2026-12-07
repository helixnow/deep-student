/**
 * In-process Chrome DevTools Protocol (CDP) engine over Electron `webContents.debugger`.
 *
 * Pure testable helpers (AXTree pruning/indentation, DOMSnapshot metric extraction,
 * line-level snapshot diffing, password/OTP detection, key/modifier mapping, SoM overlays,
 * Readability content extraction, ring buffers) have zero runtime Electron imports so they
 * can be unit-tested directly under Node/Vitest.
 */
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

export const ALLOWED_CDP_DOMAINS: ReadonlySet<string> = new Set([
  'Accessibility',
  'DOM',
  'DOMSnapshot',
  'Input',
  'Overlay',
  'Page',
  'Target',
  'Runtime',
  'Network',
]);

export const CDP_MODIFIER_ALT = 1;
export const CDP_MODIFIER_CONTROL = 2;
export const CDP_MODIFIER_META = 4;
export const CDP_MODIFIER_SHIFT = 8;

const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
  'columnheader',
  'rowheader',
  'menubar',
  'menu',
  'tablist',
  'radiogroup',
  'scrollbar',
  'clickable',
]);

const STRUCTURAL_ROLES: ReadonlySet<string> = new Set([
  'heading',
  'main',
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'region',
  'article',
  'section',
  'form',
  'search',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'table',
  'row',
  'cell',
  'list',
  'listitem',
  'img',
  'image',
  'figure',
  'paragraph',
  'blockquote',
  'code',
  'math',
  'StaticText',
]);

const IGNORED_WRAPPER_ROLES: ReadonlySet<string> = new Set([
  'none',
  'presentation',
  'generic',
  'RootWebArea',
  'WebArea',
  'InlineTextBox',
  'LineBreak',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
  'Iframe',
  'IframePresentational',
]);

const PASSWORD_AUTOCOMPLETE_TOKENS: ReadonlySet<string> = new Set([
  'current-password',
  'new-password',
  'one-time-code',
]);

const PASSWORD_OR_OTP_FIELD_RE =
  /(?:(?:^|[^a-z0-9])(otp|one[-_ ]?time|2fa|mfa|totp|passcode|pin[-_ ]?code|verification[-_ ]?code|security[-_ ]?code|password)(?:$|[^a-z0-9])|(密码|验证码|口令|动态码))/i;

export interface CdpBase64FilePayload {
  name: string;
  base64: string;
  mimeType?: string;
  lastModified?: number;
}

const MAX_BASE64_UPLOAD_FILES = 20;
const MAX_BASE64_UPLOAD_TOTAL_CHARS = 36_000_000;

export type DebuggerMessageListener = (event: any, method: string, params: any, sessionId?: string) => void;
export type DebuggerDetachListener = (event: any, reason: string) => void;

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

export interface CdpAXValue {
  type: string;
  value?: unknown;
}

export interface CdpAXProperty {
  name: string;
  value: CdpAXValue;
}

export interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAXValue;
  name?: CdpAXValue;
  value?: CdpAXValue;
  description?: CdpAXValue;
  properties?: CdpAXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface CdpDOMSnapshotDocument {
  frameId?: number;
  nodes?: {
    backendNodeId?: number[];
    nodeName?: number[];
    attributes?: number[][];
    inputValue?: { index?: number[]; value?: number[] };
  };
  layout?: {
    nodeIndex?: number[];
    bounds?: number[][];
    styles?: number[][];
    text?: number[];
  };
}

export interface CdpDOMSnapshotResult {
  documents?: CdpDOMSnapshotDocument[];
  strings?: string[];
}

export interface CdpRefBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CdpDomNodeMetric {
  backendDOMNodeId: number;
  box: CdpRefBox;
  visible: boolean;
  cursorPointer: boolean;
  isPassword: boolean;
  tagName: string;
  text: string;
}

export interface CdpRefEntry {
  ref: string;
  backendDOMNodeId: number;
  frameId?: string;
  sessionId?: string;
  role: string;
  name: string;
  box?: CdpRefBox;
}

export interface CdpSnapshotNode {
  ref: string;
  role: string;
  name: string;
  hint?: string;
  box?: CdpRefBox;
  value?: string;
  password?: boolean;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  level?: number;
  frameId?: string;
}

export interface CdpSnapshotResult {
  url: string;
  title: string;
  viewport: { w: number; h: number; dpr: number };
  engine: 'ax-cdp';
  interactiveOnly: boolean;
  diff: boolean;
  truncated: boolean;
  count: number;
  epoch: number;
  nodes: CdpSnapshotNode[];
  tree: string;
}

export interface CdpAxFrameInput {
  nodes: readonly CdpAXNode[];
  frameId?: string;
  sessionId?: string;
  offsetX?: number;
  offsetY?: number;
}

export interface CdpKeySpec {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
  modifiers: number;
}

export type CdpJavaScriptDialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';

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

export interface CdpCaptureRegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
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

export type CdpExtractMode = 'article' | 'table' | 'list' | 'formula' | 'metadata';

export interface CdpExtractOptions extends BrowserExtractOptions {
  mode?: CdpExtractMode;
}

export class RingBuffer<T> {
  private readonly capacity: number;
  private readonly items: T[] = [];

  constructor(capacity = DEFAULT_LOG_RING_CAPACITY) {
    this.capacity = Math.max(1, capacity);
  }

  push(item: T): void {
    if (this.items.length >= this.capacity) {
      this.items.shift();
    }
    this.items.push(item);
  }

  toArray(limit?: number): T[] {
    if (limit === undefined || limit >= this.items.length) {
      return [...this.items];
    }
    if (limit <= 0) return [];
    return this.items.slice(this.items.length - limit);
  }

  clear(): void {
    this.items.length = 0;
  }

  get size(): number {
    return this.items.length;
  }
}

export function assertAllowedCdpMethod(method: string): void {
  const dot = method.indexOf('.');
  const domain = dot > 0 ? method.slice(0, dot) : '';
  if (!ALLOWED_CDP_DOMAINS.has(domain)) {
    throw new Error(`CDP domain "${domain || method}" is not whitelisted`);
  }
}

export function parseFlatAttributes(attributes: readonly string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!attributes) return map;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    const key = attributes[i];
    const value = attributes[i + 1];
    if (typeof key === 'string' && typeof value === 'string') {
      map.set(key.toLowerCase(), value);
    }
  }
  return map;
}

const SPLIT_OTP_HINT_RE =
  /(?:(?:^|[^a-z0-9])(digit|char(?:acter)?|pin|code|verify|verification|sms|auth)(?:\s*[-_#]?\s*\d+)?(?:$|[^a-z0-9])|第\s*\d+\s*[位格]|验证码|校验码|动态码)/i;

const NON_WRAPPER_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  'HTML',
  'BODY',
  'MAIN',
  'ARTICLE',
  'SECTION',
  'NAV',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'TABLE',
  'TBODY',
  'UL',
  'OL',
  '#DOCUMENT',
]);

export function isPasswordOrOtpAttributes(
  attrs: ReadonlyMap<string, string>,
  tagName?: string,
): boolean {
  const typeAttr = (attrs.get('type') ?? '').trim().toLowerCase();
  if (typeAttr === 'password') return true;
  const autocomplete = (attrs.get('autocomplete') ?? '').trim().toLowerCase();
  if (autocomplete !== '') {
    for (const token of autocomplete.split(/\s+/)) {
      if (PASSWORD_AUTOCOMPLETE_TOKENS.has(token)) return true;
    }
  }
  if (
    attrs.has('data-input-otp') ||
    attrs.has('data-otp') ||
    attrs.has('data-otp-input') ||
    attrs.has('data-pin-input')
  ) {
    return true;
  }
  const normalizedTag = (tagName ?? '').trim().toUpperCase();
  const roleAttr = (attrs.get('role') ?? '').trim().toLowerCase();
  const contentEditableAttr = attrs.get('contenteditable');
  const isContentEditable =
    contentEditableAttr !== undefined &&
    contentEditableAttr.trim().toLowerCase() !== 'false';
  const isTextField =
    normalizedTag === 'INPUT' ||
    normalizedTag === 'TEXTAREA' ||
    roleAttr === 'textbox' ||
    roleAttr === 'spinbutton' ||
    isContentEditable;
  if (isTextField) {
    const hintText = [
      attrs.get('name') ?? '',
      attrs.get('id') ?? '',
      attrs.get('aria-label') ?? '',
      attrs.get('placeholder') ?? '',
      attrs.get('class') ?? '',
      attrs.get('data-testid') ?? '',
    ].join(' ');
    if (PASSWORD_OR_OTP_FIELD_RE.test(hintText)) return true;

    // Detect single-character split OTP / PIN cells (e.g. 4/6-digit verification boxes).
    if (
      normalizedTag === 'INPUT' &&
      (typeAttr === '' || typeAttr === 'text' || typeAttr === 'tel' || typeAttr === 'number')
    ) {
      const maxLength = (attrs.get('maxlength') ?? '').trim();
      if (maxLength === '1') {
        const inputMode = (attrs.get('inputmode') ?? '').trim().toLowerCase();
        const pattern = (attrs.get('pattern') ?? '').trim();
        if (
          inputMode === 'numeric' ||
          inputMode === 'decimal' ||
          typeAttr === 'tel' ||
          typeAttr === 'number' ||
          /\[0-9\]|\\d/.test(pattern) ||
          SPLIT_OTP_HINT_RE.test(hintText)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface CdpDescribedNode {
  nodeName?: string;
  nodeValue?: string;
  backendNodeId?: number;
  attributes?: readonly string[];
  children?: readonly CdpDescribedNode[];
  shadowRoots?: readonly CdpDescribedNode[];
  contentDocument?: CdpDescribedNode;
}

export function isPasswordOrOtpNode(node: CdpDescribedNode | null | undefined): boolean {
  if (!node) return false;
  if (isPasswordOrOtpAttributes(parseFlatAttributes(node.attributes), node.nodeName)) {
    return true;
  }
  // When `DOM.describeNode` is called with `pierce: true`, inspect open/closed shadow roots
  // (including Closed Shadow DOM mounted on standard `<div>` / `<span>` hosts) and small field wrappers.
  const stack: CdpDescribedNode[] = [];
  if (Array.isArray(node.shadowRoots)) {
    for (const sr of node.shadowRoots) stack.push(sr);
  }
  const rootTag = (node.nodeName ?? '').trim().toUpperCase();
  if (
    Array.isArray(node.children) &&
    node.children.length > 0 &&
    node.children.length <= 16 &&
    !NON_WRAPPER_CONTAINER_TAGS.has(rootTag) &&
    rootTag !== 'FORM'
  ) {
    for (const ch of node.children) stack.push(ch);
  }
  let visited = 0;
  while (stack.length > 0 && visited < 256) {
    const current = stack.pop()!;
    visited += 1;
    if (isPasswordOrOtpAttributes(parseFlatAttributes(current.attributes), current.nodeName)) {
      return true;
    }
    if (Array.isArray(current.shadowRoots)) {
      for (const sr of current.shadowRoots) stack.push(sr);
    }
    if (Array.isArray(current.children)) {
      for (const ch of current.children) stack.push(ch);
    }
  }
  return false;
}

export interface CdpPageScrollSummary {
  vw: number;
  vh: number;
  scrollY: number;
  scrollHeight: number;
}

export function formatPageScrollHeader(summary: CdpPageScrollSummary): string {
  const vw = Math.max(0, Math.round(summary.vw));
  const vh = Math.max(0, Math.round(summary.vh));
  const scrollY = Math.max(0, Math.round(summary.scrollY));
  const scrollHeight = Math.max(vh, scrollY + vh, Math.round(summary.scrollHeight));
  const maxScroll = Math.max(0, scrollHeight - vh);
  const pct = maxScroll <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((scrollY / maxScroll) * 100)));
  const abovePages = vh > 0 ? (scrollY / vh).toFixed(1) : '0.0';
  const belowPages = vh > 0 ? (Math.max(0, scrollHeight - scrollY - vh) / vh).toFixed(1) : '0.0';
  return `[page: viewport=${vw}x${vh} scrollY=${scrollY}/${scrollHeight} (${pct}%, ${abovePages}p above, ${belowPages}p below)]`;
}

export function computeVideoContentRect(
  elemRect: CdpCaptureRegionRect,
  videoWidth: number,
  videoHeight: number,
): CdpCaptureRegionRect {
  const base: CdpCaptureRegionRect = {
    x: Math.round(elemRect.x),
    y: Math.round(elemRect.y),
    width: Math.max(1, Math.round(elemRect.width)),
    height: Math.max(1, Math.round(elemRect.height)),
  };
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0 ||
    base.width <= 0 ||
    base.height <= 0
  ) {
    return base;
  }
  const elemRatio = base.width / base.height;
  const videoRatio = videoWidth / videoHeight;
  if (Math.abs(elemRatio - videoRatio) <= 0.02) {
    return base;
  }
  if (videoRatio > elemRatio) {
    // Letterboxed (black bars top & bottom)
    const contentHeight = Math.max(1, Math.round(base.width / videoRatio));
    return {
      x: base.x,
      y: Math.round(base.y + (base.height - contentHeight) / 2),
      width: base.width,
      height: contentHeight,
    };
  }
  // Pillarboxed (black bars left & right)
  const contentWidth = Math.max(1, Math.round(base.height * videoRatio));
  return {
    x: Math.round(base.x + (base.width - contentWidth) / 2),
    y: base.y,
    width: contentWidth,
    height: base.height,
  };
}

function readSnapshotString(strings: readonly string[], index: number | undefined): string {
  if (typeof index !== 'number' || index < 0 || index >= strings.length) return '';
  return strings[index] ?? '';
}

export function extractDomSnapshotMetrics(
  snapshot: CdpDOMSnapshotResult | null | undefined,
): Map<number, CdpDomNodeMetric> {
  const metrics = new Map<number, CdpDomNodeMetric>();
  if (!snapshot || !Array.isArray(snapshot.documents)) return metrics;
  const strings = Array.isArray(snapshot.strings) ? snapshot.strings : [];

  for (const doc of snapshot.documents) {
    const nodes = doc.nodes;
    const layout = doc.layout;
    if (!nodes || !Array.isArray(nodes.backendNodeId)) continue;

    const layoutByNodeIndex = new Map<number, number>();
    if (layout && Array.isArray(layout.nodeIndex)) {
      for (let layoutIdx = 0; layoutIdx < layout.nodeIndex.length; layoutIdx += 1) {
        const nodeIndex = layout.nodeIndex[layoutIdx];
        if (typeof nodeIndex === 'number' && !layoutByNodeIndex.has(nodeIndex)) {
          layoutByNodeIndex.set(nodeIndex, layoutIdx);
        }
      }
    }

    for (let nodeIdx = 0; nodeIdx < nodes.backendNodeId.length; nodeIdx += 1) {
      const backendDOMNodeId = nodes.backendNodeId[nodeIdx];
      if (typeof backendDOMNodeId !== 'number' || backendDOMNodeId <= 0) continue;

      const tagName = readSnapshotString(strings, nodes.nodeName?.[nodeIdx]).toLowerCase();
      const rawAttrIndices = nodes.attributes?.[nodeIdx];
      const attrMap = new Map<string, string>();
      if (Array.isArray(rawAttrIndices)) {
        for (let i = 0; i + 1 < rawAttrIndices.length; i += 2) {
          const name = readSnapshotString(strings, rawAttrIndices[i]).toLowerCase();
          const val = readSnapshotString(strings, rawAttrIndices[i + 1]);
          if (name !== '') attrMap.set(name, val);
        }
      }
      const isPassword = isPasswordOrOtpAttributes(attrMap, tagName);

      const layoutIdx = layoutByNodeIndex.get(nodeIdx);
      let box: CdpRefBox = { x: 0, y: 0, w: 0, h: 0 };
      let visible = false;
      let cursorPointer = false;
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
        const styleIndices = layout.styles?.[layoutIdx];
        // Computed styles order requested in captureSnapshot:
        // ['display', 'visibility', 'opacity', 'cursor', 'pointer-events']
        const display = readSnapshotString(strings, styleIndices?.[0]).toLowerCase();
        const visibility = readSnapshotString(strings, styleIndices?.[1]).toLowerCase();
        const opacityRaw = readSnapshotString(strings, styleIndices?.[2]);
        const cursor = readSnapshotString(strings, styleIndices?.[3]).toLowerCase();
        const pointerEvents = readSnapshotString(strings, styleIndices?.[4]).toLowerCase();

        const opacity = opacityRaw === '' ? 1 : Number(opacityRaw);
        const hasArea = box.w >= 1 && box.h >= 1;
        visible =
          hasArea &&
          display !== 'none' &&
          visibility !== 'hidden' &&
          visibility !== 'collapse' &&
          !(Number.isFinite(opacity) && opacity <= 0.01);
        cursorPointer = visible && cursor === 'pointer' && pointerEvents !== 'none';
        text = readSnapshotString(strings, layout.text?.[layoutIdx]).replace(/\s+/g, ' ').trim();
      }

      metrics.set(backendDOMNodeId, {
        backendDOMNodeId,
        box,
        visible,
        cursorPointer,
        isPassword,
        tagName,
        text,
      });
    }
  }

  return metrics;
}

function axString(value: CdpAXValue | undefined): string {
  if (!value || value.value === undefined || value.value === null) return '';
  return String(value.value).replace(/\s+/g, ' ').trim();
}

function axProp(node: CdpAXNode, name: string): unknown {
  if (!Array.isArray(node.properties)) return undefined;
  const found = node.properties.find((prop) => prop.name === name);
  return found?.value?.value;
}

function escapeTreeName(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 120);
}

export function buildAxSnapshotTree(params: {
  axFrames: readonly CdpAxFrameInput[];
  domSnapshot: CdpDOMSnapshotResult | null;
  interactiveOnly: boolean;
  maxChars?: number;
  rootBackendNodeIds?: ReadonlySet<number> | null;
  pageScroll?: CdpPageScrollSummary | null;
}): {
  nodes: CdpSnapshotNode[];
  refs: Map<string, CdpRefEntry>;
  tree: string;
  truncated: boolean;
} {
  const maxChars = params.maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
  const domMetrics = extractDomSnapshotMetrics(params.domSnapshot);
  const refs = new Map<string, CdpRefEntry>();
  const emittedNodes: CdpSnapshotNode[] = [];
  const emittedBackendIds = new Set<number>();
  const lines: string[] = [];
  const interactiveRecords: Array<{
    nodeIndex: number;
    lineIndex: number;
    role: string;
    name: string;
    contextLabel: string;
  }> = [];
  let refCounter = 0;
  let charCount = 0;
  let truncated = false;

  const CONTEXT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
    'row',
    'table',
    'region',
    'dialog',
    'alertdialog',
    'form',
    'listitem',
    'navigation',
    'main',
    'section',
    'article',
    'group',
    'columnheader',
    'rowheader',
    'cell',
    'gridcell',
  ]);

  const pushLine = (line: string): boolean => {
    const addition = lines.length === 0 ? line.length : line.length + 1;
    if (charCount + addition > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    charCount += addition;
    return true;
  };

  if (params.pageScroll && params.pageScroll.vw > 0 && params.pageScroll.vh > 0) {
    pushLine(formatPageScrollHeader(params.pageScroll));
  }

  for (let frameIdx = 0; frameIdx < params.axFrames.length; frameIdx += 1) {
    if (truncated) break;
    const frame = params.axFrames[frameIdx];
    if (!frame || frame.nodes.length === 0) continue;

    const byId = new Map<string, CdpAXNode>();
    const childSet = new Set<string>();
    for (const node of frame.nodes) {
      byId.set(node.nodeId, node);
      if (Array.isArray(node.childIds)) {
        for (const childId of node.childIds) childSet.add(childId);
      }
    }

    const roots = frame.nodes.filter((node) => !childSet.has(node.nodeId));
    const startNodes = roots.length > 0 ? roots : [frame.nodes[0]!];
    const visited = new Set<string>();
    const offsetX = frame.offsetX ?? 0;
    const offsetY = frame.offsetY ?? 0;
    let frameHeaderPending = frameIdx > 0 && typeof frame.frameId === 'string' && frame.frameId !== '';
    let lastHeadingLabel = '';

    const pushFrameLine = (line: string): boolean => {
      if (frameHeaderPending && frame.frameId) {
        frameHeaderPending = false;
        if (!pushLine(`[frame ${frame.frameId}]`)) return false;
      }
      return pushLine(line);
    };

    const collectSelectOptions = (startNode: CdpAXNode): string[] => {
      const optionLabels: string[] = [];
      const seenIds = new Set<string>();
      const queue: string[] = Array.isArray(startNode.childIds) ? [...startNode.childIds] : [];
      while (queue.length > 0 && seenIds.size < 200) {
        const cid = queue.shift()!;
        if (seenIds.has(cid)) continue;
        seenIds.add(cid);
        const cnode = byId.get(cid);
        if (!cnode) continue;
        const crole = axString(cnode.role);
        const cmetric = cnode.backendDOMNodeId !== undefined ? domMetrics.get(cnode.backendDOMNodeId) : undefined;
        if (crole === 'option' || crole === 'menuitemListOption' || cmetric?.tagName === 'option') {
          const optText = (axString(cnode.name) || axString(cnode.value) || cmetric?.text || '').trim();
          if (optText !== '') optionLabels.push(optText);
        } else if (Array.isArray(cnode.childIds) && cnode.childIds.length > 0) {
          queue.unshift(...cnode.childIds);
        }
      }
      return optionLabels;
    };

    const visit = (
      node: CdpAXNode,
      depth: number,
      inScope: boolean,
      contextLabel: string,
      inSelectContainer = false,
    ): void => {
      if (truncated || visited.has(node.nodeId)) return;
      visited.add(node.nodeId);

      const backendId = node.backendDOMNodeId;
      const nowInScope =
        inScope ||
        params.rootBackendNodeIds === undefined ||
        params.rootBackendNodeIds === null ||
        (backendId !== undefined && params.rootBackendNodeIds.has(backendId));

      const rawRole = axString(node.role) || 'generic';
      const role = rawRole === 'RootWebArea' || rawRole === 'WebArea' ? rawRole : rawRole;
      const metric = backendId !== undefined ? domMetrics.get(backendId) : undefined;
      const isSelectLike =
        role === 'combobox' ||
        role === 'listbox' ||
        role === 'MenuListPopup' ||
        metric?.tagName === 'select';
      const nextInSelect = inSelectContainer || isSelectLike;
      const rawNodeName = axString(node.name) || metric?.text || '';
      if (role === 'heading' && rawNodeName !== '') {
        lastHeadingLabel = rawNodeName.slice(0, 40);
      }
      const nextContextLabel =
        CONTEXT_CONTAINER_ROLES.has(role) && rawNodeName !== ''
          ? rawNodeName.slice(0, 40)
          : contextLabel;

      const isClickableNonAria =
        !INTERACTIVE_ROLES.has(role) &&
        metric !== undefined &&
        metric.cursorPointer &&
        metric.visible;

      const isInteractive = INTERACTIVE_ROLES.has(role) || isClickableNonAria;
      const isStructural = !params.interactiveOnly && STRUCTURAL_ROLES.has(role);
      const isIgnored = node.ignored === true && !isClickableNonAria;
      const isWrapper = IGNORED_WRAPPER_ROLES.has(role) && !isClickableNonAria;

      const shouldEmit = nowInScope && !isIgnored && !isWrapper && (isInteractive || isStructural);

      let nextDepth = depth;
      if (shouldEmit) {
        const name = rawNodeName;
        const isPassword =
          metric?.isPassword === true ||
          axProp(node, 'inputType') === 'password' ||
          role === 'password';
        const rawValue = axString(node.value);
        const disabled = axProp(node, 'disabled') === true;
        const focused = axProp(node, 'focused') === true;
        const expandedRaw = axProp(node, 'expanded');
        const expanded = typeof expandedRaw === 'boolean' ? expandedRaw : undefined;
        const selectedRaw = axProp(node, 'selected');
        const selected = typeof selectedRaw === 'boolean' ? selectedRaw : undefined;
        const checkedRaw = axProp(node, 'checked');
        const checked: boolean | 'mixed' | undefined =
          checkedRaw === true || checkedRaw === 'true'
            ? true
            : checkedRaw === false || checkedRaw === 'false'
              ? false
              : checkedRaw === 'mixed'
                ? 'mixed'
                : undefined;
        const levelRaw = axProp(node, 'level');
        const level = typeof levelRaw === 'number' && Number.isFinite(levelRaw) ? levelRaw : undefined;

        const effectiveRole = isClickableNonAria ? (metric?.tagName && metric.tagName !== 'div' && metric.tagName !== 'span' ? metric.tagName : 'clickable') : role;

        // Exempt native <select> / listbox child <option> elements from zero-size hidden pruning
        const isExemptOption =
          (effectiveRole === 'option' || metric?.tagName === 'option') &&
          (inSelectContainer || metric?.tagName === 'option');
        const confirmedHidden = metric !== undefined && !metric.visible && !focused && !isExemptOption;
        const emptyStaticText = effectiveRole === 'StaticText' && name === '';

        if (!confirmedHidden && !emptyStaticText) {
          const box: CdpRefBox | undefined = metric
            ? {
                x: metric.box.x + offsetX,
                y: metric.box.y + offsetY,
                w: metric.box.w,
                h: metric.box.h,
              }
            : undefined;

          const wantsRef = backendId !== undefined && (isInteractive || effectiveRole !== 'StaticText');
          let ref: string | undefined;
          let emittedNodeIdx = -1;
          if (wantsRef && backendId !== undefined) {
            refCounter += 1;
            ref = `e${refCounter}`;
            emittedBackendIds.add(backendId);
            refs.set(ref, {
              ref,
              backendDOMNodeId: backendId,
              ...(frame.frameId !== undefined ? { frameId: frame.frameId } : {}),
              ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
              role: effectiveRole,
              name: name.slice(0, 120),
              ...(box !== undefined ? { box } : {}),
            });
            const snapshotNode: CdpSnapshotNode = {
              ref,
              role: effectiveRole,
              name: name.slice(0, 120),
              ...(box !== undefined ? { box } : {}),
              ...(isPassword
                ? { value: '[password]', password: true }
                : rawValue !== ''
                  ? { value: rawValue.slice(0, 120) }
                  : {}),
              ...(disabled ? { disabled: true } : {}),
              ...(checked !== undefined ? { checked } : {}),
              ...(expanded !== undefined ? { expanded } : {}),
              ...(selected !== undefined ? { selected } : {}),
              ...(focused ? { focused: true } : {}),
              ...(level !== undefined ? { level } : {}),
              ...(frame.frameId !== undefined ? { frameId: frame.frameId } : {}),
            };
            emittedNodeIdx = emittedNodes.length;
            emittedNodes.push(snapshotNode);
          }

          const indent = '  '.repeat(Math.min(depth, 10));
          const bits: string[] = [];
          if (ref !== undefined) bits.push(`[${ref}]`);
          bits.push(level !== undefined && effectiveRole === 'heading' ? `heading(h${level})` : effectiveRole);
          if (name !== '') bits.push(`"${escapeTreeName(name)}"`);
          if (isPassword) bits.push('(password)');
          else if (rawValue !== '') bits.push(`value=${JSON.stringify(rawValue.slice(0, 120))}`);
          if (effectiveRole === 'combobox' || metric?.tagName === 'select') {
            const optionLabels = collectSelectOptions(node);
            if (optionLabels.length > 0) {
              const firstFive = optionLabels.slice(0, 5).map((opt) => JSON.stringify(opt.slice(0, 40)));
              if (optionLabels.length > 5) {
                firstFive.push(`...+${optionLabels.length - 5}`);
              }
              bits.push(`options=[${firstFive.join(', ')}]`);
            }
          }
          if (focused) bits.push('focused');
          if (checked === true) bits.push('checked');
          else if (checked === 'mixed') bits.push('checked=mixed');
          if (expanded === true) bits.push('expanded');
          else if (expanded === false) bits.push('collapsed');
          if (selected === true) bits.push('selected');
          if (disabled) bits.push('disabled');

          if (!pushFrameLine(`${indent}${bits.join(' ')}`)) return;
          if (isInteractive && emittedNodeIdx >= 0) {
            interactiveRecords.push({
              nodeIndex: emittedNodeIdx,
              lineIndex: lines.length - 1,
              role: effectiveRole,
              name: name.slice(0, 120),
              contextLabel: contextLabel || lastHeadingLabel,
            });
          }
          nextDepth = depth + 1;
        }
      }

      if (Array.isArray(node.childIds)) {
        for (const childId of node.childIds) {
          const child = byId.get(childId);
          if (child) visit(child, nextDepth, nowInScope, nextContextLabel, nextInSelect);
          if (truncated) break;
        }
      }
    };

    for (const root of startNodes) {
      visit(root, frameIdx > 0 ? 1 : 0, false, '');
      if (truncated) break;
    }
  }

  // Supplement clickable non-ARIA elements from DOMSnapshot that were omitted from AXTree entirely
  if (!truncated && (params.rootBackendNodeIds === undefined || params.rootBackendNodeIds === null)) {
    for (const metric of domMetrics.values()) {
      if (truncated) break;
      if (!metric.cursorPointer || !metric.visible) continue;
      if (emittedBackendIds.has(metric.backendDOMNodeId)) continue;
      refCounter += 1;
      const ref = `e${refCounter}`;
      const name = metric.text.slice(0, 120);
      const role = metric.tagName === 'div' || metric.tagName === 'span' || metric.tagName === '' ? 'clickable' : metric.tagName;
      refs.set(ref, {
        ref,
        backendDOMNodeId: metric.backendDOMNodeId,
        role,
        name,
        box: metric.box,
      });
      const nodeIndex = emittedNodes.length;
      emittedNodes.push({
        ref,
        role,
        name,
        box: metric.box,
      });
      const line = `[${ref}] ${role}${name !== '' ? ` "${escapeTreeName(name)}"` : ''}`;
      if (!pushLine(line)) break;
      interactiveRecords.push({
        nodeIndex,
        lineIndex: lines.length - 1,
        role,
        name,
        contextLabel: '',
      });
    }
  }

  // Disambiguate unnamed or duplicate-named interactive controls with lightweight context/ordinal hints
  const groupTotals = new Map<string, number>();
  for (const rec of interactiveRecords) {
    const key = `${rec.role}\0${rec.name.toLowerCase()}`;
    groupTotals.set(key, (groupTotals.get(key) ?? 0) + 1);
  }
  const groupSeen = new Map<string, number>();
  for (const rec of interactiveRecords) {
    const key = `${rec.role}\0${rec.name.toLowerCase()}`;
    const total = groupTotals.get(key) ?? 0;
    const isUnnamed = rec.name === '';
    if (!isUnnamed && total <= 1) continue;
    const ordinal = (groupSeen.get(key) ?? 0) + 1;
    groupSeen.set(key, ordinal);
    const ctx = rec.contextLabel.trim();
    const hint = isUnnamed
      ? ctx !== ''
        ? `near "${escapeTreeName(ctx)}" #${ordinal}`
        : `unnamed #${ordinal}`
      : ctx !== ''
        ? `in "${escapeTreeName(ctx)}" #${ordinal}`
        : `#${ordinal}`;
    const targetNode = emittedNodes[rec.nodeIndex];
    if (targetNode) {
      targetNode.hint = hint;
    }
    const suffix = ` (${hint})`;
    if (charCount + suffix.length <= maxChars) {
      lines[rec.lineIndex] = `${lines[rec.lineIndex] ?? ''}${suffix}`;
      charCount += suffix.length;
    }
  }

  return {
    nodes: emittedNodes,
    refs,
    tree: lines.join('\n'),
    truncated,
  };
}

/** Strip leading `[eN] ` ref prefix after indentation so snapshot diff compares semantic anchors. */
export function stripRefPrefix(line: string): string {
  return line.replace(/^(\s*)\[e\d+\]\s+/, '$1');
}

export function diffSnapshotTrees(
  previousTree: string,
  currentTree: string,
  maxChars = DEFAULT_MAX_SNAPSHOT_CHARS,
): { tree: string; truncated: boolean; added: number; removed: number; unchanged: number } {
  const prevLines = previousTree === '' ? [] : previousTree.split('\n');
  const currLines = currentTree === '' ? [] : currentTree.split('\n');
  const prevKeys = prevLines.map(stripRefPrefix);
  const currKeys = currLines.map(stripRefPrefix);

  const diffOps: Array<{ kind: 'same' | 'add' | 'del'; line: string }> = [];

  // Bounded LCS on semantic anchor keys (ref-stripped); fall back to multiset diff on very large trees
  if (prevLines.length * currLines.length <= 250_000) {
    const m = prevLines.length;
    const n = currLines.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i]!;
      const nextRow = dp[i + 1]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (prevKeys[i] === currKeys[j]) {
          row[j] = (nextRow[j + 1] ?? 0) + 1;
        } else {
          row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (prevKeys[i] === currKeys[j]) {
        diffOps.push({ kind: 'same', line: currLines[j]! });
        i += 1;
        j += 1;
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        diffOps.push({ kind: 'del', line: prevLines[i]! });
        i += 1;
      } else {
        diffOps.push({ kind: 'add', line: currLines[j]! });
        j += 1;
      }
    }
    while (i < m) {
      diffOps.push({ kind: 'del', line: prevLines[i]! });
      i += 1;
    }
    while (j < n) {
      diffOps.push({ kind: 'add', line: currLines[j]! });
      j += 1;
    }
  } else {
    const prevCounts = new Map<string, number>();
    for (const key of prevKeys) prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
    const currCounts = new Map<string, number>();
    for (const key of currKeys) currCounts.set(key, (currCounts.get(key) ?? 0) + 1);
    for (let idx = 0; idx < prevLines.length; idx += 1) {
      const key = prevKeys[idx]!;
      const rem = currCounts.get(key) ?? 0;
      if (rem > 0) {
        currCounts.set(key, rem - 1);
        diffOps.push({ kind: 'same', line: prevLines[idx]! });
      } else {
        diffOps.push({ kind: 'del', line: prevLines[idx]! });
      }
    }
    for (let idx = 0; idx < currLines.length; idx += 1) {
      const key = currKeys[idx]!;
      const rem = prevCounts.get(key) ?? 0;
      if (rem > 0) {
        prevCounts.set(key, rem - 1);
      } else {
        diffOps.push({ kind: 'add', line: currLines[idx]! });
      }
    }
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  const changeLines: string[] = [];
  for (const op of diffOps) {
    if (op.kind === 'same') {
      unchanged += 1;
    } else if (op.kind === 'add') {
      added += 1;
      changeLines.push(`+ ${op.line}`);
    } else {
      removed += 1;
      changeLines.push(`- ${op.line}`);
    }
  }

  const header = `--- snapshot diff (+${added} -${removed}, ${unchanged} unchanged) ---`;
  if (changeLines.length === 0) {
    return {
      tree: `${header}\n(no changes)`,
      truncated: false,
      added,
      removed,
      unchanged,
    };
  }

  const out: string[] = [header];
  let chars = header.length;
  let truncated = false;
  for (const line of changeLines) {
    if (chars + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    out.push(line);
    chars += line.length + 1;
  }

  return {
    tree: out.join('\n'),
    truncated,
    added,
    removed,
    unchanged,
  };
}

const NAMED_KEYS: Readonly<Record<string, { key: string; code: string; vk: number; text?: string }>> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
};

function modifierBitOf(token: string): number {
  switch (token.trim().toLowerCase()) {
    case 'alt':
    case 'option':
      return CDP_MODIFIER_ALT;
    case 'control':
    case 'ctrl':
      return CDP_MODIFIER_CONTROL;
    case 'meta':
    case 'cmd':
    case 'command':
    case 'super':
      return CDP_MODIFIER_META;
    case 'shift':
      return CDP_MODIFIER_SHIFT;
    default:
      return 0;
  }
}

export function resolveCdpKeySpec(rawKey: string, extraModifiers?: readonly string[]): CdpKeySpec {
  let modifiers = 0;
  if (extraModifiers) {
    for (const mod of extraModifiers) {
      modifiers |= modifierBitOf(mod);
    }
  }

  let baseKey = rawKey;
  if (rawKey.includes('+') && rawKey.length > 1) {
    const parts = rawKey.split('+');
    const last = parts[parts.length - 1] ?? '';
    let parsedAllPrefixAsModifiers = true;
    let comboModifiers = 0;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const bit = modifierBitOf(parts[i] ?? '');
      if (bit === 0) {
        parsedAllPrefixAsModifiers = false;
        break;
      }
      comboModifiers |= bit;
    }
    if (parsedAllPrefixAsModifiers && last !== '') {
      modifiers |= comboModifiers;
      baseKey = last;
    }
  }

  const lower = baseKey.toLowerCase();
  const named = NAMED_KEYS[lower];
  if (named) {
    const hasNonShiftModifier = (modifiers & (CDP_MODIFIER_ALT | CDP_MODIFIER_CONTROL | CDP_MODIFIER_META)) !== 0;
    return {
      key: named.key,
      code: named.code,
      windowsVirtualKeyCode: named.vk,
      ...(!hasNonShiftModifier && named.text !== undefined ? { text: named.text } : {}),
      modifiers,
    };
  }

  const fMatch = /^f([1-9]|1[0-2])$/i.exec(baseKey);
  if (fMatch) {
    const num = Number(fMatch[1]);
    return {
      key: `F${num}`,
      code: `F${num}`,
      windowsVirtualKeyCode: 111 + num,
      modifiers,
    };
  }

  if (baseKey.length === 1) {
    const codePoint = baseKey.charCodeAt(0);
    const hasNonShiftModifier = (modifiers & (CDP_MODIFIER_ALT | CDP_MODIFIER_CONTROL | CDP_MODIFIER_META)) !== 0;
    if (baseKey >= 'a' && baseKey <= 'z') {
      const upper = baseKey.toUpperCase();
      return {
        key: (modifiers & CDP_MODIFIER_SHIFT) !== 0 ? upper : baseKey,
        code: `Key${upper}`,
        windowsVirtualKeyCode: upper.charCodeAt(0),
        ...(!hasNonShiftModifier ? { text: (modifiers & CDP_MODIFIER_SHIFT) !== 0 ? upper : baseKey } : {}),
        modifiers,
      };
    }
    if (baseKey >= 'A' && baseKey <= 'Z') {
      const effectiveModifiers = hasNonShiftModifier ? modifiers : (modifiers | CDP_MODIFIER_SHIFT);
      const effectiveKey = hasNonShiftModifier && (modifiers & CDP_MODIFIER_SHIFT) === 0
        ? baseKey.toLowerCase()
        : baseKey;
      return {
        key: effectiveKey,
        code: `Key${baseKey}`,
        windowsVirtualKeyCode: baseKey.charCodeAt(0),
        ...(!hasNonShiftModifier ? { text: baseKey } : {}),
        modifiers: effectiveModifiers,
      };
    }
    if (baseKey >= '0' && baseKey <= '9') {
      return {
        key: baseKey,
        code: `Digit${baseKey}`,
        windowsVirtualKeyCode: codePoint,
        ...(!hasNonShiftModifier ? { text: baseKey } : {}),
        modifiers,
      };
    }
    return {
      key: baseKey,
      code: '',
      windowsVirtualKeyCode: codePoint,
      ...(!hasNonShiftModifier ? { text: baseKey } : {}),
      modifiers,
    };
  }

  return {
    key: baseKey,
    code: baseKey,
    windowsVirtualKeyCode: 0,
    modifiers,
  };
}

export function buildSomOverlayScript(
  marks: readonly { ref: string; box: CdpRefBox }[],
  fullPage = false,
): string {
  const payload = JSON.stringify(marks.slice(0, 200));
  return `(function(marks, fullPage){
  var ID = 'data-ds-som-overlay';
  var existing = document.querySelector('[' + ID + ']');
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  var root = document.createElement('div');
  root.setAttribute(ID, '1');
  var sx = window.scrollX || (document.documentElement && document.documentElement.scrollLeft) || 0;
  var sy = window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0;
  if (fullPage) {
    root.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;overflow:visible;';
  } else {
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
  }
  for (var i = 0; i < marks.length; i += 1) {
    var m = marks[i];
    if (!m || !m.box || m.box.w < 1 || m.box.h < 1) continue;
    var box = document.createElement('div');
    var pos = fullPage ? 'absolute' : 'fixed';
    box.style.cssText = 'position:' + pos + ';box-sizing:border-box;border:1.5px solid #d946ef;background:rgba(217,70,239,0.08);pointer-events:none;';
    box.style.left = (fullPage ? m.box.x : (m.box.x - sx)) + 'px';
    box.style.top = (fullPage ? m.box.y : (m.box.y - sy)) + 'px';
    box.style.width = m.box.w + 'px';
    box.style.height = m.box.h + 'px';
    var badge = document.createElement('span');
    badge.textContent = '[' + m.ref + ']';
    badge.style.cssText = 'position:absolute;left:0;top:0;transform:translateY(-100%);background:#111827;color:#ffffff;font:600 10px/1.2 monospace;padding:1px 3px;border-radius:2px;white-space:nowrap;pointer-events:none;';
    box.appendChild(badge);
    root.appendChild(box);
  }
  (document.documentElement || document.body).appendChild(root);
  return marks.length;
})(${payload}, ${fullPage ? 'true' : 'false'})`;
}

export function buildSomRemoveScript(): string {
  return `(function(){
  var nodes = document.querySelectorAll('[data-ds-som-overlay]');
  for (var i = 0; i < nodes.length; i += 1) {
    var node = nodes[i];
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }
  return nodes.length;
})()`;
}

export function buildExtractContentScript(
  maxChars: number,
  startIndex = 0,
  mode: CdpExtractMode = 'article',
): string {
  const safeMax = Math.max(256, Math.min(200_000, Math.round(maxChars)));
  const safeStart = Math.max(0, Math.round(Number.isFinite(startIndex) ? startIndex : 0));
  const safeMode: CdpExtractMode =
    mode === 'table' || mode === 'list' || mode === 'formula' || mode === 'metadata'
      ? mode
      : 'article';
  return `(function(maxChars, startIndex){
  var mode = ${JSON.stringify(safeMode)};
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, SVG: 1, IFRAME: 1, CANVAS: 1, TEMPLATE: 1, NAV: 1, ASIDE: 1, FOOTER: 1 };
  var SKIP_ROLES = { navigation: 1, banner: 1, contentinfo: 1, complementary: 1 };
  function isHiddenByStyle(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden === true) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return true;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
        return false;
      } catch (_cvErr) {}
    }
    var display = '';
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        var style = window.getComputedStyle(el);
        if (style) {
          display = String(style.display || '').toLowerCase();
          var visibility = String(style.visibility || '').toLowerCase();
          var opacity = parseFloat(style.opacity);
          var fontSize = parseFloat(style.fontSize);
          if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true;
          if (!Number.isNaN(opacity) && opacity <= 0.01) return true;
          if (!Number.isNaN(fontSize) && fontSize <= 0) return true;
        }
      } catch (_e) {}
    }
    if (display !== 'contents' && typeof el.getBoundingClientRect === 'function') {
      try {
        var rect = el.getBoundingClientRect();
        if (rect && (rect.width < 1 || rect.height < 1)) return true;
      } catch (_e) {}
    }
    return false;
  }
  function isMathScriptNode(el) {
    if (!el || el.nodeType !== 1 || String(el.tagName || '').toLowerCase() !== 'script') return false;
    var t = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '';
    return /^math\\/tex/i.test(String(t).trim());
  }
  function hasHiddenAncestor(el, stopAt) {
    var cur = el ? el.parentElement : null;
    var guard = 0;
    while (cur && cur !== stopAt && guard < 64) {
      guard += 1;
      if (isHiddenByStyle(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function isMathVisualDuplicate(el) {
    if (!el || el.nodeType !== 1) return false;
    var tagLower = String(el.tagName || '').toLowerCase();
    if (tagLower === 'mjx-assistive-mml') return true;
    var cls = el.classList;
    if (cls && (cls.contains('katex-html') || cls.contains('MJX_Assistive_MathML') || cls.contains('MathJax_Preview'))) {
      return true;
    }
    if (cls && (cls.contains('MathJax') || cls.contains('MathJax_Display') || cls.contains('MathJax_CHTML') || cls.contains('MathJax_SVG'))) {
      var next = el.nextElementSibling;
      if (next && isMathScriptNode(next)) return true;
    }
    return false;
  }
  function isSkipped(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isMathScriptNode(el)) {
      if (el.hidden === true || hasHiddenAncestor(el, null)) return true;
      return false;
    }
    if (isMathVisualDuplicate(el)) return true;
    var tagUpper = String(el.tagName || '').toUpperCase();
    if (SKIP_TAGS[tagUpper]) return true;
    if (isHiddenByStyle(el)) return true;
    if (typeof el.hasAttribute === 'function' && (el.hasAttribute('data-ds-som-overlay') || el.hasAttribute('data-ds-browser-occlusion-layer'))) return true;
    var role = typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '').toLowerCase() : '';
    if (SKIP_ROLES[role]) return true;
    var cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (cls && /(^|\\s)(ad|ads|advert|advertisement|cookie-banner|cookie-consent)(\\s|$)/.test(cls)) return true;
    return false;
  }
  function resolveAbsUrl(raw) {
    var trimmed = String(raw || '').trim();
    if (!trimmed || trimmed.startsWith('javascript:')) return '';
    if (trimmed.startsWith('data:') || trimmed.startsWith('blob:') || /^https?:\\/\\//i.test(trimmed)) return trimmed;
    try {
      return new URL(trimmed, location.href).href;
    } catch (_e) {
      return trimmed;
    }
  }
  function clampMeta(val) {
    return String(val || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  }
  function extractMetadata() {
    var getMetaAll = function(selectors) {
      var vals = [];
      if (typeof document.querySelectorAll !== 'function') return vals;
      for (var i = 0; i < selectors.length; i += 1) {
        var nodes = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < nodes.length; j += 1) {
          var c = nodes[j] && typeof nodes[j].getAttribute === 'function' ? nodes[j].getAttribute('content') : '';
          var trimmed = clampMeta(c);
          if (trimmed && vals.indexOf(trimmed) === -1) vals.push(trimmed);
        }
      }
      return vals;
    };
    var metaTags = [];
    if (typeof document.querySelectorAll === 'function') {
      var allMetas = document.querySelectorAll('meta');
      for (var mi = 0; mi < allMetas.length && metaTags.length < 200; mi += 1) {
        var mNode = allMetas[mi];
        if (!mNode || typeof mNode.getAttribute !== 'function') continue;
        var mName = clampMeta(mNode.getAttribute('name') || '');
        var mProp = clampMeta(mNode.getAttribute('property') || mNode.getAttribute('itemprop') || '');
        var mContent = String(mNode.getAttribute('content') || '').replace(/\\s+/g, ' ').trim().slice(0, 500);
        if (!mContent && !mName && !mProp) continue;
        var tagEntry = { content: mContent };
        if (mName) tagEntry.name = mName;
        if (mProp) tagEntry.property = mProp;
        metaTags.push(tagEntry);
      }
    }
    var title = getMetaAll(['meta[name="citation_title"]', 'meta[name="dc.title" i]', 'meta[property="og:title"]'])[0] || clampMeta(document.title || '');
    var authorsList = getMetaAll(['meta[name="citation_author"]', 'meta[name="dc.creator" i]', 'meta[name="author"]']);
    var doi = getMetaAll(['meta[name="citation_doi"]', 'meta[name="dc.identifier" i]', 'meta[name="prism.doi"]'])[0] || '';
    var dateRaw = getMetaAll(['meta[name="citation_publication_date"]', 'meta[name="citation_date"]', 'meta[name="citation_year"]', 'meta[name="dc.date" i]'])[0] || '';
    var yearMatch = /\\b(19|20)\\d{2}\\b/.exec(dateRaw);
    var year = yearMatch ? yearMatch[0] : clampMeta(dateRaw);
    var conferenceTitle = getMetaAll(['meta[name="citation_conference_title"]'])[0] || '';
    var venue = getMetaAll(['meta[name="citation_journal_title"]', 'meta[name="citation_conference_title"]', 'meta[name="citation_inbook_title"]', 'meta[name="dc.publisher" i]', 'meta[property="og:site_name"]'])[0] || '';
    var rawPdfUrl = '';
    if (typeof document.querySelector === 'function') {
      var pdfMeta = document.querySelector('meta[name="citation_pdf_url"]');
      if (pdfMeta && typeof pdfMeta.getAttribute === 'function') {
        rawPdfUrl = pdfMeta.getAttribute('content') || '';
      }
      if (!rawPdfUrl) {
        var altPdf = document.querySelector('link[rel="alternate"][type="application/pdf"], link[type="application/pdf"][href]');
        if (altPdf && typeof altPdf.getAttribute === 'function') {
          rawPdfUrl = altPdf.getAttribute('href') || '';
        }
      }
    }
    var pdfUrl = rawPdfUrl ? resolveAbsUrl(rawPdfUrl).slice(0, 500) : '';
    if ((!title || authorsList.length === 0 || !doi || !year || !venue) && typeof document.querySelectorAll === 'function') {
      var ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (var k = 0; k < ldScripts.length; k += 1) {
        try {
          var parsed = JSON.parse(ldScripts[k].textContent || '');
          var items = Array.isArray(parsed) ? parsed : [parsed];
          for (var m = 0; m < items.length; m += 1) {
            var item = items[m];
            if (!item || typeof item !== 'object') continue;
            if (!title && typeof item.headline === 'string') title = clampMeta(item.headline);
            if (!title && typeof item.name === 'string') title = clampMeta(item.name);
            if (authorsList.length === 0 && item.author) {
              var rawAuthors = Array.isArray(item.author) ? item.author : [item.author];
              for (var a = 0; a < rawAuthors.length; a += 1) {
                var an = typeof rawAuthors[a] === 'string' ? rawAuthors[a] : rawAuthors[a] && rawAuthors[a].name;
                var ac = clampMeta(an);
                if (ac && authorsList.indexOf(ac) === -1) authorsList.push(ac);
              }
            }
            if (!doi && typeof item.identifier === 'string' && /10\\.\\d{4,9}\\//.test(item.identifier)) {
              doi = clampMeta(item.identifier);
            }
            if (!year && typeof item.datePublished === 'string') {
              var ym = /\\b(19|20)\\d{2}\\b/.exec(item.datePublished);
              year = ym ? ym[0] : clampMeta(item.datePublished);
            }
            if (!venue && item.isPartOf && typeof item.isPartOf.name === 'string') {
              venue = clampMeta(item.isPartOf.name);
            }
          }
        } catch (_e) {}
      }
    }
    var metadata = {
      title: clampMeta(title),
      authors: authorsList.slice(0, 12),
      doi: clampMeta(doi),
      year: clampMeta(year),
      venue: clampMeta(venue),
      conferenceTitle: clampMeta(conferenceTitle),
      pdfUrl: pdfUrl,
      metaTags: metaTags,
    };
    var mdLines = [];
    if (metadata.title) mdLines.push('title: ' + metadata.title);
    if (metadata.authors.length > 0) mdLines.push('authors: ' + metadata.authors.join(', '));
    if (metadata.doi) mdLines.push('doi: ' + metadata.doi);
    if (metadata.year) mdLines.push('year: ' + metadata.year);
    if (metadata.venue) mdLines.push('venue: ' + metadata.venue);
    if (metadata.conferenceTitle && metadata.conferenceTitle !== metadata.venue) {
      mdLines.push('conference: ' + metadata.conferenceTitle);
    }
    if (metadata.pdfUrl) mdLines.push('pdf_url: ' + metadata.pdfUrl);
    var fullMd = mdLines.join('\\n');
    var chars = Array.from(fullMd);
    var totalChars = chars.length;
    var sliceArr = startIndex >= totalChars ? [] : chars.slice(startIndex, startIndex + maxChars);
    var markdown = sliceArr.join('');
    return {
      url: location.href,
      title: document.title || '',
      mode: 'metadata',
      metadata: metadata,
      markdown: markdown,
      totalChars: totalChars,
      textLength: totalChars,
      truncated: startIndex + sliceArr.length < totalChars,
      excerpt: markdown.replace(/\\s+/g, ' ').slice(0, 300),
    };
  }
  if (mode === 'metadata') return extractMetadata();
  var root = document.querySelector('article') || document.querySelector('main') || document.querySelector('[role="main"]') || document.body || document.documentElement;
  var mathItemMap = typeof WeakMap === 'function' ? new WeakMap() : null;
  if (mathItemMap && root && typeof window !== 'undefined' && window && window.MathJax && window.MathJax.startup && window.MathJax.startup.document && typeof window.MathJax.startup.document.getMathItemsWithin === 'function') {
    try {
      var mjItems = window.MathJax.startup.document.getMathItemsWithin(root);
      if (mjItems && mjItems.length) {
        for (var mji = 0; mji < mjItems.length; mji += 1) {
          var mjItem = mjItems[mji];
          if (mjItem && mjItem.typesetRoot && typeof mjItem.math === 'string' && mjItem.math.trim()) {
            mathItemMap.set(mjItem.typesetRoot, {
              tex: mjItem.math.trim(),
              display: Boolean(mjItem.display),
            });
          }
        }
      }
    } catch (_e) { void _e; }
  }
  function extractMathInfo(el) {
    var cls = el.classList;
    var attrDisplay = typeof el.getAttribute === 'function' ? (el.getAttribute('display') || '').toLowerCase() : '';
    var display = Boolean(
      (cls && (cls.contains('katex-display') || cls.contains('MathJax_Display'))) ||
      attrDisplay === 'true' ||
      attrDisplay === 'block'
    );
    // Layer 1: MathJax v3/v4 startup.document.getMathItemsWithin live item.math + item.display
    if (mathItemMap && mathItemMap.has(el)) {
      var hit = mathItemMap.get(el);
      return { tex: hit.tex, display: Boolean(hit.display || display) };
    }
    if (mathItemMap && typeof el.querySelector === 'function') {
      var innerMjx = el.querySelector('mjx-container');
      if (innerMjx && mathItemMap.has(innerMjx)) {
        var innerHit = mathItemMap.get(innerMjx);
        return { tex: innerHit.tex, display: Boolean(innerHit.display || display) };
      }
    }
    // Layer 3a: MathJax v2 <script type="math/tex"> or <script type="math/tex; mode=display">
    if (isMathScriptNode(el)) {
      var scriptType = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '';
      return {
        tex: (el.textContent || '').trim(),
        display: display || /mode\\s*=\\s*display/i.test(scriptType),
      };
    }
    // Clone & strip .katex-html and mjx-assistive-mml visual layers BEFORE DOM text/annotation fallback
    var cleanRoot = typeof el.cloneNode === 'function' ? el.cloneNode(true) : el;
    if (cleanRoot !== el && typeof cleanRoot.querySelectorAll === 'function') {
      var visualLayers = cleanRoot.querySelectorAll('.katex-html, mjx-assistive-mml, .MJX_Assistive_MathML, .MathJax_Preview');
      for (var vi = 0; vi < visualLayers.length; vi += 1) {
        if (visualLayers[vi] && visualLayers[vi].parentNode) {
          visualLayers[vi].parentNode.removeChild(visualLayers[vi]);
        }
      }
    }
    // Layer 2: <annotation encoding="application/x-tex"> / encoding*="tex"
    var ann = typeof cleanRoot.querySelector === 'function'
      ? cleanRoot.querySelector('annotation[encoding="application/x-tex"], annotation[encoding*="tex" i], annotation[encoding*="latex" i]')
      : null;
    if (ann && ann.textContent && ann.textContent.trim()) {
      return { tex: ann.textContent.trim(), display: display };
    }
    // Layer 3b: Nested MathJax v2 script[type^="math/tex"]
    var nestedScript = typeof cleanRoot.querySelector === 'function'
      ? cleanRoot.querySelector('script[type^="math/tex" i]')
      : null;
    if (nestedScript && nestedScript.textContent && nestedScript.textContent.trim()) {
      var nType = typeof nestedScript.getAttribute === 'function' ? (nestedScript.getAttribute('type') || '') : '';
      return {
        tex: nestedScript.textContent.trim(),
        display: display || /mode\\s*=\\s*display/i.test(nType),
      };
    }
    // Layer 4: data-tex / data-latex / alttext attributes (on container or inner <math>)
    var attrTex = typeof el.getAttribute === 'function'
      ? (el.getAttribute('data-tex') || el.getAttribute('data-latex') || el.getAttribute('alttext'))
      : '';
    if (!attrTex && typeof cleanRoot.querySelector === 'function') {
      var carrier = cleanRoot.querySelector('[data-tex], [data-latex], math[alttext], [alttext]');
      if (carrier && typeof carrier.getAttribute === 'function') {
        attrTex = carrier.getAttribute('data-tex') || carrier.getAttribute('data-latex') || carrier.getAttribute('alttext') || '';
      }
    }
    if (!attrTex && typeof el.getAttribute === 'function') {
      attrTex = el.getAttribute('aria-label') || '';
    }
    if (attrTex && String(attrTex).trim()) {
      return { tex: String(attrTex).trim(), display: display };
    }
    // Layer 5: Cleaned clone text fallback (free of .katex-html / mjx-assistive-mml duplication)
    return {
      tex: (cleanRoot.textContent || '').replace(/\\s+/g, ' ').trim(),
      display: display,
    };
  }
  function isMathNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (isMathScriptNode(node)) return true;
    var rawTag = String(node.tagName || '');
    var tagLower = rawTag.toLowerCase();
    if (tagLower === 'math' || rawTag.toUpperCase() === 'MJX-CONTAINER') return true;
    if (node.classList && (node.classList.contains('katex-display') || node.classList.contains('katex'))) return true;
    if (typeof node.hasAttribute === 'function' && (node.hasAttribute('data-tex') || node.hasAttribute('data-latex'))) return true;
    if (typeof node.getAttribute === 'function' && node.getAttribute('alttext') && (tagLower === 'span' || (node.classList && node.classList.contains('ltx_Math')))) return true;
    return false;
  }
  function maxBacktickRun(str) {
    var maxRun = 0;
    var cur = 0;
    for (var i = 0; i < str.length; i += 1) {
      if (str.charCodeAt(i) === 96) {
        cur += 1;
        if (cur > maxRun) maxRun = cur;
      } else {
        cur = 0;
      }
    }
    return maxRun;
  }
  function wrapInlineCode(codeText) {
    if (!codeText) return '';
    var fence = '\`'.repeat(maxBacktickRun(codeText) + 1);
    var needsPad = codeText.charCodeAt(0) === 96 || codeText.charCodeAt(codeText.length - 1) === 96 || (codeText.charCodeAt(0) === 32 && codeText.charCodeAt(codeText.length - 1) === 32);
    return needsPad ? fence + ' ' + codeText + ' ' + fence : fence + codeText + fence;
  }
  function wrapFencedCodeBlock(rawCode, lang) {
    var fence = '\`'.repeat(Math.max(3, maxBacktickRun(rawCode) + 1));
    return fence + lang + '\\n' + rawCode + '\\n' + fence;
  }
  function detectCodeLang(node) {
    function langFromEl(el) {
      if (!el || el.nodeType !== 1) return '';
      if (typeof el.getAttribute === 'function') {
        var dl = el.getAttribute('data-lang') || el.getAttribute('data-language') || el.getAttribute('lang');
        if (dl && /^[a-z0-9_+#.-]{1,32}$/i.test(dl.trim()) && !/^[a-z]{2}(-[a-z]{2})?$/i.test(dl.trim())) {
          return dl.trim().toLowerCase();
        }
        var rawDataLang = el.getAttribute('data-lang') || el.getAttribute('data-language');
        if (rawDataLang && /^[a-z0-9_+#.-]{1,32}$/i.test(rawDataLang.trim())) {
          return rawDataLang.trim().toLowerCase();
        }
      }
      var cls = typeof el.className === 'string' ? el.className : '';
      if (cls) {
        var m = /(?:^|\\s)(?:language|lang|brush)-([a-z0-9_+#.-]+)/i.exec(cls);
        if (m && m[1]) return m[1].toLowerCase();
        var hl = /(?:^|\\s)highlight-source-([a-z0-9_+#.-]+)/i.exec(cls);
        if (hl && hl[1]) return hl[1].toLowerCase();
      }
      return '';
    }
    var direct = langFromEl(node);
    if (direct) return direct;
    if (typeof node.querySelector === 'function') {
      var codeChild = node.querySelector('code, [data-lang], [data-language], [class*="language-"], [class*="lang-"]');
      var downward = langFromEl(codeChild);
      if (downward) return downward;
    }
    var parent = node.parentElement;
    var hops = 0;
    while (parent && hops < 3) {
      var upward = langFromEl(parent);
      if (upward) return upward;
      parent = parent.parentElement;
      hops += 1;
    }
    return '';
  }
  function renderPreBlock(preNode, langHint) {
    var lang = langHint || detectCodeLang(preNode);
    var clone = typeof preNode.cloneNode === 'function' ? preNode.cloneNode(true) : preNode;
    if (clone !== preNode && typeof clone.querySelectorAll === 'function') {
      var gutters = clone.querySelectorAll('.line-numbers-rows, .gutter, .hljs-ln-numbers, .linenodiv, .line-number, [data-line-number]');
      for (var gi = 0; gi < gutters.length; gi += 1) {
        if (gutters[gi] && gutters[gi].parentNode) {
          gutters[gi].parentNode.removeChild(gutters[gi]);
        }
      }
    }
    var rawCode = (clone.textContent || '').replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
    if (!rawCode.trim()) return '';
    return wrapFencedCodeBlock(rawCode, lang);
  }
  function inlineText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return (node.nodeValue || '').replace(/\\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    if (isSkipped(node)) return '';
    var tag = String(node.tagName || '').toUpperCase();
    if (isMathNode(node)) {
      var info = extractMathInfo(node);
      if (!info.tex) return '';
      return info.display ? '$$\\n' + info.tex + '\\n$$' : '$' + info.tex + '$';
    }
    if (tag === 'BR') return '\\n';
    if (tag === 'CODE') {
      var codeText = (node.textContent || '').trim();
      return wrapInlineCode(codeText);
    }
    if (tag === 'A') {
      var rawHref = typeof node.getAttribute === 'function' ? (node.getAttribute('href') || '') : '';
      var label = collectInline(node).trim();
      if (!label) return '';
      var absHref = resolveAbsUrl(rawHref);
      if (!absHref) return label;
      return '[' + label + '](' + absHref + ')';
    }
    if (tag === 'IMG') {
      var alt = typeof node.getAttribute === 'function' ? (node.getAttribute('alt') || '').trim() : '';
      var rawSrc = typeof node.getAttribute === 'function' ? (node.getAttribute('src') || '') : '';
      var absSrc = resolveAbsUrl(rawSrc);
      if (!absSrc) return alt;
      return alt ? '![' + alt + '](' + absSrc + ')' : '![](' + absSrc + ')';
    }
    return collectInline(node);
  }
  function collectInline(el) {
    var out = '';
    for (var c = el.firstChild; c; c = c.nextSibling) out += inlineText(c);
    return out;
  }
  function renderTable(table) {
    var rows = Array.from(table.querySelectorAll('tr'));
    if (rows.length === 0) return '';
    var lines = [];
    for (var i = 0; i < rows.length; i += 1) {
      if (isSkipped(rows[i])) continue;
      var cells = Array.from(rows[i].children).filter(function(c){ return (c.tagName === 'TH' || c.tagName === 'TD') && !isSkipped(c); });
      if (cells.length === 0) continue;
      var texts = cells.map(function(cell){
        return collectInline(cell)
          .replace(/[\\r\\n]+/g, ' ')
          .replace(/\\s+/g, ' ')
          .trim()
          .replace(/\\|/g, '\\\\|');
      });
      lines.push('| ' + texts.join(' | ') + ' |');
      if (lines.length === 1) {
        lines.push('| ' + texts.map(function(){ return '---'; }).join(' | ') + ' |');
      }
    }
    return lines.join('\\n');
  }
  function renderFigure(fig) {
    if (typeof fig.querySelector === 'function') {
      var codePre = fig.querySelector('td.code pre, pre');
      if (codePre && !fig.querySelector('img')) {
        return renderPreBlock(codePre, detectCodeLang(fig) || detectCodeLang(codePre));
      }
    }
    var parts = [];
    var captionText = '';
    for (var fc = fig.firstChild; fc; fc = fc.nextSibling) {
      if (!fc || fc.nodeType !== 1 || isSkipped(fc)) continue;
      if (fc.tagName === 'FIGCAPTION') {
        captionText = collectInline(fc).replace(/[\\r\\n]+/g, ' ').trim();
      } else if (fc.tagName === 'IMG') {
        var imgMd = inlineText(fc);
        if (imgMd) parts.push(imgMd);
      } else if (fc.tagName === 'TABLE') {
        var figTbl = renderTable(fc);
        if (figTbl) parts.push(figTbl);
      } else {
        var sub = collectInline(fc).trim();
        if (sub) parts.push(sub);
      }
    }
    if (parts.length === 0 && typeof fig.querySelectorAll === 'function') {
      var imgs = fig.querySelectorAll('img');
      for (var ii = 0; ii < imgs.length; ii += 1) {
        if (!isSkipped(imgs[ii])) {
          var im = inlineText(imgs[ii]);
          if (im) parts.push(im);
        }
      }
    }
    if (!captionText && typeof fig.querySelector === 'function') {
      var capEl = fig.querySelector('figcaption');
      if (capEl && !isSkipped(capEl)) {
        captionText = collectInline(capEl).replace(/[\\r\\n]+/g, ' ').trim();
      }
    }
    if (captionText) parts.push('*' + captionText + '*');
    return parts.join('\\n');
  }
  function renderList(node, listDepth) {
    var items = Array.from(node.children || []).filter(function(c){ return c.tagName === 'LI' && !isSkipped(c); });
    var listLines = [];
    for (var i = 0; i < items.length; i += 1) {
      var prefix = '  '.repeat(listDepth) + (node.tagName === 'OL' ? (i + 1) + '. ' : '- ');
      var itemText = collectInline(items[i]).trim();
      if (itemText) listLines.push(prefix + itemText);
    }
    return listLines.join('\\n');
  }
  var blocks = [];
  var walkedNodes = 0;
  var MAX_WALK_NODES = 35000;
  function walk(node, listDepth) {
    if (!node || walkedNodes >= MAX_WALK_NODES) return;
    walkedNodes += 1;
    if (node.nodeType === 3) {
      if (mode === 'article') {
        var t = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (t) blocks.push(t);
      }
      return;
    }
    if (node.nodeType !== 1 || isSkipped(node)) return;
    var tag = String(node.tagName || '').toUpperCase();
    if (isMathNode(node)) {
      if (mode === 'article' || mode === 'formula') {
        var mInfo = extractMathInfo(node);
        if (mInfo.tex) {
          blocks.push(mInfo.display ? '$$\\n' + mInfo.tex + '\\n$$' : '$' + mInfo.tex + '$');
        }
      }
      return;
    }
    if (tag === 'TABLE') {
      if (mode === 'article' || mode === 'table') {
        var tbl = renderTable(node);
        if (tbl) blocks.push(tbl);
      }
      return;
    }
    if (tag === 'UL' || tag === 'OL') {
      if (mode === 'article' || mode === 'list') {
        var lst = renderList(node, listDepth);
        if (lst) blocks.push(lst);
        return;
      }
    }
    if (mode === 'article') {
      if (tag === 'FIGURE') {
        var figOut = renderFigure(node);
        if (figOut) blocks.push(figOut);
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        var lvl = Number(tag.slice(1));
        var heading = collectInline(node).trim();
        if (heading) blocks.push('#'.repeat(lvl) + ' ' + heading);
        return;
      }
      if (tag === 'PRE') {
        var fenced = renderPreBlock(node, '');
        if (fenced) blocks.push(fenced);
        return;
      }
      if (tag === 'BLOCKQUOTE') {
        var q = collectInline(node).trim();
        if (q) blocks.push(q.split('\\n').map(function(l){ return '> ' + l.trim(); }).join('\\n'));
        return;
      }
      if (tag === 'P') {
        var p = collectInline(node).trim();
        if (p) blocks.push(p);
        return;
      }
    }
    if (node.shadowRoot) {
      for (var sc = node.shadowRoot.firstChild; sc; sc = sc.nextSibling) {
        walk(sc, listDepth);
      }
    }
    for (var child = node.firstChild; child; child = child.nextSibling) {
      walk(child, listDepth);
    }
  }
  if (root) walk(root, 0);
  var fullMarkdown = blocks.join('\\n\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  var chars = Array.from(fullMarkdown);
  var totalChars = chars.length;
  var sliceArr = startIndex >= totalChars ? [] : chars.slice(startIndex, startIndex + maxChars);
  var sliceChars = sliceArr.length;
  var markdown = sliceArr.join('');
  var truncated = startIndex + sliceChars < totalChars;
  var excerpt = markdown.replace(/\\s+/g, ' ').slice(0, 300);
  return {
    url: location.href,
    title: document.title || '',
    mode: mode,
    markdown: markdown,
    totalChars: totalChars,
    textLength: totalChars,
    truncated: truncated,
    excerpt: excerpt
  };
})(${safeMax}, ${safeStart})`;
}

export function quadCenter(quad: readonly number[]): { x: number; y: number } | null {
  if (quad.length < 8) return null;
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  if (xs.some((v) => !Number.isFinite(v)) || ys.some((v) => !Number.isFinite(v))) return null;
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  if (maxX - minX < 0.5 || maxY - minY < 0.5) return null;
  const x = xs.reduce((sum, v) => sum + v, 0) / 4;
  const y = ys.reduce((sum, v) => sum + v, 0) / 4;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function readImageDimensions(buffer: Buffer, mimeType: 'image/png' | 'image/jpeg'): { width: number; height: number } {
  if (mimeType === 'image/png' && buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  if (mimeType === 'image/jpeg' && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1]!;
      const len = buffer.readUInt16BE(offset + 2);
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  }
  return { width: 0, height: 0 };
}

function mouseButtonsBitmask(button: 'left' | 'right' | 'middle'): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

function formatConsoleArg(arg: Record<string, unknown>): string {
  if (typeof arg.value === 'string') return arg.value;
  if (arg.value !== undefined) {
    try {
      return JSON.stringify(arg.value);
    } catch {
      // boundary-allow empty-catch: fallback to string conversion for unserializable CDP console values
      return String(arg.value);
    }
  }
  if (typeof arg.description === 'string') return arg.description;
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  return typeof arg.type === 'string' ? `[${arg.type}]` : '';
}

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
      // Enable observation, navigation lifecycle, and OOPIF auto-attach on a best-effort basis with bounded timeout.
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
      const clampedMessage = typeof params.message === 'string'
        ? params.message.slice(0, MAX_JS_DIALOG_TEXT_CHARS)
        : '';
      const clampedDefaultPrompt = typeof params.defaultPrompt === 'string'
        ? params.defaultPrompt.slice(0, MAX_JS_DIALOG_TEXT_CHARS)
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
          this.pendingDialog.promptText = params.userInput.slice(0, MAX_JS_DIALOG_TEXT_CHARS);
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
        // Only remove in-flight requests belonging to the detached child target; preserve main-frame requests.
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

  private async evaluateInternal<T>(expression: string, sessionId?: string): Promise<T> {
    const reply = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: false,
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

  private async getViewport(): Promise<{ w: number; h: number; dpr: number }> {
    const { viewport } = await this.getViewportAndScroll();
    return viewport;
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

  private async resolveSelectorBackendIds(selector: string): Promise<Set<number>> {
    const doc = await this.send<{ root?: { nodeId?: number } }>('DOM.getDocument', { depth: 1, pierce: true });
    const rootNodeId = doc?.root?.nodeId;
    if (typeof rootNodeId !== 'number') return new Set<number>();
    const found = await this.send<{ nodeId?: number }>('DOM.querySelector', {
      nodeId: rootNodeId,
      selector,
    });
    if (typeof found?.nodeId !== 'number' || found.nodeId === 0) {
      throw new BrowserBridgeError({
        code: 'NOT_FOUND',
        message: `selector did not match any element: ${selector}`,
        details: { selector },
      });
    }
    const described = await this.send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', {
      nodeId: found.nodeId,
    });
    const set = new Set<number>();
    if (typeof described?.node?.backendNodeId === 'number') {
      set.add(described.node.backendNodeId);
    }
    return set;
  }

  async snapshot(options: Partial<BrowserSnapshotOptions> = {}): Promise<CdpSnapshotResult> {
    await this.ensureAttached();
    const interactiveOnly = options.interactiveOnly !== false;
    const maxChars = options.maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
    const wantsDiff = options.diff === true;

    let rootBackendNodeIds: Set<number> | null = null;
    if (typeof options.selector === 'string' && options.selector.trim() !== '') {
      rootBackendNodeIds = await this.resolveSelectorBackendIds(options.selector.trim());
    }

    const axFrames: CdpAxFrameInput[] = [];
    const mainAx = await this.send<{ nodes?: CdpAXNode[] }>('Accessibility.getFullAXTree');
    axFrames.push({ nodes: Array.isArray(mainAx?.nodes) ? mainAx.nodes : [] });

    // Traverse attached cross-origin/OOPIF child sessions when available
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
    try {
      await this.send(
        'DOM.scrollIntoViewIfNeeded',
        { backendNodeId: entry.backendDOMNodeId },
        entry.sessionId,
      );
    } catch (error) {
      this.log(`[browser.cdp] scrollIntoViewIfNeeded fallback for ${entry.ref}: ${messageOf(error)}`);
    }
    try {
      const boxModel = await this.send<{
        model?: { content?: number[]; border?: number[]; padding?: number[] };
      }>('DOM.getBoxModel', { backendNodeId: entry.backendDOMNodeId }, entry.sessionId);
      const quad = boxModel?.model?.border ?? boxModel?.model?.content ?? boxModel?.model?.padding;
      if (Array.isArray(quad)) {
        const center = quadCenter(quad);
        if (center !== null) return center;
      }
    } catch (error) {
      this.log(`[browser.cdp] DOM.getBoxModel fallback for ${entry.ref}: ${messageOf(error)}`);
    }
    if (entry.box && entry.box.w >= 0.5 && entry.box.h >= 0.5) {
      let scrollX = 0;
      let scrollY = 0;
      try {
        const scroll = await this.evaluateInternal<{ x?: number; y?: number }>(
          '({ x: window.scrollX || (document.documentElement && document.documentElement.scrollLeft) || 0, y: window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0 })',
          entry.sessionId,
        );
        if (scroll && typeof scroll.x === 'number' && Number.isFinite(scroll.x)) scrollX = scroll.x;
        if (scroll && typeof scroll.y === 'number' && Number.isFinite(scroll.y)) scrollY = scroll.y;
      } catch (error) {
        this.log(`[browser.cdp] scroll offset fallback for ${entry.ref}: ${messageOf(error)}`);
      }
      return {
        x: entry.box.x + entry.box.w / 2 - scrollX,
        y: entry.box.y + entry.box.h / 2 - scrollY,
      };
    }
    throw new BrowserBridgeError({
      code: 'STALE_REF',
      message: `element box could not be resolved for ref: ${entry.ref}`,
      details: { ref: entry.ref },
    });
  }

  private async assertCoordinateNotPasswordOrOtp(x: number, y: number): Promise<void> {
    const roundedX = Math.round(x);
    const roundedY = Math.round(y);
    try {
      const located = await this.send<{ backendNodeId?: number; nodeId?: number }>(
        'DOM.getNodeForLocation',
        {
          x: roundedX,
          y: roundedY,
          includeUserAgentShadowDOM: true,
          ignorePointerEventsNone: false,
        },
      );
      if (typeof located?.backendNodeId === 'number' && located.backendNodeId > 0) {
        const described = await this.send<{ node?: CdpDescribedNode }>(
          'DOM.describeNode',
          { backendNodeId: located.backendNodeId, depth: -1, pierce: true },
        );
        if (isPasswordOrOtpNode(described?.node)) {
          throw new BrowserBridgeError({
            code: 'BLOCKED',
            message: 'password/OTP fields cannot be interacted with by agent bridge',
            details: { reason: 'password_field', takeoverRequired: true, point: { x: roundedX, y: roundedY } },
          });
        }
      }
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.log(`[browser.cdp] DOM.getNodeForLocation check failed (fail-closed): ${messageOf(error)}`);
      throw new BrowserBridgeError({
        code: 'BLOCKED',
        message: 'coordinate password/OTP verification failed (fail-closed)',
        details: { reason: 'password_check_failed', takeoverRequired: true, point: { x: roundedX, y: roundedY } },
      });
    }

    try {
      const hitNodes = await this.evaluateInternal<Array<{ nodeName?: string; attributes?: string[] }> | null>(
        `(function(px, py) {
          function serialize(el) {
            if (!el || !el.nodeName) return null;
            var flat = [];
            if (el.attributes) {
              for (var i = 0; i < el.attributes.length; i += 1) {
                flat.push(el.attributes[i].name, el.attributes[i].value);
              }
            }
            return { nodeName: String(el.nodeName), attributes: flat };
          }
          var out = [];
          var el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(px, py) : null;
          var depth = 0;
          while (el && depth < 16) {
            depth += 1;
            var s = serialize(el);
            if (s) out.push(s);
            var lbl = typeof el.closest === 'function' ? el.closest('label') : null;
            if (lbl && lbl.control) {
              var cs = serialize(lbl.control);
              if (cs) out.push(cs);
            }
            if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
              var inner = el.shadowRoot.elementFromPoint(px, py);
              if (inner && inner !== el) {
                el = inner;
                continue;
              }
            }
            break;
          }
          return out;
        })(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
      );
      if (Array.isArray(hitNodes)) {
        for (const node of hitNodes) {
          if (isPasswordOrOtpNode(node)) {
            throw new BrowserBridgeError({
              code: 'BLOCKED',
              message: 'password/OTP fields cannot be interacted with by agent bridge',
              details: { reason: 'password_field', takeoverRequired: true, point: { x: roundedX, y: roundedY } },
            });
          }
        }
      }
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.log(`[browser.cdp] coordinate hit-test check failed (fail-closed): ${messageOf(error)}`);
      throw new BrowserBridgeError({
        code: 'BLOCKED',
        message: 'coordinate password/OTP verification failed (fail-closed)',
        details: { reason: 'password_check_failed', takeoverRequired: true, point: { x: roundedX, y: roundedY } },
      });
    }
  }

  private async assertFocusedElementNotPasswordOrOtp(key: string): Promise<void> {
    const inspectActiveExpr = `(function() {
      var el = document.activeElement;
      var depth = 0;
      while (el && depth < 16) {
        depth += 1;
        if (el.shadowRoot && el.shadowRoot.activeElement) {
          el = el.shadowRoot.activeElement;
          continue;
        }
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          try {
            if (el.contentDocument && el.contentDocument.activeElement) {
              el = el.contentDocument.activeElement;
              continue;
            }
          } catch (_e) {}
        }
        break;
      }
      if (!el || !el.nodeName) return null;
      var flat = [];
      if (el.attributes) {
        for (var i = 0; i < el.attributes.length; i += 1) {
          flat.push(el.attributes[i].name, el.attributes[i].value);
        }
      }
      return { nodeName: String(el.nodeName), attributes: flat };
    })()`;

    const sessionsToCheck: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    for (const sessionId of sessionsToCheck) {
      try {
        const focused = await this.evaluateInternal<{ nodeName?: string; attributes?: string[] } | null>(
          inspectActiveExpr,
          sessionId,
        );
        if (isPasswordOrOtpNode(focused)) {
          throw new BrowserBridgeError({
            code: 'BLOCKED',
            message: 'password/OTP fields cannot receive key presses from agent bridge',
            details: { reason: 'password_field', takeoverRequired: true, key },
          });
        }
        // Penetrate Closed Shadow Roots on both custom elements and standard hosts (`<div>`/`<span>`/etc.)
        // via CDP `DOM.describeNode({ pierce: true })`.
        const focusedTag = typeof focused?.nodeName === 'string' ? focused.nodeName.trim().toUpperCase() : '';
        if (focusedTag !== '' && focusedTag !== 'BODY' && focusedTag !== 'HTML') {
          const activeObj = await this.send<{ result?: { objectId?: string } }>(
            'Runtime.evaluate',
            { expression: 'document.activeElement', returnByValue: false },
            sessionId,
          );
          if (typeof activeObj?.result?.objectId === 'string') {
            const pierced = await this.send<{ node?: CdpDescribedNode }>(
              'DOM.describeNode',
              { objectId: activeObj.result.objectId, depth: -1, pierce: true },
              sessionId,
            );
            if (isPasswordOrOtpNode(pierced?.node)) {
              throw new BrowserBridgeError({
                code: 'BLOCKED',
                message: 'password/OTP fields cannot receive key presses from agent bridge',
                details: { reason: 'password_field', takeoverRequired: true, key },
              });
            }
          }
        }
      } catch (error) {
        if (error instanceof BrowserBridgeError) throw error;
        this.log(`[browser.cdp] activeElement password/OTP check failed (fail-closed): ${messageOf(error)}`);
        throw new BrowserBridgeError({
          code: 'BLOCKED',
          message: 'focused element password/OTP verification failed (fail-closed)',
          details: { reason: 'password_check_failed', takeoverRequired: true, key },
        });
      }
    }
  }

  private async assertRefNotOccluded(entry: CdpRefEntry, x: number, y: number): Promise<void> {
    if (entry.sessionId !== undefined) {
      return;
    }
    const roundedX = Math.round(x);
    const roundedY = Math.round(y);
    let hitBackendNodeId: number | undefined;
    try {
      const located = await this.send<{ backendNodeId?: number; nodeId?: number }>('DOM.getNodeForLocation', {
        x: roundedX,
        y: roundedY,
        includeUserAgentShadowDOM: true,
        ignorePointerEventsNone: true,
      });
      hitBackendNodeId = located?.backendNodeId;
    } catch (error) {
      this.log(`[browser.cdp] occlusion hit-test skipped for ${entry.ref}: ${messageOf(error)}`);
      return;
    }

    if (
      typeof hitBackendNodeId !== 'number' ||
      hitBackendNodeId <= 0 ||
      hitBackendNodeId === entry.backendDOMNodeId
    ) {
      return;
    }

    let hitNode: CdpDescribedNode | undefined;
    try {
      const hitDescribed = await this.send<{ node?: CdpDescribedNode }>('DOM.describeNode', {
        backendNodeId: hitBackendNodeId,
        depth: -1,
        pierce: true,
      });
      hitNode = hitDescribed?.node;
    } catch (error) {
      this.log(`[browser.cdp] occlusion describeNode skipped for ${entry.ref}: ${messageOf(error)}`);
    }

    if (isPasswordOrOtpNode(hitNode)) {
      throw new BrowserBridgeError({
        code: 'BLOCKED',
        message: 'password/OTP fields cannot be interacted with by agent bridge',
        details: {
          reason: 'password_field',
          takeoverRequired: true,
          ref: entry.ref,
          point: { x: roundedX, y: roundedY },
        },
      });
    }

    let checkVerdict:
      | {
          occluded: boolean;
          blockerTag?: string;
          blockerRole?: string;
          blockerLabel?: string;
        }
      | undefined;

    try {
      const [targetResolved, hitResolved] = await Promise.all([
        this.send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
          backendNodeId: entry.backendDOMNodeId,
        }),
        this.send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
          backendNodeId: hitBackendNodeId,
        }),
      ]);
      const targetObjectId = targetResolved?.object?.objectId;
      const hitObjectId = hitResolved?.object?.objectId;
      if (typeof targetObjectId === 'string' && typeof hitObjectId === 'string' && targetObjectId !== hitObjectId) {
        const rel = await this.send<{
          result?: {
            value?: {
              occluded: boolean;
              blockerTag?: string;
              blockerRole?: string;
              blockerLabel?: string;
            };
          };
        }>('Runtime.callFunctionOn', {
          objectId: targetObjectId,
          arguments: [{ objectId: hitObjectId }],
          returnByValue: true,
          functionDeclaration: `function(hitNode) {
            if (!this || !hitNode) return { occluded: false };
            var hitEl = hitNode.nodeType === 1 ? hitNode : hitNode.parentElement;
            var targetEl = this.nodeType === 1 ? this : this.parentElement;
            if (!hitEl || !targetEl) return { occluded: false };
            if (targetEl === hitEl || targetEl.contains(hitEl) || hitEl.contains(targetEl)) {
              return { occluded: false };
            }
            if (hitEl.tagName === 'LABEL' && (hitEl.control === targetEl || (targetEl.id && hitEl.getAttribute('for') === targetEl.id))) {
              return { occluded: false };
            }
            if (targetEl.tagName === 'LABEL' && (targetEl.control === hitEl || (hitEl.id && targetEl.getAttribute('for') === hitEl.id))) {
              return { occluded: false };
            }
            var rootA = typeof targetEl.getRootNode === 'function' ? targetEl.getRootNode() : null;
            var rootB = typeof hitEl.getRootNode === 'function' ? hitEl.getRootNode() : null;
            if (rootA && rootA.host && (rootA.host === hitEl || hitEl.contains(rootA.host))) {
              return { occluded: false };
            }
            if (rootB && rootB.host && (rootB.host === targetEl || targetEl.contains(rootB.host))) {
              return { occluded: false };
            }
            var dialog = typeof hitEl.closest === 'function'
              ? hitEl.closest('[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"], .modal, [class*="modal"], [class*="overlay"], [class*="backdrop"]')
              : null;
            var blockerRole = (hitEl.getAttribute && hitEl.getAttribute('role')) || (dialog && dialog.getAttribute && dialog.getAttribute('role')) || '';
            var blockerLabel = dialog
              ? ((dialog.getAttribute && (dialog.getAttribute('aria-label') || dialog.getAttribute('id'))) || dialog.tagName.toLowerCase())
              : (hitEl.tagName.toLowerCase() + (hitEl.id ? '#' + hitEl.id : ''));
            return {
              occluded: true,
              blockerTag: hitEl.tagName.toLowerCase(),
              ...(blockerRole ? { blockerRole: String(blockerRole) } : {}),
              blockerLabel: String(blockerLabel || '').slice(0, 120),
            };
          }`,
        });
        checkVerdict = rel?.result?.value;
      }
    } catch (error) {
      this.log(`[browser.cdp] occlusion DOM containment check skipped for ${entry.ref}: ${messageOf(error)}`);
    }

    if (checkVerdict === undefined && hitNode) {
      const hitAttrs = parseFlatAttributes(hitNode.attributes);
      const hitRole = (hitAttrs.get('role') ?? '').trim().toLowerCase();
      const hitAriaModal = (hitAttrs.get('aria-modal') ?? '').trim().toLowerCase();
      const hitClass = (hitAttrs.get('class') ?? '').trim().toLowerCase();
      const hitTag = (hitNode.nodeName ?? '').trim().toLowerCase();
      const looksLikeModalOverlay =
        hitRole === 'dialog' ||
        hitRole === 'alertdialog' ||
        hitAriaModal === 'true' ||
        hitTag === 'dialog' ||
        /(^|\s|[-_])(modal|backdrop|overlay|mask|drawer)($|\s|[-_])/.test(hitClass);
      if (looksLikeModalOverlay) {
        checkVerdict = {
          occluded: true,
          blockerTag: hitTag || 'div',
          ...(hitRole !== '' ? { blockerRole: hitRole } : {}),
          blockerLabel: (hitAttrs.get('aria-label') ?? hitAttrs.get('id') ?? hitClass ?? hitTag).slice(0, 120),
        };
      }
    }

    if (checkVerdict?.occluded === true) {
      const blockerSummary = [
        checkVerdict.blockerRole ? `role="${checkVerdict.blockerRole}"` : '',
        checkVerdict.blockerLabel ? `"${checkVerdict.blockerLabel}"` : checkVerdict.blockerTag ?? 'overlay',
      ]
        .filter(Boolean)
        .join(' ');
      throw new BrowserBridgeError({
        code: 'ELEMENT_OCCLUDED',
        message: `[ELEMENT_OCCLUDED] ref ${entry.ref} (${entry.role}${entry.name ? ` "${entry.name}"` : ''}) at (${roundedX}, ${roundedY}) is occluded by ${blockerSummary || 'another element'}. Close or dismiss the blocking modal/overlay first, then take a fresh snapshot.`,
        details: {
          ref: entry.ref,
          point: { x: roundedX, y: roundedY },
          targetBackendNodeId: entry.backendDOMNodeId,
          hitBackendNodeId,
          ...(checkVerdict.blockerTag ? { blockerTag: checkVerdict.blockerTag } : {}),
          ...(checkVerdict.blockerRole ? { blockerRole: checkVerdict.blockerRole } : {}),
          ...(checkVerdict.blockerLabel ? { blockerLabel: checkVerdict.blockerLabel } : {}),
        },
      });
    }
  }

  async click(target: BrowserClickOptions): Promise<unknown> {
    await this.ensureAttached();
    let x: number;
    let y: number;
    let entry: CdpRefEntry | null = null;
    if (typeof target.ref === 'string') {
      entry = this.requireRef(target.ref);
      // Security invariant: inspect DOM node attributes (with `pierce: true` for Closed Shadow Roots) BEFORE clicking.
      const described = await this.send<{ node?: CdpDescribedNode }>(
        'DOM.describeNode',
        { backendNodeId: entry.backendDOMNodeId, depth: -1, pierce: true },
        entry.sessionId,
      );
      if (isPasswordOrOtpNode(described?.node)) {
        throw new BrowserBridgeError({
          code: 'BLOCKED',
          message: 'password/OTP fields cannot be interacted with by agent bridge',
          details: { reason: 'password_field', ref: target.ref },
        });
      }
      const center = await this.resolveRefCenter(entry);
      x = center.x;
      y = center.y;
      await this.assertRefNotOccluded(entry, x, y);
    } else if (typeof target.x === 'number' && Number.isFinite(target.x) && typeof target.y === 'number' && Number.isFinite(target.y)) {
      x = target.x;
      y = target.y;
      // Security invariant: inspect DOM node at (x, y) BEFORE dispatching mouse events to prevent password/OTP bypass.
      await this.assertCoordinateNotPasswordOrOtp(x, y);
    } else {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'click requires {ref} or {x,y}',
      });
    }

    const button = target.button ?? 'left';
    const buttons = mouseButtonsBitmask(button);
    const doubleClick = target.doubleClick === true;
    const sessionId = entry?.sessionId;

    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, sessionId);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1 }, sessionId);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 }, sessionId);
    if (doubleClick) {
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 2 }, sessionId);
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 2 }, sessionId);
    }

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
    } else if (typeof target.x === 'number' && Number.isFinite(target.x) && typeof target.y === 'number' && Number.isFinite(target.y)) {
      x = target.x;
      y = target.y;
    } else {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'hover requires {ref} or {x,y}',
      });
    }

    await this.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, button: 'none', buttons: 0 },
      entry?.sessionId,
    );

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
    const clear = options.clear === true;
    const submit = options.submit === true;

    // Security invariant: inspect DOM node attributes (with `pierce: true`) BEFORE focusing or typing.
    const described = await this.send<{ node?: CdpDescribedNode }>(
      'DOM.describeNode',
      { backendNodeId: entry.backendDOMNodeId, depth: -1, pierce: true },
      entry.sessionId,
    );
    if (isPasswordOrOtpNode(described?.node)) {
      throw new BrowserBridgeError({
        code: 'BLOCKED',
        message: 'password fields cannot be typed by agent bridge',
        details: { reason: 'password_field', ref: options.ref },
      });
    }

    const describedAttrs = parseFlatAttributes(described?.node?.attributes);
    const describedTag = (described?.node?.nodeName ?? '').trim().toUpperCase();
    const isFormInputOrTextarea =
      describedTag === 'INPUT' || describedTag === 'TEXTAREA' || describedTag === 'SELECT';
    const rawContentEditable = describedAttrs.get('contenteditable');
    let isContentEditable =
      !isFormInputOrTextarea &&
      rawContentEditable !== undefined &&
      rawContentEditable.trim().toLowerCase() !== 'false';
    let resolvedObjectId: string | undefined;

    if (!isFormInputOrTextarea && !isContentEditable) {
      try {
        const resolved = await this.send<{ object?: { objectId?: string } }>(
          'DOM.resolveNode',
          { backendNodeId: entry.backendDOMNodeId },
          entry.sessionId,
        );
        resolvedObjectId = resolved?.object?.objectId;
        if (typeof resolvedObjectId === 'string') {
          const ceProbe = await this.send<{ result?: { value?: boolean } }>(
            'Runtime.callFunctionOn',
            {
              objectId: resolvedObjectId,
              functionDeclaration: 'function() { return Boolean(this && this.isContentEditable); }',
              returnByValue: true,
            },
            entry.sessionId,
          );
          isContentEditable = ceProbe?.result?.value === true;
        }
      } catch (error) {
        this.log(`[browser.cdp] contenteditable probe skipped during typeText: ${messageOf(error)}`);
      }
    }

    try {
      await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendDOMNodeId }, entry.sessionId);
    } catch (error) {
      this.log(`[browser.cdp] scrollIntoViewIfNeeded skipped during typeText: ${messageOf(error)}`);
    }

    if (isContentEditable) {
      // Perform real center-coordinate click first to wake ProseMirror/Lexical/Slate selection & caret.
      try {
        const center = await this.resolveRefCenter(entry);
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: center.x, y: center.y, button: 'none', buttons: 0 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: center.x, y: center.y, button: 'left', buttons: 1, clickCount: 1 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', buttons: 0, clickCount: 1 },
          entry.sessionId,
        );
      } catch (error) {
        this.log(`[browser.cdp] contenteditable center click fallback to DOM.focus: ${messageOf(error)}`);
        await this.send('DOM.focus', { backendNodeId: entry.backendDOMNodeId }, entry.sessionId);
      }

      if (clear) {
        // Use Selection.selectAllChildren + Backspace so rich-text editor internal state trees stay intact
        // (NEVER assign `this.textContent = ''`, which destroys ProseMirror/Lexical/Slate DOM observers).
        try {
          if (resolvedObjectId === undefined) {
            const resolved = await this.send<{ object?: { objectId?: string } }>(
              'DOM.resolveNode',
              { backendNodeId: entry.backendDOMNodeId },
              entry.sessionId,
            );
            resolvedObjectId = resolved?.object?.objectId;
          }
          if (typeof resolvedObjectId === 'string') {
            await this.send(
              'Runtime.callFunctionOn',
              {
                objectId: resolvedObjectId,
                functionDeclaration: `function() {
                  if (this && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
                    if (typeof this.focus === 'function') this.focus();
                    var sel = window.getSelection();
                    if (sel && typeof sel.selectAllChildren === 'function') {
                      sel.selectAllChildren(this);
                    }
                  }
                }`,
                returnByValue: true,
              },
              entry.sessionId,
            );
          }
        } catch (error) {
          this.log(`[browser.cdp] contenteditable selectAllChildren fallback: ${messageOf(error)}`);
        }
        await this.send(
          'Input.dispatchKeyEvent',
          { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, modifiers: 0 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, modifiers: 0 },
          entry.sessionId,
        );
      }

      if (options.text !== '') {
        const normalized = options.text.replace(/\r\n/g, '\n');
        if (normalized.includes('\n')) {
          const segments = normalized.split('\n');
          for (let idx = 0; idx < segments.length; idx += 1) {
            const seg = segments[idx] ?? '';
            if (seg !== '') {
              await this.send('Input.insertText', { text: seg }, entry.sessionId);
            }
            if (idx < segments.length - 1) {
              await this.send(
                'Input.dispatchKeyEvent',
                {
                  type: 'keyDown',
                  key: 'Enter',
                  code: 'Enter',
                  windowsVirtualKeyCode: 13,
                  nativeVirtualKeyCode: 13,
                  text: '\r',
                  unmodifiedText: '\r',
                  modifiers: CDP_MODIFIER_SHIFT,
                },
                entry.sessionId,
              );
              await this.send(
                'Input.dispatchKeyEvent',
                {
                  type: 'keyUp',
                  key: 'Enter',
                  code: 'Enter',
                  windowsVirtualKeyCode: 13,
                  nativeVirtualKeyCode: 13,
                  modifiers: CDP_MODIFIER_SHIFT,
                },
                entry.sessionId,
              );
            }
          }
        } else {
          await this.send('Input.insertText', { text: options.text }, entry.sessionId);
        }
      }
    } else {
      await this.send('DOM.focus', { backendNodeId: entry.backendDOMNodeId }, entry.sessionId);

      if (clear) {
        const selectAllMod = this.platform === 'darwin' ? CDP_MODIFIER_META : CDP_MODIFIER_CONTROL;
        await this.send(
          'Input.dispatchKeyEvent',
          {
            type: 'rawKeyDown',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            modifiers: selectAllMod,
            ...(this.platform === 'darwin' ? { commands: ['selectAll'] } : {}),
          },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: selectAllMod },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchKeyEvent',
          { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, modifiers: 0 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, modifiers: 0 },
          entry.sessionId,
        );
        // Ensure standard input/textarea value is cleared cleanly via prototype setter if key selection was ignored.
        try {
          if (resolvedObjectId === undefined) {
            const resolved = await this.send<{ object?: { objectId?: string } }>(
              'DOM.resolveNode',
              { backendNodeId: entry.backendDOMNodeId },
              entry.sessionId,
            );
            resolvedObjectId = resolved?.object?.objectId;
          }
          if (typeof resolvedObjectId === 'string') {
            await this.send(
              'Runtime.callFunctionOn',
              {
                objectId: resolvedObjectId,
                functionDeclaration: `function() {
                  if ((this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) && this.value !== '') {
                    var proto = this instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
                    if (desc && desc.set) desc.set.call(this, '');
                    else this.value = '';
                    this.dispatchEvent(new Event('input', { bubbles: true }));
                  }
                }`,
                returnByValue: true,
              },
              entry.sessionId,
            );
          }
        } catch (error) {
          this.log(`[browser.cdp] clear fallback skipped: ${messageOf(error)}`);
        }
      }

      if (options.text !== '') {
        await this.send('Input.insertText', { text: options.text }, entry.sessionId);
      }
    }

    if (submit) {
      await this.send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r',
          modifiers: 0,
        },
        entry.sessionId,
      );
      await this.send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          modifiers: 0,
        },
        entry.sessionId,
      );
    }

    return {
      mode: 'ref',
      ref: entry.ref,
      role: entry.role,
      name: entry.name,
      length: options.text.length,
      cleared: clear,
      submitted: submit,
      ...(isContentEditable ? { richText: true } : {}),
      engine: 'ax-cdp',
      ...this.pendingDialogAttachment(),
    };
  }

  async pressKey(options: BrowserPressKeyOptions): Promise<unknown> {
    await this.ensureAttached();
    // Security invariant: NEVER dispatch key events while a password/OTP input has focus.
    await this.assertFocusedElementNotPasswordOrOtp(options.key);
    const spec = resolveCdpKeySpec(options.key, options.modifiers);
    const downParams: Record<string, unknown> = {
      type: spec.text !== undefined ? 'keyDown' : 'rawKeyDown',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      modifiers: spec.modifiers,
      ...(spec.text !== undefined ? { text: spec.text, unmodifiedText: spec.text } : {}),
    };
    const upParams: Record<string, unknown> = {
      type: 'keyUp',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      modifiers: spec.modifiers,
    };
    await this.send('Input.dispatchKeyEvent', downParams);
    await this.send('Input.dispatchKeyEvent', upParams);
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
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      'DOM.resolveNode',
      { backendNodeId: entry.backendDOMNodeId },
      entry.sessionId,
    );
    const objectId = resolved?.object?.objectId;
    if (typeof objectId !== 'string') {
      throw new BrowserBridgeError({
        code: 'STALE_REF',
        message: `could not resolve DOM object for ref: ${options.ref}`,
        details: { ref: options.ref },
      });
    }

    const callResult = await this.send<{
      result?: {
        value?: {
          ok: boolean;
          error?: string;
          isAriaCombobox?: boolean;
          alreadyExpanded?: boolean;
          controlsId?: string;
          selectedValues?: string[];
          selectedLabels?: string[];
        };
      };
    }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        arguments: [{ value: options.values }],
        returnByValue: true,
        functionDeclaration: `function(targets) {
          if (!(this instanceof HTMLSelectElement)) {
            var role = (this && this.getAttribute && (this.getAttribute('role') || '')).toLowerCase();
            var hasPopup = (this && this.getAttribute && (this.getAttribute('aria-haspopup') || '')).toLowerCase();
            var expanded = this && this.getAttribute ? this.getAttribute('aria-expanded') : null;
            var controlsId = (this && this.getAttribute && (this.getAttribute('aria-controls') || this.getAttribute('aria-owns') || '')) || '';
            var looksLikeCombo =
              role === 'combobox' ||
              role === 'listbox' ||
              hasPopup === 'listbox' ||
              hasPopup === 'menu' ||
              hasPopup === 'true' ||
              expanded === 'false' ||
              expanded === 'true';
            return {
              ok: false,
              isAriaCombobox: looksLikeCombo,
              alreadyExpanded: expanded === 'true',
              controlsId: controlsId,
              error: 'target element is not a <select>',
            };
          }
          var wanted = new Set(Array.isArray(targets) ? targets.map(String) : []);
          var matched = 0;
          for (var i = 0; i < this.options.length; i += 1) {
            var opt = this.options[i];
            var label = (opt.label || opt.textContent || '').trim();
            var hit = wanted.has(opt.value) || wanted.has(label);
            if (hit) {
              opt.selected = true;
              matched += 1;
              if (!this.multiple) {
                for (var j = 0; j < this.options.length; j += 1) {
                  if (j !== i) this.options[j].selected = false;
                }
                break;
              }
            } else if (this.multiple) {
              opt.selected = false;
            }
          }
          if (matched === 0) {
            return { ok: false, error: 'no matching <option> found' };
          }
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          var selected = Array.from(this.selectedOptions);
          return {
            ok: true,
            selectedValues: selected.map(function(o) { return o.value; }),
            selectedLabels: selected.map(function(o) { return (o.label || o.textContent || '').trim(); }),
          };
        }`,
      },
      entry.sessionId,
    );

    const payload = callResult?.result?.value;
    if (payload?.ok === true) {
      return {
        ref: entry.ref,
        selectedValues: payload.selectedValues ?? [],
        selectedLabels: payload.selectedLabels ?? [],
        engine: 'ax-cdp',
        ...this.pendingDialogAttachment(),
      };
    }

    // Two-stage ARIA `[role="combobox"]` / custom dropdown flow:
    // Stage 1: Click combobox trigger to expand popup (unless already expanded)
    // Stage 2: Locate matching visible `[role="option"]` and click its center via CDP mouse events
    if (payload?.isAriaCombobox === true || entry.role === 'combobox' || entry.role === 'listbox') {
      if (payload?.alreadyExpanded !== true) {
        const triggerCenter = await this.resolveRefCenter(entry);
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: triggerCenter.x, y: triggerCenter.y, button: 'none', buttons: 0 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: triggerCenter.x, y: triggerCenter.y, button: 'left', buttons: 1, clickCount: 1 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: triggerCenter.x, y: triggerCenter.y, button: 'left', buttons: 0, clickCount: 1 },
          entry.sessionId,
        );
        await new Promise((resolve) => setTimeout(resolve, 45));
      }

      const optionTarget = await this.evaluateInternal<{
        found: boolean;
        x?: number;
        y?: number;
        value?: string;
        label?: string;
      } | null>(
        `(function(targets, controlsId) {
          var wantedExact = Array.isArray(targets) ? targets.map(function(t) { return String(t).trim(); }) : [];
          var wantedLower = wantedExact.map(function(t) { return t.toLowerCase(); });
          var candidates = [];
          var visitedSelectNodes = 0;
          function collectFrom(root) {
            if (!root || typeof root.querySelectorAll !== 'function' || visitedSelectNodes >= 25000) return;
            var opts = root.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], .ant-select-item-option, .el-select-dropdown__item');
            for (var i = 0; i < opts.length; i += 1) candidates.push(opts[i]);
            var all = root.querySelectorAll('*');
            for (var j = 0; j < all.length && visitedSelectNodes < 25000; j += 1) {
              visitedSelectNodes += 1;
              if (all[j] && all[j].shadowRoot) collectFrom(all[j].shadowRoot);
            }
          }
          if (controlsId && typeof document.getElementById === 'function') {
            var controlled = document.getElementById(controlsId);
            if (controlled) collectFrom(controlled);
          }
          collectFrom(document);
          function isVisible(el) {
            if (!el || el.hidden === true) return false;
            if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
            if (typeof el.checkVisibility === 'function') {
              try {
                if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
              } catch (_cvErr) {}
            } else if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
              var st = window.getComputedStyle(el);
              if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) <= 0.01)) return false;
            }
            var r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
            return Boolean(r && r.width >= 1 && r.height >= 1);
          }
          var matchedEl = null;
          var matchedVal = '';
          var matchedLbl = '';
          for (var pass = 0; pass < 2 && !matchedEl; pass += 1) {
            for (var k = 0; k < candidates.length; k += 1) {
              var cand = candidates[k];
              if (!isVisible(cand)) continue;
              var dataVal = (cand.getAttribute && (cand.getAttribute('data-value') || cand.getAttribute('value') || '')).trim();
              var ariaLbl = (cand.getAttribute && (cand.getAttribute('aria-label') || '')).trim();
              var txt = (cand.textContent || '').replace(/\\s+/g, ' ').trim();
              var hit = pass === 0
                ? (wantedExact.indexOf(dataVal) !== -1 || wantedExact.indexOf(ariaLbl) !== -1 || wantedExact.indexOf(txt) !== -1)
                : (wantedLower.indexOf(dataVal.toLowerCase()) !== -1 || wantedLower.indexOf(ariaLbl.toLowerCase()) !== -1 || wantedLower.indexOf(txt.toLowerCase()) !== -1);
              if (hit) {
                matchedEl = cand;
                matchedVal = dataVal || txt || ariaLbl;
                matchedLbl = txt || ariaLbl || dataVal;
                break;
              }
            }
          }
          if (!matchedEl) return { found: false };
          if (typeof matchedEl.scrollIntoView === 'function') {
            matchedEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
          var rect = matchedEl.getBoundingClientRect();
          return {
            found: true,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            value: matchedVal,
            label: matchedLbl,
          };
        })(${JSON.stringify(options.values)}, ${JSON.stringify(payload?.controlsId ?? '')})`,
        entry.sessionId,
      );

      if (
        optionTarget?.found === true &&
        typeof optionTarget.x === 'number' &&
        Number.isFinite(optionTarget.x) &&
        typeof optionTarget.y === 'number' &&
        Number.isFinite(optionTarget.y)
      ) {
        await this.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: optionTarget.x, y: optionTarget.y, button: 'none', buttons: 0 },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchMouseEvent',
          {
            type: 'mousePressed',
            x: optionTarget.x,
            y: optionTarget.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          },
          entry.sessionId,
        );
        await this.send(
          'Input.dispatchMouseEvent',
          {
            type: 'mouseReleased',
            x: optionTarget.x,
            y: optionTarget.y,
            button: 'left',
            buttons: 0,
            clickCount: 1,
          },
          entry.sessionId,
        );
        return {
          ref: entry.ref,
          mode: 'aria-combobox',
          selectedValues: [optionTarget.value ?? options.values[0] ?? ''],
          selectedLabels: [optionTarget.label ?? options.values[0] ?? ''],
          engine: 'ax-cdp',
          ...this.pendingDialogAttachment(),
        };
      }

      throw new BrowserBridgeError({
        code: 'INVALID_TARGET',
        message: 'no matching [role="option"] found after expanding ARIA combobox',
        details: { ref: options.ref, values: options.values },
      });
    }

    throw new BrowserBridgeError({
      code: 'INVALID_TARGET',
      message: payload?.error ?? 'selectOption failed',
      details: { ref: options.ref },
    });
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

    const base64Files: CdpBase64FilePayload[] = [];
    let totalBase64Chars = 0;
    if (files.length > MAX_BASE64_UPLOAD_FILES) {
      throw new BrowserBridgeError({
        code: 'TOO_MANY_FILES',
        message: `too many files (${files.length} > ${MAX_BASE64_UPLOAD_FILES})`,
        details: { ref, maxFiles: MAX_BASE64_UPLOAD_FILES },
      });
    }
    for (const item of files) {
      if (typeof item !== 'object' || item === null || typeof item.name !== 'string' || typeof item.base64 !== 'string') {
        throw new BrowserBridgeError({
          code: 'INVALID_ARGS',
          message: 'file payload requires path or { name, base64 }',
          details: { ref },
        });
      }
      totalBase64Chars += item.base64.length;
      if (totalBase64Chars > MAX_BASE64_UPLOAD_TOTAL_CHARS) {
        throw new BrowserBridgeError({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'file upload payload exceeds size limit',
          details: { ref },
        });
      }
      base64Files.push({
        name: item.name,
        base64: item.base64,
        ...(typeof item.mimeType === 'string' && item.mimeType !== '' ? { mimeType: item.mimeType } : {}),
        ...(typeof item.lastModified === 'number' && Number.isFinite(item.lastModified) ? { lastModified: item.lastModified } : {}),
      });
    }

    const resolved = await this.send<{ object?: { objectId?: string } }>(
      'DOM.resolveNode',
      { backendNodeId: entry.backendDOMNodeId },
      entry.sessionId,
    );
    const objectId = resolved?.object?.objectId;
    if (typeof objectId !== 'string') {
      throw new BrowserBridgeError({
        code: 'STALE_REF',
        message: `could not resolve DOM object for ref: ${ref}`,
        details: { ref },
      });
    }

    const callResult = await this.send<{
      result?: { value?: { ok: boolean; code?: string; error?: string; files?: Array<{ name: string; size: number; type: string }> } };
    }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        arguments: [{ value: base64Files }],
        returnByValue: true,
        functionDeclaration: `function(items) {
          if (!(this instanceof HTMLInputElement) || (this.type || '').toLowerCase() !== 'file') {
            return { ok: false, code: 'NOT_FILE_INPUT', error: 'target is not an input[type=file]' };
          }
          if (!Array.isArray(items) || items.length === 0) {
            return { ok: false, code: 'INVALID_ARGS', error: 'at least one file is required' };
          }
          if (!this.multiple && items.length > 1) {
            return { ok: false, code: 'TOO_MANY_FILES', error: 'target does not allow multiple files' };
          }
          if (typeof DataTransfer !== 'function') {
            return { ok: false, code: 'UNSUPPORTED', error: 'DataTransfer is unavailable in this WebView' };
          }
          var transfer = new DataTransfer();
          var selected = [];
          for (var i = 0; i < items.length; i += 1) {
            var item = items[i];
            var binary = window.atob(item.base64);
            var bytes = new Uint8Array(binary.length);
            for (var j = 0; j < binary.length; j += 1) {
              bytes[j] = binary.charCodeAt(j);
            }
            var file = new File([bytes], item.name, {
              type: typeof item.mimeType === 'string' && item.mimeType !== '' ? item.mimeType : 'application/octet-stream',
              lastModified: typeof item.lastModified === 'number' ? item.lastModified : Date.now(),
            });
            transfer.items.add(file);
            selected.push({ name: file.name, size: file.size, type: file.type });
          }
          this.files = transfer.files;
          this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          return { ok: true, files: selected };
        }`,
      },
      entry.sessionId,
    );

    const payload = callResult?.result?.value;
    if (!payload || payload.ok !== true) {
      throw new BrowserBridgeError({
        code: payload?.code ?? 'FILE_SET_FAILED',
        message: payload?.error ?? 'setInputFiles failed',
        details: { ref },
      });
    }
    const uploaded = payload.files ?? [];
    return {
      ref: entry.ref,
      files: uploaded,
      count: uploaded.length,
      submitted: false,
      engine: 'ax-cdp',
    };
  }

  private async readScrollTelemetry(sessionId?: string): Promise<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    scrollPercent: number;
    atTop: boolean;
    atBottom: boolean;
  }> {
    let scrollTop = 0;
    let clientHeight = 0;
    let scrollHeight = 0;
    try {
      const evaluated = await this.evaluateInternal<{
        scrollTop?: number;
        scrollHeight?: number;
        clientHeight?: number;
      }>(
        `(function() {
          var doc = document.documentElement;
          var body = document.body;
          var st = window.scrollY || (doc && doc.scrollTop) || (body && body.scrollTop) || 0;
          var ch = window.innerHeight || (doc && doc.clientHeight) || 0;
          var sh = Math.max((doc && doc.scrollHeight) || 0, (body && body.scrollHeight) || 0, ch);
          return { scrollTop: st, scrollHeight: sh, clientHeight: ch };
        })()`,
        sessionId,
      );
      if (evaluated && typeof evaluated.scrollTop === 'number' && Number.isFinite(evaluated.scrollTop)) {
        scrollTop = Math.max(0, evaluated.scrollTop);
      }
      if (evaluated && typeof evaluated.clientHeight === 'number' && Number.isFinite(evaluated.clientHeight)) {
        clientHeight = Math.max(0, evaluated.clientHeight);
      }
      if (evaluated && typeof evaluated.scrollHeight === 'number' && Number.isFinite(evaluated.scrollHeight)) {
        scrollHeight = Math.max(clientHeight, evaluated.scrollHeight);
      }
    } catch (error) {
      this.log(`[browser.cdp] readScrollTelemetry fallback: ${messageOf(error)}`);
    }
    if (clientHeight <= 0 && sessionId === undefined) {
      const { pageScroll } = await this.getViewportAndScroll();
      if (pageScroll) {
        scrollTop = pageScroll.scrollY;
        clientHeight = pageScroll.vh;
        scrollHeight = pageScroll.scrollHeight;
      }
    }
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const scrollPercent =
      maxScroll <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((scrollTop / maxScroll) * 100)));
    const atTop = scrollTop <= 1;
    const atBottom = maxScroll <= 0 || scrollTop >= maxScroll - 2;
    return { scrollTop, scrollHeight, clientHeight, scrollPercent, atTop, atBottom };
  }

  async scroll(options: { direction?: string | null; amount?: number | null; ref?: string | null }): Promise<unknown> {
    await this.ensureAttached();
    const direction = (options.direction ?? 'down').toLowerCase();
    const amount = typeof options.amount === 'number' && Number.isFinite(options.amount) ? Math.abs(options.amount) : 480;

    if (direction === 'top' || direction === 'bottom') {
      const before = await this.readScrollTelemetry();
      await this.evaluateInternal<boolean>(
        direction === 'top'
          ? '(window.scrollTo({ top: 0, behavior: "instant" }), true)'
          : '(window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }), true)',
      );
      const after = await this.readScrollTelemetry();
      return {
        direction,
        amount: 0,
        movedPx: Math.round(after.scrollTop - before.scrollTop),
        scrollPercent: after.scrollPercent,
        atTop: after.atTop,
        atBottom: after.atBottom,
        engine: 'ax-cdp',
      };
    }

    let x = 200;
    let y = 200;
    let sessionId: string | undefined;
    if (typeof options.ref === 'string' && options.ref !== '') {
      const entry = this.requireRef(options.ref);
      const center = await this.resolveRefCenter(entry);
      x = center.x;
      y = center.y;
      sessionId = entry.sessionId;
    } else {
      const vp = await this.getViewport();
      if (vp.w > 0 && vp.h > 0) {
        x = Math.round(vp.w / 2);
        y = Math.round(vp.h / 2);
      }
    }

    const before = await this.readScrollTelemetry(sessionId);

    let deltaX = 0;
    let deltaY = 0;
    if (direction === 'up') deltaY = -amount;
    else if (direction === 'down') deltaY = amount;
    else if (direction === 'left') deltaX = -amount;
    else if (direction === 'right') deltaX = amount;
    else deltaY = amount;

    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseWheel',
        x,
        y,
        deltaX,
        deltaY,
      },
      sessionId,
    );

    const after = await this.readScrollTelemetry(sessionId);

    return {
      direction,
      amount,
      point: { x: Math.round(x), y: Math.round(y) },
      deltaX,
      deltaY,
      movedPx: Math.round(after.scrollTop - before.scrollTop),
      scrollPercent: after.scrollPercent,
      atTop: after.atTop,
      atBottom: after.atBottom,
      engine: 'ax-cdp',
    };
  }

  async waitFor(options: BrowserWaitOptions = {}): Promise<unknown> {
    await this.ensureAttached();
    const timeoutMs = Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const loadState =
      options.loadState ?? (options.text === undefined && options.selector === undefined ? 'load' : undefined);
    let networkIdleSince: number | null = null;

    while (Date.now() <= deadline) {
      let satisfied = true;

      try {
        if (loadState !== undefined) {
          const readyState = await this.evaluateInternal<string>('document.readyState');
          if (loadState === 'domcontentloaded') {
            if (readyState !== 'interactive' && readyState !== 'complete') satisfied = false;
          } else if (loadState === 'load') {
            if (readyState !== 'complete') satisfied = false;
          } else if (loadState === 'networkidle') {
            const now = Date.now();
            if (readyState !== 'complete' || this.pendingRequests.size > 0) {
              networkIdleSince = null;
              satisfied = false;
            } else {
              if (networkIdleSince === null) {
                networkIdleSince = now;
              }
              if (this.lastNetworkActivityAt > networkIdleSince) {
                networkIdleSince = this.lastNetworkActivityAt;
              }
              if (now - networkIdleSince < 400) {
                satisfied = false;
              }
            }
          }
        }

        if (satisfied && typeof options.selector === 'string' && options.selector !== '') {
          const selectorOk = await this.evaluateInternal<boolean>(
            `(function(sel){
              var el = document.querySelector(sel);
              if (!el) return false;
              if (typeof el.checkVisibility === 'function') {
                try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (_e) {}
              } else {
                var style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') return false;
              }
              var r = el.getBoundingClientRect();
              return r.width >= 1 && r.height >= 1;
            })(${JSON.stringify(options.selector)})`,
          );
          if (!selectorOk) satisfied = false;
        }

        if (satisfied && typeof options.text === 'string' && options.text !== '') {
          const textOk = await this.evaluateInternal<boolean>(
            `(function(needle){
              var body = document.body;
              return Boolean(body && typeof body.innerText === 'string' && body.innerText.includes(needle));
            })(${JSON.stringify(options.text)})`,
          );
          if (!textOk) satisfied = false;
        }
      } catch (error) {
        if (error instanceof BrowserBridgeError) throw error;
        const msg = messageOf(error);
        if (/context.*destroyed|cannot find context|frame.*detached|inspected target navigated/i.test(msg)) {
          satisfied = false;
          networkIdleSince = null;
        } else {
          throw error;
        }
      }

      if (satisfied) {
        return {
          matched: true,
          elapsedMs: Date.now() - startedAt,
          url: this.webContents.getURL(),
          engine: 'ax-cdp',
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(120, remaining)));
    }

    throw new BrowserBridgeError({
      code: 'TIMEOUT',
      message: `waitFor timed out after ${timeoutMs}ms`,
      details: {
        timeoutMs,
        ...(options.text !== undefined ? { text: options.text } : {}),
        ...(options.selector !== undefined ? { selector: options.selector } : {}),
        ...(loadState !== undefined ? { loadState } : {}),
      },
    });
  }

  async waitForStability(
    options: BrowserPageStabilityOptions = {},
  ): Promise<BrowserPageStabilityResult> {
    await this.ensureAttached();
    const timeoutMs = Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? 5_000)));
    const domSettleMs = Math.max(20, Math.min(2_000, Math.trunc(options.domSettleMs ?? 200)));
    const networkQuietMs = Math.max(20, Math.min(2_000, Math.trunc(options.networkQuietMs ?? 250)));
    const layoutSettleMs = Math.max(20, Math.min(2_000, Math.trunc(options.layoutSettleMs ?? 150)));
    const pollIntervalMs = Math.max(15, Math.min(250, Math.trunc(options.pollIntervalMs ?? 50)));

    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const probeKey = `__dsStabilityProbe_${startedAt}_${Math.random().toString(36).slice(2, 8)}`;

    const installProbeScript = `(function(key){
      var now = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? function(){ return performance.now(); } : function(){ return Date.now(); };
      var t0 = now();
      function layoutSig() {
        var doc = document.documentElement;
        var sig = doc ? (doc.scrollWidth + 'x' + doc.scrollHeight) : '0x0';
        var body = document.body;
        if (body && body.children) {
          var limit = Math.min(body.children.length, 12);
          for (var i = 0; i < limit; i += 1) {
            var c = body.children[i];
            if (c && typeof c.getBoundingClientRect === 'function') {
              var r = c.getBoundingClientRect();
              sig += '|' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.width) + ',' + Math.round(r.height);
            }
          }
        }
        return sig;
      }
      var state = {
        lastMutationAt: t0,
        lastLayoutChangeAt: t0,
        lastLayoutSig: layoutSig(),
        observer: null,
        rafId: 0,
        stopped: false,
      };
      if (typeof MutationObserver === 'function' && document.documentElement) {
        try {
          state.observer = new MutationObserver(function(){ state.lastMutationAt = now(); });
          state.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
        } catch (_e) {}
      }
      function tick() {
        if (state.stopped) return;
        var nextSig = layoutSig();
        if (nextSig !== state.lastLayoutSig) {
          state.lastLayoutSig = nextSig;
          state.lastLayoutChangeAt = now();
        }
        if (typeof requestAnimationFrame === 'function') {
          state.rafId = requestAnimationFrame(tick);
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        state.rafId = requestAnimationFrame(tick);
      }
      window[key] = state;
      return true;
    })(${JSON.stringify(probeKey)})`;

    const readProbeScript = `(function(key){
      var now = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
      var state = typeof window !== 'undefined' ? window[key] : null;
      if (!state) {
        return { domQuietMs: 0, layoutQuietMs: 0, readyState: typeof document !== 'undefined' ? String(document.readyState || 'complete') : 'complete' };
      }
      return {
        domQuietMs: Math.max(0, Math.round(now - state.lastMutationAt)),
        layoutQuietMs: Math.max(0, Math.round(now - state.lastLayoutChangeAt)),
        readyState: typeof document !== 'undefined' ? String(document.readyState || 'complete') : 'complete',
      };
    })(${JSON.stringify(probeKey)})`;

    const cleanupProbeScript = `(function(key){
      var state = typeof window !== 'undefined' ? window[key] : null;
      if (state) {
        state.stopped = true;
        try { if (state.observer) state.observer.disconnect(); } catch (_e) {}
        try { if (state.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.rafId); } catch (_e) {}
        try { delete window[key]; } catch (_e) {}
      }
      return true;
    })(${JSON.stringify(probeKey)})`;

    let probeInstalled = false;
    try {
      await this.evaluateInternal<boolean>(installProbeScript);
      probeInstalled = true;
    } catch (error) {
      this.log(`[browser.cdp] waitForStability probe install fallback: ${messageOf(error)}`);
    }

    let networkQuietSince: number | null = null;
    let domSettled = false;
    let inflightNetworkSettled = false;
    let layoutSettled = false;

    try {
      for (;;) {
        const now = Date.now();

        // Signal 1 & 3: DOM mutation settle (MutationObserver) + layout stability (rAF bounding rect check)
        let domQuietMs = now - startedAt;
        let layoutQuietMs = now - startedAt;
        let readyState = 'complete';
        if (probeInstalled) {
          try {
            const sample = await this.evaluateInternal<{
              domQuietMs?: number;
              layoutQuietMs?: number;
              readyState?: string;
            }>(readProbeScript);
            if (sample && typeof sample.domQuietMs === 'number' && Number.isFinite(sample.domQuietMs)) {
              domQuietMs = sample.domQuietMs;
            }
            if (sample && typeof sample.layoutQuietMs === 'number' && Number.isFinite(sample.layoutQuietMs)) {
              layoutQuietMs = sample.layoutQuietMs;
            }
            if (sample && typeof sample.readyState === 'string') {
              readyState = sample.readyState;
            }
          } catch (error) {
            this.log(`[browser.cdp] waitForStability probe read skipped: ${messageOf(error)}`);
          }
        }
        const docReady = readyState === 'interactive' || readyState === 'complete';
        domSettled = docReady && domQuietMs >= domSettleMs;
        layoutSettled = docReady && layoutQuietMs >= layoutSettleMs;

        // Signal 2: Real in-flight XHR/fetch count from CDP pendingRequests (excluding persistent WebSocket/EventSource)
        this.prunePendingRequests(now);
        let activeInflightCount = 0;
        for (const req of this.pendingRequests.values()) {
          const rt = req.resourceType.toLowerCase();
          if (rt === 'websocket' || rt === 'eventsource') continue;
          activeInflightCount += 1;
        }
        if (activeInflightCount === 0 && docReady) {
          if (networkQuietSince === null) networkQuietSince = now;
          const quietAnchor = Math.max(networkQuietSince, this.lastNetworkActivityAt);
          inflightNetworkSettled = now - quietAnchor >= networkQuietMs;
        } else {
          networkQuietSince = null;
          inflightNetworkSettled = false;
        }

        if (domSettled && inflightNetworkSettled && layoutSettled) {
          return {
            stable: true,
            timedOut: false,
            elapsedMs: Math.max(0, now - startedAt),
            signals: { domSettled, inflightNetworkSettled, layoutSettled },
          };
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            stable: false,
            timedOut: true,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            signals: { domSettled, inflightNetworkSettled, layoutSettled },
          };
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
      }
    } finally {
      if (probeInstalled) {
        try {
          await this.evaluateInternal<boolean>(cleanupProbeScript);
        } catch (error) {
          this.log(`[browser.cdp] waitForStability probe cleanup skipped: ${messageOf(error)}`);
        }
      }
    }
  }

  async extractContent(options: CdpExtractOptions = {}): Promise<unknown> {
    await this.ensureAttached();
    const maxChars = options.maxChars ?? DEFAULT_EXTRACT_MAX_CHARS;
    const startIndex =
      typeof options.startIndex === 'number' && Number.isFinite(options.startIndex)
        ? Math.max(0, Math.round(options.startIndex))
        : 0;
    const mode: CdpExtractMode = options.mode ?? 'article';
    const script = buildExtractContentScript(maxChars, startIndex, mode);
    return this.evaluateInternal<Record<string, unknown>>(script);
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

      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      if (Array.isArray(options.region) && options.region.length === 4 && options.region.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        const [rx0, ry0, rx1, ry1] = options.region;
        clip = {
          x: Math.max(0, Math.min(rx0, rx1)),
          y: Math.max(0, Math.min(ry0, ry1)),
          width: Math.max(1, Math.abs(rx1 - rx0)),
          height: Math.max(1, Math.abs(ry1 - ry0)),
          scale: 1,
        };
      } else if (typeof options.region === 'object' && options.region !== null && !Array.isArray(options.region)) {
        const r = options.region;
        if (
          Number.isFinite(r.x) &&
          Number.isFinite(r.y) &&
          Number.isFinite(r.width) &&
          Number.isFinite(r.height) &&
          r.width >= 1 &&
          r.height >= 1
        ) {
          clip = {
            x: Math.max(0, r.x),
            y: Math.max(0, r.y),
            width: r.width,
            height: r.height,
            scale: 1,
          };
        }
      }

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

      const dims = readImageDimensions(buffer, mimeType);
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
    const params = { accept: true };
    try {
      await this.send('Page.handleJavaScriptDialog', params, sessionId);
      return;
    } catch (firstError) {
      this.log(`[browser.cdp] alert auto-accept first attempt failed, retrying once: ${messageOf(firstError)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    try {
      await this.send('Page.handleJavaScriptDialog', params, sessionId);
    } catch (retryError) {
      this.log(`[browser.cdp] alert auto-accept retry failed: ${messageOf(retryError)}`);
    }
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<CdpHandleDialogResult> {
    await this.ensureAttached();
    const accepted = Boolean(accept);
    const params: Record<string, unknown> = {
      accept: accepted,
      ...(promptText !== undefined ? { promptText } : {}),
    };
    const targetSessionId = this.dialogSessionId;
    let retried = false;
    try {
      await this.send('Page.handleJavaScriptDialog', params, targetSessionId);
    } catch (firstError) {
      retried = true;
      this.log(`[browser.cdp] Page.handleJavaScriptDialog race retry: ${messageOf(firstError)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        await this.send('Page.handleJavaScriptDialog', params, targetSessionId);
      } catch (retryError) {
        throw new BrowserBridgeError({
          code: 'DIALOG_HANDLE_FAILED',
          message: `failed to handle JavaScript dialog: ${messageOf(retryError)}`,
          details: { accept: accepted, retried: true },
        });
      }
    }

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
    if (!this.overlayEnabledSessions.has(sessionKey)) {
      await this.send('Overlay.enable', undefined, entry.sessionId);
      this.overlayEnabledSessions.add(sessionKey);
    }
    await this.send(
      'Overlay.highlightNode',
      {
        backendNodeId: entry.backendDOMNodeId,
        highlightConfig: {
          showInfo: false,
          showRulers: false,
          showExtensionLines: false,
          contentColor: { r: 59, g: 130, b: 246, a: 0.14 },
          paddingColor: { r: 59, g: 130, b: 246, a: 0.06 },
          borderColor: { r: 59, g: 130, b: 246, a: 0.9 },
        },
      },
      entry.sessionId,
    );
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
    let actualRole = '';
    let actualName = '';
    let resolved = false;

    try {
      const partial = await this.send<{ nodes?: CdpAXNode[] }>(
        'Accessibility.getPartialAXTree',
        { backendNodeId: entry.backendDOMNodeId, fetchRelatives: false },
        entry.sessionId,
      );
      const nodes = Array.isArray(partial?.nodes) ? partial.nodes : [];
      const matched =
        nodes.find((n) => n.backendDOMNodeId === entry.backendDOMNodeId) ??
        nodes.find((n) => n.ignored !== true) ??
        nodes[0];
      if (matched) {
        actualRole = axString(matched.role);
        actualName = axString(matched.name);
        resolved = true;
      }
    } catch (error) {
      this.log(`[browser.cdp] getPartialAXTree fallback during verifyRefSemantics: ${messageOf(error)}`);
    }

    if (!resolved) {
      try {
        const described = await this.send<{ node?: { nodeName?: string; attributes?: string[] } }>(
          'DOM.describeNode',
          { backendNodeId: entry.backendDOMNodeId },
          entry.sessionId,
        );
        if (described?.node) {
          const attrs = parseFlatAttributes(described.node.attributes);
          actualRole = (attrs.get('role') ?? described.node.nodeName ?? '').toLowerCase();
          actualName = (attrs.get('aria-label') ?? attrs.get('title') ?? attrs.get('placeholder') ?? '').trim();
          resolved = true;
        }
      } catch (error) {
        this.log(`[browser.cdp] describeNode failed during verifyRefSemantics: ${messageOf(error)}`);
      }
    }

    const normRole = (value: string): string => value.trim().toLowerCase();
    const normName = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();
    const roleMatches = normRole(expectedRole) === '' || normRole(actualRole) === normRole(expectedRole);
    const nameMatches = normName(actualName) === normName(expectedName);

    if (!resolved || !roleMatches || !nameMatches) {
      throw new BrowserBridgeError({
        code: 'STALE_SEMANTIC_TARGET',
        message: `semantic target drifted for ${ref}: expected (${expectedRole}, "${expectedName}"), got (${actualRole}, "${actualName}")`,
        details: {
          ref,
          expectedRole,
          expectedName,
          actualRole,
          actualName,
          resolved,
        },
      });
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

  async hasNewModalDialog(prevDialogCount: number): Promise<CdpModalDialogDetectionResult> {
    await this.ensureAttached();
    const safePrev = Math.max(0, Math.round(Number.isFinite(prevDialogCount) ? prevDialogCount : 0));
    const dialogs = await this.evaluateInternal<Array<{ role: string; label: string }>>(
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
      dialogs: list,
    };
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

    const dims = readImageDimensions(buffer, mimeType);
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
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new BrowserBridgeError({
        code: 'INVALID_ARGS',
        message: 'getNodeForLocation requires finite x and y coordinates',
        details: { x, y },
      });
    }
    const roundedX = Math.round(x);
    const roundedY = Math.round(y);
    const located = await this.send<{ backendNodeId?: number; nodeId?: number; frameId?: string }>(
      'DOM.getNodeForLocation',
      {
        x: roundedX,
        y: roundedY,
        includeUserAgentShadowDOM: true,
        ignorePointerEventsNone: false,
      },
    );
    const backendDOMNodeId = located?.backendNodeId;
    if (typeof backendDOMNodeId !== 'number' || backendDOMNodeId <= 0) {
      return { found: false, x: roundedX, y: roundedY };
    }

    let tagName: string | undefined;
    let role: string | undefined;
    let name: string | undefined;
    let text: string | undefined;
    let box: CdpRefBox | undefined;

    try {
      const described = await this.send<{ node?: { nodeName?: string; nodeValue?: string; attributes?: string[] } }>(
        'DOM.describeNode',
        { backendNodeId: backendDOMNodeId },
      );
      if (described?.node) {
        if (typeof described.node.nodeName === 'string' && described.node.nodeName !== '') {
          tagName = described.node.nodeName.toLowerCase();
        }
        const attrs = parseFlatAttributes(described.node.attributes);
        if (attrs.has('role')) role = attrs.get('role');
        if (attrs.has('aria-label')) name = attrs.get('aria-label');
        if (typeof described.node.nodeValue === 'string' && described.node.nodeValue.trim() !== '') {
          text = described.node.nodeValue.trim().slice(0, 200);
        }
      }
    } catch (error) {
      this.log(`[browser.cdp] getNodeForLocation describeNode skipped: ${messageOf(error)}`);
    }

    try {
      const partial = await this.send<{ nodes?: CdpAXNode[] }>('Accessibility.getPartialAXTree', {
        backendNodeId: backendDOMNodeId,
        fetchRelatives: false,
      });
      const axNode =
        partial?.nodes?.find((n) => n.backendDOMNodeId === backendDOMNodeId) ?? partial?.nodes?.[0];
      if (axNode) {
        const axRole = axString(axNode.role);
        const axName = axString(axNode.name);
        if (axRole !== '') role = axRole;
        if (axName !== '') name = axName;
      }
    } catch (error) {
      this.log(`[browser.cdp] getNodeForLocation getPartialAXTree skipped: ${messageOf(error)}`);
    }

    try {
      const boxModel = await this.send<{
        model?: { border?: number[]; content?: number[]; padding?: number[] };
      }>('DOM.getBoxModel', { backendNodeId: backendDOMNodeId });
      const quad = boxModel?.model?.border ?? boxModel?.model?.content ?? boxModel?.model?.padding;
      if (Array.isArray(quad) && quad.length >= 8) {
        const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
        const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
        if (xs.every(Number.isFinite) && ys.every(Number.isFinite)) {
          const minX = Math.min(...xs);
          const maxX = Math.max(...xs);
          const minY = Math.min(...ys);
          const maxY = Math.max(...ys);
          box = {
            x: Math.round(minX),
            y: Math.round(minY),
            w: Math.round(maxX - minX),
            h: Math.round(maxY - minY),
          };
        }
      }
    } catch (error) {
      this.log(`[browser.cdp] getNodeForLocation getBoxModel skipped: ${messageOf(error)}`);
    }

    let matchedRef: string | undefined;
    for (const entry of this.refs.values()) {
      if (entry.backendDOMNodeId === backendDOMNodeId) {
        matchedRef = entry.ref;
        if (!role) role = entry.role;
        if (!name && entry.name) name = entry.name;
        if (!box && entry.box) box = entry.box;
        break;
      }
    }

    return {
      found: true,
      x: roundedX,
      y: roundedY,
      backendDOMNodeId,
      ...(typeof located?.nodeId === 'number' ? { nodeId: located.nodeId } : {}),
      ...(typeof located?.frameId === 'string' && located.frameId !== '' ? { frameId: located.frameId } : {}),
      ...(tagName !== undefined ? { tagName } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(box !== undefined ? { box } : {}),
      ...(matchedRef !== undefined ? { matchedRef } : {}),
    };
  }

  async remoteInput(options: BrowserRemoteInputOptions): Promise<unknown> {
    await this.ensureAttached();
    if (options.type === 'insertText') {
      // Security invariant: block remote text injection into password/OTP inputs and trigger takeover signal.
      await this.assertFocusedElementNotPasswordOrOtp('insertText');
      await this.send('Input.insertText', { text: options.text ?? '' });
      return { ok: true, type: options.type, engine: 'ax-cdp' };
    }
    if (options.type === 'keyDown' || options.type === 'keyUp') {
      // Security invariant: block remote key events while a password/OTP input has focus.
      await this.assertFocusedElementNotPasswordOrOtp(options.key ?? options.type);
      const spec = resolveCdpKeySpec(options.key ?? '', options.modifiers);
      await this.send('Input.dispatchKeyEvent', {
        type: options.type === 'keyDown' && spec.text === undefined ? 'rawKeyDown' : options.type,
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
        modifiers: spec.modifiers,
        ...(options.type === 'keyDown' && spec.text !== undefined ? { text: spec.text } : {}),
      });
      return { ok: true, type: options.type, key: spec.key, engine: 'ax-cdp' };
    }
    const x = options.x ?? 0;
    const y = options.y ?? 0;
    if (options.type === 'mouseWheel') {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: options.deltaX ?? 0,
        deltaY: options.deltaY ?? 0,
      });
      return { ok: true, type: options.type, engine: 'ax-cdp' };
    }
    if (options.type === 'mousePressed' || options.type === 'mouseReleased') {
      await this.assertCoordinateNotPasswordOrOtp(x, y);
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
    rect?: CdpCaptureRegionRect;
    activeCaptionText?: string;
    pageUrl?: string;
    pageTitle?: string;
  } | null> {
    const action = options.action ?? 'inspect';
    const timeSec =
      typeof options.timeSec === 'number' && Number.isFinite(options.timeSec)
        ? Math.max(0, options.timeSec)
        : null;
    const playbackRate =
      typeof options.playbackRate === 'number' && Number.isFinite(options.playbackRate)
        ? Math.max(0.1, Math.min(16, options.playbackRate))
        : null;

    const expr = `(async function() {
      var action = ${JSON.stringify(action)};
      var targetTime = ${JSON.stringify(timeSec)};
      var targetRate = ${JSON.stringify(playbackRate)};
      var videos = [];
      var walkedVideoNodes = 0;
      function walk(root) {
        if (!root || typeof root.querySelectorAll !== 'function' || walkedVideoNodes >= 25000) return;
        var list = root.querySelectorAll('video');
        for (var i = 0; i < list.length; i += 1) videos.push(list[i]);
        var all = root.querySelectorAll('*');
        for (var j = 0; j < all.length && walkedVideoNodes < 25000; j += 1) {
          walkedVideoNodes += 1;
          if (all[j] && all[j].shadowRoot) walk(all[j].shadowRoot);
        }
      }
      walk(document);
      if (videos.length === 0) {
        return {
          hasVideo: false,
          pageUrl: typeof location !== 'undefined' ? location.href : '',
          pageTitle: (typeof document !== 'undefined' && document.title) || '',
        };
      }

      var best = null;
      var bestScore = -1;
      var bestRect = null;
      for (var k = 0; k < videos.length; k += 1) {
        var v = videos[k];
        var r = typeof v.getBoundingClientRect === 'function'
          ? v.getBoundingClientRect()
          : { left: 0, top: 0, width: v.videoWidth || 640, height: v.videoHeight || 360 };
        var w = Number(r.width || 0);
        var h = Number(r.height || 0);
        if ((w < 160 || h < 90) && videos.length > 1) continue;
        if (v.readyState === 0 && !v.currentSrc && !v.src && videos.length > 1) continue;
        var area = Math.max(0, w) * Math.max(0, h);
        var score = (!v.paused ? 10000000 : 0) + (v.currentTime > 0 ? 500000 : 0) + Math.min(area, 4000000);
        if (score > bestScore) {
          bestScore = score;
          best = v;
          bestRect = {
            x: Math.round(r.left || 0),
            y: Math.round(r.top || 0),
            width: Math.max(1, Math.round(w || v.videoWidth || 640)),
            height: Math.max(1, Math.round(h || v.videoHeight || 360)),
          };
        }
      }
      if (!best || !bestRect) {
        return {
          hasVideo: false,
          pageUrl: typeof location !== 'undefined' ? location.href : '',
          pageTitle: (typeof document !== 'undefined' && document.title) || '',
        };
      }

      if (action === 'seek' && typeof targetTime === 'number') {
        var maxDur = Number(best.duration);
        best.currentTime = Number.isFinite(maxDur) && maxDur > 0 ? Math.min(targetTime, maxDur) : targetTime;
      } else if (action === 'set_rate' && typeof targetRate === 'number') {
        best.playbackRate = targetRate;
      } else if (action === 'toggle_play') {
        if (best.paused) {
          try { await best.play(); } catch (_err) { void _err; }
        } else if (typeof best.pause === 'function') {
          best.pause();
        }
      } else if (action === 'play') {
        if (best.paused && typeof best.play === 'function') {
          try { await best.play(); } catch (_err) { void _err; }
        }
      } else if (action === 'pause') {
        if (typeof best.pause === 'function') best.pause();
      }

      function isSubNodeVisible(el) {
        if (!el || el.nodeType !== 1 || el.hidden === true) return false;
        if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
        if (typeof el.checkVisibility === 'function') {
          try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (_e) {}
        } else if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
          var st = window.getComputedStyle(el);
          if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) <= 0.01)) return false;
        }
        return true;
      }

      var caption = '';
      if (best.textTracks && best.textTracks.length > 0) {
        for (var ti = 0; ti < best.textTracks.length; ti += 1) {
          var tr = best.textTracks[ti];
          if (tr && tr.mode === 'showing' && tr.activeCues && tr.activeCues.length > 0) {
            var cueParts = [];
            for (var ci = 0; ci < tr.activeCues.length; ci += 1) {
              var cue = tr.activeCues[ci];
              if (cue && cue.text) cueParts.push(String(cue.text).replace(/\\s+/g, ' ').trim());
            }
            if (cueParts.length > 0) {
              caption = cueParts.filter(Boolean).join(' ');
              break;
            }
          }
        }
      }
      if (!caption && typeof document.querySelectorAll === 'function') {
        var subSelectors = [
          '.bpx-player-subtitle-panel-text',
          '.ytp-caption-segment',
          '.rc-Phrase.active',
          '.vjs-text-track-display',
        ];
        for (var si = 0; si < subSelectors.length; si += 1) {
          var nodes = document.querySelectorAll(subSelectors[si]);
          var domParts = [];
          for (var ni = 0; ni < nodes.length; ni += 1) {
            if (!isSubNodeVisible(nodes[ni])) continue;
            var nt = (nodes[ni].textContent || '').replace(/\\s+/g, ' ').trim();
            if (nt) domParts.push(nt);
          }
          if (domParts.length > 0) {
            caption = domParts.join(' ');
            break;
          }
        }
      }

      var rawDur = Number(best.duration);
      var duration = Number.isFinite(rawDur) && rawDur >= 0 ? Math.round(rawDur * 100) / 100 : null;
      var currentTime = Math.round(Number(best.currentTime || 0) * 100) / 100;
      return {
        hasVideo: true,
        score: bestScore,
        currentTime: currentTime,
        duration: duration,
        paused: Boolean(best.paused),
        playbackRate: Number(best.playbackRate || 1),
        muted: Boolean(best.muted),
        videoWidth: Number(best.videoWidth || 0),
        videoHeight: Number(best.videoHeight || 0),
        rect: bestRect,
        activeCaptionText: caption.slice(0, 500),
        pageUrl: typeof location !== 'undefined' ? location.href : '',
        pageTitle: (typeof document !== 'undefined' && document.title) || '',
      };
    })()`;

    const reply = await this.send<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    if (reply?.exceptionDetails) {
      const msg =
        reply.exceptionDetails.exception?.description ??
        reply.exceptionDetails.text ??
        'videoControl evaluation failed';
      throw new Error(msg);
    }
    const val = reply?.result?.value;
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
        rect?: CdpCaptureRegionRect;
        activeCaptionText?: string;
        pageUrl?: string;
        pageTitle?: string;
      };
    }
    return null;
  }

  private buildCanonicalVideoUrl(rawUrl: string, currentTime: number): string {
    const sec = Math.max(0, Math.floor(currentTime));
    if (sec <= 0 || rawUrl.trim() === '') return rawUrl;
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      if (host.includes('bilibili.com') || host.includes('youtube.com') || host === 'youtu.be') {
        parsed.searchParams.set('t', String(sec));
        return parsed.toString();
      }
      return rawUrl;
    } catch {
      return rawUrl;
    }
  }

  async videoControl(options: BrowserVideoControlOptions = {}): Promise<BrowserVideoControlResult> {
    await this.ensureAttached();
    const action = options.action ?? 'inspect';
    let bestSessionId: string | undefined;
    let bestFrameId: string | undefined;
    let bestProbe = await this.evaluateVideoProbe(options, undefined);
    const pageUrl = this.webContents.getURL() || bestProbe?.pageUrl || '';
    const pageTitle = this.webContents.getTitle() || bestProbe?.pageTitle || '';

    if (!bestProbe?.hasVideo) {
      for (const [childSessionId, info] of this.childSessions.entries()) {
        try {
          const childProbe = await this.evaluateVideoProbe(options, childSessionId);
          if (childProbe?.hasVideo && (childProbe.score ?? 0) > (bestProbe?.score ?? -1)) {
            bestProbe = childProbe;
            bestSessionId = childSessionId;
            bestFrameId = info.frameId;
          }
        } catch (error) {
          this.log(`[browser.cdp] videoControl OOPIF probe skipped (${childSessionId}): ${messageOf(error)}`);
        }
      }
    }

    if (!bestProbe?.hasVideo || !bestProbe.rect) {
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
        pageUrl,
        pageTitle,
        canonicalTimestampUrl: pageUrl,
        reason: 'no HTML5 <video> element found on page',
      };
    }

    let rect = { ...bestProbe.rect };
    if (bestSessionId !== undefined && bestFrameId !== undefined) {
      const { offsetX, offsetY } = await this.resolveFrameViewportOffset(bestFrameId);
      rect = {
        x: rect.x + offsetX,
        y: rect.y + offsetY,
        width: rect.width,
        height: rect.height,
      };
    }
    const videoWidth = bestProbe.videoWidth ?? 0;
    const videoHeight = bestProbe.videoHeight ?? 0;
    const contentRect = computeVideoContentRect(rect, videoWidth, videoHeight);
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
      videoWidth,
      videoHeight,
      rect,
      contentRect,
      activeCaptionText: bestProbe.activeCaptionText ?? '',
      pageUrl,
      pageTitle,
      canonicalTimestampUrl: this.buildCanonicalVideoUrl(pageUrl, currentTime),
    };
  }

  async captureVideoMoment(
    options: BrowserCaptureVideoMomentOptions = {},
  ): Promise<BrowserCaptureVideoMomentResult> {
    await this.ensureAttached();
    const inspected = await this.videoControl({ action: 'inspect' });
    const pageUrl = inspected.pageUrl ?? this.webContents.getURL();
    const pageTitle = inspected.pageTitle ?? this.webContents.getTitle();

    if (!inspected.found || !inspected.contentRect) {
      return {
        ok: false,
        hasVideo: false,
        imageDataUrl: '',
        currentTime: 0,
        duration: null,
        pageUrl,
        pageTitle,
        activeCaptionText: '',
        reason: inspected.reason ?? 'no HTML5 <video> element found on page',
        error: inspected.reason ?? 'No active HTML5 video element found on the current page.',
      };
    }

    const hideOverlayChrome = options.hideOverlayChrome !== false;
    const videoCleanShotCss =
      '.bpx-player-row-dm-wrap,.bpx-player-dm-wrap,.bpx-player-control-wrap,.bpx-player-top-wrap,.bpx-player-Toast-wrap,.ytp-chrome-bottom,.ytp-chrome-top,.ytp-gradient-bottom,.ytp-gradient-top,.vjs-control-bar,.u-edu-h5player-controlwrap{opacity:0 !important;visibility:hidden !important;pointer-events:none !important;transition:none !important;}';
    const childSessionsSnapshot = [...this.childSessions.keys()];
    const useNativeInsertCss =
      typeof this.webContents.insertCSS === 'function' &&
      typeof this.webContents.removeInsertedCSS === 'function';
    const injectChildHideStyleExpr = `(function() {
      if (typeof document === 'undefined') return false;
      var st = document.getElementById('__dstu_video_clean_shot_style');
      var count = st ? (Number(st.getAttribute('data-ds-refcount') || '0') + 1) : 1;
      if (!st) {
        st = document.createElement('style');
        st.id = '__dstu_video_clean_shot_style';
        st.textContent = ${JSON.stringify(videoCleanShotCss)};
        (document.head || document.documentElement).appendChild(st);
      }
      st.setAttribute('data-ds-refcount', String(count));
      if (typeof window !== 'undefined') {
        clearTimeout(window.__dstuVideoCleanShotTimer);
        window.__dstuVideoCleanShotTimer = setTimeout(function() {
          var stale = document.getElementById('__dstu_video_clean_shot_style');
          if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
        }, 5000);
      }
      return true;
    })()`;
    const removeChildHideStyleExpr = `(function() {
      if (typeof document === 'undefined') return false;
      var st = document.getElementById('__dstu_video_clean_shot_style');
      if (!st) return true;
      var next = Number(st.getAttribute('data-ds-refcount') || '1') - 1;
      if (next <= 0) {
        if (typeof window !== 'undefined') clearTimeout(window.__dstuVideoCleanShotTimer);
        if (st.parentNode) st.parentNode.removeChild(st);
      } else {
        st.setAttribute('data-ds-refcount', String(next));
      }
      return true;
    })()`;

    let acquiredRefCount = false;
    try {
      if (hideOverlayChrome) {
        if (useNativeInsertCss) {
          this.videoCleanShotRefCount += 1;
          acquiredRefCount = true;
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
                    this.webContents.insertCSS!(videoCleanShotCss, { cssOrigin: 'user' }),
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
        } else {
          try {
            await this.evaluateInternal<boolean>(injectChildHideStyleExpr, undefined);
          } catch (error) {
            this.log(`[browser.cdp] hide video overlay chrome skipped: ${messageOf(error)}`);
          }
        }

        for (const sid of childSessionsSnapshot) {
          try {
            await this.evaluateInternal<boolean>(injectChildHideStyleExpr, sid);
          } catch (error) {
            this.log(`[browser.cdp] hide OOPIF video overlay chrome skipped: ${messageOf(error)}`);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
      }

      const shot = await this.captureRegion(inspected.contentRect, {
        quality: options.quality ?? 88,
        ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
      });
      if (!shot.available) {
        return {
          ok: false,
          hasVideo: true,
          imageDataUrl: '',
          currentTime: inspected.currentTime,
          duration: inspected.duration,
          pageUrl,
          pageTitle,
          activeCaptionText: inspected.activeCaptionText,
          reason: shot.reason,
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
        currentTime: inspected.currentTime,
        duration: inspected.duration,
        paused: inspected.paused,
        playbackRate: inspected.playbackRate,
        pageUrl,
        pageTitle,
        ...(inspected.canonicalTimestampUrl ? { canonicalTimestampUrl: inspected.canonicalTimestampUrl } : {}),
        activeCaptionText: inspected.activeCaptionText,
      };
    } finally {
      if (hideOverlayChrome) {
        if (useNativeInsertCss && acquiredRefCount) {
          this.videoCleanShotRefCount = Math.max(0, this.videoCleanShotRefCount - 1);
          if (this.videoCleanShotRefCount === 0) {
            this.forceClearVideoCleanShotCss();
          }
        } else if (!useNativeInsertCss) {
          try {
            await this.evaluateInternal<boolean>(removeChildHideStyleExpr, undefined);
          } catch (error) {
            this.log(`[browser.cdp] restore video overlay chrome skipped: ${messageOf(error)}`);
          }
        }
        for (const sid of childSessionsSnapshot) {
          try {
            await this.evaluateInternal<boolean>(removeChildHideStyleExpr, sid);
          } catch (error) {
            this.log(`[browser.cdp] restore OOPIF video overlay chrome skipped: ${messageOf(error)}`);
          }
        }
      }
    }
  }
}
