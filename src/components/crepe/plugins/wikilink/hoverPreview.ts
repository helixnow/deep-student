/**
 * wikilink hover 预览卡片与固定对照小窗（Pinned Floating Reference Cards）：
 * - 悬停已解析链接约 650ms 后（或按住 Cmd/Ctrl / 触屏长按立即触发），在链接旁弹出锚定卡片显示目标笔记标题 + 富文本 Markdown/KaTeX 预览。
 * - 卡片自身支持鼠标移入滚动阅读、一键打开目标笔记、或点击「固定小窗」将其转化为可自由拖拽的屏幕常驻对照卡片（最多同时保留 4 张）。
 */

import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import i18next from 'i18next';

import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

import { loadNoteContent } from './noteContent';
import { renderPreviewMarkdownAsync } from './renderPreviewMarkdown';
import { dispatchOpenNote } from './types';

const CLASS = 'crepe-wikilink-preview';
const PINNED_CLASS = 'crepe-wikilink-preview--pinned';
/** 默认悬停延迟 650ms，避免扫过链接时频闪；按住 Cmd/Ctrl 或传 immediate 可立即弹出 */
export const WIKILINK_PREVIEW_SHOW_DELAY_MS = 650;
const HIDE_DELAY_MS = 220;
const MAX_PINNED_PREVIEW_CARDS = 4;

const HIGHER_LAYER_MODAL_OR_POPUP_SELECTOR = [
  '[role="dialog"]:not([aria-hidden="true"])',
  '[role="alertdialog"]:not([aria-hidden="true"])',
  'dialog[open]',
  '[aria-modal="true"]:not([aria-hidden="true"])',
  '[data-radix-popper-content-wrapper]',
  '.crepe-wikilink-suggest',
  '.crepe-wikilink-candidates',
  '.crepe-wikilink-create-confirm',
  '.crepe-mention-suggest',
  '.crepe-block-menu',
].join(', ');

type PreviewBodyState =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | { kind: 'error' }
  | { kind: 'html'; html: string };

interface ActivePreviewContext {
  noteId: string;
  title: string;
  heading?: string;
  meta?: string;
  body: PreviewBodyState;
}

let card: HTMLDivElement | null = null;
let activeContext: ActivePreviewContext | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let pendingOpen: (() => void) | null = null;
let requestToken = 0;
let currentAnchor: HTMLElement | null = null;
let detachScrollClose: (() => void) | null = null;
let unregisterBackHandler: (() => void) | null = null;
let modifierPressed = false;
let modifierTrackingAttached = false;
let activePreviewHostCount = 0;
let hostCleanupGeneration = 0;

const pinnedCards = new Map<string, HTMLDivElement>();
const pinnedCardDragCleanups = new Map<string, () => void>();

function isTransientCardOpen(): boolean {
  return Boolean(card && card.style.display !== 'none');
}

function isElementVisibleInDocument(el: Element): boolean {
  if (!el.isConnected || el.hasAttribute('hidden')) return false;
  if (el instanceof HTMLElement) {
    if (el.style.display === 'none' || el.style.visibility === 'hidden') return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(el);
      if (computed.display === 'none' || computed.visibility === 'hidden') return false;
    }
  }
  return true;
}

function hasHigherLayerModalOrPopupOpen(): boolean {
  if (typeof document === 'undefined') return false;
  const candidates = document.querySelectorAll(HIGHER_LAYER_MODAL_OR_POPUP_SELECTOR);
  for (const candidate of candidates) {
    if (candidate.classList.contains(PINNED_CLASS)) continue;
    if (isElementVisibleInDocument(candidate)) {
      return true;
    }
  }
  return false;
}

function syncPreviewBackHandler(): void {
  const needsBackHandler = isTransientCardOpen() || pinnedCards.size > 0;
  if (!needsBackHandler) {
    if (unregisterBackHandler) {
      const release = unregisterBackHandler;
      unregisterBackHandler = null;
      release();
    }
    return;
  }
  if (unregisterBackHandler) return;
  unregisterBackHandler = registerBackHandler(() => {
    if (isTransientCardOpen()) {
      hideWikilinkPreviewNow();
      return true;
    }
    if (pinnedCards.size > 0 && !hasHigherLayerModalOrPopupOpen()) {
      const lastKey = Array.from(pinnedCards.keys()).pop();
      if (lastKey) {
        closePinnedWikilinkPreview(lastKey);
        return true;
      }
    }
    return false;
  }, BACK_PRIORITY.overlay);
}

function bringPinnedCardToFront(
  noteId: string,
  cardEl: HTMLDivElement,
  reappendDom = true,
): void {
  if (pinnedCards.get(noteId) === cardEl) {
    pinnedCards.delete(noteId);
    pinnedCards.set(noteId, cardEl);
  }
  if (reappendDom && cardEl.parentElement === document.body && document.body.lastElementChild !== cardEl) {
    document.body.appendChild(cardEl);
  }
}

/**
 * 绑定编辑器宿主实例生命周期：
 * - 单窗笔记切换（React 同一提交周期内旧实例释放、新实例挂载）保持固定卡片存活；
 * - 所有编辑器实例全部卸载后自动回收悬空的瞬态/固定预览卡片与全局监听器。
 */
export function retainWikilinkPreviewHost(): () => void {
  activePreviewHostCount += 1;
  hostCleanupGeneration += 1;
  let released = false;

  return () => {
    if (released) return;
    released = true;
    activePreviewHostCount = Math.max(0, activePreviewHostCount - 1);
    if (activePreviewHostCount === 0) {
      const generation = ++hostCleanupGeneration;
      hideWikilinkPreviewNow();
      queueMicrotask(() => {
        if (activePreviewHostCount === 0 && hostCleanupGeneration === generation) {
          hideWikilinkPreviewNow();
          closeAllPinnedWikilinkPreviews();
        }
      });
    }
  };
}

function createActionIconSvg(kind: 'pin' | 'open' | 'close'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(ns, 'path');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');

  if (kind === 'pin') {
    path.setAttribute('d', 'M9.8 2.5L13.5 6.2L11.2 8.5L11.6 11.4L10.4 12.6L7.5 9.7L3.4 13.8M6.3 8.5L4.6 5.6L5.8 4.4L8.7 4.8L11 2.5');
  } else if (kind === 'open') {
    path.setAttribute('d', 'M6.5 3.5H3.8C3.36 3.5 3 3.86 3 4.3V12.2C3 12.64 3.36 13 3.8 13H11.7C12.14 13 12.5 12.64 12.5 12.2V9.5M9.5 3H13V6.5M12.8 3.2L7.5 8.5');
  } else {
    path.setAttribute('d', 'M4 4L12 12M12 4L4 12');
  }

  svg.appendChild(path);
  return svg;
}

function ensureModifierTracking(): void {
  if (modifierTrackingAttached || typeof window === 'undefined') return;
  modifierTrackingAttached = true;

  window.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      const next = event.metaKey || event.ctrlKey;
      const becamePressed = !modifierPressed && next;
      modifierPressed = next;

      // 悬停等待期间按下 Cmd/Ctrl：立即触发已排队的预览（Obsidian 手感）
      if (becamePressed && pendingOpen && showTimer !== null) {
        const trigger = pendingOpen;
        clearTimeout(showTimer);
        showTimer = null;
        pendingOpen = null;
        trigger();
      }

      // 按 Escape 优先关闭瞬态预览卡片；若无瞬态预览且无高层模态框/浮层打开，则关闭最顶层固定卡片（IME 组合态忽略）
      if (!isComposingKeyEvent(event) && !event.defaultPrevented && event.key === 'Escape') {
        if (isTransientCardOpen()) {
          event.preventDefault();
          event.stopPropagation();
          hideWikilinkPreviewNow();
          return;
        }
        if (pinnedCards.size > 0 && !hasHigherLayerModalOrPopupOpen()) {
          const lastKey = Array.from(pinnedCards.keys()).pop();
          if (lastKey) {
            event.preventDefault();
            event.stopPropagation();
            closePinnedWikilinkPreview(lastKey);
          }
        }
      }
    },
    true,
  );

  window.addEventListener(
    'keyup',
    (event: KeyboardEvent) => {
      modifierPressed = event.metaKey || event.ctrlKey;
    },
    true,
  );

  window.addEventListener('blur', () => {
    modifierPressed = false;
  });
}

function ensureCard(): HTMLDivElement {
  if (card) return card;
  const el = document.createElement('div');
  el.className = CLASS;
  el.setAttribute('role', 'tooltip');
  el.style.display = 'none';
  el.style.visibility = 'hidden';
  el.addEventListener('mouseenter', () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  });
  el.addEventListener('mouseleave', () => {
    scheduleHide();
  });
  document.body.appendChild(el);
  card = el;
  return el;
}

function clearTimers(): void {
  if (showTimer !== null) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  pendingOpen = null;
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function attachScrollClose(): void {
  if (detachScrollClose) return;
  const onScroll = (event: Event) => {
    const target = event.target;
    if (target instanceof Node && card?.contains(target)) return;
    hideWikilinkPreviewNow();
  };
  const onResize = () => {
    hideWikilinkPreviewNow();
  };
  const onPointerDownOutside = (event: PointerEvent) => {
    const target = event.target;
    if (target instanceof Node && (card?.contains(target) || currentAnchor?.contains(target))) {
      return;
    }
    hideWikilinkPreviewNow();
  };
  const dispose = registerEventEntries([
    { target: 'window', type: 'scroll', listener: onScroll, options: true },
    { target: 'window', type: 'resize', listener: onResize },
    { target: 'window', type: 'pointerdown', listener: onPointerDownOutside as EventListener, options: true },
  ]);
  detachScrollClose = () => {
    dispose();
    detachScrollClose = null;
  };
}

function scheduleHide(): void {
  if (hideTimer !== null) return;
  hideTimer = setTimeout(() => {
    hideTimer = null;
    hideWikilinkPreviewNow();
  }, HIDE_DELAY_MS);
}

async function positionCard(
  anchor: HTMLElement,
  el: HTMLElement,
  token: number,
): Promise<boolean> {
  const { x, y, placement } = await computePosition(anchor, el, {
    strategy: 'fixed',
    placement: 'bottom-start',
    middleware: [offset(8), flip(), shift({ padding: 8 })],
  });
  if (token !== requestToken || !anchor.isConnected || el.style.display === 'none') {
    return false;
  }
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  if (typeof placement === 'string') {
    const isTop = placement.startsWith('top');
    const isEnd = placement.endsWith('end');
    el.style.transformOrigin = `${isTop ? 'bottom' : 'top'} ${isEnd ? 'right' : 'left'}`;
  }
  el.style.visibility = 'visible';
  return true;
}

function attachDragBehavior(
  headerEl: HTMLElement,
  cardEl: HTMLDivElement,
  noteId: string,
): () => void {
  let dragState: {
    startX: number;
    startY: number;
    origLeft: number;
    origTop: number;
    pointerId?: number;
  } | null = null;
  let disposeDragListeners: (() => void) | null = null;

  const onPointerMove = (event: PointerEvent) => {
    if (!dragState) return;
    if (
      typeof dragState.pointerId === 'number'
      && typeof event.pointerId === 'number'
      && event.pointerId !== dragState.pointerId
    ) {
      return;
    }
    const maxLeft = Math.max(8, window.innerWidth - cardEl.offsetWidth - 8);
    const maxTop = Math.max(8, window.innerHeight - 48);
    const nextLeft = Math.min(maxLeft, Math.max(8, dragState.origLeft + event.clientX - dragState.startX));
    const nextTop = Math.min(maxTop, Math.max(8, dragState.origTop + event.clientY - dragState.startY));
    cardEl.style.left = `${nextLeft}px`;
    cardEl.style.top = `${nextTop}px`;
  };

  const stopDrag = () => {
    if (!dragState && !disposeDragListeners) return;
    const capturedPointerId = dragState?.pointerId;
    dragState = null;
    delete cardEl.dataset.dragging;
    disposeDragListeners?.();
    disposeDragListeners = null;
    if (typeof capturedPointerId === 'number' && typeof headerEl.releasePointerCapture === 'function') {
      try {
        if (headerEl.hasPointerCapture?.(capturedPointerId) ?? true) {
          headerEl.releasePointerCapture(capturedPointerId);
        }
      } catch {
        // Ignore synthetic pointer events without active capture.
      }
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      stopDrag();
    }
  };

  cardEl.addEventListener('pointerdown', (event: PointerEvent) => {
    const target = event.target as HTMLElement | null;
    const onActionBtn = Boolean(target?.closest('button'));
    bringPinnedCardToFront(noteId, cardEl, !onActionBtn);
  });

  headerEl.addEventListener('pointerdown', (event: PointerEvent) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;
    event.preventDefault();
    stopDrag();
    const rect = cardEl.getBoundingClientRect();
    const pointerId = typeof event.pointerId === 'number' ? event.pointerId : undefined;
    dragState = {
      startX: event.clientX,
      startY: event.clientY,
      origLeft: rect.left,
      origTop: rect.top,
      pointerId,
    };
    cardEl.dataset.dragging = 'true';
    // 置顶当前拖动的对照卡片并同步更新 pinnedCards 栈顺序
    bringPinnedCardToFront(noteId, cardEl, true);
    if (typeof pointerId === 'number' && typeof headerEl.setPointerCapture === 'function') {
      try {
        headerEl.setPointerCapture(pointerId);
      } catch {
        // Ignore synthetic PointerEvent in headless tests.
      }
    }
    disposeDragListeners = registerEventEntries([
      { target: 'window', type: 'pointermove', listener: onPointerMove as EventListener },
      { target: 'window', type: 'pointerup', listener: stopDrag },
      { target: 'window', type: 'pointercancel', listener: stopDrag },
      { target: 'window', type: 'blur', listener: stopDrag },
      { target: 'document', type: 'visibilitychange', listener: onVisibilityChange },
    ]);
  });

  return stopDrag;
}

function buildBodyElement(body: PreviewBodyState): HTMLDivElement {
  const content = document.createElement('div');
  content.className = `${CLASS}__body`;
  if (body.kind === 'loading') {
    content.classList.add(`${CLASS}__body--status`);
    content.textContent =
      i18next.t('notes:wikilink.previewLoading', {
        defaultValue: '加载中…',
      }) || '加载中…';
  } else if (body.kind === 'empty') {
    content.classList.add(`${CLASS}__body--status`);
    content.textContent =
      i18next.t('notes:wikilink.previewEmpty', {
        defaultValue: '（空笔记）',
      }) || '（空笔记）';
  } else if (body.kind === 'error') {
    content.classList.add(`${CLASS}__body--status`, `${CLASS}__body--error`);
    content.textContent =
      i18next.t('notes:wikilink.previewError', {
        defaultValue: '无法加载笔记预览',
      }) || '无法加载笔记预览';
  } else {
    content.classList.add(`${CLASS}__body--rich`);
    content.innerHTML = body.html;
  }
  return content;
}

function populateCardDom(
  el: HTMLDivElement,
  ctx: ActivePreviewContext,
  mode: 'hover' | 'pinned',
): void {
  el.setAttribute('aria-label', ctx.title);
  el.replaceChildren();

  const header = document.createElement('div');
  header.className = `${CLASS}__header`;

  const topRow = document.createElement('div');
  topRow.className = `${CLASS}__header-row`;

  const titleWrap = document.createElement('div');
  titleWrap.className = `${CLASS}__title-wrap`;

  const heading = document.createElement('div');
  heading.className = `${CLASS}__title`;
  heading.textContent = ctx.title;
  titleWrap.appendChild(heading);

  if (ctx.meta) {
    const metaEl = document.createElement('div');
    metaEl.className = `${CLASS}__meta`;
    metaEl.textContent = ctx.meta;
    titleWrap.appendChild(metaEl);
  }

  topRow.appendChild(titleWrap);

  const actions = document.createElement('div');
  actions.className = `${CLASS}__actions`;

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = `${CLASS}__action-btn`;
  const openLabel =
    i18next.t('notes:wikilink.previewOpenNote', { defaultValue: '打开笔记' }) || '打开笔记';
  openBtn.setAttribute('aria-label', openLabel);
  openBtn.title = openLabel;
  openBtn.appendChild(createActionIconSvg('open'));
  openBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (mode === 'hover') {
      hideWikilinkPreviewNow();
    }
    dispatchOpenNote(ctx.title, ctx.noteId, ctx.heading);
  });
  actions.appendChild(openBtn);

  if (mode === 'hover') {
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `${CLASS}__action-btn`;
    pinBtn.setAttribute('data-action', 'pin');
    const pinLabel =
      i18next.t('notes:wikilink.previewPinCard', { defaultValue: '固定为悬浮对照卡片' }) ||
      '固定为悬浮对照卡片';
    pinBtn.setAttribute('aria-label', pinLabel);
    pinBtn.title = pinLabel;
    pinBtn.appendChild(createActionIconSvg('pin'));
    pinBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      pinCurrentWikilinkPreview();
    });
    actions.appendChild(pinBtn);
  } else {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = `${CLASS}__action-btn`;
    closeBtn.setAttribute('data-action', 'close');
    const closeLabel =
      i18next.t('notes:wikilink.previewClosePinned', { defaultValue: '关闭固定卡片' }) ||
      '关闭固定卡片';
    closeBtn.setAttribute('aria-label', closeLabel);
    closeBtn.title = closeLabel;
    closeBtn.appendChild(createActionIconSvg('close'));
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closePinnedWikilinkPreview(ctx.noteId);
    });
    actions.appendChild(closeBtn);
  }

  topRow.appendChild(actions);
  header.appendChild(topRow);
  el.appendChild(header);
  el.appendChild(buildBodyElement(ctx.body));

  if (mode === 'pinned') {
    pinnedCardDragCleanups.get(ctx.noteId)?.();
    const disposeDrag = attachDragBehavior(header, el, ctx.noteId);
    pinnedCardDragCleanups.set(ctx.noteId, disposeDrag);
  }
}

export function closePinnedWikilinkPreview(noteId: string): void {
  const stopDrag = pinnedCardDragCleanups.get(noteId);
  if (stopDrag) {
    pinnedCardDragCleanups.delete(noteId);
    stopDrag();
  }
  const existing = pinnedCards.get(noteId);
  if (existing) {
    existing.remove();
    pinnedCards.delete(noteId);
  }
  syncPreviewBackHandler();
}

export function closeAllPinnedWikilinkPreviews(): void {
  for (const stopDrag of pinnedCardDragCleanups.values()) {
    stopDrag();
  }
  pinnedCardDragCleanups.clear();
  for (const el of pinnedCards.values()) {
    el.remove();
  }
  pinnedCards.clear();
  syncPreviewBackHandler();
}

/** 将当前悬停预览提升为常驻可拖拽对照小窗（最多保留 4 张，超出自动淘汰最早固定的一张） */
export function pinCurrentWikilinkPreview(): HTMLDivElement | null {
  if (!card || card.style.display === 'none' || !activeContext) return null;
  ensureModifierTracking();
  const snapshot: ActivePreviewContext = { ...activeContext };
  const rect = card.getBoundingClientRect();
  const scrollTop = card.querySelector<HTMLElement>(`.${CLASS}__body`)?.scrollTop ?? 0;

  if (pinnedCards.has(snapshot.noteId)) {
    const existing = pinnedCards.get(snapshot.noteId)!;
    bringPinnedCardToFront(snapshot.noteId, existing, true);
    hideWikilinkPreviewNow();
    syncPreviewBackHandler();
    return existing;
  }

  if (pinnedCards.size >= MAX_PINNED_PREVIEW_CARDS) {
    const oldestKey = pinnedCards.keys().next().value;
    if (oldestKey) closePinnedWikilinkPreview(oldestKey);
  }

  const pinnedEl = document.createElement('div');
  pinnedEl.className = `${CLASS} ${PINNED_CLASS}`;
  pinnedEl.setAttribute('role', 'region');
  pinnedEl.setAttribute('data-pinned-note-id', snapshot.noteId);
  const cascadeOffset = pinnedCards.size * 14;
  const fallbackLeft = Number.parseFloat(card.style.left) || 24;
  const fallbackTop = Number.parseFloat(card.style.top) || 64;
  pinnedEl.style.left = `${Math.max(8, (rect.width > 0 ? rect.left : fallbackLeft) + cascadeOffset)}px`;
  pinnedEl.style.top = `${Math.max(8, (rect.height > 0 ? rect.top : fallbackTop) + cascadeOffset)}px`;
  pinnedEl.style.display = 'flex';
  pinnedEl.style.visibility = 'visible';

  pinnedCards.set(snapshot.noteId, pinnedEl);
  populateCardDom(pinnedEl, snapshot, 'pinned');
  document.body.appendChild(pinnedEl);
  const pinnedBody = pinnedEl.querySelector<HTMLElement>(`.${CLASS}__body`);
  if (pinnedBody) pinnedBody.scrollTop = scrollTop;

  hideWikilinkPreviewNow();
  syncPreviewBackHandler();
  return pinnedEl;
}

export interface WikilinkPreviewOptions {
  /** 卡片元信息行（如所在文件夹路径） */
  meta?: string;
  /** 目标章节标题锚点（用于一键打开并跳转至指定章节） */
  heading?: string;
  /** 立即展示预览（跳过默认悬停延迟，如 Cmd/Ctrl 悬停或触屏长按触发） */
  immediate?: boolean;
}

/** 悬停进入：延迟（或按住 Cmd/Ctrl / immediate 立即）展示预览。displayTitle 用于卡片标题（label 或 target）。 */
export function scheduleWikilinkPreview(
  anchor: HTMLElement,
  noteId: string,
  displayTitle: string,
  options: WikilinkPreviewOptions = {},
): void {
  if (!noteId) return;
  ensureModifierTracking();

  // 指针从预览卡片移回原链接：保留已渲染内容与内部滚动位置，只取消隐藏定时器
  if (card && card.style.display !== 'none' && currentAnchor === anchor) {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    return;
  }

  // 从链接 A 直接扫到链接 B：立即收起 A 的卡片
  if (card && card.style.display !== 'none' && currentAnchor && currentAnchor !== anchor) {
    hideWikilinkPreviewNow();
  }
  clearTimers();
  currentAnchor = anchor;
  const token = ++requestToken;

  const openPreview = () => {
    void (async () => {
      if (token !== requestToken || !anchor.isConnected) return;

      const el = ensureCard();
      activeContext = {
        noteId,
        title: displayTitle,
        heading: options.heading,
        meta: options.meta,
        body: { kind: 'loading' },
      };
      populateCardDom(el, activeContext, 'hover');
      el.style.visibility = 'hidden';
      el.style.display = 'flex';
      syncPreviewBackHandler();
      const positioned = await positionCard(anchor, el, token);
      if (!positioned) {
        syncPreviewBackHandler();
        return;
      }
      attachScrollClose();

      let content: string | null;
      try {
        content = await loadNoteContent(noteId);
      } catch {
        content = null;
      }
      if (token !== requestToken || !anchor.isConnected) return;

      let bodyState: PreviewBodyState;
      if (content === null) {
        bodyState = { kind: 'error' };
      } else {
        const rendered = await renderPreviewMarkdownAsync(content);
        if (token !== requestToken || !anchor.isConnected) return;
        bodyState = rendered ? { kind: 'html', html: rendered } : { kind: 'empty' };
      }
      activeContext = {
        noteId,
        title: displayTitle,
        heading: options.heading,
        meta: options.meta,
        body: bodyState,
      };
      populateCardDom(el, activeContext, 'hover');
      await positionCard(anchor, el, token);
    })();
  };

  if (options.immediate || modifierPressed) {
    openPreview();
    return;
  }

  pendingOpen = openPreview;
  showTimer = setTimeout(() => {
    showTimer = null;
    pendingOpen = null;
    openPreview();
  }, WIKILINK_PREVIEW_SHOW_DELAY_MS);
}

/** 悬停离开：延迟关闭（允许移入卡片） */
export function cancelWikilinkPreview(anchor?: HTMLElement): void {
  if (anchor && currentAnchor && anchor !== currentAnchor) return;
  if (showTimer !== null) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  pendingOpen = null;
  scheduleHide();
}

/** 立即关闭瞬态预览卡片（点击 / 外部滚动 / 缩放 / Escape / NodeView 销毁） */
export function hideWikilinkPreviewNow(): void {
  requestToken += 1;
  clearTimers();
  currentAnchor = null;
  activeContext = null;
  detachScrollClose?.();
  if (card) {
    card.style.display = 'none';
    card.style.visibility = 'hidden';
    card.replaceChildren();
  }
  syncPreviewBackHandler();
}
