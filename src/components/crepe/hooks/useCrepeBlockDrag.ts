import { extendToBlock } from '../plugins/blockSelection/gutter';
/**
 * Crepe 编辑器块拖拽 Hook
 * 使用 Pointer Events 替代原生 HTML5 Drag & Drop API
 * 解决 Tauri WebView 下原生拖拽失效的问题
 *
 * 关键设计：
 * 1. 在 wrapper 上捕获 pointer，而不是在 block handle 元素上
 * 2. 定位一律基于被拖块/内容列的真实 rect（兼容缩放与窄边距），不用魔法数
 * 3. 拖拽预览为克隆块的半透明幽灵卡（简洁风格），源块淡化留在文档中
 * 4. 边缘自动滚动使用二次加速曲线；Escape / pointercancel / 窗口失焦可取消拖拽
 */

import { useCallback, useRef, useEffect, useState } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { setDragSource } from '../plugins/blockSelection/dragSource';
import { CREPE_OPEN_BLOCK_MENU_EVENT } from '../plugins/blockSelection/events';
import type { Crepe } from '@milkdown/crepe';
import { hoveredBlockTargets, isBlockTargetCurrent, resolveBlockHandleTarget, type BlockTarget } from '../blockTarget';
import { resolveCrepeEditorView } from '../crepeViewAccess';
import { moveCrepeBlocks } from '../blockMenuCommands';
import { resolveCrepeBlockDrop, type CrepeBlockDrop } from '../blockDrop';
import { canEditCrepeView } from '../commandRegistry';
import i18next from 'i18next';

export interface BlockDragState {
  isDragging: boolean;
  sourcePos: number;
  sourceNode: any;
  sourceTarget: BlockTarget;
  targetInsertPos: number;
  insertBefore: boolean;
  draggedElement: HTMLElement | null;
  /** 拖拽预览的位置 */
  previewPosition: { x: number; y: number } | null;
}

export interface UseCrepeBlockDragOptions {
  crepeRef: React.MutableRefObject<Crepe | null>;
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
  wrapperRef: React.MutableRefObject<HTMLDivElement | null>;
  dropIndicatorRef: React.MutableRefObject<HTMLDivElement | null>;
  enabled?: boolean;
}

export interface UseCrepeBlockDragReturn {
  /** 当前拖拽状态 */
  dragState: BlockDragState | null;
  /** 绑定到 wrapper 的事件处理器 */
  handlers: {
    onPointerDown: (e: React.PointerEvent) => void;
    onPointerMove: (e: React.PointerEvent) => void;
    onPointerUp: (e: React.PointerEvent) => void;
  };
  /** 清理拖拽状态 */
  cleanup: () => void;
}

const DRAG_THRESHOLD = 8; // 最小拖拽距离阈值
const GHOST_MIN_WIDTH = 180;
const GHOST_MAX_WIDTH = 332;
const GHOST_MAX_CONTENT_HEIGHT = 120;
const AUTOSCROLL_EDGE = 56; // 距滚动容器上下边缘触发自动滚动的区域高度
const AUTOSCROLL_MAX_SPEED = 22; // px / frame

/**
 * 基于 Pointer Events 的块拖拽实现
 * 完全不依赖原生 HTML5 Drag & Drop API
 */
export function useCrepeBlockDrag(options: UseCrepeBlockDragOptions): UseCrepeBlockDragReturn {
  const { crepeRef, wrapperRef, dropIndicatorRef, enabled = true } = options;

  const [dragState, setDragState] = useState<BlockDragState | null>(null);
  const dragStateRef = useRef<BlockDragState | null>(null);

  // 拖拽过程中的状态（使用 ref 避免闭包问题）
  const pointerStartPos = useRef<{ x: number; y: number } | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const isDraggingRef = useRef(false);
  const blockHandleRef = useRef<Element | null>(null);
  const pressedTarget = useRef<BlockTarget | null>(null);
  const previousDrop = useRef<CrepeBlockDrop | null>(null);
  const previousCursor = useRef<{ value: string; priority: string } | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const ghostElementRef = useRef<HTMLElement | null>(null);
  const ghostSize = useRef({ width: 0, height: 0 });
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const autoScrollFrameRef = useRef<number | null>(null);

  const getView = useCallback(() => resolveCrepeEditorView(crepeRef.current), [crepeRef]);

  const getProseMirrorElement = useCallback((): HTMLElement | null => {
    return wrapperRef.current?.querySelector('.ProseMirror') as HTMLElement | null;
  }, [wrapperRef]);

  /**
   * 隐藏 drop indicator
   */
  const hideDropIndicator = useCallback(() => {
    const indicator = dropIndicatorRef.current;
    if (indicator) {
      delete indicator.dataset.visible;
      delete indicator.dataset.dropValid;
      delete indicator.dataset.dropKind;
    }
  }, [dropIndicatorRef]);

  /** 命中和落点线使用同一帧坐标；释放时同步刷新最后一个尚未渲染的事件。 */
  const applyDropTarget = useCallback((clientY: number) => {
    const view = getView();
    const wrapper = wrapperRef.current;
    const source = dragStateRef.current?.sourceTarget;
    if (dragStateRef.current) dragStateRef.current.targetInsertPos = -1;
    if (!view || !wrapper || !source || !isBlockTargetCurrent(view, source)) {
      hideDropIndicator();
      return;
    }

    const drop = resolveCrepeBlockDrop(view, source, { x: lastPointerRef.current?.x ?? 0, y: clientY }, previousDrop.current);
    previousDrop.current = drop;
    if (!drop || !drop.valid || !canEditCrepeView(view)) {
      hideDropIndicator();
      return;
    }
    if (dragStateRef.current) {
      dragStateRef.current.targetInsertPos = drop.valid ? drop.pos : -1;
      dragStateRef.current.insertBefore = drop.kind === 'before';
    }

    const indicator = dropIndicatorRef.current;
    if (indicator) {
      const wrapperRect = wrapper.getBoundingClientRect();
      const blockRect = drop.rect;
      const y = (drop.kind === 'before' ? blockRect.top : blockRect.bottom) - wrapperRect.top;
      indicator.dataset.dropKind = drop.kind;
      indicator.dataset.dropValid = String(drop.valid);
      indicator.title = drop.kind === 'inside' ? i18next.t('notes:blockDrop.inside', { defaultValue: '移入容器；持久链接仅适用于顶层块' })
        : i18next.t('notes:blockDrop.move', { defaultValue: '移动到此处' });
      const inset = drop.kind === 'inside' ? Math.min(20, blockRect.width / 4) : 0;
      indicator.style.top = '0px';
      indicator.style.left = `${blockRect.left - wrapperRect.left + inset}px`;
      indicator.style.width = `${blockRect.width - inset}px`;
      indicator.style.transform = `translate3d(0, ${y - 1}px, 0)`;
      indicator.dataset.visible = 'true';
    }
  }, [getView, wrapperRef, hideDropIndicator, dropIndicatorRef]);

  /**
   * 执行块移动操作
   */
  const executeBlockMove = useCallback((source: BlockTarget, targetPos: number) => {
    const view = getView();
    return view && canEditCrepeView(view) ? moveCrepeBlocks(view, source, targetPos) : false;
  }, [getView]);

  /**
   * 移除拖拽幽灵预览
   */
  const removeDragGhost = useCallback(() => {
    if (ghostElementRef.current) {
      ghostElementRef.current.remove();
      ghostElementRef.current = null;
    }
  }, []);

  /** 松手时短暂收缩淡出，给用户明确的“已放置”反馈；取消路径仍立即清理。 */
  const settleDragGhost = useCallback(() => {
    const ghost = ghostElementRef.current;
    if (!ghost) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      removeDragGhost();
      return;
    }
    const currentTransform = ghost.style.transform;
    try {
      const animation = ghost.animate(
        [
          { transform: currentTransform, opacity: 0.85 },
          { transform: `${currentTransform} scale(0.985)`, opacity: 0 },
        ],
        { duration: 95, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
      );
      const onFinish = () => {
        if (ghostElementRef.current === ghost) removeDragGhost();
      };
      animation.finished.then(onFinish, onFinish);
    } catch {
      removeDragGhost();
    }
  }, [removeDragGhost]);

  /**
   * 创建 简洁风格的半透明块幽灵预览：克隆被拖块内容、限制宽高、
   * 底部渐隐裁剪。克隆容器借用 milkdown / ProseMirror 类名以复用既有
   * 排版样式，纯 cloneNode 成本低（不做逐属性 computed style 拷贝）。
   */
  const createDragGhost = useCallback((elements: HTMLElement[], count: number, clientX: number, clientY: number) => {
    removeDragGhost();

    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    const rect = elements[0].getBoundingClientRect();
    const width = Math.min(window.innerWidth - 28, Math.max(GHOST_MIN_WIDTH, Math.min(rect.width + 24, GHOST_MAX_WIDTH)));
    // Offset the preview from the pointer so it never covers the drop line.


    const ghost = document.createElement('div');
    // 根节点带上 crepe-editor-wrapper 类：幽灵挂到 body 后仍能命中
    // `.crepe-editor-wrapper .milkdown` 等作用域选择器与 --crepe-* 变量
    ghost.className = 'crepe-editor-wrapper crepe-drag-ghost';
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    // 定位属性用 important 防御样式表覆盖；视觉属性走设计 token
    ghost.style.setProperty('position', 'fixed', 'important');
    ghost.style.setProperty('left', '0', 'important');
    ghost.style.setProperty('top', '0', 'important');
    ghost.style.setProperty('margin', '0', 'important');
    // 覆盖 .crepe-editor-wrapper 基础规则的 min-height:300px
    ghost.style.setProperty('min-height', '0', 'important');
    ghost.style.setProperty('pointer-events', 'none', 'important');
    ghost.style.setProperty('z-index', '9999', 'important');
    ghost.style.width = `${width}px`;
    ghost.style.boxSizing = 'border-box';
    ghost.dataset.count = String(count);
    if (count > 1) {
      const badge = document.createElement('span');
      badge.className = 'crepe-drag-count';
      badge.textContent = String(count);
      ghost.appendChild(badge);
    }
    ghost.style.willChange = 'transform';
    ghost.style.transform = `translate3d(${clientX + 14}px, ${clientY + 16}px, 0)`;

    // 借用编辑器类名让克隆内容套用既有排版；布局相关属性内联复位
    const scope = document.createElement('div');
    scope.className = 'milkdown';
    scope.style.setProperty('padding', '0', 'important');
    scope.style.setProperty('margin', '0', 'important');
    scope.style.setProperty('background', 'transparent', 'important');

    const content = document.createElement('div');
    content.className = 'ProseMirror';
    content.setAttribute('contenteditable', 'false');
    content.style.setProperty('min-height', '0', 'important');
    content.style.setProperty('padding', '0', 'important');
    content.style.setProperty('margin', '0', 'important');
    content.style.maxHeight = `${GHOST_MAX_CONTENT_HEIGHT}px`;
    content.style.overflow = 'hidden';
    // Bound the preview work, even for a whole-document selection. The
    // count and dimmed originals always describe the complete action.
    let height = 0;
    for (const element of elements) {
      const bounds = element.getBoundingClientRect();
      height += bounds.height;
      let clone: HTMLElement;
      if (bounds.height > 480 && element.textContent?.trim()) {
        clone = document.createElement('p');
        clone.textContent = element.textContent.trim().slice(0, 150) + '…';
      } else {
        clone = element.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('script,iframe,video,audio,object,embed,.cm-tooltip,.milkdown-toolbar,button').forEach(n => n.remove());
        clone.querySelectorAll('[id], [contenteditable], [autofocus]').forEach(n => {
          n.removeAttribute('id');
          n.removeAttribute('contenteditable');
          n.removeAttribute('autofocus');
        });
        clone.classList.remove('ProseMirror-selectednode', 'ds-block-selected', 'selected');
        clone.removeAttribute('contenteditable');
        clone.removeAttribute('id');
        clone.style.setProperty('margin', '0', 'important');
        clone.style.setProperty('opacity', '1', 'important');
      }
      content.appendChild(clone);
    }
    if (height > GHOST_MAX_CONTENT_HEIGHT || elements.length < count) {
      content.style.maskImage = 'linear-gradient(to bottom, black 73%, transparent)';
    }
    scope.appendChild(content);
    ghost.appendChild(scope);
    // 挂到 body 而非 wrapper：wrapper 可能位于带 transform 的移动端滑动轨道内，
    // position:fixed 会相对轨道定位导致幽灵跟手错位；样式作用域由根节点类名保留
    document.body.appendChild(ghost);
    ghostElementRef.current = ghost;
    ghostSize.current = { width, height: ghost.offsetHeight };
  }, [wrapperRef, removeDragGhost]);

  /**
   * 更新拖拽幽灵位置（transform 合成层移动，不触发布局）
   */
  const updateDragGhost = useCallback((clientX: number, clientY: number) => {
    const ghost = ghostElementRef.current;
    if (!ghost) return;
    const { width, height } = ghostSize.current;
    const x = Math.max(8, Math.min(clientX + 14, window.innerWidth - width - 8));
    // Clamp continuously at the bottom edge. Flipping the preview above the
    // pointer caused a whole-card jump on every one-pixel reversal.
    const y = Math.max(8, Math.min(clientY + 16, window.innerHeight - height - 8));
    ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }, []);

  const applyBodyCursor = useCallback(() => {
    previousCursor.current = {
      value: document.body.style.getPropertyValue('cursor'),
      priority: document.body.style.getPropertyPriority('cursor'),
    };
    document.body.style.setProperty('cursor', 'grabbing', 'important');
  }, []);

  const restoreBodyCursor = useCallback(() => {
    const cursor = previousCursor.current;
    if (!cursor) return;
    document.body.style.setProperty('cursor', cursor.value, cursor.priority);
    previousCursor.current = null;
  }, []);

  /** 找到编辑器所在的第一个可滚动祖先，用于边缘自动滚动 */
  const findScrollContainer = useCallback((): HTMLElement | null => {
    let el: HTMLElement | null = getProseMirrorElement();
    while (el) {
      if (el.scrollHeight > el.clientHeight + 1) {
        const { overflowY } = getComputedStyle(el);
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
          return el;
        }
      }
      el = el.parentElement;
    }
    return (document.scrollingElement as HTMLElement | null) ?? null;
  }, [getProseMirrorElement]);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current !== null) {
      cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = null;
    }
  }, []);

  /** 自动滚动帧：二次加速曲线，越贴近边缘滚得越快；滚动后重算落点 */
  const autoScrollTick = useCallback(() => {
    autoScrollFrameRef.current = null;
    if (!isDraggingRef.current) return;

    const container = scrollContainerRef.current;
    const pointer = lastPointerRef.current;
    if (container && pointer) {
      const isRoot = container === document.scrollingElement
        || container === document.documentElement
        || container === document.body;
      let top: number;
      let bottom: number;
      if (isRoot) {
        top = 0;
        bottom = window.innerHeight;
      } else {
        const rect = container.getBoundingClientRect();
        top = rect.top;
        bottom = rect.bottom;
      }

      let delta = 0;
      const topDistance = pointer.y - top;
      const bottomDistance = bottom - pointer.y;
      if (topDistance < AUTOSCROLL_EDGE) {
        const t = Math.min(1, Math.max(0, (AUTOSCROLL_EDGE - topDistance) / AUTOSCROLL_EDGE));
        delta = -Math.ceil(AUTOSCROLL_MAX_SPEED * t * t);
      } else if (bottomDistance < AUTOSCROLL_EDGE) {
        const t = Math.min(1, Math.max(0, (AUTOSCROLL_EDGE - bottomDistance) / AUTOSCROLL_EDGE));
        delta = Math.ceil(AUTOSCROLL_MAX_SPEED * t * t);
      }

      const previous = container.scrollTop;
      if (delta !== 0) container.scrollTop = previous + delta;
      applyDropTarget(pointer.y);
      updateDragGhost(pointer.x, pointer.y);
      // Only keep ticking while the edge is actually scrolling.
      if (container.scrollTop !== previous) {
        autoScrollFrameRef.current = requestAnimationFrame(autoScrollTick);
      }
    }
  }, [applyDropTarget, updateDragGhost]);

  const startAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current === null) {
      autoScrollFrameRef.current = requestAnimationFrame(() => autoScrollTick());
    }
  }, [autoScrollTick]);

  const releasePointerCaptureIfAny = useCallback(() => {
    const wrapper = wrapperRef.current;
    const pointerId = pointerIdRef.current;
    if (wrapper && pointerId !== null) {
      try {
        if (wrapper.hasPointerCapture(pointerId)) {
          wrapper.releasePointerCapture(pointerId);
        }
      } catch {
        // 忽略
      }
    }
  }, [wrapperRef]);

  /**
   * 开始拖拽
   */
  const startDrag = useCallback((nodeInfo: BlockTarget, clientX: number, clientY: number) => {
    if (!enabled) return;

    const view = getView();
    if (!view || !canEditCrepeView(view) || !isBlockTargetCurrent(view, nodeInfo)) return;

    // nodeDOM 同步可得，无需等待选中态渲染帧
    const elements: HTMLElement[] = [];
    let at = nodeInfo.pos;
    for (const node of nodeInfo.nodes.slice(0, 3)) {
      const element = view.nodeDOM(at);
      if (!(element instanceof HTMLElement)) return;
      elements.push(element);
      at += node.nodeSize;
    }
    if (!elements.length) return;
    const draggedElement = elements[0];
    createDragGhost(elements, nodeInfo.nodes.length, clientX, clientY);
    updateDragGhost(clientX, clientY);
    setDragSource(view, nodeInfo);

    const state: BlockDragState = {
      isDragging: true,
      sourcePos: nodeInfo.pos,
      sourceNode: nodeInfo.nodes[0],
      sourceTarget: nodeInfo,
      targetInsertPos: -1,
      insertBefore: true,
      draggedElement,
      previewPosition: { x: clientX, y: clientY },
    };

    dragStateRef.current = state;
    setDragState(state);
    isDraggingRef.current = true;
    lastPointerRef.current = { x: clientX, y: clientY };
    scrollContainerRef.current = findScrollContainer();

    // 设置 data-dragging 属性，用于隐藏浮动工具栏
    const wrapper = wrapperRef.current;
    if (wrapper) {
      wrapper.dataset.dragging = 'true';
    }
    applyBodyCursor();

    startAutoScroll();
  }, [
    enabled,
    getView,
    createDragGhost,
    updateDragGhost,
    findScrollContainer,
    wrapperRef,
    applyBodyCursor,
    startAutoScroll,
  ]);

  const resetInteractionRefs = useCallback(() => {
    dragStateRef.current = null;
    setDragState(null);
    isDraggingRef.current = false;
    pointerStartPos.current = null;
    lastPointerRef.current = null;
    blockHandleRef.current = null;
    pressedTarget.current = null;
    previousDrop.current = null;
    pointerIdRef.current = null;
    scrollContainerRef.current = null;
  }, []);

  /**
   * 清理函数（含取消拖拽路径：Escape / pointercancel / 窗口失焦 / 卸载）
   */
  const finish = useCallback((moved: boolean) => {
    stopAutoScroll();
    releasePointerCaptureIfAny();
    restoreBodyCursor();
    const source = dragStateRef.current?.sourceTarget;
    if (source) setDragSource(source.view, null);
    hideDropIndicator();
    if (moved) settleDragGhost();
    else removeDragGhost();
    const wrapper = wrapperRef.current;
    if (wrapper) delete wrapper.dataset.dragging;
    resetInteractionRefs();
  }, [stopAutoScroll, releasePointerCaptureIfAny, restoreBodyCursor, hideDropIndicator,
    settleDragGhost, removeDragGhost, wrapperRef, resetInteractionRefs]);

  const cleanup = useCallback(() => finish(false), [finish]);

  // The wrapper owns the entire press, including the click path. A captured
  // pointerup is re-targeted to the wrapper, never to its child container.
  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (!enabled || e.button !== 0 || pointerStartPos.current || !(e.target instanceof Element)) return;
    const handle = e.target.closest('.milkdown-block-handle');
    if (!handle) return;
    const operation = e.target.closest('.operation-item');
    if (operation && operation !== handle.querySelectorAll('.operation-item')[1]) return;

    const view = getView();
    const target = view && resolveBlockHandleTarget(view, handle);
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey && view) {
      const head = hoveredBlockTargets.get(handle) ?? target;
      if (extendToBlock(view, head)) view.focus();
      return;
    }
    pointerStartPos.current = { x: e.clientX, y: e.clientY };
    blockHandleRef.current = handle;
    pressedTarget.current = target;
    pointerIdRef.current = e.pointerId;
    try {
      wrapperRef.current?.setPointerCapture?.(e.pointerId);
    } catch {
      // A WebView may already have cancelled this pointer.
      cleanup();
    }
  }, [enabled, wrapperRef, getView, cleanup]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const start = pointerStartPos.current;
    if (!enabled || !start || !pressedTarget.current || e.pointerId !== pointerIdRef.current) return;
    if (!isDraggingRef.current) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_THRESHOLD) return;
      startDrag(pressedTarget.current, e.clientX, e.clientY);
      if (!isDraggingRef.current) cleanup();
      return;
    }
    const drag = dragStateRef.current;
    if (!drag) return;
    if (!isBlockTargetCurrent(drag.sourceTarget.view, drag.sourceTarget)) {
      cleanup();
      return;
    }
    lastPointerRef.current = drag.previewPosition = { x: e.clientX, y: e.clientY };
    startAutoScroll();
  }, [enabled, startDrag, startAutoScroll, cleanup]);

  const onPointerUp = useCallback((e: React.PointerEvent) => {
    const start = pointerStartPos.current;
    if (!start || e.pointerId !== pointerIdRef.current) return;
    const drag = dragStateRef.current;
    if (!drag) {
      const handle = blockHandleRef.current;
      const target = pressedTarget.current;
      cleanup();
      if (enabled && target && handle && Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_THRESHOLD
        && isBlockTargetCurrent(target.view, target)) {
        handle.dispatchEvent(new CustomEvent(CREPE_OPEN_BLOCK_MENU_EVENT,
          { bubbles: true, cancelable: true, detail: target }));
      }
      return;
    }
    let moved = false;
    try {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      applyDropTarget(e.clientY);
      if (enabled && drag.targetInsertPos >= 0) {
        moved = executeBlockMove(drag.sourceTarget, drag.targetInsertPos);
      }
    } finally {
      finish(moved);
    }
  }, [enabled, applyDropTarget, executeBlockMove, cleanup, finish]);

  useEffect(() => {
    if (!enabled) return;
    const wrapper = wrapperRef.current;
    const cancelActiveDrag = () => {
      if (pointerStartPos.current) cleanup();
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (event.type === 'lostpointercapture' && event.target !== wrapper) return;
      if (event.pointerId === pointerIdRef.current) cancelActiveDrag();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!pointerStartPos.current || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return;
      // Never delete the source, undo an earlier edit, or insert text under
      // a live preview. The first edit key cancels only this gesture. Let
      // IME and unrelated platform shortcuts continue after cancellation.
      const command = event.ctrlKey || event.metaKey;
      const edit = ['Delete', 'Backspace', 'Enter', 'Tab'].includes(event.key) ||
        (event.key.length === 1 && (!command || ['z', 'y', 'd', 'x', 'b', 'v', 'i', 'u', 'a'].includes(event.key.toLowerCase())));
      if (!event.isComposing && event.keyCode !== 229 &&
        (event.key === 'Escape' || (isDraggingRef.current && edit))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      cleanup();
    };
    const onBeforeInput = (event: InputEvent) => {
      if (!isDraggingRef.current) return;
      if (!event.isComposing && event.cancelable) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      cleanup();
    };
    const onScroll = () => {
      if (isDraggingRef.current) startAutoScroll();
    };
    wrapper?.addEventListener('lostpointercapture', onPointerCancel);
    const unsubscribe = registerEventEntries([
      { target: 'window', type: 'pointercancel', listener: onPointerCancel },
      { target: 'window', type: 'blur', listener: cancelActiveDrag },
      { target: 'window', type: 'keydown', options: true, listener: onKeyDown },
      ...(wrapper ? [
        { target: wrapper, type: 'compositionstart', options: true, listener: cancelActiveDrag },
        { target: wrapper, type: 'beforeinput', options: true, listener: onBeforeInput as EventListener },
      ] : []),
      { target: 'window', type: 'scroll', options: true, listener: onScroll },
    ]);
    return () => {
      wrapper?.removeEventListener('lostpointercapture', onPointerCancel);
      unsubscribe();
      cleanup();
    };
  }, [enabled, cleanup, wrapperRef, startAutoScroll]);

  return {
    dragState,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
    },
    cleanup,
  };
}

export default useCrepeBlockDrag;
