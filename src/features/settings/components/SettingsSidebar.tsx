/**
 * 设置页面侧边栏组件
 * 从 Settings.tsx 提取
 *
 * 搜索交互（O 打磨）：
 * - 结果列表支持 ↑/↓ 选择、Enter 跳转（combobox/listbox 语义，IME 组合期不消费）；
 * - 跳转后经 settingsSearchReveal 在内容区滚动定位并高亮命中行；
 * - 空白搜索 / 无结果分别给出空态提示，无结果态附「清空搜索」快捷出口。
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, MagnifyingGlass, X } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import {
  WorkbenchSidebarRow,
  WorkbenchSidebarSurface,
} from '@/features/workbench/components/sidebar';
import {
  SETTINGS_BACK_BUTTON_LABEL,
  SETTINGS_NAV_ITEM_LABEL_CLASS_NAME,
} from './sidebarSettings';
import { Input } from '@/components/ui/shad/Input';
import { revealSettingsResult, useSettingsSearch, useSettingsSearchKeys, type SettingsSearchHit } from './settingsSearch';
import { settingsDirectoryEntries, type SettingsSearchIndexItem, type SettingsSidebarCategory, type SettingsSidebarNavItem } from './useSettingsNavigation';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { SettingsAboutFooter } from './SettingsAboutFooter';

export interface SettingsSidebarProps {
  isSmallScreen: boolean;
  globalLeftPanelCollapsed: boolean;
  desktopMode?: 'self' | 'slot';
  sidebarSearchQuery: string;
  setSidebarSearchQuery: (v: string) => void;
  sidebarSearchFocused: boolean;
  setSidebarSearchFocused: (v: boolean) => void;
  settingsSearchIndex: SettingsSearchIndexItem[];
  sidebarNavItems: SettingsSidebarNavItem[];
  /** 一级分类；省略时保留旧的平铺导航，便于嵌入方和旧测试渐进迁移。 */
  sidebarCategories?: SettingsSidebarCategory[];
  activeTab: string;
  setActiveTab: (tab: string) => void | boolean;
  setSidebarOpen: (v: boolean) => void;
  onBack?: () => void;
}

export const SettingsSidebar: React.FC<SettingsSidebarProps> = ({
  isSmallScreen,
  globalLeftPanelCollapsed,
  desktopMode = 'self',
  sidebarSearchQuery,
  setSidebarSearchQuery,
  sidebarSearchFocused: _sidebarSearchFocused,
  setSidebarSearchFocused,
  settingsSearchIndex,
  sidebarNavItems,
  sidebarCategories,
  activeTab,
  setActiveTab,
  setSidebarOpen,
  onBack,
}) => {
  const { t } = useTranslation(['settings']);
  const isCollapsed = !isSmallScreen && globalLeftPanelCollapsed;
  const searchListId = useId();
  const keys = useSettingsSearchKeys();

  const inputRef = useRef<HTMLInputElement>(null);
  const navListRef = useRef<HTMLUListElement>(null);
  const searchQuery = sidebarSearchQuery.trim();
  const isWhitespaceQuery = sidebarSearchQuery.length > 0 && searchQuery.length === 0;
  const searchResults = useSettingsSearch(settingsSearchIndex, sidebarNavItems, searchQuery);
  // 注册项动态增删时，维持已选目标而非复用上一次的数组下标。
  const [selectedResult, setSelectedResult] = useState<SettingsSearchHit | null>(null);
  const activeResultIndex = Math.max(0, searchResults.findIndex((item) =>
    item.tab === selectedResult?.tab && item.label === selectedResult.label && item.subTab === selectedResult.subTab));
  const activeOptionId = searchResults.length ? `${searchListId}-option-${activeResultIndex}` : undefined;
  const changeQuery = useCallback((value: string) => {
    setSelectedResult(null);
    setSidebarSearchQuery(value);
  }, [setSidebarSearchQuery]);
  const clearQuery = () => {
    changeQuery('');
    inputRef.current?.focus();
  };

  useEffect(() => {
    if (!isCollapsed && activeOptionId) {
      document.getElementById(activeOptionId)?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeOptionId, searchQuery, isCollapsed]);

  useEffect(() => {
    if (isCollapsed || sidebarSearchQuery) return;
    navListRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
  }, [isCollapsed, sidebarSearchQuery, activeTab]);

  const tabLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    sidebarNavItems.forEach((item) => map.set(item.value, item.label));
    sidebarCategories?.forEach((category) => {
      category.items.forEach((item) => map.set(item.value, `${category.label} / ${item.label}`));
    });
    return map;
  }, [sidebarNavItems, sidebarCategories]);

  // 脏数据确认框只负责切页。确认后再执行定位，取消则保留输入和原高亮。
  const pendingTab = useSettingsShellStore((state) => state.pendingRoute ? null : state.pendingTabChange);
  const deferredResult = useRef<SettingsSearchHit | null>(null);
  const finishSearch = useCallback((item: SettingsSearchHit) => {
    revealSettingsResult(item);
    changeQuery('');
    if (isSmallScreen) setSidebarOpen(false);
  }, [changeQuery, isSmallScreen, setSidebarOpen]);

  useEffect(() => {
    const item = deferredResult.current;
    if (!item || pendingTab === item.tab) return;
    deferredResult.current = null;
    if (activeTab === item.tab) finishSearch(item);
  }, [activeTab, pendingTab, finishSearch]);

  const activateSearchResult = (item: SettingsSearchHit) => {
    if (setActiveTab(item.tab) === false) {
      if (useSettingsShellStore.getState().pendingTabChange === item.tab) deferredResult.current = item;
      return;
    }
    finishSearch(item);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (keys.ignore(e) || e.currentTarget.value !== sidebarSearchQuery) return;
    if (e.key === 'Escape') {
      if (sidebarSearchQuery) {
        e.preventDefault();
        e.stopPropagation();
        clearQuery();
      }
      return;
    }
    if (!searchQuery || searchResults.length === 0) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelectedResult(searchResults[Math.min(activeResultIndex + 1, searchResults.length - 1)]);
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelectedResult(searchResults[Math.max(activeResultIndex - 1, 0)]);
        break;
      case 'Home':
        e.preventDefault();
        setSelectedResult(searchResults[0]);
        break;
      case 'End':
        e.preventDefault();
        setSelectedResult(searchResults[searchResults.length - 1]);
        break;
      case 'Enter': {
        e.preventDefault();
        if (e.repeat) return;
        // 复用同一颗结果按钮，让工作台窄窗也收到导航点击并收起抽屉。
        if (activeOptionId) {
          e.currentTarget.ownerDocument.getElementById(activeOptionId)?.querySelector('button')?.click();
        }
        break;
      }
      default:
        break;
    }
  };
  const desktopShellPaddingStyle: React.CSSProperties | undefined = isSmallScreen
    ? undefined
    : { paddingTop: 'calc(var(--shell-titlebar-height) + var(--shell-layout-gap))' };

  const showSearchResults = Boolean(searchQuery) && searchResults.length > 0;

  const sidebarContent = (
    <WorkbenchSidebarSurface
      ariaLabel={t('sidebar.navigation_label')}
      data-shell-layer={!isSmallScreen ? 'navigation' : undefined}
      data-shell-surface={!isSmallScreen ? 'navigation' : undefined}
      data-settings-sidebar
      aria-hidden={isCollapsed || undefined}
      className={cn(
        'study-shell-sidebar-frame font-sidebar-study-ui h-full w-full min-w-0 flex flex-col overflow-hidden bg-[color:var(--shell-navigation-panel)] text-[color:var(--shell-navigation-foreground)]',
        '[@media(pointer:coarse)]:[&_.desktop-shell-nav-row]:!min-h-[var(--touch-target-size)]',
        !isSmallScreen && 'border-r border-[color:var(--shell-navigation-border)]'
      )}
      style={desktopShellPaddingStyle}
    >
      <div className={cn('shrink-0 px-2 py-1', isCollapsed ? 'opacity-0' : 'space-y-0.5')}>
        {!isCollapsed && onBack ? (
          <DsButton
            variant="nav"
            size="md"
            onClick={onBack}
            className="desktop-shell-nav-row !w-full !justify-start !px-2.5 !py-1.5 text-left"
          >
            <ArrowLeft size={18} className="h-[18px] w-[18px]" />
            <span className={`truncate ${SETTINGS_NAV_ITEM_LABEL_CLASS_NAME}`}>
              {t('sidebar.back_to_home', { defaultValue: SETTINGS_BACK_BUTTON_LABEL })}
            </span>
          </DsButton>
        ) : null}
      </div>

      {/* 设置搜索入口：结果直接定位到分类内的设置项 */}
      {!isCollapsed && (
        <div className="shrink-0 px-2 pb-1">
          <div className="relative">
            <MagnifyingGlass
              aria-hidden
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[color:var(--sidebar-muted,var(--muted-foreground))] opacity-60"
            />
            <Input
              ref={inputRef}
              type="search"
              value={sidebarSearchQuery}
              onChange={(e) => changeQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              onFocus={() => setSidebarSearchFocused(true)}
              onCompositionStart={keys.startComposition}
              onCompositionEnd={keys.endComposition}
              onBlur={() => {
                keys.endComposition();
                setSidebarSearchFocused(false);
              }}
              placeholder={t('sidebar.search_placeholder')}
              aria-label={t('sidebar.search_placeholder')}
              role="combobox"
              aria-expanded={showSearchResults}
              aria-controls={showSearchResults ? searchListId : undefined}
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              data-settings-search
              data-wb-drawer-escape={sidebarSearchQuery ? '' : undefined}
              className={cn(
                'h-8 min-h-8 py-1 w-full appearance-none rounded-lg border border-transparent bg-[color:var(--interactive-hover)]/60',
                'pl-8 pr-2.5 text-ui text-[color:var(--sidebar-foreground)] placeholder:text-[color:var(--sidebar-muted,var(--muted-foreground))] placeholder:opacity-70',
                'outline-none transition-colors focus:border-[color:var(--border)] focus:bg-background',
                'focus-visible:outline-none focus-visible:ring-0 focus-visible:border-[color:var(--border)] focus-visible:bg-background',
                '[&::-webkit-search-cancel-button]:hidden'
              )}
            />
          </div>
        </div>
      )}

      {!isCollapsed && <CustomScrollArea
        className="min-h-0 flex-1"
        // OverlayScrollbars 会把 viewport 的 padding 强制清零，边距必须放在内层
        viewportClassName="h-full w-full min-h-0"
        trackOffsetTop={4}
        trackOffsetBottom={4}
      >
        <div className="px-2 py-1">
          {isWhitespaceQuery ? (
            <div
              className="flex flex-col items-center gap-1 px-3 py-6 text-center"
              role="status"
              data-settings-search-empty="prompt"
            >
              <MagnifyingGlass size={20} className="text-[color:var(--sidebar-muted,var(--muted-foreground))] opacity-50" aria-hidden />
              <p className="text-sm text-[color:var(--sidebar-muted,var(--muted-foreground))] opacity-80">
                {t('sidebar.search_empty_prompt')}
              </p>
            </div>
          ) : searchQuery ? (
            searchResults.length > 0 ? (
              <ul id={searchListId} role="listbox" aria-label={t('sidebar.search_placeholder')} className="space-y-0.5">
                {searchResults.map((item, idx) => (
                  <li
                    key={`${item.tab}-${item.subTab ?? ''}-${item.label}`}
                    id={`${searchListId}-option-${idx}`}
                    role="option"
                    aria-selected={idx === activeResultIndex}
                  >
                    <WorkbenchSidebarRow
                      rowType="nav"
                      isActive={idx === activeResultIndex}
                      hideLeadingSlot
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      className="!h-auto !min-h-11 !whitespace-normal !leading-4 [overflow-wrap:anywhere]"
                      onClick={() => activateSearchResult(item)}
                      onMouseMove={() => {
                        if (idx !== activeResultIndex) setSelectedResult(item);
                      }}
                    >
                      <span className="flex min-w-0 flex-col items-start text-left">
                        <span className={SETTINGS_NAV_ITEM_LABEL_CLASS_NAME}>{item.label}</span>
                        <span className="text-xs text-[color:var(--sidebar-muted,var(--muted-foreground))] opacity-70">
                          {tabLabelMap.get(item.tab) ?? item.tab}
                        </span>
                      </span>
                    </WorkbenchSidebarRow>
                  </li>
                ))}
              </ul>
            ) : (
              <div
                className="flex flex-col items-center gap-1.5 px-3 py-6 text-center"
                data-settings-search-empty="no-results"
                role="status"
              >
                <MagnifyingGlass size={20} className="text-[color:var(--sidebar-muted,var(--muted-foreground))] opacity-50" aria-hidden />
                <p className="text-sm font-medium text-[color:var(--sidebar-foreground)]">
                  {t('sidebar.no_results')}
                </p>
                <p className="text-xs text-[color:var(--sidebar-muted,var(--muted-foreground))] opacity-80">
                  {t('sidebar.no_results_hint')}
                </p>
                <DsButton
                  variant="ghost"
                  size="sm"
                  data-wb-drawer-stay
                  onClick={clearQuery}
                  className="mt-1 !h-auto min-h-7 !whitespace-normal gap-1 px-2 py-1 text-xs"
                >
                  <X size={12} weight="bold" />
                  {t('sidebar.clear_search')}
                </DsButton>
              </div>
            )
          ) : (
            <ul ref={navListRef} className="space-y-0.5" data-settings-category-list={sidebarCategories?.length ? '' : undefined}>
              {(sidebarCategories?.length ? settingsDirectoryEntries(sidebarCategories, sidebarNavItems) : sidebarNavItems).map((item) => {
                const Icon = item.icon;
                const category = 'items' in item ? item : undefined;
                const isActive = category
                  ? category.items.some((child) => child.value === activeTab)
                  : activeTab === item.value;
                const targetTab = category?.items[0]?.value ?? item.value;

                return (
                  <li key={`${category ? 'category' : 'tab'}-${item.value}`}>
                    <WorkbenchSidebarRow
                      rowType="nav"
                      isActive={isActive}
                      aria-label={item.label}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={isActive ? undefined : () => {
                        const allowed = setActiveTab(targetTab);
                        if (allowed !== false && isSmallScreen) setSidebarOpen(false);
                      }}
                      className={isActive ? 'cursor-default' : undefined}
                      title={undefined}
                      leftSlot={<Icon className="h-[18px] w-[18px] flex-shrink-0" />}
                    >
                      <span className={cn(SETTINGS_NAV_ITEM_LABEL_CLASS_NAME, 'block whitespace-normal leading-4 [overflow-wrap:anywhere]')}>
                        {item.label}
                      </span>
                    </WorkbenchSidebarRow>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </CustomScrollArea>}
      {Boolean(sidebarCategories?.length) && tabLabelMap.has('about') && !isCollapsed && (
        <SettingsAboutFooter
          active={activeTab === 'about'}
          onOpen={() => {
            const allowed = setActiveTab('about');
            if (allowed !== false && isSmallScreen) setSidebarOpen(false);
          }}
        />
      )}
    </WorkbenchSidebarSurface>
  );

  // 移动端直接返回内容（由 MobileSlidingLayout 处理滑动）
  if (isSmallScreen) {
    return sidebarContent;
  }

  if (desktopMode === 'slot') {
    return sidebarContent;
  }

  // 桌面端直接渲染
  return (
    <div
      className={cn(
        'h-full flex-shrink-0',
        'overflow-hidden transition-[width] duration-200 ease-[var(--panel-ease)]',
        globalLeftPanelCollapsed ? 'w-0' : 'w-[var(--shell-navigation-width)]'
      )}
      aria-hidden={globalLeftPanelCollapsed ? 'true' : undefined}
    >
      {sidebarContent}
    </div>
  );
};
