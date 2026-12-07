/**
 * `plugin:window|*`（tauri-2.11.5 `src/window/plugin.rs`）与 `plugin:webview|*`（`src/webview/plugin.rs`）。
 * 窗口由 label 定位：`label` 缺省或为空时为调用方窗口，找不到时报 `window not found` / `webview not found`。
 * 尺寸与位置的返回值为物理像素（`PhysicalSize<u32>` / `PhysicalPosition<i32>`）。
 */
import { app, nativeTheme, screen, type BrowserWindow, type Display } from 'electron';
import koffi from 'koffi';
import { optString, raw, reqBool, reqNumber, reqObject, type InvokeInput } from '../args.ts';
import { invalidArgs, missingKey, ShellCommandError } from '../errors.ts';
import type { TauriWindowConfig } from '../tauri-config.ts';
import { decodeWindowConfig } from '../window-config.ts';
import type { BuiltinCommand, BuiltinPlugin, CommandContext } from '../runtime.ts';
import { unsupported } from '../runtime.ts';
import type { ShellWindow } from '../windows.ts';
import { resolveImage } from '../images.ts';
import {
  setAlwaysOnBottom,
  setApplicationTheme,
  setDecorations,
  setTitleBarStyle,
  setWindowEffects,
  type NativeTitleBarStyle,
  type WindowEffectsConfig,
} from '../native-window.ts';

function target(input: InvokeInput, ctx: CommandContext, notFound = 'window not found'): ShellWindow {
  const label = optString(input, 'label');
  const resolved = label === null || label === '' ? ctx.windowLabel : label;
  const win = ctx.runtime.windows.get(resolved);
  if (!win) throw new ShellCommandError(notFound);
  return win;
}

function scaleOf(win: BrowserWindow): number {
  return screen.getDisplayMatching(win.getBounds()).scaleFactor;
}

function monitor(display: Display): unknown {
  const s = display.scaleFactor;
  return {
    name: display.label === '' ? null : display.label,
    size: { width: Math.round(display.bounds.width * s), height: Math.round(display.bounds.height * s) },
    position: { x: Math.round(display.bounds.x * s), y: Math.round(display.bounds.y * s) },
    workArea: {
      position: { x: Math.round(display.workArea.x * s), y: Math.round(display.workArea.y * s) },
      size: { width: Math.round(display.workArea.width * s), height: Math.round(display.workArea.height * s) },
    },
    scaleFactor: s,
  };
}

/** `Size` / `Position` 的 IPC 形状：`{ Logical: {...} }` 或 `{ Physical: {...} }`，返回逻辑像素。 */
function logicalSize(input: InvokeInput, value: unknown, win: BrowserWindow): { width: number; height: number } {
  if (value !== null && typeof value === 'object') {
    const v = value as { Logical?: { width: number; height: number }; Physical?: { width: number; height: number } };
    if (v.Logical) return { width: v.Logical.width, height: v.Logical.height };
    if (v.Physical) {
      const s = scaleOf(win);
      return { width: v.Physical.width / s, height: v.Physical.height / s };
    }
  }
  throw invalidArgs(input.command, 'value', 'unknown variant, expected `Physical` or `Logical`');
}

function displayPhysicalOrigin(display: Display, platform: string): { x: number; y: number } {
  if (platform === 'win32' && typeof screen.dipToScreenPoint === 'function') {
    return screen.dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y });
  }
  return {
    x: display.bounds.x * display.scaleFactor,
    y: display.bounds.y * display.scaleFactor,
  };
}

function physicalToDipPosition(
  phys: { x: number; y: number },
  win: BrowserWindow,
  platform: string,
): { x: number; y: number } {
  const screenWithDip = screen as typeof screen & {
    screenToDipPoint?: (pt: { x: number; y: number }) => { x: number; y: number };
    getAllDisplays?: () => Display[];
  };
  if (platform === 'win32' && typeof screenWithDip.screenToDipPoint === 'function') {
    return screenWithDip.screenToDipPoint({ x: phys.x, y: phys.y });
  }
  const displays = typeof screenWithDip.getAllDisplays === 'function' ? screenWithDip.getAllDisplays() : [];
  if (displays.length > 0) {
    let matched: { display: Display; origin: { x: number; y: number } } | null = null;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (const d of displays) {
      if (!d?.bounds || !(d.scaleFactor > 0)) continue;
      const origin = displayPhysicalOrigin(d, platform);
      const physW = d.bounds.width * d.scaleFactor;
      const physH = d.bounds.height * d.scaleFactor;
      if (
        phys.x >= origin.x
        && phys.x < origin.x + physW
        && phys.y >= origin.y
        && phys.y < origin.y + physH
      ) {
        matched = { display: d, origin };
        break;
      }
      const clampedX = Math.max(origin.x, Math.min(phys.x, origin.x + physW));
      const clampedY = Math.max(origin.y, Math.min(phys.y, origin.y + physH));
      const dx = phys.x - clampedX;
      const dy = phys.y - clampedY;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        matched = { display: d, origin };
      }
    }
    if (matched) {
      return {
        x: matched.display.bounds.x + (phys.x - matched.origin.x) / matched.display.scaleFactor,
        y: matched.display.bounds.y + (phys.y - matched.origin.y) / matched.display.scaleFactor,
      };
    }
  }
  const s = scaleOf(win);
  return { x: phys.x / s, y: phys.y / s };
}

function parsePositionInput(
  input: InvokeInput,
  value: unknown,
  win: BrowserWindow,
  platform: string,
): { dip: { x: number; y: number }; physical: { x: number; y: number } | null } {
  if (value !== null && typeof value === 'object') {
    const v = value as { Logical?: { x: number; y: number }; Physical?: { width?: number; height?: number; x: number; y: number } };
    if (v.Logical) {
      return { dip: { x: v.Logical.x, y: v.Logical.y }, physical: null };
    }
    if (v.Physical) {
      return {
        dip: physicalToDipPosition(v.Physical, win, platform),
        physical: { x: v.Physical.x, y: v.Physical.y },
      };
    }
  }
  throw invalidArgs(input.command, 'value', 'unknown variant, expected `Physical` or `Logical`');
}

function value(input: InvokeInput): unknown {
  const v = raw(input, 'value');
  if (v === undefined) throw missingKey(input.command, 'value');
  return v;
}

function getter(fn: (w: BrowserWindow, sw: ShellWindow) => unknown): BuiltinCommand {
  return (input, ctx) => {
    const sw = target(input, ctx);
    return fn(sw.browserWindow, sw);
  };
}

function setter(fn: (w: BrowserWindow, input: InvokeInput, sw: ShellWindow, ctx: CommandContext) => void): BuiltinCommand {
  return (input, ctx) => {
    const sw = target(input, ctx);
    fn(sw.browserWindow, input, sw, ctx);
    return null;
  };
}

/** Win32 `SetWindowPos` 仅移动位置、严禁修改窗口尺寸与焦点，避免 Electron `setPosition` 在 Windows + `useContentSize` 下每帧累计尺寸漂移（Issue #577）。 */
const SWP_NOSIZE = 0x0001;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_MOVE_ONLY = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;

export type Win32SetWindowPos = (
  hwnd: bigint,
  insertAfter: bigint,
  x: number,
  y: number,
  cx: number,
  cy: number,
  flags: number,
) => number;

export type Win32GetCursorPos = () => { x: number; y: number } | null;
export type Win32IsPrimaryMouseDown = () => boolean | null;

const VK_LBUTTON = 0x01;
const VK_RBUTTON = 0x02;
const SM_SWAPBUTTON = 23;

let win32SetWindowPosCache: Win32SetWindowPos | null | undefined;
let win32SetWindowPosOverride: Win32SetWindowPos | null | undefined;
let win32GetCursorPosCache: Win32GetCursorPos | null | undefined;
let win32GetCursorPosOverride: Win32GetCursorPos | null | undefined;
let win32IsPrimaryMouseDownCache: Win32IsPrimaryMouseDown | null | undefined;
let win32IsPrimaryMouseDownOverride: Win32IsPrimaryMouseDown | null | undefined;

/** 测试注入点：在非 Windows 宿主上验证 Win32 `SWP_NOSIZE` 移动分支。 */
export function setWin32SetWindowPosForTest(fn: Win32SetWindowPos | null | undefined): void {
  win32SetWindowPosOverride = fn;
}

/** 测试注入点：在非 Windows 宿主上验证 Win32 物理光标直读分支。 */
export function setWin32GetCursorPosForTest(fn: Win32GetCursorPos | null | undefined): void {
  win32GetCursorPosOverride = fn;
}

/** 测试注入点：在非 Windows 宿主上验证 Win32 鼠标主键释放兜底分支。 */
export function setWin32IsPrimaryMouseDownForTest(fn: Win32IsPrimaryMouseDown | null | undefined): void {
  win32IsPrimaryMouseDownOverride = fn;
}

function getWin32SetWindowPos(): Win32SetWindowPos | null {
  if (win32SetWindowPosOverride !== undefined) return win32SetWindowPosOverride;
  if (win32SetWindowPosCache !== undefined) return win32SetWindowPosCache;
  try {
    win32SetWindowPosCache = koffi
      .load('user32.dll')
      .func('int __stdcall SetWindowPos(uintptr_t hWnd, uintptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)') as Win32SetWindowPos;
  } catch {
    win32SetWindowPosCache = null;
  }
  return win32SetWindowPosCache;
}

function getWin32GetCursorPos(): Win32GetCursorPos | null {
  if (win32GetCursorPosOverride !== undefined) return win32GetCursorPosOverride;
  if (win32GetCursorPosCache !== undefined) return win32GetCursorPosCache;
  try {
    const pointBuf = Buffer.alloc(8);
    const rawGetCursorPos = koffi
      .load('user32.dll')
      .func('int __stdcall GetCursorPos(void *lpPoint)') as (buf: Buffer) => number;
    win32GetCursorPosCache = () => {
      if (rawGetCursorPos(pointBuf) === 0) return null;
      return { x: pointBuf.readInt32LE(0), y: pointBuf.readInt32LE(4) };
    };
  } catch {
    win32GetCursorPosCache = null;
  }
  return win32GetCursorPosCache;
}

function getWin32IsPrimaryMouseDown(): Win32IsPrimaryMouseDown | null {
  if (win32IsPrimaryMouseDownOverride !== undefined) return win32IsPrimaryMouseDownOverride;
  if (win32IsPrimaryMouseDownCache !== undefined) return win32IsPrimaryMouseDownCache;
  try {
    const user32 = koffi.load('user32.dll');
    const rawGetAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int vKey)') as (vKey: number) => number;
    const rawGetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int nIndex)') as (nIndex: number) => number;
    win32IsPrimaryMouseDownCache = () => {
      const primaryVk = rawGetSystemMetrics(SM_SWAPBUTTON) !== 0 ? VK_RBUTTON : VK_LBUTTON;
      return (rawGetAsyncKeyState(primaryVk) & 0x8000) !== 0;
    };
  } catch {
    win32IsPrimaryMouseDownCache = null;
  }
  return win32IsPrimaryMouseDownCache;
}

function readNativeHwnd(win: BrowserWindow): bigint | null {
  if (typeof win.getNativeWindowHandle !== 'function') return null;
  const handle = win.getNativeWindowHandle();
  if (!Buffer.isBuffer(handle) || handle.length < 4) return null;
  const hwnd = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
  return hwnd === 0n ? null : hwnd;
}

function tryMoveWin32PhysicalNoResize(win: BrowserWindow, physX: number, physY: number): boolean {
  const setWindowPos = getWin32SetWindowPos();
  if (!setWindowPos) return false;
  const hwnd = readNativeHwnd(win);
  if (hwnd === null) return false;
  try {
    return setWindowPos(hwnd, 0n, Math.round(physX), Math.round(physY), 0, 0, SWP_MOVE_ONLY) !== 0;
  } catch {
    return false;
  }
}

function resolveWin32WindowStartPhysical(
  win: BrowserWindow,
  initialBounds: { x: number; y: number; width: number; height: number } | null,
  fallbackDipX: number,
  fallbackDipY: number,
): { x: number; y: number } {
  const screenExt = screen as typeof screen & {
    dipToScreenRect?: (
      window: BrowserWindow | null,
      rect: { x: number; y: number; width: number; height: number },
    ) => { x: number; y: number; width: number; height: number };
  };
  if (initialBounds && typeof screenExt.dipToScreenRect === 'function') {
    const physRect = screenExt.dipToScreenRect(win, initialBounds);
    return { x: physRect.x, y: physRect.y };
  }
  if (initialBounds && typeof screen.getDisplayMatching === 'function') {
    const disp = screen.getDisplayMatching(initialBounds) as Partial<Display> | undefined;
    if (disp?.bounds && typeof disp.scaleFactor === 'number' && disp.scaleFactor > 0) {
      const dispPhysOrigin = screen.dipToScreenPoint({ x: disp.bounds.x, y: disp.bounds.y });
      return {
        x: Math.round(dispPhysOrigin.x + (initialBounds.x - disp.bounds.x) * disp.scaleFactor),
        y: Math.round(dispPhysOrigin.y + (initialBounds.y - disp.bounds.y) * disp.scaleFactor),
      };
    }
  }
  return screen.dipToScreenPoint({ x: fallbackDipX, y: fallbackDipY });
}

function tryMoveWin32NoResize(win: BrowserWindow, x: number, y: number): boolean {
  if (typeof screen.dipToScreenPoint !== 'function') return false;
  const phys = screen.dipToScreenPoint({ x, y });
  return tryMoveWin32PhysicalNoResize(win, phys.x, phys.y);
}

interface LockedSize {
  readonly width: number;
  readonly height: number;
}

function moveWindowPreservingSize(
  win: BrowserWindow,
  x: number,
  y: number,
  lockedSize: LockedSize | null,
  platform: string,
  explicitPhysical: { x: number; y: number } | null = null,
): void {
  if (platform === 'win32') {
    if (explicitPhysical && tryMoveWin32PhysicalNoResize(win, explicitPhysical.x, explicitPhysical.y)) {
      return;
    }
    if (!explicitPhysical && tryMoveWin32NoResize(win, x, y)) {
      return;
    }
  }
  if (lockedSize && typeof win.setBounds === 'function') {
    win.setBounds({ x, y, width: lockedSize.width, height: lockedSize.height });
    return;
  }
  win.setPosition(x, y);
}

/** Tauri `start_dragging` 的等价：main 以光标位移移动窗口，直到页面松开鼠标（preload 回报）或原生状态释放。 */
const activeDrags = new Map<string, { timer: NodeJS.Timeout; win: BrowserWindow; onEnd: () => void }>();

export function stopWindowDrag(label: string): void {
  const drag = activeDrags.get(label);
  if (!drag) return;
  clearInterval(drag.timer);
  activeDrags.delete(label);
  if (!drag.win.isDestroyed()) {
    drag.win.removeListener('blur', drag.onEnd);
    drag.win.removeListener('maximize', drag.onEnd);
    drag.win.removeListener('enter-full-screen', drag.onEnd);
    drag.win.removeListener('closed', drag.onEnd);
  }
}

function startDragging(sw: ShellWindow, ctx: CommandContext): void {
  stopWindowDrag(sw.label);
  const win = sw.browserWindow;
  if (win.isMaximized() || win.isFullScreen()) return;
  const origin = screen.getCursorScreenPoint();
  const initialBounds = typeof win.getBounds === 'function' ? win.getBounds() : null;
  const [startX, startY] = initialBounds
    ? [initialBounds.x, initialBounds.y]
    : (win.getPosition() as [number, number]);
  const lockedSize: LockedSize | null = initialBounds
    ? { width: Math.round(initialBounds.width), height: Math.round(initialBounds.height) }
    : null;
  const platform = ctx.runtime.platform ?? process.platform;
  const useWin32PhysicalDrag =
    platform === 'win32'
    && getWin32SetWindowPos() !== null
    && readNativeHwnd(win) !== null
    && (getWin32GetCursorPos() !== null || typeof screen.dipToScreenPoint === 'function');
  const readNativePhysicalCursor = (): { x: number; y: number } | null => {
    if (!useWin32PhysicalDrag) return null;
    const getter = getWin32GetCursorPos();
    return getter ? getter() : null;
  };
  const initialNativeCursor = readNativePhysicalCursor();
  const originPhys = useWin32PhysicalDrag
    ? (initialNativeCursor ?? screen.dipToScreenPoint(origin))
    : null;
  const startPhys = useWin32PhysicalDrag
    ? resolveWin32WindowStartPhysical(win, initialBounds, startX, startY)
    : null;
  let observedPhysicalButtonDown =
    useWin32PhysicalDrag && (getWin32IsPrimaryMouseDown()?.() === true);
  let lastCursorX = origin.x;
  let lastCursorY = origin.y;
  let lastCursorPhysX = originPhys ? originPhys.x : 0;
  let lastCursorPhysY = originPhys ? originPhys.y : 0;
  let lastX = Math.round(startX);
  let lastY = Math.round(startY);
  let lastPhysX = startPhys ? Math.round(startPhys.x) : 0;
  let lastPhysY = startPhys ? Math.round(startPhys.y) : 0;
  ctx.runtime.sendToWebview(sw.label, { type: 'window-drag-start' });
  const timer = setInterval(() => {
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) {
      stopWindowDrag(sw.label);
      return;
    }
    if (useWin32PhysicalDrag) {
      const mouseDown = getWin32IsPrimaryMouseDown()?.() ?? null;
      if (mouseDown === true) {
        observedPhysicalButtonDown = true;
      } else if (mouseDown === false && observedPhysicalButtonDown) {
        stopWindowDrag(sw.label);
        return;
      }
    }
    if (useWin32PhysicalDrag && originPhys && startPhys) {
      // 优先通过 Win32 GetCursorPos 直读连续物理像素平面，消除异构 DPI 跨屏缝隙处 DIP 往返量化误差
      const nativeCursorPhys = readNativePhysicalCursor();
      let cursorPhys: { x: number; y: number };
      if (nativeCursorPhys !== null) {
        if (nativeCursorPhys.x === lastCursorPhysX && nativeCursorPhys.y === lastCursorPhysY) return;
        lastCursorPhysX = nativeCursorPhys.x;
        lastCursorPhysY = nativeCursorPhys.y;
        cursorPhys = nativeCursorPhys;
      } else {
        const p = screen.getCursorScreenPoint();
        if (p.x === lastCursorX && p.y === lastCursorY) return;
        lastCursorX = p.x;
        lastCursorY = p.y;
        cursorPhys = screen.dipToScreenPoint(p);
      }
      const nextPhysX = Math.round(startPhys.x + cursorPhys.x - originPhys.x);
      const nextPhysY = Math.round(startPhys.y + cursorPhys.y - originPhys.y);
      if (nextPhysX === lastPhysX && nextPhysY === lastPhysY) return;
      lastPhysX = nextPhysX;
      lastPhysY = nextPhysY;
      if (tryMoveWin32PhysicalNoResize(win, nextPhysX, nextPhysY)) {
        return;
      }
      const fallbackDip = physicalToDipPosition({ x: nextPhysX, y: nextPhysY }, win, platform);
      moveWindowPreservingSize(win, Math.round(fallbackDip.x), Math.round(fallbackDip.y), lockedSize, platform);
      return;
    }
    const p = screen.getCursorScreenPoint();
    if (p.x === lastCursorX && p.y === lastCursorY) return;
    lastCursorX = p.x;
    lastCursorY = p.y;
    const nextX = Math.round(startX + p.x - origin.x);
    const nextY = Math.round(startY + p.y - origin.y);
    if (nextX === lastX && nextY === lastY) return;
    lastX = nextX;
    lastY = nextY;
    moveWindowPreservingSize(win, nextX, nextY, lockedSize, platform);
  }, 8);
  const onEnd = () => stopWindowDrag(sw.label);
  activeDrags.set(sw.label, { timer, win, onEnd });
  win.once('blur', onEnd);
  win.once('maximize', onEnd);
  win.once('enter-full-screen', onEnd);
  win.once('closed', onEnd);
}

function toggleMaximize(w: BrowserWindow): void {
  if (w.isMaximized()) w.unmaximize();
  else w.maximize();
}

/** Tauri `WindowMessage::SetDecorations` 在 fullscreen 时延迟到退出全屏后应用（tao window.rs:1356-1359）。 */
const pendingDecorations = new WeakMap<BrowserWindow, boolean>();

function applyDecorations(w: BrowserWindow, decorations: boolean): void {
  setDecorations(w, decorations, w.isResizable());
}

/** `TitleBarStyle` 的 serde 实现：大小写不敏感，未知值按 Visible。 */
function titleBarStyle(input: InvokeInput, value: unknown): NativeTitleBarStyle {
  if (typeof value !== 'string') throw invalidArgs(input.command, 'value', 'invalid type, expected a string');
  const normalized = value.toLowerCase();
  return normalized === 'transparent' ? 'Transparent' : normalized === 'overlay' ? 'Overlay' : 'Visible';
}

/** `Theme` 的 serde 实现：`dark`（大小写不敏感）→ Dark，其余字符串 → Light。 */
function themeValue(input: InvokeInput, value: unknown): 'dark' | 'light' | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalidArgs(input.command, 'value', 'invalid type, expected a string');
  return value.toLowerCase() === 'dark' ? 'dark' : 'light';
}

/** `create` / `create_webview_window` 的 `options: WindowConfig`。 */
function windowConfig(input: InvokeInput): TauriWindowConfig & { label: string } {
  const options = reqObject(input, 'options');
  if (typeof options.label !== 'string') throw invalidArgs(input.command, 'options', 'missing field `label`');
  try {
    return decodeWindowConfig(options) as TauriWindowConfig & { label: string };
  } catch (error) {
    throw invalidArgs(input.command, 'options', error instanceof Error ? error.message : String(error));
  }
}

/**
 * 页面发起的建窗。正式版的 Tauri 不带 `devtools` 特性，webview 的检查器只在 debug 构建里编译
 * （tauri-runtime-wry 2.11.4 `lib.rs:5209-5212`），页面给的 `devtools` 在打包版里不起作用。
 * label 与在用的 browser-content 重名时按 Tauri 的 `WindowLabelAlreadyExists` / `WebviewLabelAlreadyExists` 报错。
 */
function createFromPage(input: InvokeInput, ctx: CommandContext): null {
  const config = windowConfig(input);
  const taken = ctx.runtime.browserLabelInUse(config.label);
  if (taken !== null) throw new ShellCommandError(`a ${taken} with label \`${config.label}\` already exists`);
  if (!ctx.runtime.debug) config.devtools = false;
  ctx.runtime.windows.create(config);
  return null;
}

export function windowPlugin(): BuiltinPlugin {
  const no = (command: string, reason: string) => unsupported('window', command, reason);
  return {
    get_all_windows: (_input, ctx) => ctx.runtime.windows.labels(),
    create: createFromPage,
    scale_factor: getter((w) => scaleOf(w)),
    inner_position: getter((w) => {
      const b = w.getContentBounds();
      const s = scaleOf(w);
      return { x: Math.round(b.x * s), y: Math.round(b.y * s) };
    }),
    outer_position: getter((w) => {
      const b = w.getBounds();
      const s = scaleOf(w);
      return { x: Math.round(b.x * s), y: Math.round(b.y * s) };
    }),
    inner_size: getter((w) => {
      const b = w.getContentBounds();
      const s = scaleOf(w);
      return { width: Math.round(b.width * s), height: Math.round(b.height * s) };
    }),
    outer_size: getter((w) => {
      const b = w.getBounds();
      const s = scaleOf(w);
      return { width: Math.round(b.width * s), height: Math.round(b.height * s) };
    }),
    is_fullscreen: getter((w) => w.isFullScreen() || w.isSimpleFullScreen()),
    is_minimized: getter((w) => w.isMinimized()),
    is_maximized: getter((w) => w.isMaximized()),
    is_focused: getter((w) => w.isFocused()),
    is_decorated: getter((_w, sw) => sw.decorated),
    is_resizable: getter((w) => w.isResizable()),
    is_maximizable: getter((w) => w.isMaximizable()),
    is_minimizable: getter((w) => w.isMinimizable()),
    is_closable: getter((w) => w.isClosable()),
    is_visible: getter((w) => w.isVisible()),
    is_enabled: getter((w) => w.isEnabled()),
    is_always_on_top: getter((w) => w.isAlwaysOnTop()),
    title: getter((w) => w.getTitle()),
    theme: getter(() => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')),
    current_monitor: getter((w) => monitor(screen.getDisplayMatching(w.getBounds()))),
    primary_monitor: getter(() => monitor(screen.getPrimaryDisplay())),
    available_monitors: getter(() => screen.getAllDisplays().map(monitor)),
    monitor_from_point: (input, ctx) => {
      target(input, ctx);
      const x = reqNumber(input, 'x');
      const y = reqNumber(input, 'y');
      const platform = ctx.runtime.platform ?? process.platform;
      const display = screen.getAllDisplays().find((d) => {
        const origin = displayPhysicalOrigin(d, platform);
        const physW = d.bounds.width * d.scaleFactor;
        const physH = d.bounds.height * d.scaleFactor;
        return x >= origin.x && x < origin.x + physW && y >= origin.y && y < origin.y + physH;
      });
      return display ? monitor(display) : null;
    },
    cursor_position: getter((w) => {
      const p = screen.getCursorScreenPoint();
      const s = scaleOf(w);
      return { x: p.x * s, y: p.y * s };
    }),
    center: setter((w) => w.center()),
    request_user_attention: setter((w, input) => {
      const v = raw(input, 'value');
      if (v === null || v === undefined) w.flashFrame(false);
      else w.flashFrame(true);
    }),
    set_resizable: setter((w, input) => w.setResizable(reqBool(input, 'value'))),
    set_maximizable: setter((w, input) => w.setMaximizable(reqBool(input, 'value'))),
    set_minimizable: setter((w, input) => w.setMinimizable(reqBool(input, 'value'))),
    set_closable: setter((w, input) => w.setClosable(reqBool(input, 'value'))),
    set_title: setter((w, input) => {
      const v = value(input);
      if (typeof v !== 'string') throw invalidArgs(input.command, 'value', 'invalid type, expected a string');
      w.setTitle(v);
    }),
    maximize: setter((w) => w.maximize()),
    unmaximize: setter((w) => w.unmaximize()),
    toggle_maximize: setter((w) => toggleMaximize(w)),
    internal_toggle_maximize: setter((w) => {
      if (w.isResizable() && w.isMaximizable()) toggleMaximize(w);
    }),
    minimize: setter((w) => w.minimize()),
    unminimize: setter((w) => w.restore()),
    show: setter((w) => w.show()),
    hide: setter((w) => w.hide()),
    close: setter((w) => w.close()),
    destroy: (input, ctx) => {
      const sw = target(input, ctx);
      ctx.runtime.windows.destroy(sw.label);
      return null;
    },
    set_shadow: setter((w, input) => w.setHasShadow(reqBool(input, 'value'))),
    set_always_on_top: setter((w, input) => w.setAlwaysOnTop(reqBool(input, 'value'))),
    set_content_protected: setter((w, input) => w.setContentProtection(reqBool(input, 'value'))),
    set_size: setter((w, input) => {
      const s = logicalSize(input, value(input), w);
      w.setContentSize(Math.round(s.width), Math.round(s.height));
    }),
    set_min_size: setter((w, input) => {
      const v = raw(input, 'value');
      if (v === null || v === undefined) w.setMinimumSize(0, 0);
      else {
        const s = logicalSize(input, v, w);
        w.setMinimumSize(Math.round(s.width), Math.round(s.height));
      }
    }),
    set_max_size: setter((w, input) => {
      const v = raw(input, 'value');
      if (v === null || v === undefined) w.setMaximumSize(0, 0);
      else {
        const s = logicalSize(input, v, w);
        w.setMaximumSize(Math.round(s.width), Math.round(s.height));
      }
    }),
    set_size_constraints: setter((w, input) => {
      const v = value(input) as Record<string, unknown> | null;
      const dim = (key: string): number => {
        const d = v?.[key];
        if (d === null || d === undefined) return 0;
        const px = d as { Logical?: number; Physical?: number };
        if (typeof px.Logical === 'number') return Math.round(px.Logical);
        if (typeof px.Physical === 'number') return Math.round(px.Physical / scaleOf(w));
        return 0;
      };
      w.setMinimumSize(dim('minWidth'), dim('minHeight'));
      w.setMaximumSize(dim('maxWidth'), dim('maxHeight'));
    }),
    set_position: setter((w, input, _sw, ctx) => {
      const platform = ctx.runtime.platform ?? process.platform;
      const parsed = parsePositionInput(input, value(input), w, platform);
      const bounds = typeof w.getBounds === 'function' ? w.getBounds() : null;
      const lockedSize = bounds ? { width: Math.round(bounds.width), height: Math.round(bounds.height) } : null;
      moveWindowPreservingSize(
        w,
        Math.round(parsed.dip.x),
        Math.round(parsed.dip.y),
        lockedSize,
        platform,
        parsed.physical,
      );
    }),
    set_fullscreen: setter((w, input) => w.setFullScreen(reqBool(input, 'value'))),
    set_simple_fullscreen: setter((w, input, _sw, ctx) => {
      const v = reqBool(input, 'value');
      if (ctx.runtime.platform === 'darwin') w.setSimpleFullScreen(v);
      else w.setFullScreen(v);
    }),
    set_focus: setter((w) => {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    }),
    set_focusable: setter((w, input) => w.setFocusable(reqBool(input, 'value'))),
    set_skip_taskbar: setter((w, input) => w.setSkipTaskbar(reqBool(input, 'value'))),
    set_ignore_cursor_events: setter((w, input) => w.setIgnoreMouseEvents(reqBool(input, 'value'))),
    set_enabled: setter((w, input) => w.setEnabled(reqBool(input, 'value'))),
    set_visible_on_all_workspaces: setter((w, input) => w.setVisibleOnAllWorkspaces(reqBool(input, 'value'))),
    set_progress_bar: setter((w, input) => {
      const v = (value(input) ?? {}) as { status?: string; progress?: number };
      const mode = v.status === 'paused' ? 'paused' : v.status === 'error' ? 'error' : v.status === 'indeterminate' ? 'indeterminate' : 'normal';
      if (v.status === 'none') w.setProgressBar(-1);
      else w.setProgressBar(v.status === 'indeterminate' ? 2 : (v.progress ?? 0) / 100, { mode });
    }),
    set_badge_count: setter((_w, input) => {
      const v = raw(input, 'value');
      app.setBadgeCount(typeof v === 'number' ? v : 0);
    }),
    set_badge_label: setter((_w, input) => {
      const v = raw(input, 'value');
      if (process.platform !== 'darwin' || !app.dock) throw new ShellCommandError('[electron-shell] window.set_badge_label is macOS only');
      app.dock.setBadge(typeof v === 'string' ? v : '');
    }),
    set_background_color: (input, ctx) => {
      const v = raw(input, 'color') ?? raw(input, 'value');
      const sw = target(input, ctx);
      if (Array.isArray(v)) {
        const [r = 0, g = 0, b = 0, a = 255] = v as number[];
        const hex = (n: number) => n.toString(16).padStart(2, '0');
        sw.browserWindow.setBackgroundColor(`#${hex(a)}${hex(r)}${hex(g)}${hex(b)}`);
      } else if (typeof v === 'string') {
        sw.browserWindow.setBackgroundColor(v);
      }
      return null;
    },
    start_dragging: (input, ctx) => {
      startDragging(target(input, ctx), ctx);
      return null;
    },
    set_decorations: (input, ctx) => {
      const sw = target(input, ctx);
      const value = reqBool(input, 'value');
      if (value === sw.decorated) return null;
      sw.decorated = value;
      if (ctx.runtime.platform !== 'darwin') {
        throw new ShellCommandError('[electron-shell] window.set_decorations is not supported: Electron cannot toggle the native frame on this platform');
      }
      if (sw.browserWindow.isFullScreen()) {
        pendingDecorations.set(sw.browserWindow, value);
        sw.browserWindow.once('leave-full-screen', () => {
          const pending = pendingDecorations.get(sw.browserWindow);
          pendingDecorations.delete(sw.browserWindow);
          if (pending !== undefined && !sw.browserWindow.isDestroyed()) applyDecorations(sw.browserWindow, pending);
        });
      } else {
        pendingDecorations.delete(sw.browserWindow);
        applyDecorations(sw.browserWindow, value);
      }
      return null;
    },
    set_always_on_bottom: (input, ctx) => {
      const sw = target(input, ctx);
      const value = reqBool(input, 'value');
      if (ctx.runtime.platform !== 'darwin') {
        throw new ShellCommandError('[electron-shell] window.set_always_on_bottom is not supported: Electron has no always-on-bottom window level on this platform');
      }
      setAlwaysOnBottom(sw.browserWindow, value);
      return null;
    },
    set_cursor_grab: no('set_cursor_grab', 'Electron has no cursor grab API'),
    set_cursor_visible: no('set_cursor_visible', 'Electron has no cursor visibility API'),
    set_cursor_icon: no('set_cursor_icon', 'Electron has no window-level cursor icon API'),
    set_cursor_position: no('set_cursor_position', 'Electron has no cursor warp API'),
    // tao macOS `drag_resize_window` 直接返回 `ExternalError::NotSupported`（window.rs:963-965）。
    start_resize_dragging: () => {
      throw new ShellCommandError('the requested operation is not supported by Tao');
    },
    set_overlay_icon: setter((w, input, _sw, ctx) => {
      const icon = raw(input, 'icon');
      const description = optString(input, 'description') ?? '';
      w.setOverlayIcon(icon == null ? null : resolveImage(icon, ctx).native(), description);
    }),
    set_icon: setter((w, input, _sw, ctx) => w.setIcon(resolveImage(raw(input, 'value'), ctx).native())),
    set_title_bar_style: (input, ctx) => {
      const sw = target(input, ctx);
      const style = titleBarStyle(input, raw(input, 'value'));
      if (ctx.runtime.platform === 'darwin') setTitleBarStyle(sw.browserWindow, style);
      return null;
    },
    set_theme: (input, ctx) => {
      const theme = themeValue(input, raw(input, 'value'));
      if (ctx.runtime.platform === 'darwin') setApplicationTheme(theme);
      else nativeTheme.themeSource = theme ?? 'system';
      return null;
    },
    set_effects: (input, ctx) => {
      const value = raw(input, 'value');
      if (value === null || value === undefined) {
        if (ctx.runtime.platform === 'darwin') setWindowEffects(target(input, ctx).browserWindow, null);
        return null;
      }
      if (ctx.runtime.platform !== 'darwin') {
        throw new ShellCommandError('[electron-shell] window.set_effects is not supported: Electron has no equivalent for this effect on this platform');
      }
      if (typeof value !== 'object' || Array.isArray(value)) throw invalidArgs(input.command, 'value', 'invalid type, expected struct WindowEffectsConfig');
      const config = value as WindowEffectsConfig;
      if (!Array.isArray(config.effects)) throw invalidArgs(input.command, 'value', 'missing field `effects`');
      setWindowEffects(target(input, ctx).browserWindow, config);
      return null;
    },
  };
}

export function webviewPlugin(): BuiltinPlugin {
  const no = (command: string, reason: string) => unsupported('webview', command, reason);
  const wv = (input: InvokeInput, ctx: CommandContext) => target(input, ctx, 'webview not found');
  return {
    create_webview_window: createFromPage,
    get_all_webviews: (_input, ctx) => ctx.runtime.windows.labels().map((label) => ({ windowLabel: label, label })),
    webview_close: (input, ctx) => {
      wv(input, ctx).browserWindow.close();
      return null;
    },
    webview_show: (input, ctx) => {
      wv(input, ctx).browserWindow.show();
      return null;
    },
    webview_hide: (input, ctx) => {
      wv(input, ctx).browserWindow.hide();
      return null;
    },
    set_webview_focus: (input, ctx) => {
      wv(input, ctx).webContents.focus();
      return null;
    },
    set_webview_zoom: (input, ctx) => {
      wv(input, ctx).webContents.setZoomFactor(reqNumber(input, 'value'));
      return null;
    },
    webview_position: (input, ctx) => {
      wv(input, ctx);
      return { x: 0, y: 0 };
    },
    webview_size: (input, ctx) => {
      const w = wv(input, ctx).browserWindow;
      const b = w.getContentBounds();
      const s = scaleOf(w);
      return { width: Math.round(b.width * s), height: Math.round(b.height * s) };
    },
    print: (input, ctx) => {
      wv(input, ctx).webContents.print();
      return null;
    },
    internal_toggle_devtools: (input, ctx) => {
      // 正式版 Tauri 不注册这条命令（tauri-2.11.5 `webview/plugin.rs`：`cfg(any(debug_assertions, feature = "devtools"))`）。
      if (!ctx.runtime.debug) throw new ShellCommandError('Command internal_toggle_devtools not found');
      wv(input, ctx).webContents.toggleDevTools();
      return null;
    },
    clear_all_browsing_data: async (input, ctx) => {
      await wv(input, ctx).webContents.session.clearData();
      return null;
    },
    set_webview_background_color: (input, ctx) => {
      const v = raw(input, 'color') ?? raw(input, 'value');
      if (Array.isArray(v)) {
        const [r = 0, g = 0, b = 0, a = 255] = v as number[];
        const hex = (n: number) => n.toString(16).padStart(2, '0');
        wv(input, ctx).browserWindow.setBackgroundColor(`#${hex(a)}${hex(r)}${hex(g)}${hex(b)}`);
      }
      return null;
    },
    create_webview: no('create_webview', 'each window hosts exactly one webview in the Electron shell'),
    reparent: no('reparent', 'each window hosts exactly one webview in the Electron shell'),
    set_webview_size: no('set_webview_size', 'webview always fills its window in this shell'),
    set_webview_position: no('set_webview_position', 'webview always fills its window in this shell'),
    set_webview_auto_resize: no('set_webview_auto_resize', 'webview always fills its window in this shell'),
  };
}
