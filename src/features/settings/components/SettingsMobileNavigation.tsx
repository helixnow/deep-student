import { useEffect, useRef, type KeyboardEvent, type MutableRefObject } from 'react';
import { CaretRight, MagnifyingGlass } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { SettingsAboutFooter } from './SettingsAboutFooter';
import { revealSettingsResult, useSettingsSearch, useSettingsSearchKeys, type SettingsSearchHit } from './settingsSearch';
import { settingsDirectoryEntries, type SettingsSearchIndexItem, type SettingsSidebarCategory, type SettingsSidebarNavItem } from './useSettingsNavigation';

export type SettingsDirectoryPosition = { key: string; scrollTop: number };

function resultKey(item: SettingsSearchHit) {
  return JSON.stringify([item.tab, item.subTab, item.label]);
}

interface SettingsMobileNavigationProps {
  returnPosition?: MutableRefObject<SettingsDirectoryPosition | null>;
  categories: SettingsSidebarCategory[];
  items: SettingsSidebarNavItem[];
  searchIndex: SettingsSearchIndexItem[];
  query: string;
  onQueryChange: (query: string) => void;
  onOpenTab: (tab: string) => void | boolean;
}

/** Same six categories as desktop; results still jump straight to a setting. */
export function SettingsMobileNavigation({ categories, items, searchIndex, query, onQueryChange, onOpenTab, returnPosition }: SettingsMobileNavigationProps) {
  const { t } = useTranslation(['settings']);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const keys = useSettingsSearchKeys();
  const results = useSettingsSearch(searchIndex, items, query);
  // 分区返回时目录会重新挂载。按条目身份回焦，不能按下标命中新注册的其他项。
  // ScrollArea 在 effect 初始化 OverlayScrollbars，会复位初始化前的 scrollTop。
  useEffect(() => {
    const viewport = viewportRef.current;
    const position = returnPosition?.current;
    if (!viewport || !position) return;
    returnPosition.current = null;
    const row = position.key === 'about'
      ? viewport.querySelector<HTMLButtonElement>('[data-settings-about-footer] button')
      : Array.from(viewport.querySelectorAll<HTMLButtonElement>('[data-settings-entry]'))
        .find(button => button.dataset.settingsEntry === position.key);
    viewport.scrollTop = position.scrollTop;
    const target = row ?? inputRef.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }, [returnPosition]);

  const open = (tab: string, key: string) => {
    if (onOpenTab(tab) === false) return false;
    if (returnPosition) returnPosition.current = { key, scrollTop: viewportRef.current?.scrollTop ?? 0 };
    return true;
  };
  const clearSearch = () => {
    onQueryChange('');
    inputRef.current?.focus();
  };
  const openResult = (item: SettingsSearchHit) => {
    if (open(item.tab, resultKey(item))) revealSettingsResult(item);
  };
  // 移动端保留独立按钮与系统搜索框语义，接外接键盘时移动真实焦点。
  const handleKeyDown = (event: KeyboardEvent) => {
    if (keys.ignore(event) || !query) return;
    const inSearch = event.target === inputRef.current;
    if (inSearch && inputRef.current?.value !== query) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
      return;
    }
    if (!results.length) return;
    if (event.key === 'Enter' && inSearch) {
      event.preventDefault();
      if (!event.repeat) openResult(results[0]);
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const buttons = resultsRef.current?.querySelectorAll('button');
    if (!buttons?.length) return;
    const index = Array.from(buttons).findIndex((button) => button === event.target);
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) {
      inputRef.current?.focus();
      return;
    }
    const next = event.key === 'ArrowDown'
      ? Math.min(index + 1, buttons.length - 1)
      : inSearch ? buttons.length - 1 : index - 1;
    buttons[next]?.focus();
  };

  return (
    <CustomScrollArea
      className="settings-mobile-sheet-body scrollbar-none min-h-0 flex-1 w-full max-w-full"
      viewportClassName="settings-mobile-sheet-scroll-viewport h-full"
      viewportRef={viewportRef}
      trackOffsetTop={16}
      trackOffsetBottom={16}
      trackOffsetRight={0}
    >
      <div className="mx-auto w-full max-w-[40rem] space-y-4 px-4 pb-[calc(1.25rem+var(--mobile-safe-area-bottom,0px))] pt-4 sm:px-5">
        <div className="relative">
          <MagnifyingGlass aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/60" />
          <Input
            ref={inputRef}
            type="search"
            onCompositionStart={keys.startComposition}
            onCompositionEnd={keys.endComposition}
            onBlur={keys.endComposition}
            onKeyDown={handleKeyDown}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={t('settings:sidebar.search_placeholder')}
            aria-label={t('settings:sidebar.search_placeholder')}
            data-settings-search
            className="h-11 rounded-[14px] border-border/35 bg-[color:var(--surface-elevated)] pl-10 text-base shadow-[var(--shadow-content-subtle)]"
          />
        </div>

        {query ? (
          <div ref={resultsRef} onKeyDown={handleKeyDown} className="rounded-2xl border border-border/40 bg-background px-1.5 py-1.5">
            {results.length === 0 ? (
              <div className="px-3 py-8 text-center text-base text-muted-foreground" role="status">
                <p>{t(query.trim() ? 'settings:sidebar.no_results' : 'settings:sidebar.search_empty_prompt')}</p>
                <DsButton variant="ghost" size="md" className="mt-2 !min-h-11" onClick={clearSearch}>
                  {t('settings:sidebar.clear_search')}
                </DsButton>
              </div>
            ) : results.map((item) => {
              const section = items.find((nav) => nav.value === item.tab);
              const category = categories.find((group) => group.items.some((nav) => nav.value === item.tab));
              return (
                <DsButton
                  variant="ghost"
                  size="md"
                  key={resultKey(item)}
                  data-settings-entry={resultKey(item)}
                  onClick={() => openResult(item)}
                  className="!flex !h-auto !min-h-12 !w-full !justify-start !whitespace-normal !border-0 !px-3 !py-2 text-left"
                >
                  <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
                    <span className="block text-base font-medium text-foreground">{item.label}</span>
                    <span className="block text-sm text-muted-foreground">
                      {category ? `${category.label} / ${section?.label ?? item.tab}` : section?.label}
                    </span>
                  </span>
                  <CaretRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50" />
                </DsButton>
              );
            })}
          </div>
        ) : (
          <nav aria-label={t('settings:title')} data-settings-category-list className="overflow-hidden rounded-2xl border border-border/30 bg-[color:var(--surface-elevated)] shadow-[var(--shadow-shell-soft)]">
            {settingsDirectoryEntries(categories, items).map((entry) => {
              const Icon = entry.icon;
              const category = 'items' in entry;
              const description = category ? entry.items.map((item) => item.label).join(' · ') : entry.mobileDescription;
              return (
                <DsButton
                  key={`${category ? 'category' : 'tab'}-${entry.value}`}
                  variant="ghost"
                  size="md"
                  data-settings-entry={entry.value}
                  onClick={() => open(category ? entry.items[0].value : entry.value, entry.value)}
                  aria-label={entry.label}
                  className="!flex !h-auto !min-h-[60px] !w-full !items-center !justify-start !gap-3 !rounded-none !border-0 !border-b !border-border/35 !px-4 !py-2.5 text-left last:!border-b-0"
                >
                  <Icon className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
                    <span className="block text-base font-medium leading-5 text-foreground">{entry.label}</span>
                    {description && description !== entry.label && (
                      <span className="mt-0.5 block line-clamp-1 whitespace-normal text-xs leading-4 text-muted-foreground">
                        {description}
                      </span>
                    )}
                  </span>
                  <CaretRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground/55" />
                </DsButton>
              );
            })}
          </nav>
        )}
        {items.some((item) => item.value === 'about') && <SettingsAboutFooter onOpen={() => open('about', 'about')} />}
      </div>
    </CustomScrollArea>
  );
}
