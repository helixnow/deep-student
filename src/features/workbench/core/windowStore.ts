/**
 * Workbench 窗口状态机（主责 P1 → O11 打磨：焦点切换平滑 / 瞬态进出场标记 /
 * cascade 感知分布 / hydrate 跨分辨率自适应与逐帧唤醒钩子。
 * WorkbenchStoreState 冻结接口保持不变，仅追加可选扩展）
 *
 * 其他子代理：只允许通过 useWindowStore(selector) 消费，禁止修改本文件。
 *
 * 不变量（由本文件结构性保证）：
 * 1. focusStack = 全部非 minimized 窗口按 zIndex 升序排列（后 = 最近聚焦），
 *    因此栈顶窗口必然持有非 minimized 窗口中的最高 zIndex；
 * 2. focusWindow 总是把目标窗口 zIndex 提到全局最高（已是栈顶时 no-op，
 *    避免无意义的 zIndex 跳变与重渲染），故非 minimized 窗口的
 *    z 序与聚焦新近度一致；
 * 3. tiled/maximized 窗口的渲染矩形由 computeTiledFrame 派生，desktopSize
 *    变化时不改写其 frame（frame 仅是落位前的冗余快照）；
 * 4. transientPhases 为派生 UI 状态，绝不持久化（快照白名单外）。
 */
import { create } from 'zustand';
import { nanoid } from 'nanoid';
import type {
  DisplayMode,
  Frame,
  OpenWindowInput,
  Size,
  WindowLifecycle,
  WindowTransientPhase,
  WorkbenchStoreState,
  WorkbenchWindow,
} from './types';
import { getTiledPeerWindow } from './tiling';
import { appRegistry } from './appRegistry';
import { FLOATING_DOCK_CLEARANCE, TITLEBAR_HEIGHT } from './metrics';

const Z_BASE = 10;
const CASCADE_STEP = 24;
const CASCADE_ORIGIN = 48;
const SMALL_DESKTOP_WIDTH = 1280;
/** desktopSize 收缩时保证 floating 窗口至少露出的边缘宽度 */
const MIN_VISIBLE_EDGE = 48;

/**
 * O11：zTop 达到该值时，在同一次 set 内把全部窗口 zIndex 紧凑重排回 Z_BASE 起点
 * （相对序不变 → 单次 React 提交 → 浏览器 stacking 不产生任何视觉跳变）。
 * 防止长会话中 zIndex 无限增长。
 */
export const WINDOW_Z_COMPACT_THRESHOLD = 2000;

let zTop = Z_BASE;
let cascadeIndex = 0;

const DEFAULT_DESKTOP: Size = { w: 1280, h: 800 };
/** hydrate 自适应时窗口收缩下限的兜底（应用未注册 minSize 时用） */
const ADAPT_FALLBACK_MIN_SIZE: Size = { w: 200, h: 150 };

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** displayMode 切换的 restoreFrame / frame 语义（单次与批量共用） */
function applyDisplayModeTransition(win: WorkbenchWindow, mode: DisplayMode): WorkbenchWindow {
  if (win.displayMode === mode) return win;
  const enteringManaged = mode !== 'floating' && win.displayMode === 'floating';
  const returningFloating = mode === 'floating';
  return {
    ...win,
    displayMode: mode,
    // 首次离开 floating 才记录 restoreFrame；tiled↔maximized 互切保留原值
    restoreFrame: enteringManaged
      ? win.frame
      : returningFloating
        ? null
        : win.restoreFrame,
    frame: returningFloating && win.restoreFrame ? win.restoreFrame : win.frame,
  };
}

/**
 * 级联落位（O11 感知已有窗分布）：
 * 1. 依次扫描 48+24k 槽位，取第一个未被现有 floating 窗口占用的槽
 *    （关窗 / 移窗后空出的槽位会被复用，避免新窗与已有窗完全重叠）；
 * 2. 槽位全满时按轮转序回卷（保持确定性，也不总叠死在同一槽上）。
 */
function nextCascadeOrigin(
  w: number,
  h: number,
  desktopSize: Size,
  windows: Record<string, WorkbenchWindow>,
  reserveDockClearance = false,
): { x: number; y: number } {
  const maxX = Math.max(0, desktopSize.w - w);
  const maxY = reserveDockClearance
    ? Math.max(0, desktopSize.h - h - FLOATING_DOCK_CLEARANCE)
    : Math.max(0, desktopSize.h - h);
  const maxOffset = reserveDockClearance ? Math.max(maxX, maxY) : Math.min(maxX, maxY);
  const slotCount = Math.max(1, Math.floor((maxOffset - CASCADE_ORIGIN) / CASCADE_STEP) + 1);
  const slotPos = (k: number): { x: number; y: number } => {
    const offset = CASCADE_ORIGIN + k * CASCADE_STEP;
    return {
      x: Math.max(0, Math.min(offset, maxX)),
      y: Math.max(0, Math.min(offset, maxY)),
    };
  };
  // 占用判定：不仅看现有 floating 窗，也覆盖 tiled / maximized 窗的 restoreFrame / frame，
  // 防止在平铺预设下连续开窗后切回 freeform-desktop 时多窗叠压在同一起点 (48, 48)。
  const occupiedOrigins = Object.values(windows).map((win) =>
    win.displayMode === 'floating' ? win.frame : (win.restoreFrame ?? win.frame),
  );
  const isFree = (x: number, y: number): boolean =>
    !occupiedOrigins.some(
      (origin) =>
        Math.abs(origin.x - x) < CASCADE_STEP / 2 && Math.abs(origin.y - y) < CASCADE_STEP / 2,
    );
  for (let k = 0; k < slotCount; k++) {
    const pos = slotPos(k);
    if (isFree(pos.x, pos.y)) {
      cascadeIndex = k + 1;
      return pos;
    }
  }
  const k = cascadeIndex % slotCount;
  cascadeIndex = k + 1;
  return slotPos(k);
}

/**
 * 默认尺寸收进「桌面 − Dock 预留」，但不小于应用 minSize（实在放不下时宁可被 Dock 盖住一点）。
 * 应用默认尺寸（如对话 1080×720）在 13 寸屏（桌面区 ~1200×710）上会铺到底边，输入栏底部被 Dock 盖住。
 */
function fitDefaultSize(size: number, available: number, min: number | undefined): number {
  return Math.max(Math.min(size, available), Math.min(min ?? 0, size));
}

function nextFrame(
  input: OpenWindowInput,
  desktopSize: Size,
  windows: Record<string, WorkbenchWindow>,
): Frame {
  const def = appRegistry.get(input.typeId);
  const w = input.initialFrame?.w ?? fitDefaultSize(
    def?.defaultFrame.w ?? 720,
    desktopSize.w - CASCADE_ORIGIN * 2,
    def?.minSize?.w,
  );
  const h = input.initialFrame?.h ?? fitDefaultSize(
    def?.defaultFrame.h ?? 520,
    desktopSize.h - CASCADE_ORIGIN - FLOATING_DOCK_CLEARANCE,
    def?.minSize?.h,
  );
  if (input.initialFrame?.x != null && input.initialFrame?.y != null) {
    return { x: input.initialFrame.x, y: input.initialFrame.y, w, h };
  }
  if (
    input.dropPoint &&
    Number.isFinite(input.dropPoint.x) &&
    Number.isFinite(input.dropPoint.y)
  ) {
    return {
      x: clampNumber(input.dropPoint.x - w / 2, 0, Math.max(0, desktopSize.w - w)),
      y: clampNumber(input.dropPoint.y - h / 2, 0, Math.max(0, desktopSize.h - h)),
      w,
      h,
    };
  }
  const cascade = nextCascadeOrigin(w, h, desktopSize, windows, input.initialFrame?.h == null);
  return {
    x: input.initialFrame?.x ?? cascade.x,
    y: input.initialFrame?.y ?? cascade.y,
    w,
    h,
  };
}

/**
 * zIndex 过渡分配（O11）：zTop 越过阈值时紧凑重排。
 * 必须在产生新 zIndex 的同一次 set 内调用——单次提交内相对序不变，
 * 重排对用户完全不可见（无跳变闪烁）。
 */
function maybeCompactZ(windows: Record<string, WorkbenchWindow>): Record<string, WorkbenchWindow> {
  if (zTop < WINDOW_Z_COMPACT_THRESHOLD) return windows;
  const sorted = Object.values(windows).sort((a, b) => a.zIndex - b.zIndex);
  const compacted: Record<string, WorkbenchWindow> = {};
  sorted.forEach((win, index) => {
    compacted[win.id] = { ...win, zIndex: Z_BASE + index };
  });
  zTop = Z_BASE + Math.max(sorted.length - 1, 0);
  return compacted;
}

// ---------------------------------------------------------------------------
// O11：快照恢复的跨分辨率自适应（snapshot.loadSnapshot 停放 → hydrate 消费）
// ---------------------------------------------------------------------------

let pendingRestoreDesktopSize: Size | null = null;

/**
 * 停放「快照保存时的桌面尺寸」，供下一次 hydrate 做比例缩放自适应；
 * hydrate 消费后自动清空。由 snapshot.loadSnapshot 调用（新导出，非冻结契约）。
 */
export function setPendingRestoreDesktopSize(size: Size | null): void {
  pendingRestoreDesktopSize =
    size && Number.isFinite(size.w) && Number.isFinite(size.h) && size.w > 0 && size.h > 0
      ? { w: size.w, h: size.h }
      : null;
}

/**
 * 多显示器 / 分辨率变化的窗口几何自适应：
 * 1. 已知快照桌面尺寸时按比例缩放位置（保持相对布局）；
 * 2. 超过当前桌面的窗口等比收缩到放得下（保持宽高比，尊重应用 minSize）；
 * 3. 钳回可视区（与 setDesktopSize 相同的可见性保证）。
 */
function adaptFrameToDesktop(
  frame: Frame,
  previousDesktop: Size | null,
  desktop: Size,
  minSize: Size,
  source: 'restore' | 'resize' = 'restore',
): Frame {
  let { x, y, w, h } = frame;
  if (
    source === 'restore' && previousDesktop &&
    previousDesktop.w > 0 && previousDesktop.h > 0 &&
    (previousDesktop.w !== desktop.w || previousDesktop.h !== desktop.h)
  ) {
    x = (x / previousDesktop.w) * desktop.w;
    y = (y / previousDesktop.h) * desktop.h;
  }
  if (w > desktop.w || h > desktop.h) {
    const fit = Math.min(desktop.w / w, desktop.h / h);
    w = Math.max(minSize.w, w * fit);
    h = Math.max(minSize.h, h * fit);
  }
  const maxX = Math.max(0, desktop.w - MIN_VISIBLE_EDGE);
  const minX = Math.min(0, MIN_VISIBLE_EDGE - w);
  x = clampNumber(x, minX, maxX);
  y = clampNumber(y, 0, Math.max(0, desktop.h - TITLEBAR_HEIGHT));
  // 原本可见的边不能因桌面缩小而消失。按轴判断，保留用户主动停放在屏外的位置。
  // 实时 resize 中被迫缩小的窗口仍完整收回，避免内容截断。
  const resized = source === 'resize' && (w !== frame.w || h !== frame.h);
  const wasInsideX = previousDesktop && frame.x >= 0 && frame.x + frame.w <= previousDesktop.w;
  const wasInsideY = previousDesktop && frame.y >= 0 && frame.y + frame.h <= previousDesktop.h;
  if (w <= desktop.w && (resized || wasInsideX)) {
    x = clampNumber(x, 0, desktop.w - w);
  }
  if (h <= desktop.h && (resized || wasInsideY)) {
    y = clampNumber(y, 0, desktop.h - h);
  }
  return { x, y, w, h };
}

function equalFrame(a: Frame, b: Frame): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** Always fit from the last unconstrained placement, not a previously shrunk
 * result. Keep the original desktop so deliberately parked edges stay parked. */
function fitPlacement(win: WorkbenchWindow, previous: Size, desktop: Size): WorkbenchWindow {
  const key = win.displayMode === 'floating' ? 'frame' : 'restoreFrame';
  const current = win[key];
  if (!current) return win;
  const preferred = win.preferredPlacement ?? { frame: current, desktop: previous };
  const minimum = appRegistry.get(win.typeId)?.minSize ?? ADAPT_FALLBACK_MIN_SIZE;
  const fitted = adaptFrameToDesktop(preferred.frame, preferred.desktop, desktop, minimum, 'resize');
  if (equalFrame(fitted, current)) return win;
  return {
    ...win,
    [key]: fitted,
    preferredPlacement: equalFrame(fitted, preferred.frame) ? undefined : preferred,
  };
}

// ---------------------------------------------------------------------------
// O11：hydrate 后回调（snapshot.ts 注册逐帧唤醒调度；无注册时退化为
// scheduler 下一帧全量重算的原有行为）
// ---------------------------------------------------------------------------

let postHydrateHook: (() => void) | null = null;

/** 注册 hydrate 完成后的回调（传 null 注销）；当前由 snapshot.ts 的逐帧唤醒使用 */
export function registerPostHydrateHook(hook: (() => void) | null): void {
  postHydrateHook = hook;
}

/** focusStack 唯一真相源：非 minimized 窗口按 zIndex 升序（后 = 最近聚焦） */
function deriveFocusStack(windows: Record<string, WorkbenchWindow>): string[] {
  return Object.values(windows)
    .filter((win) => !win.minimized)
    .sort((a, b) => a.zIndex - b.zIndex)
    .map((win) => win.id);
}

/** 删除已失效的左右配对比例，避免窗口换搭档后沿用旧 pair 的几何。 */
function pruneTilingRatios(
  ratios: Record<string, number>,
  windows: Record<string, WorkbenchWindow>,
): Record<string, number> {
  let next: Record<string, number> | null = null;
  for (const key of Object.keys(ratios)) {
    const separator = key.indexOf(':');
    const leftId = separator >= 0 ? key.slice(0, separator) : '';
    const rightId = separator >= 0 ? key.slice(separator + 1) : '';
    const valid =
      windows[leftId]?.displayMode === 'tiled-left' &&
      windows[rightId]?.displayMode === 'tiled-right';
    if (valid) continue;
    if (!next) next = { ...ratios };
    delete next[key];
  }
  return next ?? ratios;
}

function mergeHydratedWindows(
  snapshotWindows: WorkbenchWindow[],
  liveWindows: Record<string, WorkbenchWindow>,
): WorkbenchWindow[] {
  const live = Object.values(liveWindows).sort((a, b) => a.zIndex - b.zIndex);
  if (live.length === 0) return snapshotWindows;
  const identity = (win: WorkbenchWindow) => `${win.typeId}\u0000${win.instanceKey ?? ''}`;
  const liveIdentities = new Set(live.map(identity));
  const survivors = snapshotWindows.filter(
    (win) => !liveWindows[win.id] && !liveIdentities.has(identity(win)),
  );
  // 启动期间新开的窗口必须保留为顶层焦点，不能被快照里的历史大 zIndex 压住。
  const maxSnapshotZ = survivors.reduce((max, win) => Math.max(max, win.zIndex), Z_BASE);
  return [
    ...survivors,
    ...live.map((win, index) => ({ ...win, zIndex: maxSnapshotZ + index + 1 })),
  ];
}

export const useWindowStore = create<WorkbenchStoreState>((set, get) => ({
  windows: {},
  focusStack: [],
  lifecycles: {},
  launchPayloads: {},
  tilingRatios: {},
  desktopSize: { ...DEFAULT_DESKTOP },
  transientPhases: {},

  openWindow: (input) => {
    const state = get();
    // multi 去重：同 typeId+instanceKey 已存在 → focus
    if (input.instanceKey != null) {
      const existing = Object.values(state.windows).find(
        (win) => win.typeId === input.typeId && win.instanceKey === input.instanceKey,
      );
      if (existing) {
        state.focusWindow(existing.id);
        return existing.id;
      }
    }
    // single 去重
    const def = appRegistry.get(input.typeId);
    if (def?.instanceMode === 'single') {
      const existing = Object.values(state.windows).find((win) => win.typeId === input.typeId);
      if (existing) {
        state.focusWindow(existing.id);
        return existing.id;
      }
    }

    const id = nanoid(10);
    const now = Date.now();
    const smallDesktop = state.desktopSize.w < SMALL_DESKTOP_WIDTH;
    // background 开窗（投射类自动开窗）：不夺取当前焦点窗的栈顶地位
    const prevTopId = input.background
      ? state.focusStack[state.focusStack.length - 1]
      : undefined;
    const win: WorkbenchWindow = {
      id,
      typeId: input.typeId,
      instanceKey: input.instanceKey ?? null,
      title: input.title ?? '',
      frame: nextFrame(input, state.desktopSize, state.windows),
      restoreFrame: null,
      displayMode: smallDesktop ? 'maximized' : 'floating',
      minimized: false,
      zIndex: ++zTop,
      createdAt: now,
      lastFocusedAt: now,
    };
    set((s) => {
      const draft: Record<string, WorkbenchWindow> = { ...s.windows, [id]: win };
      // 把原焦点窗重新顶回全局最高（zIndex 与 lastFocusedAt 均压过新窗），
      // focusStack / 切换器 MRU 的派生不变量维持成立
      const prevTop = prevTopId && prevTopId !== id ? draft[prevTopId] : undefined;
      if (prevTop && !prevTop.minimized) {
        draft[prevTopId!] = { ...prevTop, zIndex: ++zTop, lastFocusedAt: now + 1 };
      }
      const windows = maybeCompactZ(draft);
      return {
        windows,
        focusStack: deriveFocusStack(windows),
        launchPayloads:
          input.payload !== undefined
            ? { ...s.launchPayloads, [id]: input.payload }
            : s.launchPayloads,
        // O9 开窗动画标记；动画结束由 O9 清除（残留无害）
        transientPhases: { ...s.transientPhases, [id]: 'opening' as WindowTransientPhase },
      };
    });
    return id;
  },

  closeWindow: (id) => {
    set((s) => {
      if (!s.windows[id]) return s;
      const { [id]: _w, ...windows } = s.windows;
      const { [id]: _p, ...launchPayloads } = s.launchPayloads;
      const { [id]: _l, ...lifecycles } = s.lifecycles;
      const { [id]: _t, ...transientPhases } = s.transientPhases ?? {};
      return {
        windows,
        launchPayloads,
        lifecycles,
        transientPhases,
        focusStack: deriveFocusStack(windows),
        tilingRatios: pruneTilingRatios(s.tilingRatios, windows),
      };
    });
  },

  focusWindow: (id) => {
    set((s) => {
      const win = s.windows[id];
      if (!win) return s;
      const currentPhase = s.transientPhases?.[id];
      const stuckClosingOrMinimizing =
        currentPhase === 'closing' || currentPhase === 'minimizing';
      // 已是焦点窗（栈顶且未最小化且未处于 closing/minimizing 相位）→ no-op
      if (!win.minimized && !stuckClosingOrMinimizing && s.focusStack[s.focusStack.length - 1] === id) {
        return s;
      }
      const wasMinimized = win.minimized;
      const windows = maybeCompactZ({
        ...s.windows,
        [id]: { ...win, zIndex: ++zTop, minimized: false, lastFocusedAt: Date.now() },
      });
      let transientPhases = s.transientPhases;
      if (wasMinimized || currentPhase === 'minimizing') {
        transientPhases = { ...s.transientPhases, [id]: 'restoring' as WindowTransientPhase };
      } else if (currentPhase === 'closing') {
        const { [id]: _removed, ...rest } = s.transientPhases ?? {};
        transientPhases = rest;
      }
      return {
        windows,
        focusStack: deriveFocusStack(windows),
        // 反最小化/打断最小化时给 O9 恢复动画标记；打断关闭则清除 closing 相位
        transientPhases,
      };
    });
  },

  minimizeWindow: (id, minimized = true) => {
    set((s) => {
      const win = s.windows[id];
      if (!win || win.minimized === minimized) return s;
      const windows = { ...s.windows, [id]: { ...win, minimized } };
      // 最小化提交 = 'minimizing' 动画结束 → 清除标记；
      // 反最小化（不抢焦点路径）→ 给 O9 恢复动画标记
      const transientPhases = { ...s.transientPhases };
      if (minimized) delete transientPhases[id];
      else transientPhases[id] = 'restoring';
      // 反最小化不抢焦点：按自身 zIndex 回到栈中原有位置
      return { windows, transientPhases, focusStack: deriveFocusStack(windows) };
    });
  },

  setWindowTransient: (id, phase) => {
    set((s) => {
      if (!s.windows[id]) return s;
      const current = s.transientPhases ?? {};
      if (phase === null) {
        if (!(id in current)) return s;
        const { [id]: _t, ...transientPhases } = current;
        return { transientPhases };
      }
      if (current[id] === phase) return s;
      return { transientPhases: { ...current, [id]: phase } };
    });
  },

  moveWindow: (id, frame) => {
    set((s) => {
      const win = s.windows[id];
      if (!win) return s;
      return { windows: { ...s.windows, [id]: { ...win, frame, preferredPlacement: undefined } } };
    });
  },

  setDisplayMode: (id, mode: DisplayMode, options) => {
    set((s) => {
      const win = s.windows[id];
      if (!win || win.displayMode === mode) return s;
      const windows = {
        ...s.windows,
        [id]: applyDisplayModeTransition(win, mode),
      };
      const tilingRatios = pruneTilingRatios(s.tilingRatios, windows);
      if (options?.revealPair && s.focusStack.at(-1) === id) {
        const peer = getTiledPeerWindow(windows, id);
        const index = peer ? s.focusStack.indexOf(peer.id) : -1;
        // Move the partner directly below the dropped tile in one update.
        // Reuse the same z slots. No intermediate focus or MRU timestamp swap.
        if (peer && index >= 0 && index < s.focusStack.length - 2) {
          const focusStack = [...s.focusStack];
          focusStack.splice(index, 1);
          focusStack.splice(-1, 0, peer.id);
          for (let i = index; i < focusStack.length - 1; i++) {
            const key = focusStack[i];
            windows[key] = { ...windows[key], zIndex: s.windows[s.focusStack[i]].zIndex };
          }
          return { windows, tilingRatios, focusStack };
        }
      }
      return { windows, tilingRatios };
    });
  },

  commitFloatingFrame: (id, frame) => {
    set((s) => {
      const win = s.windows[id];
      if (!win) return s;
      // 已是 floating：等价 moveWindow
      if (win.displayMode === 'floating') {
        return { windows: { ...s.windows, [id]: { ...win, frame, preferredPlacement: undefined } } };
      }
      // managed → floating + 落位 frame 合并为单次 set（拖拽松手 commit 热路径）；
      // restoreFrame 清空规则沿用 applyDisplayModeTransition，frame 以落位值为准
      const windows = {
        ...s.windows,
        [id]: { ...applyDisplayModeTransition(win, 'floating'), frame, preferredPlacement: undefined },
      };
      return { windows, tilingRatios: pruneTilingRatios(s.tilingRatios, windows) };
    });
  },

  batchSetDisplayModes: (entries) => {
    if (!entries.length) return;
    set((s) => {
      let changed = false;
      const windows = { ...s.windows };
      for (const { id, mode } of entries) {
        const win = windows[id];
        if (!win || win.displayMode === mode) continue;
        windows[id] = applyDisplayModeTransition(win, mode);
        changed = true;
      }
      return changed
        ? { windows, tilingRatios: pruneTilingRatios(s.tilingRatios, windows) }
        : s;
    });
  },

  setTitle: (id, title) => {
    set((s) => {
      const win = s.windows[id];
      if (!win || win.title === title) return s;
      return { windows: { ...s.windows, [id]: { ...win, title } } };
    });
  },

  setLifecycles: (map: Record<string, WindowLifecycle>) => set({ lifecycles: map }),

  setTilingRatio: (key, ratio) => {
    set((s) => ({ tilingRatios: { ...s.tilingRatios, [key]: ratio } }));
  },

  setDesktopSize: (size) => {
    set((s) => {
      // tiled/maximized 的渲染矩形由 computeTiledFrame(desktopSize) 派生，frame 不动；
      // floating 窗口钳回可视区，避免缩小桌面后窗口整体丢失在屏幕外。
      // ★ 2026-07：桌面缩小时同步收缩比桌面还大的浮窗（此前只钳位置不缩尺寸，
      //   原生窗口变小后浮窗保持超大 frame，内部内容按超大高度居中/拉伸，
      //   可视区表现为内容整体下移、底部被截断）。与 hydrate 的 adaptFrameToDesktop 同一逻辑。
      let changed = false;
      const windows = { ...s.windows };
      for (const win of Object.values(s.windows)) {
        const fitted = fitPlacement(win, s.desktopSize, size);
        if (fitted !== win) {
          windows[win.id] = fitted;
          changed = true;
        }
      }
      return changed ? { desktopSize: size, windows } : { desktopSize: size };
    });
  },

  hydrate: (windows, tilingRatios, options) => {
    const beforeHydrate = get();
    const preserveExisting = options?.preserveExisting === true;
    const incoming = preserveExisting
      ? mergeHydratedWindows(windows, beforeHydrate.windows)
      : windows;
    // 多显示器 / 分辨率自适应：快照桌面尺寸（loadSnapshot 停放）→ 当前桌面
    const savedDesktop = pendingRestoreDesktopSize;
    pendingRestoreDesktopSize = null;
    const desktop = get().desktopSize;

    // zIndex 归一化：按快照 z 序（同 z 按 lastFocusedAt）重排为紧凑序列，
    // focusStack 由归一化后的 z 序派生 → 结构性满足「focus 必最高 zIndex」。
    const sorted = [...incoming].sort(
      (a, b) => a.zIndex - b.zIndex || a.lastFocusedAt - b.lastFocusedAt,
    );
    const map: Record<string, WorkbenchWindow> = {};
    sorted.forEach((win, index) => {
      // 启动期间创建的窗口已在当前桌面落位，不能再套用旧快照的缩放比例。
      if (preserveExisting && beforeHydrate.windows[win.id]) {
        map[win.id] = { ...win, zIndex: Z_BASE + index };
        return;
      }
      if (win.preferredPlacement) {
        map[win.id] = { ...fitPlacement(win, win.preferredPlacement.desktop, desktop), zIndex: Z_BASE + index };
        return;
      }
      const minSize = appRegistry.get(win.typeId)?.minSize ?? ADAPT_FALLBACK_MIN_SIZE;
      map[win.id] = {
        ...win,
        zIndex: Z_BASE + index,
        // frame 与 restoreFrame 同步自适应（tiled/maximized 的 frame 是落位前
        // 冗余快照，同样按新桌面矫正，回 floating 时才不会落在屏外）
        frame: adaptFrameToDesktop(win.frame, savedDesktop, desktop, minSize),
        restoreFrame: win.restoreFrame
          ? adaptFrameToDesktop(win.restoreFrame, savedDesktop, desktop, minSize)
          : null,
      };
    });
    zTop = Z_BASE + Math.max(sorted.length - 1, 0);

    const focusStack = deriveFocusStack(map);
    // 逐帧唤醒调度（设计 §7）：首帧只完整渲染焦点窗口，其余先标 background，
    // 由 post-hydrate 钩子（snapshot.ts 注册）逐帧提升；未注册钩子时
    // scheduler 下一帧全量重算即回到完整档位（优雅降级）。
    const topId = focusStack[focusStack.length - 1];
    const lifecycles: Record<string, WindowLifecycle> = {};
    for (const win of sorted) {
      lifecycles[win.id] = win.id === topId ? 'focused' : 'background';
    }

    set({
      windows: map,
      focusStack,
      tilingRatios: pruneTilingRatios(
        preserveExisting
          ? { ...tilingRatios, ...beforeHydrate.tilingRatios }
          : tilingRatios,
        map,
      ),
      lifecycles,
      // 快照绝不含 payload / 瞬态标记；整体替换时清空
      launchPayloads: preserveExisting
        ? Object.fromEntries(
            Object.entries(beforeHydrate.launchPayloads).filter(([id]) => Boolean(map[id])),
          )
        : {},
      transientPhases: preserveExisting
        ? Object.fromEntries(
            Object.entries(beforeHydrate.transientPhases ?? {}).filter(([id]) => Boolean(map[id])),
          )
        : {},
    });
    postHydrateHook?.();
  },
}));

/**
 * O9 便捷 hook：订阅单窗瞬态进出场阶段（无标记时返回 null）。
 */
export function useWindowTransientPhase(windowId: string): WindowTransientPhase | null {
  return useWindowStore((s) => s.transientPhases?.[windowId] ?? null);
}

/** 仅供单元测试：重置 store 与模块级状态（zTop / cascadeIndex / 停放的恢复尺寸） */
export function resetWindowStoreForTests(desktopSize: Size = { ...DEFAULT_DESKTOP }): void {
  zTop = Z_BASE;
  cascadeIndex = 0;
  pendingRestoreDesktopSize = null;
  useWindowStore.setState({
    windows: {},
    focusStack: [],
    lifecycles: {},
    launchPayloads: {},
    tilingRatios: {},
    desktopSize,
    transientPhases: {},
  });
}

// 窗口状态机是工作台全局单例：HMR 热替换重建 store 会导致已挂载壳与新模块订阅两份
// store 实例（顶栏/Dock 点击写入新 store 而桌面壳停留在旧 store），改动时触发整页干净重载。
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    window.location.reload();
  });
}
