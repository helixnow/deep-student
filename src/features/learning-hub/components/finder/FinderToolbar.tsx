import React, { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import {
  CaretLeft,
  CaretRight,
  Check,
  DotsThree,
  FolderPlus,
  Plus,
  List,
  MagnifyingGlass,
  SortAscending,
  SortDescending,
  SquaresFour,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useImeSafeControlledValue } from '@/components/ui/shad/useImeSafeControlledValue';
import {
  classifyWbSysWidth,
  type WbSysSizeClass,
} from '@/features/workbench/apps/system/useWbSysSize';
import type { SortBy, SortOrder, ViewMode } from '../../stores/finderStore';

interface FinderToolbarProps {
  breadcrumbs: { id: string; name: string }[];
  onBreadcrumbClick: (index: number) => void;
  currentTitle?: string;
  onNavigateHome?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onBack?: () => void;
  onForward?: () => void;
  viewMode?: ViewMode;
  onViewModeChange?: (mode: ViewMode) => void;
  sortBy?: SortBy;
  sortOrder?: SortOrder;
  onSortChange?: (sortBy: SortBy, sortOrder: SortOrder) => void;
  searchExpandSeq?: number;
  searchQuery?: string;
  onSearchChange?: (value: string) => void;
  /** View-honest placeholder (recent/trash/favorites/smart folder) */
  searchPlaceholder?: string;
  searchDisabled?: boolean;
  onNewFolder?: () => void;
  /** 可见「导入资料…」按钮回调；未传时从 createMenuItems 中自动提取 onNewTextbook */
  onImportFiles?: () => void;
  /** 「新建」菜单内容（FinderCreateMenuItems）；桌面壳下快捷访问栏不带 + 按钮，入口放顶栏 */
  createMenuItems?: React.ReactNode;
  titlebarMode?: false | 'shell' | 'window';
}

/** 触屏面包屑命中区扩展：padding 撑出热区，负 margin 抵消占位（对齐 MobileBreadcrumb 范式） */
const CRUMB_TOUCH_HIT_CLASS =
  '[@media(pointer:coarse)]:!px-1.5 [@media(pointer:coarse)]:!py-2.5 [@media(pointer:coarse)]:!-mx-0.5 [@media(pointer:coarse)]:!-my-2.5';

const SORT_OPTIONS: { value: SortBy; labelKey: string }[] = [
  { value: 'name', labelKey: 'finder.sort.name' },
  { value: 'updatedAt', labelKey: 'finder.sort.updatedAt' },
  { value: 'createdAt', labelKey: 'finder.sort.createdAt' },
  { value: 'type', labelKey: 'finder.sort.type' },
  { value: 'size', labelKey: 'finder.sort.size' },
];

/**
 * 工具栏自身宽度分级（与 O18 useWbSysSize 同源阈值 classifyWbSysWidth）。
 *
 * legacy 全屏页没有 data-wb-sys-size 宿主可读，workbench 标题栏槽的宽度
 * 也不等于窗口内容区宽度，因此直接用 ResizeObserver 观察工具栏自身：
 * compact（<640px）时把排序 / 新建 / 刷新收进溢出菜单，避免窄窗按钮溢出换行。
 * 分级结果同时写到根元素 data-wb-size 属性，供 CSS / 测试消费。
 */
function useToolbarSizeClass(): {
  ref: React.RefObject<HTMLDivElement>;
  sizeClass: WbSysSizeClass;
} {
  const ref = useRef<HTMLDivElement>(null);
  const [sizeClass, setSizeClass] = useState<WbSysSizeClass>('wide');
  const lastRef = useRef<WbSysSizeClass>('wide');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const apply = (width: number) => {
      const next = classifyWbSysWidth(width);
      if (el.getAttribute('data-wb-size') !== next) {
        el.setAttribute('data-wb-size', next);
      }
      if (lastRef.current !== next) {
        lastRef.current = next;
        setSizeClass(next);
      }
    };

    apply(el.getBoundingClientRect().width || el.clientWidth);

    // jsdom / 老 WebView 无 ResizeObserver 时安全兜底为首帧量宽结果
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const box = entry.contentBoxSize?.[0];
      apply(box ? box.inlineSize : entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return { ref, sizeClass };
}

/** 可点击压缩面包屑：根 / 中间可点，末级文本；深度大时 Home › … › current */
function CompressedBreadcrumbs({
  breadcrumbs,
  onBreadcrumbClick,
  onNavigateHome,
  currentTitle,
  rootLabel,
}: {
  breadcrumbs: { id: string; name: string }[];
  onBreadcrumbClick: (index: number) => void;
  onNavigateHome?: () => void;
  currentTitle?: string;
  rootLabel: string;
}) {
  const lastCrumb = breadcrumbs[breadcrumbs.length - 1];
  const title = currentTitle || lastCrumb?.name || rootLabel;
  const deep = breadcrumbs.length > 2;

  const sep = (
    <span className="shrink-0 px-0.5 text-foreground/35" aria-hidden>
      ›
    </span>
  );

  const homeButton = (
    <DsButton
      variant="ghost"
      size="sm"
      onClick={() => (onNavigateHome ? onNavigateHome() : onBreadcrumbClick(-1))}
      className={cn(
        'shrink-0 !h-auto !min-w-0 !px-1 !py-0 text-ui font-medium tracking-tight',
        CRUMB_TOUCH_HIT_CLASS,
        breadcrumbs.length === 0
          ? 'text-foreground/85 cursor-default'
          : 'text-foreground/55 hover:text-foreground'
      )}
      title={rootLabel}
      aria-label={rootLabel}
      disabled={breadcrumbs.length === 0}
    >
      <span className="block truncate max-w-[120px]">{rootLabel}</span>
    </DsButton>
  );

  if (breadcrumbs.length === 0) {
    return (
      <nav data-agent-entity="files:path" className="pointer-events-auto flex min-w-0 max-w-full flex-1 items-center justify-start gap-0.5 rounded-md" aria-label={rootLabel}>
        <span
          className="block min-w-0 flex-1 truncate text-left text-ui font-medium tracking-tight text-foreground/85"
          title={title}
        >
          {title}
        </span>
      </nav>
    );
  }

  if (deep) {
    // 深度路径：Home › … › parent › current；省略号跳到第一个被折叠的祖先。
    const parentIndex = breadcrumbs.length - 2;
    const parentCrumb = breadcrumbs[parentIndex];
    const currentLabel = lastCrumb?.name || title;
    return (
      <nav data-agent-entity="files:path" className="pointer-events-auto flex min-w-0 max-w-full items-center justify-start gap-0.5 rounded-md" aria-label={title}>
        {homeButton}
        {sep}
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => onBreadcrumbClick(0)}
          className={cn('shrink-0 !h-auto !min-w-0 !px-1 !py-0 text-ui font-medium tracking-tight text-foreground/55 hover:text-foreground', CRUMB_TOUCH_HIT_CLASS)}
          title={breadcrumbs[0]?.name}
          aria-label={breadcrumbs[0]?.name || '…'}
        >
          …
        </DsButton>
        {sep}
        {parentCrumb ? (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => onBreadcrumbClick(parentIndex)}
            className={cn('shrink-0 !h-auto !min-w-0 !px-1 !py-0 text-ui font-medium tracking-tight text-foreground/55 hover:text-foreground', CRUMB_TOUCH_HIT_CLASS)}
            title={parentCrumb.name}
          >
            <span className="block truncate max-w-[120px]">{parentCrumb.name}</span>
          </DsButton>
        ) : null}
        {parentCrumb ? sep : null}
        <span
          className="min-w-0 flex-1 truncate text-ui font-medium tracking-tight text-foreground/85"
          title={currentLabel}
        >
          {currentLabel}
        </span>
      </nav>
    );
  }

  return (
    <nav data-agent-entity="files:path" className="pointer-events-auto flex min-w-0 max-w-full items-center justify-start gap-0.5 rounded-md" aria-label={title}>
      {homeButton}
      {breadcrumbs.map((crumb, index) => {
        const isLast = index === breadcrumbs.length - 1;
        return (
          <React.Fragment key={crumb.id}>
            {sep}
            {isLast ? (
              <span
                className="min-w-0 flex-1 truncate text-ui font-medium tracking-tight text-foreground/85"
                title={crumb.name}
              >
                {crumb.name}
              </span>
            ) : (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => onBreadcrumbClick(index)}
                className={cn('shrink-0 !h-auto !min-w-0 !px-1 !py-0 text-ui font-medium tracking-tight text-foreground/55 hover:text-foreground', CRUMB_TOUCH_HIT_CLASS)}
                title={crumb.name}
              >
                <span className="block truncate max-w-[120px]">{crumb.name}</span>
              </DsButton>
            )}
          </React.Fragment>
        );
      })}
    </nav>
  );
}

/** Tahoe Finder-style chrome. Content controls stay in the top toolbar; the bottom bar is status-only. */
export const FinderToolbar = React.memo(function FinderToolbar({
  breadcrumbs,
  onBreadcrumbClick,
  currentTitle,
  onNavigateHome,
  canGoBack = false,
  canGoForward = false,
  onBack,
  onForward,
  viewMode = 'grid',
  onViewModeChange,
  sortBy = 'updatedAt',
  sortOrder = 'desc',
  onSortChange,
  searchExpandSeq,
  searchQuery = '',
  onSearchChange,
  searchPlaceholder,
  searchDisabled = false,
  onNewFolder,
  createMenuItems,
  titlebarMode = false,
}: FinderToolbarProps) {
  const { t } = useTranslation('learningHub');
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  // ★ 窄窗（compact）时排序 / 新建 / 刷新收进溢出菜单
  const { ref: sizeRef, sizeClass } = useToolbarSizeClass();
  const isCompact = sizeClass === 'compact';
  const rootLabel = t('folder.root');
  // 禁用时给出原因（此前直接 disabled 无解释，用户不知为何不可用）
  const resolvedSearchPlaceholder = searchDisabled
    ? t('finder.search.placeholderDisabled')
    : searchPlaceholder || t('finder.search.placeholder');

  // 触屏图标钮：视觉保持 40px（44px 会溢出 38px 窗口标题栏 chrome），
  // 伪元素 after:-inset-1 外扩 4px 使触控命中区达 48px，明确 ≥44px（对齐 FinderQuickAccess 范式）
  const navButtons = (
    <div className="finder-toolbar-control-group flex shrink-0 items-center gap-0.5">
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
        onClick={onBack}
        disabled={!canGoBack}
        title={t('finder.toolbar.back')}
        aria-label={t('finder.toolbar.back')}
      >
        <CaretLeft size={16} />
      </DsButton>
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
        onClick={onForward}
        disabled={!canGoForward}
        title={t('finder.toolbar.forward')}
        aria-label={t('finder.toolbar.forward')}
      >
        <CaretRight size={16} />
      </DsButton>
    </div>
  );

  // 排序菜单项（宽窗独立排序菜单与窄窗溢出菜单共用）
  const sortMenuEntries = onSortChange ? (
    <>
      {SORT_OPTIONS.map((option) => (
        <AppMenuItem
          key={option.value}
          onClick={() => onSortChange(option.value, sortOrder)}
          icon={sortBy === option.value ? <Check size={14} /> : <span className="w-3.5" />}
        >
          {t(option.labelKey)}
        </AppMenuItem>
      ))}
      <AppMenuSeparator />
      <AppMenuItem
        onClick={() => onSortChange(sortBy, 'asc')}
        icon={sortOrder === 'asc' ? <Check size={14} /> : <span className="w-3.5" />}
      >
        {t('finder.sort.asc')}
      </AppMenuItem>
      <AppMenuItem
        onClick={() => onSortChange(sortBy, 'desc')}
        icon={sortOrder === 'desc' ? <Check size={14} /> : <span className="w-3.5" />}
      >
        {t('finder.sort.desc')}
      </AppMenuItem>
    </>
  ) : null;

  const viewModeToggle = onViewModeChange ? (
    <div className="finder-toolbar-control-group pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/60 p-0.5">
      {(['grid', 'list'] as ViewMode[]).map((mode) => (
        <DsButton
          key={mode}
          variant="ghost"
          size="icon"
          iconOnly
          className={cn(
            "pointer-events-auto relative !h-7 !w-7 !p-1 rounded-md [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-['']",
            viewMode === mode ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:bg-background/60'
          )}
          onClick={() => onViewModeChange(mode)}
          title={mode === 'grid' ? t('finder.viewMode.grid') : t('finder.viewMode.list')}
          aria-label={mode === 'grid' ? t('finder.viewMode.grid') : t('finder.viewMode.list')}
          aria-pressed={viewMode === mode}
        >
          {mode === 'grid' ? <SquaresFour size={16} /> : <List size={16} />}
        </DsButton>
      ))}
    </div>
  ) : null;

  // ★ 窄窗溢出菜单：新建文件夹（仅在无统一创建菜单时） / 排序 收进一个 … 菜单
  const showStandaloneNewFolder = Boolean(onNewFolder && !createMenuItems);
  const overflowMenu = (showStandaloneNewFolder || onSortChange) ? (
    <AppMenu open={overflowMenuOpen} onOpenChange={setOverflowMenuOpen}>
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
          title={t('finder.toolbar.more')}
          aria-label={t('finder.toolbar.more')}
          data-finder-toolbar-overflow
        >
          <DotsThree size={16} weight="bold" />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="end" width={190}>
        {showStandaloneNewFolder && onNewFolder && (
          <AppMenuItem icon={<FolderPlus size={14} />} onClick={onNewFolder}>
            {t('finder.toolbar.newFolder')}
          </AppMenuItem>
        )}
        {sortMenuEntries && showStandaloneNewFolder && <AppMenuSeparator />}
        {sortMenuEntries}
      </AppMenuContent>
    </AppMenu>
  ) : null;

  const createMenu = createMenuItems ? (
    <AppMenu>
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
          title={t('finder.toolbar.new')}
          aria-label={t('finder.toolbar.new')}
        >
          <Plus size={16} weight="bold" />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="end" className="min-w-[180px]">
        {createMenuItems}
      </AppMenuContent>
    </AppMenu>
  ) : null;

  const utilityButtons = isCompact ? (
    <>
      {viewModeToggle}
      {createMenu}
      {overflowMenu}
    </>
  ) : (
    <>
      {viewModeToggle}
      {createMenu}

      {onSortChange && (
        <AppMenu open={sortMenuOpen} onOpenChange={setSortMenuOpen}>
          <AppMenuTrigger asChild>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
              title={t('finder.sort.title')}
              aria-label={t('finder.sort.title')}
            >
              {sortOrder === 'asc' ? <SortAscending size={16} /> : <SortDescending size={16} />}
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="start" width={170}>
            {sortMenuEntries}
          </AppMenuContent>
        </AppMenu>
      )}

      {showStandaloneNewFolder && onNewFolder && (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
          onClick={onNewFolder}
          title={t('finder.toolbar.newFolder')}
          aria-label={t('finder.toolbar.newFolder')}
        >
          <FolderPlus size={16} />
        </DsButton>
      )}

    </>
  );

  // 搜索框受控值走 IME 组字保护：组字中不派发、不回写 DOM（#455）
  const searchInputProps = useImeSafeControlledValue<HTMLInputElement>({
    value: searchQuery,
    onChange: (event) => onSearchChange?.(event.target.value),
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchExpanded, setSearchExpanded] = useState(false);
  const previousSearchSeq = useRef(searchExpandSeq);
  const canExpandSearch = Boolean(onSearchChange) && !searchDisabled;
  useLayoutEffect(() => {
    if (searchExpandSeq === previousSearchSeq.current) return;
    previousSearchSeq.current = searchExpandSeq;
    if (!canExpandSearch) return;
    setSearchExpanded(true);
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [searchExpandSeq, canExpandSearch]);
  const isSearchOpen = !titlebarMode || searchExpanded || Boolean(searchQuery);

  const searchField = onSearchChange ? (
    isSearchOpen ? (
      <div
        className={cn(
          'pointer-events-auto relative min-w-[80px] shrink',
          isCompact ? 'w-[128px]' : titlebarMode ? 'w-[168px]' : 'ml-1 w-[180px]'
        )}
      >
        <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-foreground/45" size={14} />
        <input
          ref={searchInputRef}
          type="search"
          {...searchInputProps}
          disabled={searchDisabled}
          placeholder={resolvedSearchPlaceholder}
          aria-label={resolvedSearchPlaceholder}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || isComposingKeyEvent(event)) return;
            if (!searchQuery && !titlebarMode) return;
            event.preventDefault();
            event.stopPropagation();
            if (searchQuery) {
              onSearchChange('');
            } else {
              setSearchExpanded(false);
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => {
            searchInputProps.onBlur(event);
            if (titlebarMode && !event.currentTarget.value) {
              setSearchExpanded(false);
            }
          }}
          className={cn(
            'h-7 w-full appearance-none rounded-lg border border-border/45 bg-background/60 pl-8 pr-2.5 text-ui [@media(pointer:coarse)]:!text-base text-foreground outline-none placeholder:text-foreground/45 focus:border-[color:var(--border)] focus:bg-background [&::-webkit-search-cancel-button]:hidden',
            searchQuery && '!pr-8 [@media(pointer:coarse)]:!pr-11',
            // 标题栏模式受 38px 窗口 chrome 约束，触屏保持 40px；内嵌顶栏无高度约束，触屏升至 44px 命中区
            titlebarMode ? '[@media(pointer:coarse)]:!h-10' : '[@media(pointer:coarse)]:!h-11'
          )}
        />
        {searchQuery && !searchDisabled && (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={t('finder.empty.clearSearch')}
            title={t('finder.empty.clearSearch')}
            className="absolute right-0 top-1/2 !h-7 !w-7 -translate-y-1/2 text-muted-foreground"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onSearchChange('');
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} aria-hidden="true" />
          </DsButton>
        )}
      </div>
    ) : (
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        disabled={searchDisabled}
        className="pointer-events-auto relative !h-7 !w-7 !p-1 rounded-lg [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-[''] text-foreground/70 hover:bg-[color:var(--interactive-hover)] hover:text-foreground"
        title={resolvedSearchPlaceholder}
        aria-label={resolvedSearchPlaceholder}
        aria-expanded={false}
        onClick={() => {
          setSearchExpanded(true);
          requestAnimationFrame(() => searchInputRef.current?.focus());
        }}
      >
        <MagnifyingGlass size={16} />
      </DsButton>
    )
  ) : null;

  const breadcrumbCenter = (
    <CompressedBreadcrumbs
      breadcrumbs={breadcrumbs}
      onBreadcrumbClick={onBreadcrumbClick}
      onNavigateHome={onNavigateHome}
      currentTitle={currentTitle}
      rootLabel={rootLabel}
    />
  );

  // 标题栏模式：面包屑使用两侧控件之间的剩余空间，避免绝对定位压住操作。
  if (titlebarMode) {
    return (
      <div
        ref={sizeRef}
        data-wb-size={sizeClass}
        className="finder-toolbar pointer-events-none relative h-full shrink-0 bg-transparent py-0 pl-1 pr-2"
      >
        <div className="relative z-10 flex h-full min-w-0 items-center gap-1.5">
          {/* 左侧：导航 + 左对齐面包屑（标准 macOS Finder 重心分布） */}
          <div className="flex shrink-0 items-center gap-1">
            {navButtons}
          </div>
          <div className="flex min-w-0 flex-1 items-center justify-start overflow-hidden pl-2 pr-1">
            {breadcrumbCenter}
          </div>
          {/* 右侧：功能操作 + 搜索 */}
          <div className="flex shrink-0 items-center gap-1">
            {utilityButtons}
            {searchField}
          </div>
        </div>
      </div>
    );
  }

  // 非标题栏（内嵌顶栏）：左轴与下方列表 px-3 对齐，右侧仅保留单一分段控件与轻量图标
  return (
    <div
      ref={sizeRef}
      data-wb-size={sizeClass}
      className="finder-toolbar shrink-0 border-b border-[color:var(--shell-chrome-border)] bg-[color:var(--shell-titlebar-surface)] px-3 py-1.5"
    >
      <div className="flex h-full min-w-0 items-center gap-1.5">
        {navButtons}
        <div className="flex min-w-0 flex-1 items-center justify-start overflow-hidden px-1 text-left">
          {breadcrumbCenter}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {utilityButtons}
        </div>
        {searchField}
      </div>
    </div>
  );
});
