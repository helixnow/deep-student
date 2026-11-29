/**
 * Chat V2 - 页面导航组件
 *
 * 教材导学模式的页面导航器
 * 支持页面切换、缩略图预览和页码跳转
 */

import React, { useState, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type StoreApi } from 'zustand';
import { cn } from '@/utils/cn';
import { isImeComposing } from '@/utils/keyboard';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import {
  CaretLeft,
  CaretRight,
  CaretDoubleLeft,
  CaretDoubleRight,
  BookOpen,
  CircleNotch,
  WarningCircle,
  ArrowClockwise,
  Image,
} from '@phosphor-icons/react';
import type { ChatStore } from '../../../core/types';
import type { TextbookModeState, TextbookPage } from '../textbook';
import {
  setCurrentPage,
  goToPreviousPage,
  goToNextPage,
  reloadTextbook,
} from '../textbook';

// ============================================================================
// 类型定义
// ============================================================================

export interface PageNavigatorProps {
  /** Store 实例（用于读取 modeState） */
  store: StoreApi<ChatStore>;
}

// ============================================================================
// 页面导航组件
// ============================================================================

/**
 * PageNavigator - 教材页面导航器
 *
 * 功能：
 * 1. 显示当前页码 / 总页数
 * 2. 上一页 / 下一页按钮
 * 3. 首页 / 末页快捷跳转
 * 4. 页码输入跳转
 * 5. 当前页缩略图预览
 * 6. 加载状态 / 错误状态显示
 * 7. 支持暗色/亮色主题
 */
export const PageNavigator: React.FC<PageNavigatorProps> = ({ store }) => {
  const { t } = useTranslation('chatV2');
  const [isThumbExpanded, setIsThumbExpanded] = useState(false);
  const [inputPage, setInputPage] = useState('');

  // 使用 useStore 订阅状态
  const mode = useStore(store, (s) => s.mode);
  const modeState = useStore(store, (s) => s.modeState as unknown as TextbookModeState | null);

  // hooks 必须在 early return 之前，因此这里用可选值兜底
  const currentPage = modeState?.currentPage ?? 1;
  const totalPages = modeState?.totalPages ?? 0;
  const pages = modeState?.pages ?? [];

  // 获取当前页数据
  const currentPageData = useMemo(
    () => pages.find((p) => p.pageNum === currentPage),
    [pages, currentPage]
  );

  // 处理页码输入
  const handlePageInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setInputPage(e.target.value);
    },
    []
  );

  // 处理页码跳转
  const handlePageJump = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        if (isImeComposing(e)) return;
        const pageNum = parseInt(inputPage, 10);
        if (!isNaN(pageNum) && totalPages > 0) {
          // 超界输入钳制到首/末页，而不是静默忽略（用户输入 999 期望跳到末页）
          const clamped = Math.min(Math.max(pageNum, 1), totalPages);
          setCurrentPage(store.getState(), clamped);
          setInputPage('');
        }
      }
    },
    [inputPage, totalPages, store]
  );

  // 处理重试
  const handleRetry = useCallback(() => {
    reloadTextbook(store.getState()).catch(console.error);
  }, [store]);

  // 如果不是 textbook 模式或没有 modeState，不渲染
  if (!modeState || mode !== 'textbook') {
    return null;
  }

  const { loadingStatus, loadingError } = modeState;

  // 加载中状态
  if (loadingStatus === 'loading') {
    return (
      <div
        className={cn(
          'rounded-lg border p-3',
          'bg-muted/30 border-border/50',
          'dark:bg-muted/20 dark:border-border/30',
          'flex items-center gap-3'
        )}
      >
        <CircleNotch size={20} className="animate-spin text-primary" />
        <span className="text-sm text-muted-foreground">
          {t('textbook.loading')}
        </span>
      </div>
    );
  }

  // 错误状态
  if (loadingStatus === 'error') {
    return (
      <div
        className={cn(
          'rounded-lg border p-3',
          'bg-destructive/5 border-destructive/30',
          'dark:bg-destructive/10 dark:border-destructive/20',
          'flex items-center justify-between'
        )}
      >
        <div className="flex items-center gap-2">
          <WarningCircle size={20} className="text-destructive" />
          <span className="text-sm text-destructive">
            {loadingError || t('textbook.loadError')}
          </span>
        </div>
        <DsButton variant="ghost" size="sm" onClick={handleRetry} className="text-primary hover:bg-primary/10 [@media(pointer:coarse)]:!h-11">
          <ArrowClockwise size={12} />
          {t('textbook.retry')}
        </DsButton>
      </div>
    );
  }

  // 没有页面
  if (totalPages === 0) {
    return (
      <div
        className={cn(
          'rounded-lg border p-3',
          'bg-muted/30 border-border/50',
          'dark:bg-muted/20 dark:border-border/30',
          'flex items-center gap-2 text-muted-foreground'
        )}
      >
        <BookOpen size={20} />
        <span className="text-sm">{t('textbook.noPages')}</span>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'rounded-lg border',
        'bg-card border-border/50',
        'dark:bg-card dark:border-border/30',
        'transition-colors'
      )}
    >
      {/* 主导航栏 */}
      <div className="flex items-center justify-between px-3 py-2">
        {/* 左侧：标题和图标 */}
        <div className="flex items-center gap-2">
          <BookOpen size={16} className="text-primary" />
          <span className="text-sm font-medium text-foreground">
            {t('textbook.title')}
          </span>
        </div>

        {/* 中间：分页控制 */}
        <div className="flex items-center gap-1">
          {/* 首页按钮 */}
          <NavigationButton
            onClick={() => setCurrentPage(store.getState(), 1)}
            disabled={currentPage <= 1}
            title={t('textbook.firstPage')}
          >
            <CaretDoubleLeft size={16} />
          </NavigationButton>

          {/* 上一页按钮 */}
          <NavigationButton
            onClick={() => goToPreviousPage(store.getState())}
            disabled={currentPage <= 1}
            title={t('textbook.prevPage')}
          >
            <CaretLeft size={16} />
          </NavigationButton>

          {/* 页码显示/输入 */}
          <div className="flex items-center gap-1 px-2">
            <Input
              type="text"
              inputMode="numeric"
              value={inputPage}
              onChange={handlePageInput}
              onKeyDown={handlePageJump}
              placeholder={String(currentPage)}
              className={cn(
                'w-10 h-6 text-center text-sm rounded',
                // 📱 16px 输入契约：coarse 指针下防 iOS 聚焦自动放大，页码位数多时加宽，高度提到 44px 触控目标
                '[@media(pointer:coarse)]:text-[16px] [@media(pointer:coarse)]:w-14 [@media(pointer:coarse)]:h-11',
                'bg-muted/50 border border-border/50',
                'focus:outline-none focus:ring-1 focus:ring-primary',
                'placeholder:text-foreground'
              )}
            />
            <span className="text-sm text-muted-foreground">/</span>
            <span className="text-sm text-foreground">{totalPages}</span>
          </div>

          {/* 下一页按钮 */}
          <NavigationButton
            onClick={() => goToNextPage(store.getState())}
            disabled={currentPage >= totalPages}
            title={t('textbook.nextPage')}
          >
            <CaretRight size={16} />
          </NavigationButton>

          {/* 末页按钮 */}
          <NavigationButton
            onClick={() => setCurrentPage(store.getState(), totalPages)}
            disabled={currentPage >= totalPages}
            title={t('textbook.lastPage')}
          >
            <CaretDoubleRight size={16} />
          </NavigationButton>
        </div>

        {/* 右侧：缩略图切换 */}
        <DsButton variant="ghost" size="sm" onClick={() => setIsThumbExpanded((prev) => !prev)} className={cn('[@media(pointer:coarse)]:!h-11', isThumbExpanded && 'bg-muted/50 text-foreground')}>
          <Image size={12} />
          {t('textbook.preview')}
        </DsButton>
      </div>

      {/* 缩略图预览区域 */}
      {isThumbExpanded && currentPageData && (
        <div className="border-t border-border/30 p-3">
          <div
            className={cn(
              'relative rounded-lg overflow-hidden',
              'bg-muted/30',
              'max-h-48'
            )}
          >
            <img
              src={currentPageData.thumbnail || currentPageData.imageUrl}
              alt={t('textbook.pageAlt', { page: currentPage })}
              className="w-full h-auto object-contain"
            />
            {/* 页码标签 */}
            <div
              className={cn(
                'absolute bottom-2 right-2 px-2 py-0.5 rounded',
                'bg-black/60 text-white text-xs'
              )}
            >
              {t('textbook.pageLabel', { page: currentPage })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 导航按钮子组件
// ============================================================================

interface NavigationButtonProps {
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  children: React.ReactNode;
}

const NavigationButton: React.FC<NavigationButtonProps> = ({
  onClick,
  disabled,
  title,
  children,
}) => {
  return (
    <DsButton
      variant="ghost"
      size="icon"
      iconOnly
      onClick={onClick}
      disabled={disabled}
      aria-label={title}
      title={title}
      // 📱 44px 触控目标：coarse 指针下放大真实尺寸（flex 布局自动让位，不会互相重叠）；
      // 相邻按钮仅 gap-1 密排，禁用 after:-inset 伪元素外扩以免热区互相覆盖
      className="!w-9 !h-9 lg:!w-7 lg:!h-7 [@media(pointer:coarse)]:!w-11 [@media(pointer:coarse)]:!h-11"
    >
      {children}
    </DsButton>
  );
};
