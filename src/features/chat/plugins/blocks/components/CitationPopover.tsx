/**
 * Chat V2 - 引用徽章与悬浮预览（Perplexity 式）
 *
 * - CitationBadge：正文中的 [N] 徽章
 * - CitationPopover：锚定在徽章上的轻量 portal 浮层
 *   （非 Dialog：无全屏 backdrop、无 aria-modal，Escape/点击外部/滚动关闭）
 * - CitationBadgeWithPopover：消息内共享一张速览卡，
 *   点击徽章仍走 citationEvents 滚动高亮来源面板
 */

import React, {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import {
  FileText,
  Globe,
  Brain,
  Image as ImageIcon,
  ArrowSquareOut,
  ArrowRight,
  Play,
  Lightbulb,
} from '@phosphor-icons/react';
import type { RetrievalSource, RetrievalSourceType } from './types';
import { openUrl } from '@/utils/urlOpener';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { CitationSourceContext } from '../../../utils/citationSourceContext';
import { prefersReducedMotion } from '@/styles/motion-springs';
import { extractCitationLocator, getCitationWebUrl } from './citationLocator';

export { extractCitationLocator, type CitationLocatorInfo, type CitationLocatorKind } from './citationLocator';

// ============================================================================
// 图标映射
// ============================================================================

// ★ 2026-01 清理：移除 graph 图标（错题系统废弃）
const sourceTypeIcons: Record<RetrievalSourceType, typeof FileText> = {
  rag: FileText,
  memory: Brain,
  web_search: Globe,
  multimodal: ImageIcon,
  insight: Lightbulb,
};

// ============================================================================
// CitationPopover - 锚定浮层
// ============================================================================

const POPOVER_WIDTH = 320;
const POPOVER_GAP = 8;
const VIEWPORT_MARGIN = 16;
const MIN_PREVIEW_HEIGHT = 64;

const CHAT_BARS = '[data-slot="chat-session-header"], [data-slot="composer-body"]';
const BAR_SELECTOR = `header, footer, [role="banner"], [role="contentinfo"], ${CHAT_BARS}`;

function isVisibleBar(bar: Element) {
  if (bar.closest('[hidden], [inert], [data-minimized="true"], [data-occluded="true"]')) return false;
  for (let node: Element | null = bar; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function placePreview(pop: HTMLElement, anchor: HTMLElement, bars: Element[]) {
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  const vw = viewport?.width || window.innerWidth;
  const vh = viewport?.height || window.innerHeight;
  const minX = x + VIEWPORT_MARGIN;
  const maxX = x + vw - VIEWPORT_MARGIN;
  const owner = anchor.closest('[data-wb-window]');
  const chatSelector = '[data-wb-chat-session], [data-wb-chat-session-window]';
  const chat = anchor.closest(chatSelector);
  let top = y;
  let bottom = y + vh;
  let fixedTop = top;
  let fixedBottom = bottom;
  for (const bar of bars) {
    const barOwner = bar.closest('[data-wb-window]');
    const barChat = bar.closest(chatSelector);
    if ((barOwner && barOwner !== owner) || (barChat && barChat !== chat)) continue;
    const position = getComputedStyle(bar).position;
    const fixed = position === 'fixed' || position === 'sticky';
    if (!fixed && (!bar.matches(CHAT_BARS) || barOwner !== owner || barChat !== chat)) continue;
    if (!isVisibleBar(bar)) continue;
    const box = bar.getBoundingClientRect();
    if (!box.height || box.right <= rect.left || box.left >= rect.right) continue;
    if (box.bottom <= y || box.top >= y + vh) continue;
    if (bar.matches('header, [role="banner"], [data-slot="chat-session-header"]')) {
      top = Math.max(top, box.bottom);
      if (fixed) fixedTop = Math.max(fixedTop, box.bottom);
    } else {
      bottom = Math.min(bottom, box.top);
      if (fixed) fixedBottom = Math.min(fixedBottom, box.top);
    }
  }

  // 空间不足时先让出留白，再优先保留固定栏。连固定栏之间也放不下时只扩到可操作高度。
  const minimum = Math.min(MIN_PREVIEW_HEIGHT, vh);
  if (bottom - top < minimum) {
    top = fixedTop;
    bottom = fixedBottom;
    if (bottom - top < minimum) {
      top = Math.max(y, Math.min((top + bottom - minimum) / 2, y + vh - minimum));
      bottom = top + minimum;
    }
  }
  const margin = Math.min(VIEWPORT_MARGIN, (bottom - top - minimum) / 2);
  const minY = top + margin;
  const maxY = bottom - margin;

  const width = Math.max(0, Math.min(POPOVER_WIDTH, maxX - minX));
  pop.style.width = width + 'px';
  const fullHeight = Math.max(pop.scrollHeight, pop.offsetHeight);
  const below = maxY - rect.bottom - POPOVER_GAP;
  const above = rect.top - POPOVER_GAP - minY;
  const right = maxX - rect.right - POPOVER_GAP;
  const left = rect.left - POPOVER_GAP - minX;
  const side = below >= fullHeight ? 'bottom' : above >= fullHeight ? 'top'
    : right >= width ? 'right' : left >= width ? 'left'
    : below >= above ? 'bottom' : 'top';
  const vertical = side === 'top' || side === 'bottom';
  const maxHeight = Math.max(minimum, Math.min(maxY - minY,
    side === 'top' ? above : side === 'bottom' ? below : Infinity));
  pop.style.maxHeight = maxHeight + 'px';
  const height = Math.min(pop.offsetHeight, maxHeight);
  const cx = rect.left + rect.width / 2;
  const cy = (rect.top + rect.bottom) / 2;
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
  const px = clamp(side === 'left' ? rect.left - width - POPOVER_GAP
    : side === 'right' ? rect.right + POPOVER_GAP : cx - width / 2, minX, maxX - width);
  const py = clamp(side === 'top' ? rect.top - height - POPOVER_GAP
    : side === 'bottom' ? rect.bottom + POPOVER_GAP : cy - height / 2, minY, maxY - height);
  pop.style.left = px + 'px';
  pop.style.top = py + 'px';
  pop.style.transformOrigin = vertical
    ? clamp(cx - px, 0, width) + 'px ' + (side === 'top' ? 'bottom' : 'top')
    : (side === 'left' ? 'right ' : 'left ') + clamp(cy - py, 0, height) + 'px';
  pop.style.visibility = 'visible';

  return side;
}

export interface CitationPopoverProps {
  id?: string;
  focusAction?: boolean;
  onFocus?: () => void;
  onBlur?: (event: React.FocusEvent) => void;
  /** 来源数据 */
  source: RetrievalSource;
  /** 锚点元素（徽章容器） */
  anchorEl: HTMLElement | null;
  /** 关闭回调（Escape / 点击外部 / 滚动） */
  onClose: () => void;
  /** 「查看来源」：与点击徽章同路径（citationEvents 滚动高亮面板） */
  onLocate?: () => void;
  /** hover 宽限：鼠标移入浮层时取消关闭计时 */
  onMouseEnter?: () => void;
  /** hover 宽限：鼠标移出浮层时重新计时关闭 */
  onMouseLeave?: () => void;
  /** 退场时禁用交互 */
  exiting?: boolean;
  /** 自定义类名 */
  className?: string;
}

/**
 * CitationPopover - 引用来源预览浮层
 *
 * 功能：
 * 1. portal 到 body 的锚定浮层（上下优先，空间不足时侧向翻转或限高）
 * 2. 展示来源标题 / 类型 / score / snippet
 * 3. 点击卡片主体 → 定位来源面板；有 url 时提供「打开来源」
 * 4. Escape / 点击外部 / 页面滚动关闭；关闭时焦点归还锚点
 */
export const CitationPopover: React.FC<CitationPopoverProps> = ({
  id,
  focusAction,
  onFocus,
  onBlur,
  source,
  anchorEl,
  onClose,
  onLocate,
  onMouseEnter,
  onMouseLeave,
  exiting = false,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const popRef = useRef<HTMLDivElement | null>(null);
  const lastAnchor = useRef<HTMLElement | null>(null);
  const snippetId = useId();

  const Icon = sourceTypeIcons[source.type] || FileText;
  const webUrl = getCitationWebUrl(source.url);
  const locator = extractCitationLocator(source);
  const hasLocalLocator =
    locator.kind === 'media' ||
    locator.kind === 'page' ||
    locator.kind === 'note' ||
    locator.kind === 'mindmap' ||
    locator.kind === 'markdown' ||
    locator.kind === 'local';
  const showJumpCta = Boolean(onLocate) && (hasLocalLocator || !webUrl);
  const hasFooter = showJumpCta || !!webUrl;

  const jumpCtaLabel = (() => {
    switch (locator.kind) {
      case 'media':
        return t('blocks.retrieval.seekToTimestamp', {
          time: locator.mediaTimestamp ?? '00:00',
          defaultValue: '跳转到 {{time}}',
        });
      case 'page':
        return t('blocks.retrieval.jumpToPage', {
          page: locator.pageNumber ?? 1,
          defaultValue: '跳转到第 {{page}} 页',
        });
      case 'note':
      case 'markdown':
        return t('blocks.retrieval.openNote', { defaultValue: '打开笔记' });
      case 'mindmap':
        return t('blocks.retrieval.openMindmap', { defaultValue: '定位导图' });
      default:
        return t('blocks.retrieval.locateSource', { defaultValue: '定位来源' });
    }
  })();

  const returnFocus = useCallback(() => {
    if (popRef.current?.contains(document.activeElement)) {
      anchorEl?.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [anchorEl]);

  const handleOpenUrl = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (webUrl) {
        returnFocus();
        void openUrl(webUrl);
        onClose();
      }
    },
    [webUrl, onClose, returnFocus],
  );

  const handleJumpClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      returnFocus();
      onLocate?.();
    },
    [onLocate, returnFocus],
  );

  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!pop || !anchorEl) return;
    const bars = Array.from(document.querySelectorAll(BAR_SELECTOR));
    const position = () => placePreview(pop, anchorEl, bars);
    const previous = lastAnchor.current;
    const from = pop.getBoundingClientRect();
    if (previous !== anchorEl) pop.scrollTop = 0;
    const side = position();
    if (previous !== anchorEl && pop.animate) {
      pop.getAnimations?.().forEach(animation => animation.cancel());
      const to = pop.getBoundingClientRect();
      const offset = { top: '0,4px', bottom: '0,-4px', left: '4px,0', right: '-4px,0' }[side];
      const transform = previous
        ? `translate(${from.left - to.left}px,${from.top - to.top}px)`
        : `translate(${offset}) scale(0.97)`;
      const start = { opacity: previous ? 0.65 : 0, ...(prefersReducedMotion() ? {} : { transform }) };
      pop.animate([start, { opacity: 1, transform: 'none' }], {
        duration: previous ? 200 : 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
    lastAnchor.current = anchorEl;
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : null;
    for (const element of [anchorEl, pop, ...bars]) observer?.observe(element);
    const viewport = window.visualViewport;
    const unsubscribe = registerEventEntries([
      { target: 'window', type: 'resize', listener: position },
      ...(viewport ? [
        { target: viewport, type: 'resize', listener: position },
        { target: viewport, type: 'scroll', listener: position },
      ] : []),
    ]);
    return () => {
      observer?.disconnect();
      unsubscribe();
    };
  }, [anchorEl, source]);

  useLayoutEffect(() => {
    if (focusAction && !exiting) {
      popRef.current?.querySelector('button')?.focus();
    }
  }, [focusAction, exiting, anchorEl]);

  // Escape / 点击外部 / 滚动 关闭
  useEffect(() => {
    if (exiting) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (anchorEl?.contains(target)) return;
      // 点击其他控件时让浏览器自然转焦。触屏点空白时防止合成 mousedown 再次移走焦点。
      if (!(target instanceof Element && target.closest('button, a, input, textarea, select, [tabindex], [contenteditable]'))) {
        if (e.pointerType === 'touch') e.preventDefault();
        anchorEl?.querySelector('button')?.focus({ preventScroll: true });
      }
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      anchorEl?.querySelector('button')?.focus({ preventScroll: true });
      onClose();
    };
    const handleScroll = (e: Event) => {
      // 浮层内部（snippet 区域）的滚动不应关闭浮层
      if (e.target instanceof Node && popRef.current?.contains(e.target)) return;
      onClose();
    };

    return registerEventEntries([
      { target: 'document', type: 'pointerdown', listener: handlePointerDown, options: true },
      { target: 'window', type: 'keydown', listener: handleKeyDown },
      { target: 'window', type: 'scroll', listener: handleScroll, options: true },
    ]);
  }, [anchorEl, onClose, exiting]);

  // 📱 Android 系统返回键：浮层挂载即处于打开态，返回键先关浮层（overlay 级），
  // 避免穿透到底层导航。onClose 经 ref 读取，保持注册在整个挂载期稳定。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (exiting) return;
    return registerBackHandler(() => {
      onCloseRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [exiting]);

  if (typeof document === 'undefined') {
    return null;
  }

  const card = (
    <div
      id={id}
      ref={popRef}
      role="group"
      aria-label={source.title || t(`citation.${source.type}`)}
      onFocus={onFocus}
      onBlur={onBlur}
      {...(exiting ? { inert: '' } : {})}
      data-citation-popover="true"
      style={{
        position: 'fixed',
        width: POPOVER_WIDTH,
        // 首帧先隐藏，useLayoutEffect 定位后再显示，避免左上角闪现
        visibility: 'hidden',
        top: 0,
        left: 0,
      }}
      className={cn(
        'z-50 overflow-y-auto overscroll-contain rounded-lg border border-border shadow-lg [overflow-wrap:anywhere]',
        exiting && 'pointer-events-none',
        'bg-popover text-popover-foreground',
        className,
      )}
      data-state={exiting ? 'closed' : 'open'}
      aria-hidden={exiting || undefined}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {/* 卡片主体：点击定位来源面板（与徽章点击同路径） */}
      <div
        role={onLocate ? 'button' : undefined}
        tabIndex={onLocate ? 0 : undefined}
        aria-label={onLocate ? `${jumpCtaLabel} · ${source.title}` : undefined}
        aria-describedby={onLocate ? snippetId : undefined}
        className={cn(
          'block w-full text-left rounded-t-lg',
          onLocate && 'cursor-pointer',
          !hasFooter && 'rounded-b-lg',
          'transition-colors duration-150 motion-reduce:transition-none',
          'hover:bg-muted/40 focus-visible:outline-none focus-visible:bg-muted/40',
        )}
        onClick={handleJumpClick}
        onKeyDown={(e) => {
          if (onLocate && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            returnFocus();
            onLocate();
          }
        }}
      >
        {/* 头部 */}
        <div className="flex items-start gap-2 p-3 border-b border-border/50">
          <div className="flex-shrink-0 flex items-center justify-center w-8 h-8 rounded bg-muted/50">
            <Icon size={16} className="text-muted-foreground" />
          </div>
          <div className="flex-1 min-w-0">
            <h4 className="font-medium text-sm text-foreground whitespace-normal">
              {source.title}
            </h4>
            {webUrl && (
              <div className="mt-1 text-xs text-muted-foreground" title={webUrl}>
                {new URL(webUrl).hostname}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5 mt-1">
              <span className="text-xs text-muted-foreground">
                {t(`citation.${source.type}`)}
              </span>
              {locator.kind === 'page' && locator.pageNumber !== null && (
                <span
                  data-citation-locator="page"
                  className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium tabular-nums bg-primary/10 text-primary"
                >
                  P.{locator.pageNumber}
                </span>
              )}
              {locator.kind === 'media' && locator.mediaTimestamp !== null && (
                <span
                  data-citation-locator="media"
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs font-medium tabular-nums bg-primary/10 text-primary"
                >
                  <Play size={10} weight="fill" aria-hidden="true" />
                  <span>{locator.mediaTimestamp}</span>
                </span>
              )}
              {typeof source.score === 'number' && Number.isFinite(source.score) && (
                <span className="px-1.5 py-0.5 rounded text-xs tabular-nums bg-primary/10 text-primary">
                  {Math.round(source.score * 100)}%
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 内容区域 */}
        <div className="p-3">
          <p id={snippetId} className="text-sm text-muted-foreground leading-relaxed whitespace-pre-wrap">
            {source.snippet || t('blocks.retrieval.noSnippet')}
          </p>
        </div>
      </div>

      {/* 底部操作：显式跳页/寻址/打开笔记 CTA 或外链打开 */}
      {hasFooter && (
        <div className="sticky bottom-0 flex items-center gap-1.5 border-t border-border/50 bg-popover p-2">
          {showJumpCta && (
            <DsButton
              variant="ghost"
              size="sm"
              data-citation-jump-cta="true"
              aria-describedby={snippetId}
              onClick={handleJumpClick}
              className="h-auto min-h-[var(--button-height-sm)] min-w-0 flex-1 justify-center gap-1.5 whitespace-normal py-1 text-primary hover:text-primary lg:h-auto"
            >
              {locator.kind === 'media' ? (
                <Play size={13} weight="fill" aria-hidden="true" />
              ) : (
                <ArrowRight size={14} aria-hidden="true" />
              )}
              <span className="min-w-0">{jumpCtaLabel}</span>
            </DsButton>
          )}
          {webUrl && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={handleOpenUrl}
              aria-describedby={snippetId}
              className={cn(showJumpCta ? 'shrink-0 px-2' : 'w-full')}
              title={showJumpCta ? t('blocks.retrieval.openSource') : undefined}
              aria-label={showJumpCta ? t('blocks.retrieval.openSource') : undefined}
            >
              <ArrowSquareOut size={14} />
              {!showJumpCta && <span className="truncate">{t('blocks.retrieval.openSource')}</span>}
            </DsButton>
          )}
        </div>
      )}
    </div>
  );
  return createPortal(card, document.body);
};

// ============================================================================
// 引用标记组件（用于内容中的引用标记）
// ============================================================================

export interface CitationBadgeProps extends Pick<React.ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-label' | 'aria-expanded' | 'aria-controls' | 'aria-keyshortcuts' | 'onKeyDown' | 'disabled'> {
  /** 引用序号 */
  index: number;
  /**
   * 来源类型短前缀（如「图」「网」）。各类型序号各自从 1 开始，[知识库-1] 与 [图片-1]
   * 都显示成 [1] 时读者分不清是哪条来源；知识库保持纯数字。
   */
  prefix?: string;
  /** 点击回调 */
  onClick?: (e: React.MouseEvent) => void;
  /** 聚焦回调（键盘可达的 hover 预览） */
  onFocus?: (e: React.FocusEvent) => void;
  /** 失焦回调 */
  onBlur?: (e: React.FocusEvent) => void;
  /** 自定义类名 */
  className?: string;
}

/**
 * CitationBadge - 引用标记组件
 *
 * 用于在正文中显示紧凑数字引用气泡（1、2、忆2 等）。
 * 触屏（pointer: coarse）下使用 coarseHitClassFor24 伪元素扩区保证可点击热区，
 * 避免实体撑高 44px 破坏正文行高。
 */
export const CitationBadge: React.FC<CitationBadgeProps> = ({
  index,
  prefix,
  onClick,
  onFocus,
  onBlur,
  className,
  ...buttonProps
}) => {
  return (
    <DsButton
      variant="ghost"
      size="sm"
      onClick={onClick}
      onFocus={onFocus}
      onBlur={onBlur}
      {...buttonProps}
      className={cn(
        '!inline-flex !h-[17px] !min-h-0 !min-w-[17px] !px-1 mx-0.5 align-[0.12em]',
        '!rounded-full !text-2xs font-medium leading-none tabular-nums',
        'bg-primary/10 text-primary',
        'hover:bg-primary/20',
        coarseHitClassFor24,
        '[@media(pointer:coarse)]:!min-w-6 [@media(pointer:coarse)]:!h-6',
        className
      )}
    >
      {prefix}{index + 1}
    </DsButton>
  );
};

// ============================================================================
// CitationBadgeWithPopover - 徽章 + hover 即时预览
// ============================================================================

const HOVER_OPEN_DELAY_MS = 700;
const HOVER_CLOSE_DELAY_MS = 300;
const HOVER_SWAP_DELAY_MS = 100;

interface PreviewTarget {
  anchor: HTMLElement;
  type: RetrievalSourceType;
  index: number;
  navigate: React.RefObject<(() => void) | undefined>;
  mode: 'hover' | 'keyboard' | 'touch';
}

// 沿实际相向的两条边插值，覆盖翻转、贴边偏移和动画中的间隙，不创建命中层。
function inPreviewGap(anchor: DOMRect, card: DOMRect, x: number, y: number) {
  const vertical = card.top >= anchor.bottom || card.bottom <= anchor.top;
  let t: number;
  if (card.top >= anchor.bottom) t = (y - anchor.bottom) / (card.top - anchor.bottom);
  else if (card.bottom <= anchor.top) t = (y - anchor.top) / (card.bottom - anchor.top);
  else if (card.left >= anchor.right) t = (x - anchor.right) / (card.left - anchor.right);
  else if (card.right <= anchor.left) t = (x - anchor.left) / (card.right - anchor.left);
  else return false;
  if (!(t >= 0 && t <= 1)) return false;
  const interpolate = (a: number, b: number) => a + (b - a) * t;
  return vertical
    ? x >= interpolate(anchor.left, card.left) && x <= interpolate(anchor.right, card.right)
    : y >= interpolate(anchor.top, card.top) && y <= interpolate(anchor.bottom, card.bottom);
}

function useCitationHover() {
  const id = useId();
  const [active, setActive] = useState<PreviewTarget | null>(null);
  const [pending, setPending] = useState<PreviewTarget | { mode: 'close'; anchor: HTMLElement } | null>(null);
  const close = useCallback(() => {
    setPending(null);
    setActive(null);
  }, []);
  const keep = useCallback(() => setPending(null), []);
  const open = useCallback((target: PreviewTarget) => {
    setPending(null);
    setActive(target);
  }, []);
  const detach = useCallback((anchor: HTMLElement) => {
    setPending(prev => prev?.anchor === anchor ? null : prev);
    setActive(prev => prev?.anchor === anchor ? null : prev);
  }, []);

  // 同组只有一个待执行动作。移向新徽章时保留现有卡，掠过时取消切换。
  useLayoutEffect(() => {
    if (!pending) return;
    const delay = pending.mode === 'close' ? HOVER_CLOSE_DELAY_MS
      : active ? HOVER_SWAP_DELAY_MS : HOVER_OPEN_DELAY_MS;
    const timer = window.setTimeout(() => {
      if (pending.mode === 'close') close();
      else open(pending);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [active, pending, open, close]);

  useEffect(() => {
    if (active?.mode !== 'hover') return;
    const card = document.getElementById(id);
    if (!card) return;
    const { anchor } = active;
    let inside = false;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const target = event.target;
      if (card.contains(document.activeElement) || anchor.contains(document.activeElement) ||
          (target instanceof Node && (card.contains(target) || anchor.contains(target)))) {
        inside = false;
        return;
      }
      const next = !(target instanceof Element && target.closest('[data-citation-anchor]')) &&
        inPreviewGap(anchor.getBoundingClientRect(), card.getBoundingClientRect(), event.clientX, event.clientY);
      if (next === inside) return;
      inside = next;
      // 只在穿越边界时改变关闭任务，不打断移向相邻徽章的切换。
      setPending(prev => {
        if (next) return prev?.mode === 'close' ? null : prev;
        return prev ?? { mode: 'close', anchor };
      });
    };
    return registerEventEntries([
      { target: 'document', type: 'pointermove', listener: onMove, options: { passive: true } },
    ]);
  }, [active, id]);

  const waiting = !!pending && !active;
  useEffect(() => {
    if (!waiting && !active) return;
    return registerEventEntries([
      { target: 'window', type: 'blur', listener: close },
      ...(waiting ? [
        { target: window, type: 'scroll', listener: close, options: true },
        { target: document, type: 'pointerdown', listener: close, options: true },
        { target: window, type: 'keydown', listener: (e: KeyboardEvent) => {
          if (e.key === 'Escape') close();
        } },
      ] : []),
    ]);
  }, [waiting, active, close]);

  return useMemo(() => ({
    id, active, close, open, keep, detach,
    enter(target: PreviewTarget) {
      if (document.getElementById(id)?.contains(document.activeElement)) return;
      setPending(active?.anchor === target.anchor ? null : target);
    },
    leave() {
      if (active?.mode === 'touch' || document.getElementById(id)?.contains(document.activeElement)) {
        keep();
      } else {
        setPending(active ? { mode: 'close', anchor: active.anchor } : null);
      }
    },
    blur(event: React.FocusEvent) {
      const next = event.relatedTarget;
      if (next instanceof Node && (active?.anchor.contains(next) || document.getElementById(id)?.contains(next))) {
        keep();
      } else {
        close();
      }
    },
  }), [id, active, close, open, keep, detach]);
}

const HoverContext = React.createContext<ReturnType<typeof useCitationHover> | null>(null);

export function CitationHoverGroup({ children }: React.PropsWithChildren) {
  const group = useCitationHover();
  const { active, close } = group;
  const resolve = useContext(CitationSourceContext);
  // 仅保存引用坐标。流式补全或替换来源时在同一轮渲染读取新内容和操作。
  const source = active && resolve?.(active.type, active.index);
  return (
    <HoverContext.Provider value={group}>
      {children}
      {active && source && (
        <CitationPopover
          id={group.id}
          source={source}
          anchorEl={active.anchor}
          focusAction={active.mode === 'keyboard'}
          onClose={close}
          onLocate={active.navigate.current ? () => {
            close();
            active.navigate.current?.();
          } : undefined}
          onFocus={group.keep}
          onBlur={group.blur}
          onMouseEnter={group.keep}
          onMouseLeave={group.leave}
        />
      )}
    </HoverContext.Provider>
  );
}

export interface CitationBadgeWithPopoverProps {
  /** 来源类型（rag/memory/web_search/multimodal） */
  citationType?: RetrievalSourceType;
  /** 类型内 1-based 序号（[知识库-N] 的 N，契约不可变） */
  citationIndex: number;
  /** 是否来自裸数字 `[N]` 兜底匹配：无对应来源时还原为纯文本 `[N]`，避免误伤正文 */
  bareNumeric?: boolean;
  /** 点击徽章 / 浮层「查看来源」时触发（citationEvents 滚动高亮面板） */
  onNavigate?: () => void;
  /** 自定义类名（传给徽章） */
  className?: string;
}

/**
 * CitationBadgeWithPopover - 带悬浮预览的引用徽章
 *
 * 来源数据通过 CitationSourceContext resolve（content.tsx 提供）；
 * 无 Provider 或 resolve 不到来源时退化为纯徽章（仅点击定位）。
 */
export function CitationBadgeWithPopover(props: CitationBadgeWithPopoverProps) {
  const group = useContext(HoverContext);
  const badge = <GroupedCitationBadge {...props} />;
  return group ? badge : <CitationHoverGroup>{badge}</CitationHoverGroup>;
}

function isCoarsePointer() {
  return window.matchMedia?.('(hover: none)')?.matches || window.matchMedia?.('(pointer: coarse)')?.matches;
}

const GroupedCitationBadge: React.FC<CitationBadgeWithPopoverProps> = ({
  citationType,
  citationIndex,
  bareNumeric = false,
  onNavigate,
  className,
}) => {
  const resolveSource = useContext(CitationSourceContext);
  const { t } = useTranslation('chatV2');
  const prefix = citationType && citationType !== 'rag' && citationType !== 'insight'
    ? t(`citation.badgePrefix.${citationType}`, { defaultValue: '' })
    : '';
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const group = useContext(HoverContext)!;
  const navigate = useRef(onNavigate);
  const touch = useRef(false);
  const source = citationType && resolveSource && citationIndex > 0
    ? resolveSource(citationType, citationIndex) : null;
  const locator = source ? extractCitationLocator(source) : null;
  const { detach } = group;
  const hasSource = !!source;
  useLayoutEffect(() => {
    navigate.current = onNavigate;
  }, [onNavigate]);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (anchor && hasSource) return () => detach(anchor);
  }, [detach, citationType, citationIndex, hasSource]);

  const open = !!group.active && group.active.anchor === anchorRef.current;
  const show = (mode: PreviewTarget['mode']) => {
    const anchor = anchorRef.current;
    if (!anchor || !citationType || !source) return;
    const target = { anchor, type: citationType, index: citationIndex, navigate, mode };
    if (mode === 'hover') group.enter(target);
    else group.open(target);
  };

  // 裸数字 `[N]` 仅当当前消息确实存在对应 RAG 来源时渲染为交互徽章，否则原样还原 `[N]` 文本
  if (bareNumeric && !source) return <>[{citationIndex}]</>;

  // 孤儿 [知识库-N]：本条消息没有对应的知识库来源（例如跨轮次综合引用或工具读取资料后按
  // 知识库格式标注）。不能 return null 吞掉标记导致正文出现空白缺口；改渲染为非交互式的
  // 淡色引用胶囊，保留序号与来源提示，避免死按钮误导。
  const isOrphanRag =
    citationType === 'rag' && !!resolveSource && citationIndex > 0 && !source;
  if (isOrphanRag) {
    const ragLabel = t('citation.rag', { defaultValue: 'Knowledge Base' });
    const orphanTooltip = `${ragLabel} [${citationIndex}]`;
    return (
      <span
        data-citation-orphan="true"
        title={orphanTooltip}
        aria-label={orphanTooltip}
        className={cn(
          'inline-flex h-[17px] min-w-[17px] items-center justify-center px-1 mx-0.5 align-[0.12em]',
          'rounded-full text-2xs font-medium leading-none tabular-nums select-none',
          'border border-border/60 bg-muted/80 text-muted-foreground',
          className,
        )}
      >
        {citationIndex}
      </span>
    );
  }

  const location = locator?.kind === 'page'
    ? t('blocks.retrieval.jumpToPage', { page: locator.pageNumber })
    : locator?.kind === 'media' ? locator.mediaTimestamp : null;
  const label = [
    citationType && t(`citation.${citationType}`), citationIndex, source?.title, location,
  ].filter(Boolean).join(' · ');

  return (
    <span
      ref={anchorRef}
      className="inline-flex align-baseline"
      data-citation-anchor="true"
      onPointerDown={(e) => { touch.current = e.pointerType === 'touch'; }}
      onPointerCancel={() => { touch.current = false; }}
      onMouseEnter={() => {
        if (!touch.current && !isCoarsePointer()) show('hover');
      }}
      onMouseLeave={group.leave}
    >
      <CitationBadge
        index={Math.max(citationIndex - 1, 0)}
        prefix={prefix}
        aria-label={label}
        aria-expanded={source ? open : undefined}
        aria-controls={open && source ? group.id : undefined}
        aria-keyshortcuts={source ? 'ArrowDown Enter' : undefined}
        disabled={!!resolveSource && !source}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            group.close();
          } else if (source && (e.key === 'ArrowDown' || e.key === 'Enter')) {
            e.preventDefault();
            e.stopPropagation();
            show('keyboard');
          }
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const preview = touch.current || isCoarsePointer();
          touch.current = false;
          if (preview && source) {
            if (open && group.active?.mode === 'touch') group.close();
            else show('touch');
          } else {
            group.close();
            onNavigate?.();
          }
        }}
        onFocus={() => { if (!touch.current) show('hover'); }}
        onBlur={group.blur}
        className={className}
      />
    </span>
  );
};
