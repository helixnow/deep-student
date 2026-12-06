import type { ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CaretRight } from '@phosphor-icons/react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/shad/Tabs';
import { cn } from '@/utils/cn';
import type { SettingsSidebarCategory } from './useSettingsNavigation';

type SettingsCategoryHeaderProps = {
  category: SettingsSidebarCategory;
  activeTab: string;
  onTabChange: (tab: string) => void;
  idPrefix: string;
  compact?: boolean;
  actions?: ReactNode;
};

/** Navigation only: the settings shell keeps rendering just the active section. */
export function SettingsCategoryHeader({
  category,
  activeTab,
  onTabChange,
  idPrefix,
  compact = false,
  actions,
}: SettingsCategoryHeaderProps) {
  const tabListRef = useRef<HTMLDivElement>(null);
  const [scrollHints, setScrollHints] = useState({ left: false, right: false });

  const updateScrollHints = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const maxScrollLeft = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 2;
    const right = maxScrollLeft - el.scrollLeft > 2;
    setScrollHints((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    // Deep links and search can change the active section without clicking a tab.
    tabListRef.current
      ?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateScrollHints();
  }, [activeTab, category.value, updateScrollHints]);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return undefined;
    updateScrollHints();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollHints) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [category.items.length, updateScrollHints]);

  const maskImage = scrollHints.left && scrollHints.right
    ? 'linear-gradient(to right, transparent, black 16px, black calc(100% - 40px), transparent calc(100% - 16px))'
    : scrollHints.right
      ? 'linear-gradient(to right, black calc(100% - 40px), transparent calc(100% - 16px))'
      : scrollHints.left
        ? 'linear-gradient(to right, transparent, black 16px)'
        : undefined;

  const tabs = (
    <Tabs
      value={activeTab}
      onValueChange={onTabChange}
      className={cn('relative w-full min-w-0 max-w-full', actions && !compact && 'flex-1')}
    >
      <TabsList
        ref={tabListRef}
        aria-label={category.label}
        aria-orientation="horizontal"
        onScroll={updateScrollHints}
        style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
        className="!flex flex h-auto min-h-10 w-full min-w-0 max-w-full flex-nowrap overflow-x-auto overflow-y-hidden overscroll-x-contain pb-2 pr-8 scrollbar-none"
      >
        {category.items.map((item) => (
          <TabsTrigger
            key={item.value}
            value={item.value}
            // The section is rendered by the settings shell (Settings.tsx), outside these Tabs.
            id={`${idPrefix}-tab-${item.value}`}
            aria-controls={`${idPrefix}-panel`}
            data-tour-id={item.tourId}
            className="shrink-0"
          >
            {item.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {scrollHints.right && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 flex items-center pb-2 pl-2 text-muted-foreground/70"
        >
          <CaretRight size={13} weight="bold" />
        </span>
      )}
    </Tabs>
  );

  return (
    <header className="w-full min-w-0 max-w-full">
      {actions ? (
        compact ? (
          <>
            <div className="mb-2 flex items-center justify-end gap-2">{actions}</div>
            {tabs}
          </>
        ) : (
          <div className="flex w-full min-w-0 max-w-full flex-wrap items-center justify-between gap-3">
            {tabs}
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          </div>
        )
      ) : (
        tabs
      )}
    </header>
  );
}
