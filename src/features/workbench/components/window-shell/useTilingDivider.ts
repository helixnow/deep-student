/**
 * useTilingDivider（主责 P2 / O4 打磨）— 左右平铺对的中缝拖拽
 *
 * 拖动中缝 → softClampTilingRatio 软区 rubber-band → rAF 直写两侧窗口 DOM
 * （读 [data-wb-window-id]，写 left/width）；松手 settle 也走 DOM，末帧才
 * commit store.setTilingRatio（避免缓动期每帧刷 Desktop/Dock）。
 * 释放时帧步进 settle 回硬约束 clampTilingRatio；双击复位 50/50；
 * 拖动态挂 wb-tile-divider-active（grip 高亮由 SnapPreview.css / workbench.css 承接）。
 *
 * 用法（P3/P11 的中缝元素）：
 *   const divider = useTilingDivider(leftId, rightId, { margin });
 *   <div
 *     data-wb-tiling-divider
 *     tabIndex={0}
 *     onPointerDown={divider.onPointerDown}
 *     onKeyDown={divider.onKeyDown}
 *   />
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type React from 'react';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useWindowStore } from '../../core/windowStore';
import { appRegistry } from '../../core/appRegistry';
import type { Size, WorkbenchWindow } from '../../core/types';
import {
  clampTilingRatio,
  clampTilingRatioForPair,
  computeTiledFrame,
  DEFAULT_TILE_MARGIN,
  getActiveTilingPair,
  softClampTilingRatio,
  tilingPairKey,
} from '../../core/tiling';
import { prefersReducedMotion } from '../../core/pointerEngine';
import { lockWorkbenchCursor } from '../../hooks/useWorkbenchGestures';

export interface UseTilingDividerOptions {
  /** 桌面区左上角相对视口的偏移（clientX → 桌面坐标），缺省 (0,0) */
  getDesktopOffset?: () => { x: number; y: number };
  /** 平铺间距（与 Desktop / WindowShell 一致），缺省 DEFAULT_TILE_MARGIN */
  margin?: number;
}

export interface UseTilingDividerResult {
  /** 绑定到中缝元素 */
  onPointerDown: (e: React.PointerEvent) => void;
  /** 键盘微调：ArrowLeft/Right 步进约 2%，Shift 加速至 8% */
  onKeyDown: (e: React.KeyboardEvent) => void;
  /** 当前分割比（响应式；拖动期间保持松手前值，松手后更新） */
  ratio: number;
  /** 非响应式查询：是否正在拖动 */
  isDragging: () => boolean;
}

/** 键盘微调步长（ratio 单位，约 2%） */
const KEYBOARD_RATIO_STEP = 0.02;

/** 双击判定窗口（ms） */
const DBLCLICK_MS = 400;
/** 判定为「点击」而非拖动的最大位移（px） */
const CLICK_MOVE_TOLERANCE_PX = 4;
/** settle tween 时长（ms）；reduced-motion 下跳变 */
const SETTLE_DURATION_MS = 180;
/** 拖动态 class（与 SnapPreview.css / workbench.css 对齐） */
export const TILING_DIVIDER_ACTIVE_CLASS = 'wb-tile-divider-active';

interface DividerDrag {
  pointerId: number;
  captureTarget: Element | null;
  startRatio: number;
  startClientX: number;
  lastClientX: number;
  moved: boolean;
  rafId: number;
  pendingClientX: number | null;
  /** 最近一次 apply 用的 raw 指针占比（未 soft/hard），供释放 settle */
  lastRawRatio: number;
  /** 拖动中最近一次写入 DOM 的 soft ratio（松手 commit 用） */
  lastSoftRatio: number;
  leftEl: HTMLElement | null;
  rightEl: HTMLElement | null;
  dividerEl: HTMLElement | null;
  releaseCursor: () => void;
  pointerLock: DomPointerLock;
  key: string;
  leftId: string;
  rightId: string;
  margin: number;
}

interface SettleAnim {
  rafId: number;
  from: number;
  to: number;
  startMs: number;
  key: string;
  leftId: string;
  rightId: string;
  leftEl: HTMLElement | null;
  rightEl: HTMLElement | null;
  dividerEl: HTMLElement | null;
  margin: number;
  pointerLock: DomPointerLock;
}

interface DomPointerLock {
  left: string | null;
  right: string | null;
}

interface LastClick {
  timeMs: number;
  clientX: number;
  key: string;
}

interface DividerPairSnapshot {
  key: string;
  leftId: string;
  rightId: string;
  leftEl: HTMLElement | null;
  rightEl: HTMLElement | null;
  dividerEl: HTMLElement | null;
  margin: number;
}

/** ease-out cubic：1 - (1-t)^3 */
function easeOutCubic(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

function setActiveClass(el: Element | null, on: boolean): void {
  if (!el || typeof (el as Element).classList?.toggle !== 'function') return;
  el.classList.toggle(TILING_DIVIDER_ACTIVE_CLASS, on);
}

function queryWindowEl(id: string): HTMLElement | null {
  const esc =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
  return document.querySelector<HTMLElement>(`[data-wb-window-id="${esc}"]`);
}

const FALLBACK_MIN_SIZE: Size = { w: 320, h: 240 };

function resolvePairMinSizes(
  windows: Record<string, WorkbenchWindow>,
  leftId: string,
  rightId: string,
): { leftMinSize?: Size; rightMinSize?: Size } {
  const leftWin = windows[leftId];
  const rightWin = windows[rightId];
  return {
    leftMinSize: leftWin
      ? (appRegistry.get(leftWin.typeId)?.minSize ?? FALLBACK_MIN_SIZE)
      : undefined,
    rightMinSize: rightWin
      ? (appRegistry.get(rightWin.typeId)?.minSize ?? FALLBACK_MIN_SIZE)
      : undefined,
  };
}

/** 按 ratio 直写左右窗与中缝自身 DOM（过程帧 0 React，中缝把手与百分比实时跟手） */
function applyRatioToDom(
  leftEl: HTMLElement | null,
  rightEl: HTMLElement | null,
  ratio: number,
  margin: number,
  dividerEl: HTMLElement | null = null,
  leftId?: string,
  rightId?: string,
): void {
  const state = useWindowStore.getState();
  const desktop = state.desktopSize;
  const { leftMinSize, rightMinSize } =
    leftId && rightId
      ? resolvePairMinSizes(state.windows, leftId, rightId)
      : { leftMinSize: undefined, rightMinSize: undefined };
  const left = computeTiledFrame('tiled-left', {
    desktopSize: desktop,
    margin,
    ratio,
    minSize: leftMinSize,
    peerMinSize: rightMinSize,
  });
  const right = computeTiledFrame('tiled-right', {
    desktopSize: desktop,
    margin,
    ratio,
    minSize: rightMinSize,
    peerMinSize: leftMinSize,
  });
  if (leftEl && left) {
    leftEl.style.left = `${left.x}px`;
    leftEl.style.width = `${left.w}px`;
  }
  if (rightEl && right) {
    rightEl.style.left = `${right.x}px`;
    rightEl.style.width = `${right.w}px`;
  }
  if (dividerEl && left) {
    const availW = Math.max(0, desktop.w - Math.max(0, margin) * 3);
    const centerX = left.x + left.w + margin / 2;
    const pct = availW > 0
      ? Math.round((left.w / availW) * 100)
      : Math.round(ratio * 100);
    dividerEl.style.left = `${centerX - 4}px`;
    dividerEl.setAttribute('data-split-ratio', String(pct));
    dividerEl.setAttribute('aria-valuenow', String(pct));
    const badge = dividerEl.querySelector<HTMLElement>(
      '[data-testid="wb-tiling-split-indicator"] > span:last-child',
    );
    if (badge) {
      const nextText = `${pct}%`;
      if (badge.childNodes.length === 1 && badge.firstChild?.nodeType === 3) {
        badge.firstChild.nodeValue = nextText;
      } else {
        badge.textContent = nextText;
      }
    }
  }
}

function lockDomPointerEvents(
  leftEl: HTMLElement | null,
  rightEl: HTMLElement | null,
): DomPointerLock {
  const lock = {
    left: leftEl?.style.pointerEvents ?? null,
    right: rightEl?.style.pointerEvents ?? null,
  };
  if (leftEl) leftEl.style.pointerEvents = 'none';
  if (rightEl) rightEl.style.pointerEvents = 'none';
  return lock;
}

function restoreDomPointerEvents(
  leftEl: HTMLElement | null,
  rightEl: HTMLElement | null,
  lock: DomPointerLock,
): void {
  if (leftEl && lock.left !== null && !leftEl.hasAttribute('data-minimized')) leftEl.style.pointerEvents = lock.left;
  if (rightEl && lock.right !== null && !rightEl.hasAttribute('data-minimized')) rightEl.style.pointerEvents = lock.right;
}

export function useTilingDivider(
  leftId: string,
  rightId: string,
  options?: UseTilingDividerOptions,
): UseTilingDividerResult {
  const key = tilingPairKey(leftId, rightId);
  const ratio = useWindowStore((s) => clampTilingRatio(s.tilingRatios[key] ?? 0.5));
  const desktop = useWindowStore((s) => s.desktopSize);

  const keyRef = useRef(key);
  keyRef.current = key;
  const leftIdRef = useRef(leftId);
  leftIdRef.current = leftId;
  const rightIdRef = useRef(rightId);
  rightIdRef.current = rightId;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const dragRef = useRef<DividerDrag | null>(null);
  const settleRef = useRef<SettleAnim | null>(null);
  const lastClickRef = useRef<LastClick | null>(null);

  const handlers = useMemo(() => {
    const readRatio = (targetKey: string): number =>
      clampTilingRatio(useWindowStore.getState().tilingRatios[targetKey] ?? 0.5);

    const clampForPair = (
      rawRatio: number,
      pair: Pick<DividerPairSnapshot, 'leftId' | 'rightId' | 'margin'>,
    ): number => {
      const s = useWindowStore.getState();
      const { leftMinSize, rightMinSize } = resolvePairMinSizes(
        s.windows,
        pair.leftId,
        pair.rightId,
      );
      return clampTilingRatioForPair(
        rawRatio,
        s.desktopSize.w,
        pair.margin,
        leftMinSize,
        rightMinSize,
      );
    };

    // Cleanup may run after React has committed a different layout. A former
    // singleton goes back to 50%, while the new pair owns its own geometry.
    const restoreGeometry = (pair: DividerPairSnapshot) => {
      const { windows } = useWindowStore.getState();
      const { leftId, rightId, leftEl, rightEl, dividerEl, margin } = pair;
      const active = getActiveTilingPair(windows);
      if (active?.key !== pair.key && (windows[leftId] || windows[rightId])) {
        const restoreLeft = windows[leftId]?.displayMode === 'tiled-left' && active?.left.id !== leftId;
        const restoreRight = windows[rightId]?.displayMode === 'tiled-right' && active?.right.id !== rightId;
        applyRatioToDom(restoreLeft ? leftEl : null, restoreRight ? rightEl : null, 0.5, margin);
        return;
      }
      applyRatioToDom(leftEl, rightEl, readRatio(pair.key), margin, dividerEl, leftId, rightId);
    };

    const stopSettle = (restorePersisted = false) => {
      const settle = settleRef.current;
      if (!settle) return;
      if (settle.rafId !== 0) cancelAnimationFrame(settle.rafId);
      settleRef.current = null;
      restoreDomPointerEvents(
        settle.leftEl,
        settle.rightEl,
        settle.pointerLock,
      );
      if (restorePersisted) restoreGeometry(settle);
    };

    const writeRatio = (targetKey: string, next: number) => {
      const s = useWindowStore.getState();
      const cur = s.tilingRatios[targetKey] ?? 0.5;
      if (next !== cur) s.setTilingRatio(targetKey, next);
    };

    const currentPair = (): DividerPairSnapshot => ({
      key: keyRef.current,
      leftId: leftIdRef.current,
      rightId: rightIdRef.current,
      leftEl: queryWindowEl(leftIdRef.current),
      rightEl: queryWindowEl(rightIdRef.current),
      dividerEl: document.querySelector<HTMLElement>('[data-wb-tiling-divider]'),
      margin: optionsRef.current?.margin ?? DEFAULT_TILE_MARGIN,
    });

    const settleTo = (
      fromRatio: number,
      target: number,
      pair: DividerPairSnapshot = currentPair(),
    ) => {
      stopSettle();
      const to = clampForPair(target, pair);
      const from = clampForPair(fromRatio, pair);
      const { leftEl, rightEl, dividerEl, margin, leftId: pairLeftId, rightId: pairRightId } = pair;
      if (from === to || prefersReducedMotion()) {
        applyRatioToDom(leftEl, rightEl, to, margin, dividerEl, pairLeftId, pairRightId);
        writeRatio(pair.key, to);
        return;
      }
      const pointerLock = lockDomPointerEvents(leftEl, rightEl);
      const anim: SettleAnim = {
        rafId: 0,
        from,
        to,
        startMs: performance.now(),
        key: pair.key,
        leftId: pairLeftId,
        rightId: pairRightId,
        leftEl,
        rightEl,
        dividerEl,
        margin,
        pointerLock,
      };
      settleRef.current = anim;
      // settle 期继续锁内容命中，避免缓动中途点穿
      applyRatioToDom(leftEl, rightEl, from, margin, dividerEl, pairLeftId, pairRightId);
      const step = (now: number) => {
        if (settleRef.current !== anim) return;
        const t = Math.min(1, (now - anim.startMs) / SETTLE_DURATION_MS);
        const next = anim.from + (anim.to - anim.from) * easeOutCubic(t);
        applyRatioToDom(
          leftEl,
          rightEl,
          t >= 1 ? anim.to : next,
          margin,
          dividerEl,
          pairLeftId,
          pairRightId,
        );
        if (t >= 1) {
          settleRef.current = null;
          restoreDomPointerEvents(leftEl, rightEl, pointerLock);
          writeRatio(pair.key, anim.to);
          return;
        }
        anim.rafId = requestAnimationFrame(step);
      };
      anim.rafId = requestAnimationFrame(step);
    };

    const rawRatioFromClientX = (clientX: number): number | null => {
      const s = useWindowStore.getState();
      const desktopW = s.desktopSize.w;
      if (desktopW <= 0) return null;
      const offsetX = optionsRef.current?.getDesktopOffset?.().x ?? 0;
      return (clientX - offsetX) / desktopW;
    };

    const applyPoint = (clientX: number) => {
      const drag = dragRef.current;
      if (!drag) return;
      const raw = rawRatioFromClientX(clientX);
      if (raw === null) return;
      drag.lastRawRatio = raw;
      drag.lastClientX = clientX;
      if (Math.abs(clientX - drag.startClientX) > CLICK_MOVE_TOLERANCE_PX) {
        drag.moved = true;
      }
      if (!drag.moved) return;
      const next = softClampTilingRatio(raw);
      drag.lastSoftRatio = next;
      // 过程帧：直写左右窗与中缝 DOM，不进 store（避免两侧窗口整树重渲染）
      applyRatioToDom(
        drag.leftEl,
        drag.rightEl,
        next,
        drag.margin,
        drag.dividerEl,
        drag.leftId,
        drag.rightId,
      );
    };

    const processFrame = () => {
      const drag = dragRef.current;
      if (!drag) return;
      drag.rafId = 0;
      if (drag.pendingClientX !== null) {
        const x = drag.pendingClientX;
        drag.pendingClientX = null;
        applyPoint(x);
      }
    };

    const teardown = () => {
      const drag = dragRef.current;
      if (!drag) return;
      if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      drag.captureTarget?.removeEventListener('lostpointercapture', onLostCapture as EventListener);
      if (drag.captureTarget && typeof drag.captureTarget.releasePointerCapture === 'function') {
        try {
          drag.captureTarget.releasePointerCapture(drag.pointerId);
        } catch {
          // 已自动释放
        }
      }
      drag.releaseCursor();
      restoreDomPointerEvents(drag.leftEl, drag.rightEl, drag.pointerLock);
      setActiveClass(drag.captureTarget, false);
      dragRef.current = null;
    };

    const abortDragToPersisted = () => {
      const drag = dragRef.current;
      if (!drag) return;
      teardown();
      restoreGeometry(drag);
    };

    const cancelDrag = () => {
      const drag = dragRef.current;
      if (!drag) return;
      const startRatio = drag.startRatio;
      const { leftEl, rightEl, dividerEl, margin, leftId: dragLeftId, rightId: dragRightId } = drag;
      teardown();
      stopSettle();
      // 回退：先 DOM 回起始，再写 store（store 会驱动 React 与 DOM 对齐）
      applyRatioToDom(leftEl, rightEl, startRatio, margin, dividerEl, dragLeftId, dragRightId);
      writeRatio(drag.key, startRatio);
    };

    const onWindowBlur = () => {
      if (dragRef.current) cancelDrag();
    };

    const onLostCapture = (e: Event) => {
      const drag = dragRef.current;
      if (!drag) return;
      const pid = (e as PointerEvent).pointerId;
      if (pid != null && pid !== drag.pointerId) return;
      cancelDrag();
    };

    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      drag.pendingClientX = e.clientX;
      if (drag.rafId === 0) drag.rafId = requestAnimationFrame(processFrame);
    };

    const onUp = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (drag.rafId !== 0) {
        cancelAnimationFrame(drag.rafId);
        drag.rafId = 0;
      }
      // pointerup is newer than a coalesced move, even if no frame has run.
      applyPoint(e.clientX);

      const wasClick = !drag.moved;
      const clientX = drag.lastClientX;
      const rawForSettle = drag.lastRawRatio;
      const softForCommit = drag.lastSoftRatio;
      const pair: DividerPairSnapshot = {
        key: drag.key,
        leftId: drag.leftId,
        rightId: drag.rightId,
        leftEl: drag.leftEl,
        rightEl: drag.rightEl,
        dividerEl: drag.dividerEl,
        margin: drag.margin,
      };
      teardown();

      if (wasClick) {
        const prev = lastClickRef.current;
        const now = performance.now();
        if (
          prev &&
          prev.key === pair.key &&
          now - prev.timeMs <= DBLCLICK_MS &&
          Math.abs(clientX - prev.clientX) <= CLICK_MOVE_TOLERANCE_PX
        ) {
          lastClickRef.current = null;
          const cur = clampTilingRatio(
            useWindowStore.getState().tilingRatios[pair.key] ?? 0.5,
          );
          settleTo(cur, 0.5, pair);
          return;
        }
        lastClickRef.current = { timeMs: now, clientX, key: pair.key };
        // 单击不改比例（避免点按中缝误写 store）
        return;
      }

      lastClickRef.current = null;
      // 松手：DOM settle 软区 → 硬约束（含双侧 minSize 可行边界），末帧才写 store
      settleTo(softForCommit, clampForPair(rawForSettle, pair), pair);
    };

    const onCancel = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      cancelDrag();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!dragRef.current || e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      cancelDrag();
    };

    const onPointerDown = (e: React.PointerEvent) => {
      if (dragRef.current) return;
      if (e.button != null && e.button > 0) return;
      stopSettle(true);
      const s = useWindowStore.getState();
      const target = e.currentTarget as Element;
      const dividerEl = target instanceof HTMLElement ? target : null;
      if (target && typeof target.setPointerCapture === 'function') {
        try {
          target.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
      const startRaw = rawRatioFromClientX(e.clientX) ?? 0.5;
      const startRatio = clampTilingRatio(s.tilingRatios[keyRef.current] ?? 0.5);
      const margin = optionsRef.current?.margin ?? DEFAULT_TILE_MARGIN;
      setActiveClass(target, true);
      const leftEl = queryWindowEl(leftIdRef.current);
      const rightEl = queryWindowEl(rightIdRef.current);
      const releaseCursor = lockWorkbenchCursor('col-resize');
      dragRef.current = {
        pointerId: e.pointerId,
        captureTarget: target,
        startRatio,
        startClientX: e.clientX,
        lastClientX: e.clientX,
        moved: false,
        rafId: 0,
        pendingClientX: null,
        lastRawRatio: startRaw,
        lastSoftRatio: startRatio,
        leftEl,
        rightEl,
        dividerEl,
        releaseCursor,
        pointerLock: lockDomPointerEvents(leftEl, rightEl),
        key: keyRef.current,
        leftId: leftIdRef.current,
        rightId: rightIdRef.current,
        margin,
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
      target?.addEventListener('lostpointercapture', onLostCapture as EventListener);
      e.preventDefault();
    };

    const onDividerKeyDown = (e: React.KeyboardEvent) => {
      if (dragRef.current || e.target !== e.currentTarget) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      stopSettle(true);
      const pair = currentPair();
      const cur = clampForPair(readRatio(pair.key), pair);
      const step = e.shiftKey ? 4 * KEYBOARD_RATIO_STEP : KEYBOARD_RATIO_STEP;
      const delta = e.key === 'ArrowLeft' ? -step : step;
      writeRatio(pair.key, clampForPair(cur + delta, pair));
    };

    const rebindPair = () => {
      abortDragToPersisted();
      stopSettle(true);
      lastClickRef.current = null;

      const pair = currentPair();
      applyRatioToDom(
        pair.leftEl,
        pair.rightEl,
        readRatio(pair.key),
        pair.margin,
        pair.dividerEl,
        pair.leftId,
        pair.rightId,
      );
    };

    return {
      onPointerDown,
      onKeyDown: onDividerKeyDown,
      onWindowBlur,
      teardown: () => {
        stopSettle(true);
        abortDragToPersisted();
      },
      rebindPair,
    };
  }, []);

  useEventRegistry(
    [{ target: 'window', type: 'blur', listener: handlers.onWindowBlur }],
    [handlers],
  );

  useLayoutEffect(() => {
    handlers.rebindPair();
  }, [handlers, key, leftId, rightId, desktop.w, desktop.h, options?.margin]);

  useEffect(() => {
    return () => {
      handlers.teardown();
    };
  }, [handlers]);

  return {
    onPointerDown: handlers.onPointerDown,
    onKeyDown: handlers.onKeyDown,
    ratio,
    isDragging: () => dragRef.current !== null,
  };
}
