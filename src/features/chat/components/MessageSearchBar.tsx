import React, { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CaretDown, CaretUp, MagnifyingGlass, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import Z_INDEX from '@/config/zIndex';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

/** 移动端顶栏或外部菜单触发当前会话内消息搜索的事件名 */
export const CHAT_OPEN_MESSAGE_SEARCH_EVENT = 'chat-v2:open-message-search';

export interface MessageSearchBarProps {
  placement?: 'floating' | 'header';
  floatingPanelRef?: React.Ref<HTMLDivElement>;
  query: string;
  matchCount: number;
  activeMatchIndex: number;
  activeMessageId: string | null;
  activeOccurrenceIndex: number;
  /**
   * 长会话窗口化：还有更早历史未加载进内存时为 true。
   * 搜索只覆盖已加载窗口——无结果时提示用户可加载更早历史再查，
   * 避免把"未加载"静默呈现为"无匹配"。
   */
  hasUnloadedHistory?: boolean;
  onQueryChange: (query: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  onNavigate: (messageId: string, occurrenceIndex: number) => void | Promise<unknown>;
}

export const MessageSearchBar: React.FC<MessageSearchBarProps> = ({
  placement = 'floating',
  floatingPanelRef,
  query,
  matchCount,
  activeMatchIndex,
  activeMessageId,
  activeOccurrenceIndex,
  hasUnloadedHistory = false,
  onQueryChange,
  onPrevious,
  onNext,
  onClose,
  onNavigate,
}) => {
  const { t } = useTranslation('chatV2');
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // 📱 Android 系统返回键 = 关闭搜索条（自绘浮层，协调器 Radix 兜底覆盖不到），
  // 与 InputBarUI 组合面板、InlineImageViewer 的 overlay 语义一致。
  useEffect(() => {
    return registerBackHandler(() => {
      // 保活守卫：宿主视图在被隐藏的保活层里仍保持挂载时，搜索条也随之滞留——
      // 此时不消费返回键、不触发关闭回调，交还给当前活跃视图
      // （对照 EnhancedPdfViewer 的同款守卫）。visibility:hidden 不清布局盒
      // （getClientRects 仍有返回值），需单独查 computed 值。
      const el = rootRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      onCloseRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, []);

  // 两种形态都 portal 在宿主视图之外（body / 桌面壳顶栏），视图被切走
  // （visibility:hidden）时不会随之隐藏；监听全局视图切换事件收起搜索条，
  // 避免悬浮在新视图上方（对照 InputBarUI 组合面板的处理）。
  const handleViewSwitched = useCallback(() => {
    onCloseRef.current();
  }, []);
  useEventRegistry(
    [{ target: 'window', type: 'app:view-switched', listener: handleViewSwitched }],
    [handleViewSwitched],
  );

  useEffect(() => {
    if (!activeMessageId) return;
    void onNavigateRef.current(activeMessageId, activeOccurrenceIndex);
  }, [activeMessageId, activeOccurrenceIndex, query]);

  const hasMatches = matchCount > 0;
  const resultLabel = query.trim()
    ? hasMatches
      ? t('messageList.search.results', {
          current: activeMatchIndex + 1,
          count: matchCount,
        })
      : hasUnloadedHistory
        ? t('messageList.search.noResultsInLoadedWindow')
        : t('messageList.search.noResults')
    : '';

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKeyEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) onPrevious();
      else onNext();
    }
  };

  const isHeaderPlacement = placement === 'header';
  const hasQuery = query.trim().length > 0;
  const controlClass = cn(
    '!rounded-full text-muted-foreground hover:text-foreground',
    isHeaderPlacement
      ? '!size-[var(--shell-titlebar-control-height,28px)] [@media(pointer:coarse)]:!size-[var(--touch-target-size)]'
      : '!size-[var(--touch-target-size)]',
  );

  const content = (
    <div
      ref={rootRef}
      className={cn(
        isHeaderPlacement
          ? 'pointer-events-none relative flex h-full min-w-0 w-full items-center justify-end'
          : 'pointer-events-none fixed right-4 top-[max(0.5rem,env(safe-area-inset-top))] z-[1101] flex w-[min(32rem,calc(100vw-2rem))] justify-end md:right-8 md:top-1',
      )}
      style={isHeaderPlacement ? undefined : { zIndex: Z_INDEX.desktopTitlebar + 1 }}
      data-slot="message-search-bar"
    >
      <div
        ref={isHeaderPlacement ? undefined : floatingPanelRef}
        role="search"
        data-no-drag
        className={cn(
          'pointer-events-auto ml-auto flex min-w-0 items-center gap-x-[min(0.25rem,4px)] [container-type:inline-size]',
          isHeaderPlacement
            ? 'desktop-shell-header-search-input w-full max-w-[320px] rounded-lg border border-border/70 bg-background/95 px-[min(0.625rem,10px)] shadow-sm'
            : 'min-h-12 w-full max-w-md flex-wrap rounded-[var(--chat-radius-pill,var(--radius-shell-toolbar,16px))] border border-border/70 bg-background/95 px-2 shadow-floating backdrop-blur-sm',
          'transition-[border-color,box-shadow] duration-150',
          'focus-within:border-ring/70 focus-within:ring-2 focus-within:ring-ring/20',
        )}
      >
        <MagnifyingGlass
          size={isHeaderPlacement ? 14 : 20}
          weight="regular"
          aria-hidden="true"
          className={cn('shrink-0 text-muted-foreground', isHeaderPlacement ? '[@container(max-width:18rem)]:hidden' : 'ml-1')}
        />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('messageList.search.placeholder')}
          aria-label={t('messageList.search.open')}
          // 📱 16px 输入契约：15px 在 iOS WKWebView 聚焦时会触发页面自动放大
          className={cn(
            'min-w-0 flex-1 appearance-none bg-transparent text-foreground outline-none placeholder:text-muted-foreground/70',
            isHeaderPlacement
              ? 'px-1 py-0 text-ui [@media(pointer:coarse)]:text-lg'
              : 'px-1.5 py-1.5 text-md [@media(pointer:coarse)]:text-lg',
          )}
        />
        {hasMatches && hasQuery ? (
          // Keep the input and close control together. On a phone or in a narrow
          // pane the entire results group moves below them, never just one arrow.
          <div
            className={cn(
              'flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-1',
              !isHeaderPlacement && '[@container(max-width:25rem)]:order-last [@container(max-width:25rem)]:basis-full [@container(max-width:25rem)]:border-t [@container(max-width:25rem)]:border-border/70',
            )}
          >
            <span aria-live="polite" className="mr-auto px-1 text-sm tabular-nums text-muted-foreground">
              {resultLabel}
            </span>
            <div className="flex items-center">
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={onPrevious}
                disabled={!hasMatches}
                aria-label={t('messageList.search.previous')}
                title={t('messageList.search.previous')}
                className={controlClass}
              >
                <CaretUp size={16} weight="bold" aria-hidden="true" />
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={onNext}
                disabled={!hasMatches}
                aria-label={t('messageList.search.next')}
                title={t('messageList.search.next')}
                className={controlClass}
              >
                <CaretDown size={16} weight="bold" aria-hidden="true" />
              </DsButton>
            </div>
          </div>
        ) : null}
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={onClose}
          aria-label={t('messageList.search.close')}
          title={t('messageList.search.close')}
          className={controlClass}
        >
          <X size={17} weight="regular" aria-hidden="true" />
        </DsButton>
      </div>
      {hasQuery && !hasMatches && (
        <span role="status" className="absolute right-0 top-full mt-1 w-full max-w-[320px] rounded-lg border border-border/70 bg-background px-3 py-2 text-sm text-muted-foreground shadow-sm whitespace-normal break-words">
          {resultLabel}
        </span>
      )}
    </div>
  );

  // header 形态由调用方（MessageList）portal 到桌面壳顶栏插槽；floating 形态
  // 用 fixed 定位，必须 portal 到 body——MobileSlidingLayout 的 track 常驻
  // transform（containing block 约定），in-tree fixed 会以 track 为包含块错位。
  if (isHeaderPlacement) return content;
  return createPortal(content, document.body);
};
