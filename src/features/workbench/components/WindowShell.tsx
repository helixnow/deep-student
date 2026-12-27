/**
 * WindowShell（P3 / O2）— 窗口 chrome 容器。
 *
 * - 静止 / 缩放：left/top/width/height 直写 DOM
 * - 拖拽跟手：锚定 left/top，位移走 translate3d（合成层，避免每帧布局）
 * - 阴影档不随拖拽切换（COORDINATION：勿抬起/放下阴影）
 * - 消费 windowStore 单窗 selector + computeTiledFrame（tiled/maximized 几何）
 * - 标题栏拖动移动、边缘缩放、点击任意处 focusWindow
 * - wb-window / wb-window-focused / wb-window-idle 类名契约 + wb-shell-* 手感层
 * - 拖动期间内容层 pointer-events:none（DOM 直写，不进 state）
 *
 * 指针引擎注入点：P2 的 useWindowPointer（components/window-shell/useWindowPointer.ts）
 * 默认经 useWorkbenchWindowPointer 适配器接入；useDefaultWindowPointer 保留为无吸附兜底。
 */
import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { SelectionTargetSessionProvider } from '@/shared/selection/SelectionTargetSessionContext';
import { useChatPreviewOrigin } from '../core/chatPreviewOrigin';
import type {
  DisplayMode,
  Frame,
  Size,
  SnapZone,
  WindowPointerCallbacks,
} from '../core/types';
import { useWindowStore } from '../core/windowStore';
import { recomputeLifecycles } from '../core/scheduler';
import {
  enterShellGestureGlobal,
  leaveShellGestureGlobal,
} from '../core/shellGestureFlags';
import {
  resumeAllNativeSurfaces,
  resumeNativeSurface,
  suspendAllNativeSurfaces,
  syncNativeSurface,
  suspendNativeSurface,
} from '../core/nativeSurfaceEvents';
import {
  buildTileSettleKeyframes,
  computeTiledFrame,
  getTiledPeerWindow,
  getTilingRatioForWindow,
  zoneToDisplayMode,
} from '../core/tiling';
import {
  MOVE_KEEP_VISIBLE_X,
  MOVE_KEEP_VISIBLE_Y,
  prefersReducedMotion,
} from '../core/pointerEngine';
import { notifyWorkbenchGestureFrame } from '../core/workbenchGestureFollowers';
import {
  beginInteraction,
  endInteraction,
  isInteractionTraceEnabled,
  markInteraction,
  timeInteractionPhase,
} from '../core/interactionTrace';
import { getWorkbenchDesktopOffset, useWorkbenchWindowPointer } from './window-shell/workbenchPointerAdapter';
import { appRegistry } from '../core/appRegistry';
import {
  lockWorkbenchCursor,
  type WorkbenchCursorKind,
} from '../hooks/useWorkbenchGestures';
import { announceWorkbench, getWindowA11yProps } from '../hooks/useWorkbenchA11y';
import {
  requestCloseAnimated,
  requestMinimizeAnimated,
} from '../hooks/useWindowLifecycleAnim';
import { enterImmersive } from '../core/immersiveMode';
import { WindowTitleBar, TITLEBAR_HEIGHT } from './WindowTitleBar';
import { WindowResizeHandles, type ResizeDirection } from './WindowResizeHandles';
import { WindowBody } from './WindowBody';
import { TILE_SETTLE_DURATION_MS } from './SnapPreview';
import { TILE_ZONE_I18N_KEY } from './tileZoneLabels';
import type { TileMenuAction } from './TileMenuPopover';
import { shouldNotifyAgentUserInput } from '../agent/inputProbe';
import { useWindowPresence } from '../agent/presenceStore';
import { stageManager } from '../agent/stageManager';
import { AgentStrip } from '../agent/visuals/AgentStrip';
import '../agent/visuals/agent-visuals.css';
import './WindowShell.css';

/**
 * 退出 maximize/tile → floating 的 FLIP settle 时长。
 * 与进入方向（SnapPreview TILE_SETTLE_DURATION_MS，280ms spring 采样）对称：
 * buildTileSettleKeyframes 已把欠阻尼 spring 烘焙进 keyframes，
 * 时长一致即获得进出同手感（此前 120ms 线性，退出比进入生硬）。
 * 拖拽 tear-out 不走此路径（跟手优先）。
 */
const RESTORE_SETTLE_MS = TILE_SETTLE_DURATION_MS;
/**
 * 拖/缩手势 → shellGestureFlags（`<html data-wb-dragging>`）。
 * 视差 / 壁纸流动 / 内容暂停 / SnapPreview 等据此让路。
 *
 * ANTI-REGRESSION（起拖卡一下）：
 * - pointerdown 当帧：壳层跟手 + **同步**挂 data-wb-dragging（内容 MutationObserver 暂停）。
 * - 光标全屏盾、scheduler hint 刷新仍延后（hint 会唤醒全部 WindowBody React 树）。
 * - scheduler 使用明确 begin/end，不得恢复定时续期。
 */

function cursorForResizeEdge(dir: ResizeDirection): WorkbenchCursorKind {
  switch (dir) {
    case 'n':
    case 's':
      return 'ns-resize';
    case 'e':
    case 'w':
      return 'ew-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
    case 'nw':
    case 'se':
    default:
      return 'nwse-resize';
  }
}
// ============================================================================
// 指针引擎注入接口
// ============================================================================

export interface WindowShellPointerArgs {
  windowId: string;
  /** 当前已提交 frame（shell 每次渲染保持同步） */
  frameRef: React.RefObject<Frame>;
  minSize: Size;
  getDesktopSize: () => Size;
  /** 冻结契约回调（types.ts WindowPointerCallbacks） */
  callbacks: WindowPointerCallbacks;
  /** 拖动会话开始/结束（shell 用于内容层 pointer-events:none） */
  onDragStateChange?: (dragging: boolean) => void;
  /**
   * move 越过启动阈值时回调（tear-out 还原）。
   * 传入按下时的视口指针坐标；拖拽 tear-out 路径不播 restore settle。
   */
  onMoveArmed?: (point: { x: number; y: number }) => void;
  /** tear-out 被 Esc / blur 取消时恢复受管态外观 */
  onMoveCancelled?: () => void;
}

export interface WindowShellPointerResult {
  onMovePointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onResizePointerDown: (dir: ResizeDirection, e: React.PointerEvent<HTMLElement>) => void;
}

export type WindowShellPointerHook = (args: WindowShellPointerArgs) => WindowShellPointerResult;

/** SnapZone → DisplayMode（P2 在 tiling.ts 导出 zoneToDisplayMode 后由 P11 切换） */
export function snapZoneToDisplayMode(zone: Exclude<SnapZone, null>): DisplayMode {
  switch (zone) {
    case 'left':
      return 'tiled-left';
    case 'right':
      return 'tiled-right';
    case 'tl':
      return 'tiled-tl';
    case 'tr':
      return 'tiled-tr';
    case 'bl':
      return 'tiled-bl';
    case 'br':
      return 'tiled-br';
    case 'top-half':
      return 'tiled-top';
    case 'bottom-half':
      return 'tiled-bottom';
    case 'top-maximize':
    default:
      return 'maximized';
  }
}

// ============================================================================
// 默认指针实现（无吸附；P2 引擎就绪后可整体替换）
// ============================================================================

interface PointerSession {
  kind: 'move' | ResizeDirection;
  pointerId: number;
  target: HTMLElement;
  startX: number;
  startY: number;
  startFrame: Frame;
  raf: number;
  latestX: number;
  latestY: number;
  cleanup: () => void;
}

function computeSessionFrame(
  session: PointerSession,
  minSize: Size,
  desktop: Size,
): Frame {
  const dx = session.latestX - session.startX;
  const dy = session.latestY - session.startY;
  const { startFrame: sf, kind } = session;

  if (kind === 'move') {
    const x = Math.min(Math.max(sf.x + dx, Math.min(0, MOVE_KEEP_VISIBLE_X - sf.w)), Math.max(0, desktop.w - MOVE_KEEP_VISIBLE_X));
    const y = Math.min(Math.max(sf.y + dy, 0), Math.max(0, desktop.h - TITLEBAR_HEIGHT));
    return { x, y, w: sf.w, h: sf.h };
  }

  let { x, y, w, h } = sf;
  if (kind.includes('e')) {
    w = Math.max(minSize.w, sf.w + dx);
  }
  if (kind.includes('w')) {
    w = Math.max(minSize.w, sf.w - dx);
    x = sf.x + (sf.w - w);
  }
  if (kind.includes('s')) {
    h = Math.max(minSize.h, sf.h + dy);
  }
  if (kind.includes('n')) {
    h = Math.max(minSize.h, sf.h - dy);
    y = sf.y + (sf.h - h);
  }
  return { x, y, w, h };
}

export const useDefaultWindowPointer: WindowShellPointerHook = ({
  frameRef,
  minSize,
  getDesktopSize,
  callbacks,
  onMoveCancelled,
  onDragStateChange,
}) => {
  const sessionRef = useRef<PointerSession | null>(null);
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;

  const begin = useCallback(
    (kind: 'move' | ResizeDirection, e: React.PointerEvent<HTMLElement>) => {
      if (sessionRef.current || e.button !== 0) return;
      const startFrame = { ...(frameRef.current as Frame) };
      const target = e.currentTarget as HTMLElement;
      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // jsdom / 不支持捕获时忽略
      }

      const session: PointerSession = {
        kind,
        pointerId: e.pointerId,
        target,
        startX: e.clientX,
        startY: e.clientY,
        startFrame,
        raf: 0,
        latestX: e.clientX,
        latestY: e.clientY,
        cleanup: () => {},
      };

      const finish = (commit: boolean) => {
        if (sessionRef.current !== session) return;
        session.cleanup();
        if (session.raf) cancelAnimationFrame(session.raf);
        try {
          session.target.releasePointerCapture(session.pointerId);
        } catch {
          // ignore
        }
        sessionRef.current = null;
        const cb = cbRef.current;
        if (commit) {
          cb.onCommit(computeSessionFrame(session, minSize, getDesktopSize()), null);
        } else {
          // Esc / pointercancel：回原位，不产生位移
          cb.onFrameChange(session.startFrame);
          cb.onSnapZoneChange(null);
          onMoveCancelled?.();
        }
        onDragStateChange?.(false);
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        session.latestX = ev.clientX;
        session.latestY = ev.clientY;
        if (session.raf) return;
        session.raf = requestAnimationFrame(() => {
          session.raf = 0;
          if (sessionRef.current !== session) return;
          const frame = computeSessionFrame(session, minSize, getDesktopSize());
          const cb = cbRef.current;
          cb.onFrameChange(frame);
          cb.onSnapZoneChange(null);
        });
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        session.latestX = ev.clientX;
        session.latestY = ev.clientY;
        finish(true);
      };
      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        finish(false);
      };
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation();
          finish(false);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
      session.cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
      };

      sessionRef.current = session;
      onDragStateChange?.(true);
    },
    [frameRef, minSize, getDesktopSize, onDragStateChange, onMoveCancelled],
  );

  return {
    onMovePointerDown: (e) => begin('move', e),
    onResizePointerDown: (dir, e) => begin(dir, e),
  };
};

// ============================================================================
// WindowShell
// ============================================================================

const FALLBACK_MIN_SIZE: Size = { w: 320, h: 240 };
const DEFAULT_TILE_MARGIN = 8;

export interface WindowShellProps {
  windowId: string;
  /** 平铺间距 px（设置项由 P11 接线；0 = 关闭 margins），默认 8 */
  tileMargin?: number;
  /** One full-width surface without mutating the stored desktop layout. */
  compact?: boolean;
  /** 拖动中吸附区变化（Desktop 层渲染 SnapPreview，P11 接线） */
  onSnapZoneChange?: (windowId: string, zone: SnapZone) => void;
  /** 指针引擎注入（默认内置实现；P11 接入 P2 useWindowPointer 适配器） */
  usePointer?: WindowShellPointerHook;
  /** 内容覆盖；缺省渲染 <WindowBody>（隔离测试/Storybook 场景可注入任意内容） */
  children?: React.ReactNode;
}

interface ShellGestureSession {
  kind: 'move' | 'resize';
  releaseCursor: () => void;
  placementIsCurrent: () => boolean;
}

/** 一次 restore FLIP 的原生表面租约；cleanup 必须只清理自身会话。 */
interface RestoreAnimationSession {
  animation: Animation;
  cleanup: () => void;
}

const WindowShellImpl: React.FC<WindowShellProps> = ({
  windowId,
  tileMargin = DEFAULT_TILE_MARGIN,
  compact = false,
  onSnapZoneChange,
  usePointer,
  children,
}) => {
  const { t } = useTranslation('workbench');
  const win = useWindowStore((s) => s.windows[windowId]);
  const previewOrigin = useChatPreviewOrigin(win);
  const desktopSize = useWindowStore((s) => s.desktopSize);
  const ratio = useWindowStore((s) =>
    getTilingRatioForWindow(s.windows, s.tilingRatios, windowId),
  );
  const peerTypeId = useWindowStore(
    (s) => getTiledPeerWindow(s.windows, windowId)?.typeId,
  );
  const focused = useWindowStore(
    (s) => s.focusStack[s.focusStack.length - 1] === windowId,
  );
  // 后台窗口被更高层级的最大化窗口完全覆盖时，从无障碍树与键盘 Tab 链摘除（平铺/浮动多窗不受影响）。
  const occluded = useWindowStore((s) => {
    if (compact) return !focused;
    const self = s.windows[windowId];
    if (!self || self.minimized) return false;
    for (const other of Object.values(s.windows)) {
      if (
        other.id !== windowId &&
        !other.minimized &&
        other.displayMode === 'maximized' &&
        other.zIndex > self.zIndex
      ) {
        return true;
      }
    }
    return false;
  });
  const isInert = Boolean(win?.minimized || occluded);
  /** ACR R1-10：presence 驱动光环 / AgentStrip / 内容区输入探测（无 presence 时零开销） */
  const presence = useWindowPresence(windowId);

  const rootRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<Frame>({ x: 0, y: 0, w: 0, h: 0 });
  const [measuredContentSize, setMeasuredContentSize] = useState<{ w: number; h: number } | null>(null);
  const hasWindow = Boolean(win);

  useEffect(() => {
    if (!hasWindow) {
      setMeasuredContentSize(null);
      return;
    }
    const el = contentRef.current;
    if (!el) return;

    let rafId = 0;
    let pendingWidth = 0;
    let pendingHeight = 0;

    const commitSize = (w: number, h: number) => {
      const nextW = Math.round(w);
      const nextH = Math.round(h);
      if (nextW <= 0) return;
      setMeasuredContentSize((prev) => {
        if (prev && prev.w === nextW && prev.h === nextH) return prev;
        return { w: nextW, h: nextH };
      });
    };

    const scheduleCommit = (w: number, h: number) => {
      pendingWidth = w;
      pendingHeight = h;
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        commitSize(pendingWidth, pendingHeight);
      });
    };

    const initialW = el.clientWidth;
    const initialH = el.clientHeight;
    if (initialW > 0) {
      commitSize(initialW, initialH);
    }

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0) return;
      scheduleCommit(rect.width, rect.height);
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
  }, [hasWindow, windowId]);
  /** 手势会话：DOM class/style/光标锁直写，0 次 React 重渲染 */
  const gestureRef = useRef<ShellGestureSession | null>(null);
  /** 退出 maximize/tile 的 FLIP settle（拖拽 tear-out 不走此路径） */
  const restoreAnimRef = useRef<RestoreAnimationSession | null>(null);
  /** restoreToFloating 自管 settle 时置位，避免 store 订阅重复播 */
  const ownedRestoreSettleRef = useRef(false);
  /** 拖拽 tear-out 进行中：跳过 restore settle（跟手优先） */
  const tearOutActiveRef = useRef(false);
  /** 非焦点窗按下后待提交的 store focus（拖拽中延后到松手，避免中途重渲染） */
  const pendingFocusRef = useRef(false);
  /** 手势期间 DOM 抬升的 zIndex；重渲染时勿被旧 win.zIndex 盖掉 */
  const dragZRef = useRef<number | null>(null);
  /** move 跟手锚点：left/top 固定于此，位移走 translate3d */
  const dragAnchorRef = useRef<Frame | null>(null);
  /** 手势期间暂存内容区焦点；先移焦再 inert，避免 Chromium 拒绝 AX 剪枝。 */
  const gestureContentFocusRef = useRef<HTMLElement | null>(null);

  const def = win ? appRegistry.get(win.typeId) : undefined;
  const minSize = def?.minSize ?? FALLBACK_MIN_SIZE;
  const peerMinSize = peerTypeId
    ? (appRegistry.get(peerTypeId)?.minSize ?? FALLBACK_MIN_SIZE)
    : undefined;
  const appName = def ? t(def.nameKey) : undefined;

  // ---- 有效 frame：tiled/maximized 走 computeTiledFrame，floating 用 win.frame ----
  const isLeftRightTiled =
    win?.displayMode === 'tiled-left' || win?.displayMode === 'tiled-right';
  const tiledFrame =
    win && win.displayMode !== 'floating'
      ? computeTiledFrame(win.displayMode, {
          desktopSize,
          margin: win.displayMode === 'maximized' ? 0 : tileMargin,
          ratio: isLeftRightTiled ? ratio : undefined,
          minSize,
          peerMinSize: isLeftRightTiled ? peerMinSize : undefined,
        })
      : null;
  const rawFloatingFrame = win?.frame ?? frameRef.current;
  const clampedFloatingFrame: Frame =
    win?.displayMode === 'floating' &&
    !gestureRef.current &&
    desktopSize.w > 0 &&
    desktopSize.h > 0 &&
    (desktopSize.w < 1040 || desktopSize.h < 640)
      ? (() => {
          // 横屏或 Dock 展开后工作区本身可能低于最小尺寸，先让出留白再收进可视区。
          const maxW = Math.min(desktopSize.w, Math.max(300, desktopSize.w - 16));
          const maxH = Math.min(desktopSize.h, Math.max(240, desktopSize.h - 16));
          const w = Math.min(rawFloatingFrame.w, maxW);
          const h = Math.min(rawFloatingFrame.h, maxH);
          const x =
            rawFloatingFrame.x + w > desktopSize.w - 8 || rawFloatingFrame.x < 0
              ? Math.max(0, Math.min(rawFloatingFrame.x, Math.max(0, desktopSize.w - w - 8)))
              : rawFloatingFrame.x;
          const y =
            rawFloatingFrame.y + h > desktopSize.h - 8 || rawFloatingFrame.y < 0
              ? Math.max(0, Math.min(rawFloatingFrame.y, Math.max(0, desktopSize.h - h - 8)))
              : rawFloatingFrame.y;
          return { x, y, w, h };
        })()
      : rawFloatingFrame;
  const frame: Frame = compact
    ? { x: 0, y: 0, w: desktopSize.w, h: desktopSize.h }
    : tiledFrame ?? clampedFloatingFrame;
  // 手势中 frameRef 由引擎直写；勿用 store 快照覆盖，否则重渲染会跳回旧位
  if (!gestureRef.current) {
    frameRef.current = frame;
  }

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el) {
      if (isInert) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && el.contains(active)) {
          active.blur();
        }
      }
      el.inert = isInert;
    }
    if (!useWindowStore.getState().windows[windowId] || gestureRef.current) return;
    syncNativeSurface(windowId);
  }, [frame.h, frame.w, frame.x, frame.y, isInert, win?.displayMode, win?.minimized, windowId]);

  // ---- 手势壳层：classList / 光标锁 / 内容层 pointer-events（均不进 state）----
  /**
   * focusWindow / focusSelf 后把 DOM 焦点带入壳（tabIndex=-1）。
   * 拖拽中不抢焦点；焦点已在壳内（含内容/三键）时不挪，避免打断输入与叠双环。
   */
  const bringDomFocusToShell = useCallback(() => {
    const el = rootRef.current;
    if (!el || gestureRef.current) return;
    const active = document.activeElement;
    if (active instanceof Node && el.contains(active)) return;
    el.focus({ preventScroll: true });
  }, []);

  /** 把视觉 frame 落到 left/top，并清空 transform（松手 / 缩放 / tear-out 重锚） */
  const writeLayoutFrame = useCallback((el: HTMLElement, f: Frame) => {
    el.style.left = `${f.x}px`;
    el.style.top = `${f.y}px`;
    el.style.width = `${f.w}px`;
    el.style.height = `${f.h}px`;
    el.style.transform = '';
  }, []);

  /** 起拖时若布局已与锚点一致，跳过写 style，避免无谓强制布局 */
  const ensureLayoutFrame = useCallback(
    (el: HTMLElement, f: Frame) => {
      const left = `${f.x}px`;
      const top = `${f.y}px`;
      const width = `${f.w}px`;
      const height = `${f.h}px`;
      if (
        el.style.left === left &&
        el.style.top === top &&
        el.style.width === width &&
        el.style.height === height &&
        !el.style.transform
      ) {
        return;
      }
      writeLayoutFrame(el, f);
    },
    [writeLayoutFrame],
  );

  const beginShellGesture = useCallback((kind: 'move' | 'resize', cursor: WorkbenchCursorKind) => {
    const el = rootRef.current;
    if (!el) return;
    // 若上一次会话未正常结束，先释放光标锁与全局拖拽旗
    if (gestureRef.current) {
      gestureRef.current.releaseCursor();
      leaveShellGestureGlobal();
    }
    // 光标全屏盾延后一帧：与 pointerdown 同步创建 fixed ::after 会和
    // will-change / 首个 transform 抢同一帧（尤其 WebView2）。
    let cursorRaf = 0;
    let releaseLock: (() => void) | null = null;
    cursorRaf = requestAnimationFrame(() => {
      cursorRaf = 0;
      if (!gestureRef.current) return;
      releaseLock = lockWorkbenchCursor(cursor);
    });
    const releaseCursor = () => {
      if (cursorRaf) {
        cancelAnimationFrame(cursorRaf);
        cursorRaf = 0;
      }
      releaseLock?.();
      releaseLock = null;
    };
    // 若窗口仍在入场/恢复 CSS 生命周期动画中，立即摘掉相位属性归还 transform 控制权，
    // 防止 keyframes transform 盖住拖拽直写的 translate3d 导致起拖不动。
    const lifecPhase = el.getAttribute('data-wb-lifec');
    if (lifecPhase === 'opening' || lifecPhase === 'restoring') {
      el.removeAttribute('data-wb-lifec');
    }
    const { windows, spaceId, desktopSize } = useWindowStore.getState();
    const initial = windows[windowId];
    gestureRef.current = {
      kind, releaseCursor,
      placementIsCurrent() {
        const state = useWindowStore.getState();
        const live = state.windows[windowId];
        return state.spaceId === spaceId && state.desktopSize === desktopSize &&
          live?.frame === initial.frame && live.displayMode === initial.displayMode &&
          live.minimized === initial.minimized;
      },
    };
    // ANTI-REGRESSION：手势期间只关内容命中。禁止动态切 contain /
    // content-visibility（即使延到 rAF）——会在首个 transform 前强制整棵
    // 重内容子树重新布局/绘制，跨 WebView2 / WKWebView / WebKitGTK 都会起拖卡一下。
    //
    // aria-hidden + inert：内容仍可见，但从无障碍树摘掉。WebView2 在 UIA 客户端
    // 活跃时，跟手 translate 会每帧重算控件密集窗（设置）的 AX bounds → ~100ms
    // longtask；display:none 能到 6ms 也符合「AX 子树被剪掉」。视觉不变。
    //
    // 顺序：本块必须在 data-wb-dragging / 锚点样式 / class 等失效写入之前——
    // focus() 会同步刷新脏树；此前顺序颠倒时 pointerdown 内出现整文档强制
    // 布局（LoAF forcedLayout 19~44ms，随窗口 DOM 规模增长），正是起拖顿挫。
    const content = contentRef.current;
    if (content) {
      const active = document.activeElement;
      gestureContentFocusRef.current =
        active instanceof HTMLElement && content.contains(active) ? active : null;
      if (gestureContentFocusRef.current) {
        el.focus({ preventScroll: true });
      }
      content.style.pointerEvents = 'none';
      content.inert = true;
      content.setAttribute('aria-hidden', 'true');
    }
    enterShellGestureGlobal();
    if (kind === 'resize') {
      suspendNativeSurface(windowId);
    } else {
      syncNativeSurface(windowId);
    }
    // 诊断 meta 只在 trace 开启时收集：DOM 查询别混进生产 pointerdown 热路径
    let traceMeta: Record<string, unknown> | undefined;
    if (isInteractionTraceEnabled()) {
      const winTypeId = useWindowStore.getState().windows[windowId]?.typeId;
      const traceContent = contentRef.current;
      if (winTypeId) {
        traceMeta = { typeId: winTypeId, contentNodeCount: traceContent?.querySelectorAll('*').length ?? 0 };
        if (winTypeId === 'settings') {
          const settingsModelHost = traceContent?.querySelector<HTMLElement>('[data-wb-settings-model-count]');
          const settingsVirtualList = traceContent?.querySelector<HTMLElement>('[data-settings-virtualized]');
          Object.assign(traceMeta, {
            settingsModelCount: Number(settingsModelHost?.dataset.wbSettingsModelCount ?? 0),
            settingsVirtualized: Boolean(settingsVirtualList),
            settingsMountedVirtualRows:
              settingsVirtualList?.querySelectorAll('[data-index]').length ?? 0,
            settingsActiveTab:
              traceContent?.querySelector<HTMLElement>('[data-wb-settings-active-tab]')
                ?.dataset.wbSettingsActiveTab ?? null,
          });
        }
      }
    }
    beginInteraction({
      kind: kind === 'move' ? 'drag' : 'resize',
      windowId,
      meta: traceMeta,
    });
    // flag 在 enter 时已挂；begin 之后记相对时刻
    markInteraction('flagSet');

    if (kind === 'move') {
      const anchor = { ...frameRef.current };
      dragAnchorRef.current = anchor;
      timeInteractionPhase('layoutAnchor', () => ensureLayoutFrame(el, anchor), 'layoutAnchor');
      timeInteractionPhase(
        'shellClass',
        () => {
          el.classList.add('wb-shell-dragging');
          el.classList.remove('wb-shell-resizing');
        },
        'shellClass',
      );
    } else {
      dragAnchorRef.current = null;
      timeInteractionPhase(
        'shellClass',
        () => {
          el.classList.add('wb-shell-resizing');
          el.classList.remove('wb-shell-dragging');
        },
        'shellClass',
      );
      markInteraction('firstMove');
    }
    markInteraction('armed');
  }, [ensureLayoutFrame, windowId]);

  const finishPendingFocus = useCallback(() => {
    if (!pendingFocusRef.current || gestureRef.current) return;
    pendingFocusRef.current = false;
    dragZRef.current = null;
    const store = useWindowStore.getState();
    if (!rootRef.current || !store.windows[windowId]) return;
    if (store.focusStack.at(-1) !== windowId) {
      store.focusWindow(windowId);
      requestAnimationFrame(() => recomputeLifecycles());
    }
    bringDomFocusToShell();
  }, [windowId, bringDomFocusToShell]);

  const endShellGesture = useCallback(() => {
    const el = rootRef.current;
    const session = gestureRef.current;
    if (!session) return;
    gestureRef.current = null;
    session.releaseCursor();
    leaveShellGestureGlobal();
    endInteraction();
    if (!el) return;

    // 松手：把 translate 折进 left/top，阴影/定位与静止态一致。
    //
    // 已评估「松手 settle 时短暂应用 --wb-shadow-lifted 再回落」（Tahoe 拖拽
    // 抬升观感）：两次大模糊 box-shadow repaint 恰好落在 commit/落位帧——
    // handleCommit 特意把 recomputeLifecycles 延后一帧避让的正是这段热路径，
    // 叠加阴影插值会重新引入可感知的「放下」抖动（COORDINATION §拖拽阴影）。
    // 结论：维持拖拽全程不切阴影档；如需抬升观感，应由视觉分区在静态
    // focused 档上整体调深，而非 settle 瞬间切档。
    writeLayoutFrame(el, frameRef.current);
    const releaseAnchor = dragAnchorRef.current;
    const releaseDx = releaseAnchor ? frameRef.current.x - releaseAnchor.x : 0;
    const releaseDy = releaseAnchor ? frameRef.current.y - releaseAnchor.y : 0;
    notifyWorkbenchGestureFrame({ phase: 'release', x: releaseDx, y: releaseDy, windowId });
    dragAnchorRef.current = null;
    el.classList.remove('wb-shell-dragging', 'wb-shell-resizing');
    if (contentRef.current) {
      contentRef.current.style.pointerEvents = '';
      contentRef.current.removeAttribute('aria-hidden');
      contentRef.current.inert = false;
    }
    const previousContentFocus = gestureContentFocusRef.current;
    gestureContentFocusRef.current = null;
    if (previousContentFocus?.isConnected) {
      previousContentFocus.focus({ preventScroll: true });
    }
    resumeNativeSurface(windowId);

    // A title-bar click ends without a placement. Drag and resize already
    // included the focus edit in the single placement command.
    if (pendingFocusRef.current) queueMicrotask(finishPendingFocus);
    else dragZRef.current = null;
  }, [windowId, finishPendingFocus, writeLayoutFrame]);

  const settleShellFrame = useCallback((f: Frame) => {
    const el = rootRef.current;
    if (!el) return;
    frameRef.current = f;
    // tear-out / commit：重锚 left/top，清空 translate
    if (gestureRef.current?.kind === 'move') {
      dragAnchorRef.current = { ...f };
    }
    writeLayoutFrame(el, f);
    notifyWorkbenchGestureFrame({ phase: 'release', x: 0, y: 0, windowId });
  }, [windowId, writeLayoutFrame]);

  /** 取消进行中的 restore FLIP（再次抓取 / 新 settle 前） */
  const cancelRestoreSettle = useCallback(() => {
    const session = restoreAnimRef.current;
    if (!session) return;
    try {
      session.animation.cancel();
    } finally {
      // Web Animations 的 cancel 事件可能延后派发；下一次 FLIP 开始前必须
      // 同步归还旧会话的 native-surface 租约，不能等事件回调。
      session.cleanup();
    }
  }, []);

  /**
   * 退出 maximize/tile → floating 的 FLIP settle（与 SnapPreview 进入方向对称）。
   * 拖拽 tear-out 不调用（跟手优先）。记录 from rect → 换 displayMode → 反向 transform → 过渡回 0。
   */
  const runRestoreSettle = useCallback(
    (from: Frame, to: Frame) => {
      cancelRestoreSettle();
      const el = rootRef.current;
      if (!el || prefersReducedMotion()) {
        settleShellFrame(to);
        resumeNativeSurface(windowId);
        return;
      }
      const keyframes = buildTileSettleKeyframes(from, to);
      if (!keyframes || typeof el.animate !== 'function') {
        settleShellFrame(to);
        resumeNativeSurface(windowId);
        return;
      }
      suspendAllNativeSurfaces(windowId);
      settleShellFrame(to);
      const prevOrigin = el.style.transformOrigin;
      el.style.transformOrigin = '0 0';
      const anim = el.animate(keyframes as Keyframe[], {
        duration: RESTORE_SETTLE_MS,
        easing: 'linear',
        fill: 'none',
      });
      const session: RestoreAnimationSession = {
        animation: anim,
        cleanup: () => {},
      };
      session.cleanup = () => {
        // 旧动画的 delayed finish/cancel 不得触碰后继动画的 origin 或 lease。
        if (restoreAnimRef.current !== session) return;
        restoreAnimRef.current = null;
        el.style.transformOrigin = prevOrigin;
        resumeAllNativeSurfaces(windowId);
      };
      restoreAnimRef.current = session;
      anim.addEventListener('finish', session.cleanup);
      anim.addEventListener('cancel', session.cleanup);
    },
    [cancelRestoreSettle, settleShellFrame, windowId],
  );

  // 卸载时也归还 FLIP 期间占用的全局 native-surface 租约。
  useEffect(() => cancelRestoreSettle, [cancelRestoreSettle]);

  /** 非拖拽路径：从 managed → floating，带 FLIP settle */
  const restoreToFloating = useCallback(
    (targetFrame?: Frame) => {
      const store = useWindowStore.getState();
      const current = store.windows[windowId];
      if (!current || current.displayMode === 'floating') return;
      const from = { ...frameRef.current };
      const desktop = store.desktopSize;
      const rawDefaultW = def?.defaultFrame.w ?? 720;
      const rawDefaultH = def?.defaultFrame.h ?? 520;
      const clampedDefaultW = desktop.w > 0
        ? Math.min(rawDefaultW, Math.max(minSize.w, desktop.w - 16))
        : rawDefaultW;
      const clampedDefaultH = desktop.h > 0
        ? Math.min(rawDefaultH, Math.max(minSize.h, desktop.h - 16))
        : rawDefaultH;
      const to =
        targetFrame ??
        current.restoreFrame ?? {
          x: desktop.w > clampedDefaultW ? Math.max(0, Math.round((desktop.w - clampedDefaultW) / 2)) : 0,
          y: desktop.h > clampedDefaultH ? Math.max(0, Math.round((desktop.h - clampedDefaultH) / 2)) : 0,
          w: clampedDefaultW,
          h: clampedDefaultH,
        };
      ownedRestoreSettleRef.current = true;
      if (targetFrame || !current.restoreFrame) store.commitGesture(windowId, to, null, false);
      else store.setDisplayMode(windowId, 'floating');
      runRestoreSettle(from, to);
      queueMicrotask(() => {
        ownedRestoreSettleRef.current = false;
      });
    },
    [windowId, def, minSize.w, minSize.h, runRestoreSettle],
  );

  /**
   * 快捷键等外部路径：managed → floating 时补 FLIP settle。
   * tear-out / restoreToFloating 自管路径跳过。
   */
  useEffect(() => {
    let pending: number | undefined;
    const cancelPending = () => {
      if (pending !== undefined) cancelAnimationFrame(pending);
      pending = undefined;
    };
    const unsubscribe = useWindowStore.subscribe((state, prev) => {
      const cur = state.windows[windowId];
      const before = prev.windows[windowId];
      const closing = state.transientPhases?.[windowId] === 'closing';
      if (before?.displayMode === cur?.displayMode && before?.frame === cur?.frame &&
          before?.minimized === cur?.minimized && !closing &&
          prev.desktopSize.w === state.desktopSize.w && prev.desktopSize.h === state.desktopSize.h) return;
      // A newer layout owns both the DOM bounds and the native-surface lease.
      cancelPending();
      cancelRestoreSettle();
      if (!before || before.displayMode === 'floating' || cur?.displayMode !== 'floating' ||
          cur.minimized || closing) return;
      if (ownedRestoreSettleRef.current || tearOutActiveRef.current || gestureRef.current) return;
      if (prefersReducedMotion()) return;
      const from = { ...frameRef.current };
      // 单 rAF 在 React 提交布局后、浏览器绘制前同步插入 FLIP，消除 1 帧闪跳抽搐
      const id = requestAnimationFrame(() => {
        if (pending !== id) return;
        pending = undefined;
        if (gestureRef.current || tearOutActiveRef.current || !rootRef.current) return;
        // React may have clamped the stored floating bounds to a small viewport.
        runRestoreSettle(from, frameRef.current);
      });
      pending = id;
    });
    return () => {
      unsubscribe();
      cancelPending();
    };
  }, [windowId, cancelRestoreSettle, runRestoreSettle]);

  /**
   * 外部 focusWindow（Dock / 切换器 / 快捷键）：栈顶变为本窗时把 DOM 焦点带入壳。
   * 拖拽中不抢；本窗已是栈顶的 no-op 不触发。
   */
  useEffect(() => {
    let prevTop = useWindowStore.getState().focusStack.at(-1);
    if (prevTop === windowId) {
      queueMicrotask(() => {
        const state = useWindowStore.getState();
        if (state.focusStack.at(-1) !== windowId || state.windows[windowId]?.minimized) return;
        bringDomFocusToShell();
      });
    }
    return useWindowStore.subscribe((state) => {
      const top = state.focusStack.at(-1);
      if (top === prevTop) return;
      prevTop = top;
      if (top !== windowId) return;
      if (gestureRef.current || pendingFocusRef.current) return;
      queueMicrotask(() => {
        if (gestureRef.current) return;
        const latest = useWindowStore.getState();
        if (latest.focusStack.at(-1) !== windowId || latest.windows[windowId]?.minimized) return;
        bringDomFocusToShell();
      });
    });
  }, [windowId, bringDomFocusToShell]);

  /**
   * 拖拽 tear-out：过阈值后从 maximized/tiled 视觉还原为浮动尺寸，按光标相对位置定位。
   * 只写 DOM / frameRef，不写 store——避免拖动中途 React 重渲染卡顿；松手由 onCommit 落库。
   */
  const tearOutToFloating = useCallback(
    (clientX: number, clientY: number) => {
      const store = useWindowStore.getState();
      const current = store.windows[windowId];
      if (!current || current.displayMode === 'floating') return;
      cancelRestoreSettle();
      tearOutActiveRef.current = true;
      const size = current.restoreFrame ?? {
        x: 0,
        y: 0,
        w: def?.defaultFrame.w ?? 720,
        h: def?.defaultFrame.h ?? 520,
      };
      const desktop = store.desktopSize;
      const w = desktop.w > 0 ? Math.min(size.w, Math.max(minSize.w, desktop.w)) : size.w;
      const h = desktop.h > 0 ? Math.min(size.h, Math.max(minSize.h, desktop.h)) : size.h;
      // Use the same cached desktop origin as snap testing, without forcing a
      // layout immediately after changing focus and drag styles.
      const offset = getWorkbenchDesktopOffset();
      const pointerDesktopX = clientX - offset.x;
      const pointerDesktopY = clientY - offset.y;
      const currentFrame = frameRef.current;
      const proportion =
        currentFrame.w > 0
          ? Math.min(Math.max((pointerDesktopX - currentFrame.x) / currentFrame.w, 0), 1)
          : 0.5;
      // 保留光标在标题栏内的真实纵向抓点，不再硬跳到标题栏中线
      const grabOffsetY = Math.min(
        Math.max(pointerDesktopY - currentFrame.y, 4),
        TITLEBAR_HEIGHT - 4,
      );
      const rawX = Math.round(pointerDesktopX - proportion * w);
      const rawY = Math.round(pointerDesktopY - grabOffsetY);
      const minX = Math.min(0, MOVE_KEEP_VISIBLE_X - w);
      const maxX = desktop.w > 0 ? Math.max(0, desktop.w - MOVE_KEEP_VISIBLE_X) : rawX;
      const maxY = desktop.h > 0 ? Math.max(0, desktop.h - MOVE_KEEP_VISIBLE_Y) : rawY;
      const newFrame: Frame = {
        x: Math.min(maxX, Math.max(minX, rawX)),
        y: Math.min(maxY, Math.max(0, rawY)),
        w,
        h,
      };
      // 拖拽 tear-out 当帧即恢复浮动圆角与 display-mode 属性，不必等松手才跳变
      if (rootRef.current) {
        rootRef.current.classList.remove('wb-window-maximized', 'wb-window-tiled');
        rootRef.current.setAttribute('data-display-mode', 'floating');
      }
      // 仅 DOM：引擎会立刻以新 frame 为原点继续跟手
      settleShellFrame(newFrame);
    },
    [windowId, def, minSize.w, minSize.h, cancelRestoreSettle, settleShellFrame],
  );

  // Cancellation and a drop back into the original zone both discard the
  // preview. Re-read the live placement in case another command won the race.
  const restoreCommittedFrame = useCallback((from?: Frame) => {
    const store = useWindowStore.getState();
    const current = store.windows[windowId];
    const el = rootRef.current;
    if (!el || !current) return;
    const mode = current.displayMode;
    el.classList.toggle('wb-window-maximized', mode === 'maximized');
    el.classList.toggle('wb-window-tiled', mode.startsWith('tiled-'));
    el.setAttribute('data-display-mode', mode);
    el.style.zIndex = String(current.zIndex);
    const peer = getTiledPeerWindow(store.windows, windowId);
    const target = computeTiledFrame(mode, {
      desktopSize: store.desktopSize,
      margin: mode === 'maximized' ? 0 : tileMargin,
      ratio: getTilingRatioForWindow(store.windows, store.tilingRatios, windowId),
      minSize,
      peerMinSize: peer ? (appRegistry.get(peer.typeId)?.minSize ?? FALLBACK_MIN_SIZE) : undefined,
    }) ?? current.frame;
    if (from) runRestoreSettle(from, target);
    else settleShellFrame(target);
  }, [windowId, tileMargin, minSize, runRestoreSettle, settleShellFrame]);

  const handleMoveCancelled = useCallback(() => {
    tearOutActiveRef.current = false;
    pendingFocusRef.current = false;
    dragZRef.current = null;
    restoreCommittedFrame();
    onSnapZoneChange?.(windowId, null);
  }, [windowId, onSnapZoneChange, restoreCommittedFrame]);

  const handleDragStateChange = useCallback(
    (dragging: boolean) => {
      if (dragging) {
        // stub / 适配器可能只调 true；若壳层尚未 begin，按 move 兜底
        if (!gestureRef.current) beginShellGesture('move', 'grabbing');
      } else {
        endShellGesture();
      }
    },
    [beginShellGesture, endShellGesture],
  );

  const handleMoveArmed = useCallback(
    (point: { x: number; y: number }) => {
      tearOutToFloating(point.x, point.y);
    },
    [tearOutToFloating],
  );

  // ---- 指针回调（冻结契约 WindowPointerCallbacks）----
  const applyFrameToDom = useCallback((f: Frame) => {
    const el = rootRef.current;
    if (!el) return;
    frameRef.current = f;

    // move：锚定 left/top，位移走 translate3d（合成层跟手，避免每帧布局）
    if (gestureRef.current?.kind === 'move') {
      let anchor = dragAnchorRef.current;
      if (!anchor) {
        anchor = { ...f };
        dragAnchorRef.current = anchor;
        writeLayoutFrame(el, anchor);
      }
      // tear-out 改尺寸时重锚（宽高变了就不能只靠 translate）
      if (anchor.w !== f.w || anchor.h !== f.h) {
        dragAnchorRef.current = { ...f };
        writeLayoutFrame(el, f);
        syncNativeSurface(windowId);
        notifyWorkbenchGestureFrame({ phase: 'release', x: 0, y: 0, windowId });
        return;
      }
      const dx = f.x - anchor.x;
      const dy = f.y - anchor.y;
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      // Browser child WebViews are native siblings, so mirror the translated
      // DOM slot into native bounds. The consumer coalesces these events to rAF.
      syncNativeSurface(windowId);
      markInteraction('firstMove');
      notifyWorkbenchGestureFrame({ phase: 'drag', x: dx, y: dy, windowId });
      return;
    }

    // resize / 静止：布局属性直写
    writeLayoutFrame(el, f);
    if (gestureRef.current?.kind === 'resize') {
      markInteraction('firstMove');
    }
    notifyWorkbenchGestureFrame({ phase: 'drag', x: 0, y: 0, windowId });
  }, [windowId, writeLayoutFrame]);

  const handleSnapZoneChange = useCallback(
    (zone: SnapZone) => {
      onSnapZoneChange?.(windowId, zone);
    },
    [onSnapZoneChange, windowId],
  );

  const handleCommit = useCallback(
    (f: Frame, zone: SnapZone) => {
      const store = useWindowStore.getState();
      const current = store.windows[windowId];
      if (!current || gestureRef.current?.placementIsCurrent() === false) {
        handleMoveCancelled();
        return;
      }
      // 先取整落 DOM，再写 store——避免亚像素跟手 → 整数 commit 的可见跳动被感知成「放下」
      const final = {
        x: Math.round(f.x),
        y: Math.round(f.y),
        w: Math.round(f.w),
        h: Math.round(f.h),
      };
      settleShellFrame(final);
      const zoneMode = zoneToDisplayMode(zone);
      const focus = pendingFocusRef.current;
      pendingFocusRef.current = false;
      dragZRef.current = null;
      store.commitGesture(windowId, final, zoneMode, focus);
      if (focus) queueMicrotask(() => {
        if (useWindowStore.getState().focusStack.at(-1) === windowId) bringDomFocusToShell();
      });
      if (zoneMode === current.displayMode) restoreCommittedFrame(final);
      tearOutActiveRef.current = false;
      onSnapZoneChange?.(windowId, null);
      // 松手后先落位绘制，遮挡重算延后一帧，避免「放下」卡顿
      requestAnimationFrame(() => {
        recomputeLifecycles();
      });
    },
    [windowId, onSnapZoneChange, settleShellFrame, handleMoveCancelled, restoreCommittedFrame, bringDomFocusToShell],
  );

  const callbacks: WindowPointerCallbacks = {
    onFrameChange: applyFrameToDom,
    onSnapZoneChange: handleSnapZoneChange,
    onCommit: handleCommit,
  };

  const getDesktopSize = useCallback(() => useWindowStore.getState().desktopSize, []);

  // P11 一行替换点：默认指针实现 = P2 引擎适配器（吸附命中 + 四路回退）；
  // useDefaultWindowPointer 保留为无吸附兜底，隔离测试仍可注入。
  const usePointerImpl = usePointer ?? useWorkbenchWindowPointer;
  const pointer = usePointerImpl({
    windowId,
    frameRef,
    minSize,
    getDesktopSize,
    callbacks,
    onDragStateChange: handleDragStateChange,
    onMoveArmed: handleMoveArmed,
    onMoveCancelled: handleMoveCancelled,
  });

  // ---- 交互 handlers ----
  /**
   * 非焦点窗按下：先 DOM 置顶（即时可拖），store focus 延后。
   * - 若随后进入拖拽：等松手再 focusWindow，避免拖动中途全窗重渲染
   * - 若只是点击内容区：microtask 内无手势，立即 focusWindow
   * - ⌘（metaKey）按下：macOS 语义「按住 ⌘ 操作后台窗口」——跳过 DOM 置顶
   *   与 pendingFocus，拖拽/缩放照常；松手也不置顶（endShellGesture 只在
   *   pendingFocusRef 置位时才 focusWindow）。非 macOS 用 Windows/Super 键
   *   同义，行为无害。只影响指针路径，与键盘快捷键的 ⌘ 映射无关。
   */
  const focusSelf = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.metaKey) return;
    const store = useWindowStore.getState();
    if (store.focusStack[store.focusStack.length - 1] === windowId) {
      // 已是焦点窗：仍尝试入壳（键盘切换后点空白区等）；拖拽中不抢
      bringDomFocusToShell();
      return;
    }

    const el = rootRef.current;
    if (el) {
      let maxZ = 0;
      for (const w of Object.values(store.windows)) {
        if (w.zIndex > maxZ) maxZ = w.zIndex;
      }
      const nextZ = maxZ + 1;
      dragZRef.current = nextZ;
      el.style.zIndex = String(nextZ);
      // 只即时置顶，不在起拖期间切换大模糊阴影。视觉 focused class 交给
      // 松手/纯点击后的 store render，避免阴影 repaint 与首个 transform 争帧。
    }

    pendingFocusRef.current = true;
    // Browsers can flush microtasks between the capture callback and the
    // native title-bar / resize listener. Let that listener claim the gesture.
    if (e.target instanceof Element && e.target.closest('[data-wb-titlebar], [data-wb-resize]')) {
      requestAnimationFrame(finishPendingFocus);
    } else {
      queueMicrotask(finishPendingFocus);
    }
  }, [windowId, bringDomFocusToShell, finishPendingFocus]);

  /** Tab / 程序化 focus 进入非顶层窗口时同步提升 store，但保留子控件焦点。 */
  const handleFocusCapture = useCallback(() => {
    if (gestureRef.current) return;
    const store = useWindowStore.getState();
    if (store.focusStack.at(-1) === windowId) return;
    pendingFocusRef.current = false;
    dragZRef.current = null;
    store.focusWindow(windowId);
    requestAnimationFrame(() => recomputeLifecycles());
  }, [windowId]);

  const handleMovePointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (compact) return;
      cancelRestoreSettle();
      // 适配器已在 pointerdown 抬升壳层；引擎过阈值后才 tear-out / commit
      pointer.onMovePointerDown(e);
    },
    [pointer, cancelRestoreSettle, compact],
  );

  const handleResizePointerDown = useCallback(
    (dir: ResizeDirection, e: React.PointerEvent<HTMLElement>) => {
      if (gestureRef.current || (e.button != null && e.button > 0)) return;
      cancelRestoreSettle();
      beginShellGesture('resize', cursorForResizeEdge(dir));
      pointer.onResizePointerDown(dir, e);
    },
    [pointer, beginShellGesture, cancelRestoreSettle],
  );

  const handleClose = useCallback(() => {
    // requestCloseAnimated 的 resolve = 「请求已接受并开始退场」而非「已关闭」。
    // 生命周期重算由 finishPhase 在 closeWindow 真正提交后触发；此前在
    // resolve 后立刻 recompute 会在退场动画期间误判遮挡（窗口仍可见）。
    void requestCloseAnimated(windowId);
  }, [windowId]);

  const handleMinimize = useCallback(() => {
    // 生命周期重算由 useWindowLifecycleAnim.finishPhase 在 genie 完成、
    // minimized 真正提交后触发；此处提前重算会在窗口仍可见时误判遮挡。
    requestMinimizeAnimated(windowId);
  }, [windowId]);

  /**
   * 绿灯 / 双击标题栏 zoom（对齐 macOS 语义）：
   * - floating → maximized；maximized → 还原 floating
   * - tiled-* → 还原 floating（此前误进 maximized，与绿灯"还原"符号矛盾）
   * - Option（alt）：无视当前平铺态，直接在 floating ↔ maximized 间切换
   *   （对标 macOS ⌥+绿灯 = 填满桌面）
   */
  const handleZoom = useCallback((opts?: { alt?: boolean }) => {
    const store = useWindowStore.getState();
    const current = store.windows[windowId];
    if (!current) return;
    const title = current.title || appName || '';
    if (opts?.alt) {
      if (current.displayMode === 'maximized') {
        restoreToFloating();
        announceWorkbench(t('a11y.restored', { title }));
      } else {
        store.setDisplayMode(windowId, 'maximized');
        announceWorkbench(t('a11y.zoomed', { title }));
      }
    } else if (current.displayMode === 'floating') {
      store.setDisplayMode(windowId, 'maximized');
      announceWorkbench(t('a11y.zoomed', { title }));
    } else {
      // maximized / tiled-* → 还原到浮动（与绿灯还原符号、aria 文案一致）
      restoreToFloating();
      announceWorkbench(t('a11y.restored', { title }));
    }
    recomputeLifecycles();
  }, [windowId, restoreToFloating, appName, t]);

  const handleTileAction = useCallback(
    (action: TileMenuAction) => {
      const store = useWindowStore.getState();
      const current = store.windows[windowId];
      if (!current) return;
      const title = current.title || appName || '';
      if (action === 'restore') {
        restoreToFloating();
        announceWorkbench(
          t('a11y.restored', { title }),
        );
      } else if (action === 'center') {
        const desktop = store.desktopSize;
        const size =
          current.displayMode === 'floating'
            ? current.frame
            : current.restoreFrame ?? current.frame;
        const centered: Frame = {
          x: Math.max(0, Math.round((desktop.w - size.w) / 2)),
          y: Math.max(0, Math.round((desktop.h - size.h) / 2)),
          w: size.w,
          h: size.h,
        };
        if (current.displayMode !== 'floating') {
          restoreToFloating(centered);
        } else {
          store.moveWindow(windowId, centered);
        }
        // 快捷键 center 无独立 a11y key；从平铺/最大化居中时播 restored（几何已回 floating）
        if (current.displayMode !== 'floating') {
          announceWorkbench(
            t('a11y.restored', { title }),
          );
        }
      } else if (action === 'immersive') {
        // 沉浸模式（P2）：maximize + 菜单栏/Dock 强制 autohide；
        // announce 与 lifecycles 重算由 enterImmersive 自理
        enterImmersive(windowId);
        return;
      } else if (action === 'maximized') {
        store.setDisplayMode(windowId, action);
        announceWorkbench(
          t('a11y.zoomed', { title }),
        );
      } else {
        store.setDisplayMode(windowId, action);
        const zoneKey = TILE_ZONE_I18N_KEY[action];
        if (zoneKey) {
          announceWorkbench(
            t('a11y.windowTiled', {
              title,
              zone: t(zoneKey),
            }),
          );
        }
      }
      recomputeLifecycles();
    },
    [windowId, restoreToFloating, appName, t],
  );

  /**
   * ACR R1-10 / R2-06：内容区用户输入 → 仲裁暂停。
   * 过滤：滚轮不绑；标题栏/AgentStrip/中键/纯滚动键不触发。
   */
  const handleAgentUserPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!shouldNotifyAgentUserInput(e)) return;
      stageManager.notifyUserInput(windowId);
    },
    [windowId],
  );
  const handleAgentUserKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!shouldNotifyAgentUserInput(e)) return;
      stageManager.notifyUserInput(windowId);
    },
    [windowId],
  );

  if (!win) return null;

  const a11y = getWindowA11yProps({
    title: win.title,
    appName,
    focused,
    minimized: win.minimized,
    occluded,
    // useTranslation('workbench') 已绑定 namespace，解析为 workbench:a11y.windowRole（locale 已落盘）
    roleDescription: t('a11y.windowRole'),
  });

  // 手势中可能因 focus/store 触发重渲染：读 gestureRef / tearOutActiveRef 保持瞬态外观与定位不被 React 冲掉
  const activeGesture = gestureRef.current;
  const liveFrame = frameRef.current;
  const visualDisplayMode = tearOutActiveRef.current ? 'floating' : win.displayMode;

  return (
    <section
      ref={rootRef}
      className={[
        'wb-window',
        // O9 编排（wb-lifec-*）为唯一开窗/最小化动画源；停用旧 wb-anim-open / wb-anim-minimize 挂载
        focused ? 'wb-window-focused' : 'wb-window-idle',
        visualDisplayMode === 'maximized' ? 'wb-window-maximized' : '',
        visualDisplayMode.startsWith('tiled-') ? 'wb-window-tiled' : '',
        win.minimized ? 'wb-window-minimized' : '',
        // 手势类以 DOM classList 为主；重渲染时从 gestureRef 回填，避免被冲掉
        activeGesture?.kind === 'move' ? 'wb-shell-dragging' : '',
        activeGesture?.kind === 'resize' ? 'wb-shell-resizing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        position: 'absolute',
        // 静止 / 缩放：left/top；拖拽跟手：锚点 left/top + translate3d（见 applyFrameToDom）
        left: activeGesture?.kind === 'move' && dragAnchorRef.current
          ? dragAnchorRef.current.x
          : liveFrame.x,
        top: activeGesture?.kind === 'move' && dragAnchorRef.current
          ? dragAnchorRef.current.y
          : liveFrame.y,
        width: liveFrame.w,
        height: compact ? '100%' : liveFrame.h,
        transform:
          activeGesture?.kind === 'move' && dragAnchorRef.current
            ? `translate3d(${liveFrame.x - dragAnchorRef.current.x}px, ${liveFrame.y - dragAnchorRef.current.y}px, 0)`
            : undefined,
        zIndex: dragZRef.current ?? win.zIndex,
        display: 'flex',
        flexDirection: 'column',
        visibility: win.minimized || (compact && !focused) ? 'hidden' : undefined,
        // 桌面窗口层为 pointer-events:none（P11 总装：让空桌面引导可点），最小化窗壳也不拦截指针
        pointerEvents: win.minimized || (compact && !focused) ? 'none' : 'auto',
      }}
      data-wb-window
      data-wb-compact={compact || undefined}
      data-wb-window-id={windowId}
      data-window-id={windowId}
      data-display-mode={visualDisplayMode}
      data-focused={focused || undefined}
      data-minimized={win.minimized ? 'true' : undefined}
      data-occluded={occluded ? 'true' : undefined}
      data-agent-active={presence?.status === 'acting' ? '' : undefined}
      data-agent-paused={presence?.status === 'pausedByUser' ? '' : undefined}
      data-agent-reviewing={presence?.status === 'reviewing' ? '' : undefined}
      {...(isInert ? ({ inert: '' } as React.HTMLAttributes<HTMLElement>) : {})}
      {...a11y}
      onPointerDownCapture={focusSelf}
      onFocusCapture={handleFocusCapture}
    >
      <WindowTitleBar
        windowId={windowId}
        clippedLeft={Math.max(0, -frame.x)}
        previewOrigin={previewOrigin}
        appTypeId={win.typeId}
        title={win.title}
        focused={focused}
        displayMode={win.displayMode}
        onClose={handleClose}
        onMinimize={handleMinimize}
        onZoom={handleZoom}
        onTileAction={handleTileAction}
        onMovePointerDown={handleMovePointerDown}
      />
      {/* 演出优化轮：AgentStrip 自持退场收拢（presence 清除后短暂保持渲染），
          故常驻挂载；无 presence 且非退场期内部返回 null，零渲染开销 */}
      <AgentStrip windowId={windowId} />
      <div
        ref={contentRef}
        className="@container relative flex min-h-0 w-full flex-1 flex-col overflow-auto"
        data-wb-window-content
        style={{
          containerType: 'inline-size',
          ...(activeGesture ? { pointerEvents: 'none' } : undefined),
        }}
        onPointerDownCapture={presence ? handleAgentUserPointerDown : undefined}
        onKeyDownCapture={presence ? handleAgentUserKeyDown : undefined}
      >
        <ContainerSizeProvider
          width={measuredContentSize && measuredContentSize.w > 0 ? measuredContentSize.w : Math.round(liveFrame.w)}
          height={
            measuredContentSize && measuredContentSize.h > 0
              ? measuredContentSize.h
              : Math.max(0, Math.round(liveFrame.h - TITLEBAR_HEIGHT))
          }
        >
          <SelectionTargetSessionProvider value={previewOrigin?.sessionId}>
            {children ?? <WindowBody windowId={windowId} compact={compact} />}
          </SelectionTargetSessionProvider>
        </ContainerSizeProvider>
      </div>
      <WindowResizeHandles
        disabled={compact || win.displayMode !== 'floating'}
        onResizePointerDown={handleResizePointerDown}
      />
    </section>
  );
};

/** memo：Desktop 因 snapZone 重渲染时，未变 props 的窗壳不跟着刷 */
export const WindowShell = memo(WindowShellImpl);
WindowShell.displayName = 'WindowShell';

export default WindowShell;
