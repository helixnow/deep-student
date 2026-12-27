/**
 * Request argument validation and shell op dispatch for `browser.*` requests
 * (`ctx.shell.request` from the Host browser plugin).
 *
 * Pure module with zero `electron` imports.
 */
import { isLoopbackOriginHost } from './browser-policy.ts';
import type {
  BrowserCaptureVideoMomentOptions,
  BrowserClickOptions,
  BrowserCreateOptions,
  BrowserExtractOptions,
  BrowserHoverOptions,
  BrowserModalPlaceholderOptions,
  BrowserPageStabilityOptions,
  BrowserPressKeyOptions,
  BrowserRemoteInputOptions,
  BrowserScreenshotOptions,
  BrowserSnapshotOptions,
  BrowserSurfaceLike,
  BrowserTypeOptions,
  BrowserVideoControlAction,
  BrowserVideoControlOptions,
  BrowserWaitOptions,
  PhysicalRect,
} from './protocol-types.ts';

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string') throw new Error(`browser shell op argument ${name} must be a string`);
  return value;
}

function requireBoolean(args: Record<string, unknown>, name: string): boolean {
  const value = args[name];
  if (typeof value !== 'boolean') throw new Error(`browser shell op argument ${name} must be a boolean`);
  return value;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`browser shell op argument ${name} must be a finite number`);
  }
  return value;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalNonEmptyTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function requireRect(value: unknown, name: string): PhysicalRect {
  if (typeof value !== 'object' || value === null) {
    throw new Error(`browser shell op argument ${name} must be a rectangle`);
  }
  const rect = value as Record<string, unknown>;
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const item = rect[key];
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      throw new Error(`browser shell op argument ${name}.${key} must be a finite number`);
    }
  }
  return rect as unknown as PhysicalRect;
}

function requireRects(value: unknown, name: string): PhysicalRect[] {
  if (!Array.isArray(value)) throw new Error(`browser shell op argument ${name} must be an array`);
  return value.map((item, index) => requireRect(item, `${name}[${index}]`));
}

function parseMouseButton(value: unknown): 'left' | 'right' | 'middle' | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'left' || value === 'right' || value === 'middle') return value;
  throw new Error('browser shell op argument button must be left, right, or middle');
}

function parseStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`browser shell op argument ${name} must be an array of strings`);
  }
  return value as string[];
}

function parseScreenshotOptions(args: Record<string, unknown>): BrowserScreenshotOptions | undefined {
  const options: BrowserScreenshotOptions = {};
  let hasOption = false;
  if (typeof args.fullPage === 'boolean') {
    options.fullPage = args.fullPage;
    hasOption = true;
  }
  if (typeof args.annotate === 'boolean') {
    options.annotate = args.annotate;
    hasOption = true;
  }
  const maxWidth = optionalFiniteNumber(args.maxWidth);
  if (maxWidth !== undefined) {
    options.maxWidth = maxWidth;
    hasOption = true;
  }
  const quality = optionalFiniteNumber(args.quality);
  if (quality !== undefined) {
    options.quality = quality;
    hasOption = true;
  }
  if (
    Array.isArray(args.region) &&
    args.region.length === 4 &&
    args.region.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    options.region = [args.region[0]!, args.region[1]!, args.region[2]!, args.region[3]!];
    hasOption = true;
  } else if (typeof args.region === 'object' && args.region !== null && !Array.isArray(args.region)) {
    const r = args.region as Record<string, unknown>;
    if (
      typeof r.x === 'number' && Number.isFinite(r.x) &&
      typeof r.y === 'number' && Number.isFinite(r.y) &&
      typeof r.width === 'number' && Number.isFinite(r.width) &&
      typeof r.height === 'number' && Number.isFinite(r.height)
    ) {
      options.region = { x: r.x, y: r.y, width: r.width, height: r.height };
      hasOption = true;
    }
  }
  return hasOption ? options : undefined;
}

function requireCapability<T>(fn: T | undefined, op: string): T {
  if (fn === undefined) throw new Error(`browser surface does not support ${op}`);
  return fn;
}

const ALLOWED_REMOTE_INPUT_TYPES: ReadonlySet<string> = new Set([
  'mouseMoved',
  'mousePressed',
  'mouseReleased',
  'mouseWheel',
  'keyDown',
  'keyUp',
  'insertText',
]);

const ALLOWED_VIDEO_ACTIONS: ReadonlySet<string> = new Set([
  'inspect',
  'seek',
  'set_rate',
  'toggle_play',
  'play',
  'pause',
]);

const ALLOWED_EXTRACT_MODES: ReadonlySet<string> = new Set([
  'article',
  'table',
  'list',
  'formula',
  'metadata',
]);

const ALLOWED_LOAD_STATES: ReadonlySet<string> = new Set([
  'load',
  'domcontentloaded',
  'networkidle',
]);

type BrowserShellOpHandler = (
  surface: BrowserSurfaceLike,
  args: Record<string, unknown>,
  op: string,
) => Promise<unknown> | unknown;

const BROWSER_SHELL_OP_HANDLERS: Readonly<Record<string, BrowserShellOpHandler>> = {
  'browser.hostMode': (surface) => surface.hostMode(),
  'browser.createContentWindow': async (surface, args) => {
    const { browserSessionId } = args;
    const options: BrowserCreateOptions = {
      ...(typeof browserSessionId === 'string' && browserSessionId.trim() !== '' ? { browserSessionId } : {}),
      url: requireString(args, 'url'),
      title: typeof args.title === 'string' ? args.title : 'Browser',
      width: typeof args.width === 'number' ? args.width : 960,
      height: typeof args.height === 'number' ? args.height : 720,
      focused: args.focused !== false,
      profileDir: requireString(args, 'profileDir'),
      initializationScript: typeof args.initializationScript === 'string' ? args.initializationScript : '',
      ...(typeof args.headless === 'boolean' ? { headless: args.headless } : {}),
      ...(typeof args.ephemeral === 'boolean' ? { ephemeral: args.ephemeral } : {}),
    };
    await surface.createContentWindow(options);
    return null;
  },
  'browser.destroyContentWindow': (surface) => surface.destroyContentWindow(),
  'browser.navigate': async (surface, args) => {
    await surface.navigate(requireString(args, 'url'));
    return null;
  },
  'browser.goBack': async (surface) => {
    await surface.goBack();
    return null;
  },
  'browser.goForward': async (surface) => {
    await surface.goForward();
    return null;
  },
  'browser.reload': async (surface) => {
    await surface.reload();
    return null;
  },
  'browser.focusContentWindow': async (surface) => {
    await surface.focusContentWindow();
    return null;
  },
  'browser.releaseContentFocus': async (surface) => {
    await surface.releaseContentFocus();
    return null;
  },
  'browser.mainViewportSize': (surface) => surface.mainViewportSize(),
  'browser.setContentBounds': async (surface, args) => {
    await surface.setContentBounds(requireRect(args, 'bounds'));
    return null;
  },
  'browser.setContentOcclusions': async (surface, args) => {
    await surface.setContentOcclusions(
      requireRects(args.occlusions, 'occlusions'),
      requireRects(args.inputOcclusions, 'inputOcclusions'),
    );
    return null;
  },
  'browser.setContentVisibility': async (surface, args) => {
    await surface.setContentVisibility(args.visible === true, args.focus === true);
    return null;
  },
  'browser.screenshot': (surface, args) => {
    const options = parseScreenshotOptions(args);
    return options === undefined ? surface.screenshot() : surface.screenshot(options);
  },
  'browser.snapshot': (surface, args) => {
    const options: BrowserSnapshotOptions = { interactiveOnly: args.interactiveOnly !== false };
    const maxChars = optionalFiniteNumber(args.maxChars);
    if (maxChars !== undefined) options.maxChars = maxChars;
    if (typeof args.diff === 'boolean') options.diff = args.diff;
    if (typeof args.selector === 'string' && args.selector.trim() !== '') options.selector = args.selector;
    return surface.snapshot(options);
  },
  'browser.click': (surface, args) => {
    const hasRef = typeof args.ref === 'string';
    const hasCoords = args.x !== undefined || args.y !== undefined;
    const hasExtra = args.doubleClick !== undefined || args.button !== undefined;
    if (hasRef && !hasCoords && !hasExtra) {
      return surface.click(args.ref as string);
    }
    const clickOptions: BrowserClickOptions = {};
    if (hasRef) {
      clickOptions.ref = args.ref as string;
    } else if (hasCoords) {
      clickOptions.x = requireFiniteNumber(args.x, 'x');
      clickOptions.y = requireFiniteNumber(args.y, 'y');
    } else {
      throw new Error('browser shell op argument ref must be a string or x/y must be finite numbers');
    }
    if (typeof args.doubleClick === 'boolean') clickOptions.doubleClick = args.doubleClick;
    const button = parseMouseButton(args.button);
    if (button !== undefined) clickOptions.button = button;
    return surface.click(clickOptions);
  },
  'browser.typeText': (surface, args) => {
    const ref = requireString(args, 'ref');
    const text = requireString(args, 'text');
    const typeOptions: BrowserTypeOptions = {
      clear: typeof args.clear === 'boolean' ? args.clear : false,
      ...(typeof args.submit === 'boolean' ? { submit: args.submit } : {}),
    };
    return surface.typeText(ref, text, typeOptions);
  },
  'browser.setInputFiles': (surface, args) => surface.setInputFiles(requireString(args, 'ref'), args.files),
  'browser.scroll': (surface, args) =>
    surface.scroll({
      direction: typeof args.direction === 'string' ? args.direction : null,
      amount: typeof args.amount === 'number' ? args.amount : null,
      ref: typeof args.ref === 'string' ? args.ref : null,
    }),
  'browser.hover': (surface, args, op) => {
    const hover = requireCapability(surface.hover, op).bind(surface);
    const hoverOptions: BrowserHoverOptions =
      typeof args.ref === 'string'
        ? { ref: args.ref }
        : { x: requireFiniteNumber(args.x, 'x'), y: requireFiniteNumber(args.y, 'y') };
    return hover(hoverOptions);
  },
  'browser.pressKey': (surface, args, op) => {
    const pressKey = requireCapability(surface.pressKey, op).bind(surface);
    const pressOptions: BrowserPressKeyOptions = {
      key: requireString(args, 'key'),
      ...(args.modifiers !== undefined ? { modifiers: parseStringArray(args.modifiers, 'modifiers') } : {}),
    };
    return pressKey(pressOptions);
  },
  'browser.selectOption': (surface, args, op) => {
    const selectOption = requireCapability(surface.selectOption, op).bind(surface);
    let rawValues: string[];
    if (args.values !== undefined) {
      rawValues = parseStringArray(args.values, 'values');
    } else if (typeof args.value === 'string') {
      rawValues = [args.value];
    } else {
      throw new Error('browser shell op argument values must be an array of strings');
    }
    return selectOption({ ref: requireString(args, 'ref'), values: rawValues });
  },
  'browser.waitFor': (surface, args, op) => {
    const waitFor = requireCapability(surface.waitFor, op).bind(surface);
    const waitOptions: BrowserWaitOptions = {};
    if (typeof args.text === 'string') waitOptions.text = args.text;
    if (typeof args.selector === 'string') waitOptions.selector = args.selector;
    if (typeof args.loadState === 'string' && ALLOWED_LOAD_STATES.has(args.loadState)) {
      waitOptions.loadState = args.loadState as BrowserWaitOptions['loadState'];
    } else if (args.loadState !== undefined) {
      throw new Error('browser shell op argument loadState must be load, domcontentloaded, or networkidle');
    }
    const timeoutMs = optionalFiniteNumber(args.timeoutMs);
    if (timeoutMs !== undefined) waitOptions.timeoutMs = timeoutMs;
    return waitFor(waitOptions);
  },
  'browser.extractContent': (surface, args, op) => {
    const extractContent = requireCapability(surface.extractContent, op).bind(surface);
    const extractOptions: BrowserExtractOptions = {};
    const maxChars = optionalFiniteNumber(args.maxChars);
    if (maxChars !== undefined) extractOptions.maxChars = maxChars;
    const startIndex = optionalFiniteNumber(args.startIndex);
    if (startIndex !== undefined) extractOptions.startIndex = startIndex;
    if (typeof args.mode === 'string' && ALLOWED_EXTRACT_MODES.has(args.mode)) {
      extractOptions.mode = args.mode as BrowserExtractOptions['mode'];
    } else if (args.mode !== undefined) {
      throw new Error('browser shell op argument mode must be article, table, list, formula, or metadata');
    }
    return extractContent(extractOptions);
  },
  'browser.listTabs': (surface, _args, op) => requireCapability(surface.listTabs, op).call(surface),
  'browser.newTab': (surface, args, op) => {
    const newTab = requireCapability(surface.newTab, op).bind(surface);
    const options: { url?: string; active?: boolean } = {};
    if (typeof args.url === 'string') options.url = args.url;
    if (typeof args.active === 'boolean') options.active = args.active;
    return newTab(options);
  },
  'browser.switchTab': (surface, args, op) =>
    requireCapability(surface.switchTab, op).call(surface, requireString(args, 'tabId')),
  'browser.closeTab': (surface, args, op) =>
    requireCapability(surface.closeTab, op).call(surface, requireString(args, 'tabId')),
  'browser.consoleLogs': (surface, args, op) => {
    const consoleLogs = requireCapability(surface.consoleLogs, op).bind(surface);
    const options: { level?: string; limit?: number } = {};
    if (typeof args.level === 'string') options.level = args.level;
    const limit = optionalFiniteNumber(args.limit);
    if (limit !== undefined) options.limit = limit;
    return consoleLogs(options);
  },
  'browser.networkLogs': (surface, args, op) => {
    const networkLogs = requireCapability(surface.networkLogs, op).bind(surface);
    const options: { statusMin?: number; limit?: number } = {};
    const statusMin = optionalFiniteNumber(args.statusMin);
    if (statusMin !== undefined) options.statusMin = statusMin;
    const limit = optionalFiniteNumber(args.limit);
    if (limit !== undefined) options.limit = limit;
    return networkLogs(options);
  },
  'browser.promoteToInteractive': (surface, _args, op) =>
    requireCapability(surface.promoteToInteractive, op).call(surface),
  'browser.remoteInput': (surface, args, op) => {
    const remoteInput = requireCapability(surface.remoteInput, op).bind(surface);
    const inputType = requireString(args, 'type');
    if (!ALLOWED_REMOTE_INPUT_TYPES.has(inputType)) {
      throw new Error(`browser shell op argument type is invalid: ${inputType}`);
    }
    const remoteOptions: BrowserRemoteInputOptions = {
      type: inputType as BrowserRemoteInputOptions['type'],
    };
    const x = optionalFiniteNumber(args.x);
    if (x !== undefined) remoteOptions.x = x;
    const y = optionalFiniteNumber(args.y);
    if (y !== undefined) remoteOptions.y = y;
    const button = parseMouseButton(args.button);
    if (button !== undefined) remoteOptions.button = button;
    const clickCount = optionalFiniteNumber(args.clickCount);
    if (clickCount !== undefined) remoteOptions.clickCount = clickCount;
    const deltaX = optionalFiniteNumber(args.deltaX);
    if (deltaX !== undefined) remoteOptions.deltaX = deltaX;
    const deltaY = optionalFiniteNumber(args.deltaY);
    if (deltaY !== undefined) remoteOptions.deltaY = deltaY;
    if (typeof args.key === 'string') remoteOptions.key = args.key;
    if (args.modifiers !== undefined) remoteOptions.modifiers = parseStringArray(args.modifiers, 'modifiers');
    if (typeof args.text === 'string') remoteOptions.text = args.text;
    return remoteInput(remoteOptions);
  },
  'browser.setDownloadPolicy': (surface, args) => {
    const agentOwned = requireBoolean(args, 'agentOwned');
    let artifactDir: string | null;
    if (args.artifactDir === undefined || args.artifactDir === null) {
      artifactDir = null;
    } else if (typeof args.artifactDir === 'string') {
      artifactDir = args.artifactDir.trim() !== '' ? args.artifactDir : null;
    } else {
      throw new Error('browser shell op argument artifactDir must be a string or null');
    }
    surface.setDownloadPolicy?.({ agentOwned, artifactDir });
    return null;
  },
  'browser.cancelDownload': (surface, args) => {
    const { nativeDownloadId } = args;
    if (typeof nativeDownloadId !== 'string' || !nativeDownloadId || nativeDownloadId.trim() !== nativeDownloadId) {
      return { cancelled: false };
    }
    const cancelled =
      surface.cancelDownload?.({
        nativeDownloadId,
        url: optionalNonEmptyTrimmed(args.url),
        filename: optionalNonEmptyTrimmed(args.filename),
        savePath: optionalNonEmptyTrimmed(args.savePath),
      }) ?? false;
    return { cancelled };
  },
  'browser.setModalPlaceholder': (surface, args, op) => {
    const setModalPlaceholder = requireCapability(surface.setModalPlaceholder, op).bind(surface);
    const modalOptions: BrowserModalPlaceholderOptions = {
      active: requireBoolean(args, 'active'),
      ...(typeof args.modalOnly === 'boolean' ? { modalOnly: args.modalOnly } : {}),
    };
    return setModalPlaceholder(modalOptions);
  },
  'browser.handleDialog': (surface, args, op) => {
    const handleDialog = requireCapability(surface.handleDialog, op).bind(surface);
    return handleDialog({
      accept: requireBoolean(args, 'accept'),
      ...(typeof args.promptText === 'string' ? { promptText: args.promptText } : {}),
    });
  },
  'browser.highlightRef': (surface, args, op) =>
    requireCapability(surface.highlightRef, op).call(surface, requireString(args, 'ref')),
  'browser.hideHighlight': async (surface, args, op) => {
    await requireCapability(surface.hideHighlight, op).call(
      surface,
      typeof args.sessionId === 'string' ? args.sessionId : undefined,
    );
    return null;
  },
  'browser.verifyRefSemantics': (surface, args, op) =>
    requireCapability(surface.verifyRefSemantics, op).call(surface, {
      ref: requireString(args, 'ref'),
      expectedRole: requireString(args, 'expectedRole'),
      expectedName: requireString(args, 'expectedName'),
    }),
  'browser.hasNewModalDialog': (surface, args, op) => {
    const prevDialogCount =
      args.prevDialogCount === undefined ? 0 : requireFiniteNumber(args.prevDialogCount, 'prevDialogCount');
    return requireCapability(surface.hasNewModalDialog, op).call(surface, prevDialogCount);
  },
  'browser.captureRegion': (surface, args, op) => {
    const captureRegion = requireCapability(surface.captureRegion, op).bind(surface);
    const rectSource = args.rect !== undefined ? args.rect : args;
    const rect = requireRect(rectSource, 'rect');
    const regionOptions: { quality?: number; maxWidth?: number } = {};
    const quality = optionalFiniteNumber(args.quality);
    if (quality !== undefined) regionOptions.quality = quality;
    const maxWidth = optionalFiniteNumber(args.maxWidth);
    if (maxWidth !== undefined) regionOptions.maxWidth = maxWidth;
    return captureRegion(rect, regionOptions);
  },
  'browser.getNodeForLocation': (surface, args, op) =>
    requireCapability(surface.getNodeForLocation, op).call(
      surface,
      requireFiniteNumber(args.x, 'x'),
      requireFiniteNumber(args.y, 'y'),
    ),
  'browser.waitForStability': (surface, args, op) => {
    const waitForStability = requireCapability(surface.waitForStability, op).bind(surface);
    const timeoutMs = optionalFiniteNumber(args.timeoutMs);
    const domSettleMs = optionalFiniteNumber(args.domSettleMs);
    const networkQuietMs = optionalFiniteNumber(args.networkQuietMs);
    const layoutSettleMs = optionalFiniteNumber(args.layoutSettleMs);
    const pollIntervalMs = optionalFiniteNumber(args.pollIntervalMs);
    const stabilityOptions: BrowserPageStabilityOptions = {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(domSettleMs !== undefined ? { domSettleMs } : {}),
      ...(networkQuietMs !== undefined ? { networkQuietMs } : {}),
      ...(layoutSettleMs !== undefined ? { layoutSettleMs } : {}),
      ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    };
    return waitForStability(stabilityOptions);
  },
  'browser.grantLocalAccess': (surface, args, op) => {
    const grantLocalAccess = requireCapability(surface.grantLocalAccess, op).bind(surface);
    const origin = requireString(args, 'origin');
    const rawScope = requireString(args, 'scope');
    let resolvedScope: 'loopback' | 'local';
    if (rawScope === 'loopback' || rawScope === 'local') {
      resolvedScope = rawScope;
    } else if (rawScope === 'session' || rawScope === 'once') {
      resolvedScope = isLoopbackOriginHost(origin) ? 'loopback' : 'local';
    } else {
      throw new Error('browser shell op argument scope must be loopback, local, session, or once');
    }
    return grantLocalAccess(origin, resolvedScope);
  },
  'browser.revokeLocalAccess': (surface, args, op) =>
    requireCapability(surface.revokeLocalAccess, op).call(surface, requireString(args, 'origin')),
  'browser.listLocalAccessGrants': (surface, _args, op) =>
    requireCapability(surface.listLocalAccessGrants, op).call(surface),
  'browser.videoControl': (surface, args, op) => {
    const videoControl = requireCapability(surface.videoControl, op).bind(surface);
    const rawAction = args.action === undefined ? 'inspect' : requireString(args, 'action');
    if (!ALLOWED_VIDEO_ACTIONS.has(rawAction)) {
      throw new Error(
        'browser shell op argument action must be inspect, seek, set_rate, toggle_play, play, or pause',
      );
    }
    const controlOpts: BrowserVideoControlOptions = {
      action: rawAction as BrowserVideoControlAction,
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
    return videoControl(controlOpts);
  },
  'browser.captureVideoMoment': (surface, args, op) => {
    const captureVideoMoment = requireCapability(surface.captureVideoMoment, op).bind(surface);
    const momentOpts: BrowserCaptureVideoMomentOptions = {};
    const quality = optionalFiniteNumber(args.quality);
    if (quality !== undefined) momentOpts.quality = quality;
    const maxWidth = optionalFiniteNumber(args.maxWidth);
    if (maxWidth !== undefined) momentOpts.maxWidth = maxWidth;
    if (typeof args.hideOverlayChrome === 'boolean') momentOpts.hideOverlayChrome = args.hideOverlayChrome;
    return captureVideoMoment(momentOpts);
  },
  'browser.setAgentNavigationPolicy': (surface, args) => {
    surface.setAgentNavigationPolicy(args);
    return null;
  },
  'browser.resolveAgentHost': (surface, args) => surface.resolveAgentHost(requireString(args, 'host')),
};

/**
 * `ctx.shell.request` 的 `browser.*` 分派（op 名与参数形状来自 L19 `surface-host.ts`）。
 * 数值坐标统一为物理像素；`setContentBounds` 的 args 本身就是矩形。
 */
export async function handleBrowserShellRequest(
  surface: BrowserSurfaceLike,
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!Object.hasOwn(BROWSER_SHELL_OP_HANDLERS, op)) {
    throw new Error(`unknown shell op: ${op}`);
  }
  const handler = BROWSER_SHELL_OP_HANDLERS[op]!;
  return await handler(surface, args, op);
}
