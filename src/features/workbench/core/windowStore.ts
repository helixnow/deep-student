/** Workbench layout commands share one history. Transient UI and app lifetimes stay outside undo. */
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
import { getActiveTilingPair, pruneTilingRatios } from './tiling';
import {
  isWindowId, isWindowZIndex, Sequencer, spaceId, StaleLayoutError, windowId, WINDOW_Z_BASE as Z_BASE,
  type LayoutOwner, type LayoutStep, type SpaceId, type WorkbenchEdit, type WorkbenchLayout,
} from './workbenchOps';

import { appRegistry } from './appRegistry';
import { FLOATING_DOCK_CLEARANCE, MOVE_KEEP_VISIBLE_X, TITLEBAR_HEIGHT } from './metrics';

export { WINDOW_Z_COMPACT_THRESHOLD } from './workbenchOps';

const CASCADE_STEP = 24;
const CASCADE_ORIGIN = 48;
const SMALL_DESKTOP_WIDTH = 1280;

const DEFAULT_DESKTOP: Size = { w: 1280, h: 800 };
/** hydrate 自适应时窗口收缩下限的兜底（应用未注册 minSize 时用） */
const ADAPT_FALLBACK_MIN_SIZE: Size = { w: 200, h: 150 };

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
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
      return pos;
    }
  }
  return slotPos(occupiedOrigins.length % slotCount);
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
  const maxX = Math.max(0, desktop.w - MOVE_KEEP_VISIBLE_X);
  const minX = Math.min(0, MOVE_KEEP_VISIBLE_X - w);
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

/** focusStack 唯一真相源：非 minimized 窗口按 zIndex 升序（后 = 最近聚焦） */
function deriveFocusStack(windows: Record<string, WorkbenchWindow>): string[] {
  return Object.values(windows)
    .filter((win) => !win.minimized)
    .sort((a, b) => a.zIndex - b.zIndex)
    .map((win) => win.id);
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

interface WindowStore extends WorkbenchStoreState {
  spaceId: SpaceId;
  /** The selected space may still display the outgoing generation until hydration. */
  layoutGeneration: number;
  layoutRestoring: boolean;
  hasHydratedOrder: (windows: WorkbenchLayout['windows']) => boolean;
  setLayoutSpace: (key: string, restoring?: boolean) => void;
  commitGesture: (id: string, frame: Frame, mode: DisplayMode | null, focus: boolean) => void;
  captureLayoutPublication: Sequencer['capturePublication'];
  bindAgentLayout: (steps: readonly LayoutStep[], source: LayoutOwner) => boolean;
  undoLayout: (source?: LayoutOwner) => boolean;
  redoLayout: () => boolean;
  setPendingRestoreDesktopSize: (size: Size | null) => void;
  registerPostHydrateHook: (hook: (() => void) | null) => void;
  resetLayout: (size: Size) => void;
}

/** History never closes an app, resurrects a shell or restores stale launch payloads.
 * Membership, viewport and space changes establish a fresh layout baseline. */
export const useWindowStore = create<WindowStore>((set, get) => {
  const initialSpace = spaceId('__inbox__');
  let history = new Sequencer(initialSpace);
  // Hydration assigns consecutive indices even to ambiguous snapshots. Only a
  // complete, unmerged snapshot can establish a strict order for undo replay.
  const hydratedOrders = new WeakSet<WorkbenchLayout['windows']>();
  let pendingRestoreDesktopSize: Size | null = null;
  let postHydrateHook: (() => void) | null = null;

  function commit(state: WindowStore, edit: WorkbenchEdit | { kind: 'batch'; edits: WorkbenchEdit[] }) {
    const op = { ...edit, spaceId: state.spaceId };
    let next: WorkbenchLayout;
    try {
      next = history.commit(state, op);
    } catch (error) {
      if (!(error instanceof StaleLayoutError)) throw error;
      // A wholesale external replacement invalidates the old inverse chain.
      history = new Sequencer(state.spaceId);
      next = history.commit(state, op);
    }
    // The launch is observable to its caller, but never undoable as a close.
    if (edit.kind === 'open' || edit.kind === 'close') history = new Sequencer(state.spaceId);
    return next;
  }

  function replay(direction: 'undo' | 'redo', source?: LayoutOwner) {
    const state = get();
    let next: WorkbenchLayout;
    try {
      next = history[direction](state, source);
    } catch (error) {
      if (error instanceof StaleLayoutError) return false;
      throw error;
    }
    if (next === state) return false;
    const transientPhases = { ...state.transientPhases };
    for (const win of Object.values(next.windows)) {
      if (win.minimized === state.windows[win.id].minimized) continue;
      if (win.minimized) delete transientPhases[win.id];
      else transientPhases[win.id] = 'restoring';
    }
    set({ ...next, transientPhases });
    return true;
  }

  return {
    spaceId: initialSpace,
    layoutGeneration: 0,
    layoutRestoring: false,
    hasHydratedOrder: windows => hydratedOrders.has(windows),
    setLayoutSpace(key, restoring = false) {
      const id = spaceId(key);
      const current = get();
      if (current.spaceId === id && current.layoutRestoring === restoring) return;
      history = new Sequencer(id);
      set({
        spaceId: id, layoutRestoring: restoring,
        layoutGeneration: restoring ? current.layoutGeneration : current.layoutGeneration + 1,
      });
    },
    setPendingRestoreDesktopSize(size) {
      pendingRestoreDesktopSize =
        size && Number.isFinite(size.w) && Number.isFinite(size.h) && size.w > 0 && size.h > 0
          ? { w: size.w, h: size.h } : null;
    },
    registerPostHydrateHook(hook) { postHydrateHook = hook; },
    resetLayout(desktopSize) {
      history = new Sequencer(initialSpace);
      pendingRestoreDesktopSize = null;
      set({
        spaceId: initialSpace, layoutGeneration: get().layoutGeneration + 1, layoutRestoring: false,
        windows: {}, focusStack: [], lifecycles: {}, launchPayloads: {},
        transientPhases: {}, tilingRatios: {}, desktopSize,
      });
    },
    captureLayoutPublication: before => history.capturePublication(before),
    bindAgentLayout: (steps, source) => history.bindAgent(get(), steps, source),
    undoLayout: source => replay('undo', source),
    redoLayout: () => replay('redo'),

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
      const next = commit(state, {
        kind: 'open', id: windowId(id), at: Date.now(), typeId: input.typeId,
        instanceKey: input.instanceKey ?? undefined, title: input.title,
        frame: nextFrame(input, state.desktopSize, state.windows),
        maximized: state.desktopSize.w < SMALL_DESKTOP_WIDTH, background: input.background,
      });
      set({
        ...next,
        launchPayloads: input.payload === undefined
          ? state.launchPayloads : { ...state.launchPayloads, [id]: input.payload },
        transientPhases: { ...state.transientPhases, [id]: 'opening' },
      });
      return id;
    },

    closeWindow: (id) => set(s => {
      if (!Object.hasOwn(s.windows, id)) return s;
      const { [id]: _p, ...launchPayloads } = s.launchPayloads;
      const { [id]: _l, ...lifecycles } = s.lifecycles;
      const { [id]: _t, ...transientPhases } = s.transientPhases ?? {};
      return {
        ...commit(s, { kind: 'close', id: windowId(id) }),
        launchPayloads, lifecycles, transientPhases,
      };
    }),

    focusWindow: (id, options) => set(s => {
      if (!Object.hasOwn(s.windows, id)) return s;
      const phase = s.transientPhases?.[id];
      const next = commit(s, { kind: 'focus', id: windowId(id), at: Date.now(), background: options?.background });
      if (s.windows[id].minimized || phase === 'minimizing') {
        return { ...next, transientPhases: { ...s.transientPhases, [id]: 'restoring' as const } };
      }
      if (phase !== 'closing') return next;
      const { [id]: _removed, ...transientPhases } = s.transientPhases ?? {};
      return { ...next, transientPhases };
    }),

    minimizeWindow: (id, minimized = true) => set(s => {
      if (!Object.hasOwn(s.windows, id) || s.windows[id].minimized === minimized) return s;
      const next = commit(s, { kind: 'minimize', id: windowId(id), minimized });
      const transientPhases = { ...s.transientPhases };
      if (minimized) delete transientPhases[id];
      else transientPhases[id] = 'restoring';
      return { ...next, transientPhases };
    }),

    setWindowTransient: (id, phase) => {
      set((s) => {
        if (!Object.hasOwn(s.windows, id)) return s;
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

    moveWindow: (id, frame) => set(s => Object.hasOwn(s.windows, id)
      ? commit(s, { kind: 'move', id: windowId(id), frame }) : s),

    setDisplayMode: (id, mode, options) => set(s => Object.hasOwn(s.windows, id)
      ? commit(s, { kind: 'mode', id: windowId(id), mode, revealPair: options?.revealPair }) : s),

    commitFloatingFrame: (id, frame) => get().commitGesture(id, frame, null, false),

    commitGesture: (key, frame, mode, focus) => set(s => {
      if (!Object.hasOwn(s.windows, key)) return s;
      const id = windowId(key);
      const placement: WorkbenchEdit = mode
        ? { kind: 'mode', id, mode, revealPair: true }
        : { kind: 'drop', id, frame };
      if (!focus) return commit(s, placement);
      return commit(s, { kind: 'batch', edits: [{ kind: 'focus', id, at: Date.now() }, placement] });
    }),

    batchSetDisplayModes: entries => set(s => commit(s, {
      kind: 'batch',
      edits: entries.filter(e => Object.hasOwn(s.windows, e.id))
        .map(e => ({ kind: 'mode', id: windowId(e.id), mode: e.mode })),
    })),

    setTitle: (id, title) => {
      set((s) => {
        const win = s.windows[id];
        if (!Object.hasOwn(s.windows, id) || win.title === title) return s;
        return { windows: { ...s.windows, [id]: { ...win, title } } };
      });
    },

    setLifecycles: (map: Record<string, WindowLifecycle>) => set({ lifecycles: map }),

    setTilingRatio: (key, ratio) => set(s => {
      if (!Number.isFinite(ratio) || !key || Object.hasOwn(Object.prototype, key)) return s;
      const pair = getActiveTilingPair(s.windows);
      if (pair?.key === key && s.focusStack.includes(pair.left.id) && s.focusStack.includes(pair.right.id)) {
        return commit(s, { kind: 'split', left: windowId(pair.left.id), right: windowId(pair.right.id), ratio });
      }
      // Presets can seed dormant pair and axis ratios before their panes are visible.
      return commit(s, { kind: 'presetRatio', key, ratio });
    }),

    setDesktopSize: (size) => {
      set((s) => {
        if (s.desktopSize.w === size.w && s.desktopSize.h === size.h) return s;
        history = new Sequencer(s.spaceId);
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
      // A malformed persisted id must never enter the map or break later commands.
      const valid = windows.filter(win => isWindowId(win.id));
      const incoming = preserveExisting
        ? mergeHydratedWindows(valid, beforeHydrate.windows)
        : valid;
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
      if (incoming === valid && windows.length === Object.keys(map).length &&
          sorted.every((win, i) => isWindowZIndex(win.zIndex) && (!i || win.zIndex > sorted[i - 1].zIndex))) {
        hydratedOrders.add(map);
      }
      history = new Sequencer(beforeHydrate.spaceId);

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
        layoutGeneration: beforeHydrate.layoutGeneration + 1,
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
  };
});

export const { setPendingRestoreDesktopSize, registerPostHydrateHook } = useWindowStore.getState();

/**
 * O9 便捷 hook：订阅单窗瞬态进出场阶段（无标记时返回 null）。
 */
export function useWindowTransientPhase(windowId: string): WindowTransientPhase | null {
  return useWindowStore((s) => s.transientPhases?.[windowId] ?? null);
}

export function resetWindowStoreForTests(desktopSize: Size = { ...DEFAULT_DESKTOP }): void {
  useWindowStore.getState().resetLayout(desktopSize);
}

// 窗口状态机是工作台全局单例：HMR 热替换重建 store 会导致已挂载壳与新模块订阅两份
// store 实例（顶栏/Dock 点击写入新 store 而桌面壳停留在旧 store），改动时触发整页干净重载。
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    window.location.reload();
  });
}
