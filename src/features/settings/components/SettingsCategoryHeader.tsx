import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';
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

  useEffect(() => {
    // Deep links and search can change the active section without clicking a tab.
    tabListRef.current
      ?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTab, category.value]);

  const tabs = (
    <Tabs
      value={activeTab}
      onValueChange={onTabChange}
      className={cn('w-full min-w-0 max-w-full', actions && !compact && 'flex-1')}
    >
      <TabsList
        ref={tabListRef}
        aria-label={category.label}
        aria-orientation="horizontal"
        className="flex h-auto min-h-10 w-full min-w-0 max-w-full flex-nowrap overflow-x-auto overflow-y-hidden pb-2 scrollbar-none"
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
