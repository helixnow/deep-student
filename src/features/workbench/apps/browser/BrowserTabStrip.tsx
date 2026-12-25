/**
 * BrowserTabStrip — tab list with overflow dropdown, roving keyboard navigation,
 * shared-tab badge, and prefix-collision caption disambiguation.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, Globe, LinkSimple, Plus, X } from '@phosphor-icons/react';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import type { BrowserTabInfo } from '@/features/browser';
import { cn } from '@/utils/cn';

export interface ResolvedTabCaption {
  label: string;
  caption: string;
  sameStart: boolean;
}

const TITLE_SEGMENT_SEPARATOR = /\s+[·|–—-]\s+/;

/**
 * Resolves display captions for tabs, disambiguating sibling tabs that share the
 * same opening prefix by preferring their rightmost unique short segment.
 */
export function computeTabCaptions(
  tabs: readonly BrowserTabInfo[],
  getTitle: (tab: BrowserTabInfo) => string,
): Map<string, ResolvedTabCaption> {
  const prefixes = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const labels = new Map<string, string>();
  const splitParts = (label: string) => label.split(TITLE_SEGMENT_SEPARATOR);

  for (const tab of tabs) {
    const label = getTitle(tab);
    labels.set(tab.tabId, label);
    const key = label.slice(0, 5);
    prefixes.set(key, (prefixes.get(key) ?? 0) + 1);
    for (const part of new Set(splitParts(label))) {
      occurrences.set(part, (occurrences.get(part) ?? 0) + 1);
    }
  }

  const result = new Map<string, ResolvedTabCaption>();
  for (const tab of tabs) {
    const label = labels.get(tab.tabId) ?? '';
    const sameStart = (prefixes.get(label.slice(0, 5)) ?? 0) > 1;
    const caption = sameStart
      ? (splitParts(label)
          .reverse()
          .find((part) => part.length <= 12 && occurrences.get(part) === 1) ?? label)
      : label;
    result.set(tab.tabId, { label, caption, sameStart });
  }
  return result;
}

const TabFavicon: React.FC<{ url?: string | null; loading?: boolean }> = ({ url, loading }) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (loading) {
    return <span className="wb-browser-tab-spinner" aria-hidden />;
  }
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        aria-hidden
        className="wb-browser-tab-favicon"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <Globe
      size={12}
      weight="regular"
      aria-hidden
      className="wb-browser-tab-favicon-fallback"
    />
  );
};

export interface BrowserTabStripProps {
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  sharedTabId?: string | null;
  inTitlebar?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
}

export const BrowserTabStrip: React.FC<BrowserTabStripProps> = ({
  tabs,
  activeTabId,
  sharedTabId = null,
  inTitlebar = false,
  onSelectTab,
  onCloseTab,
  onNewTab,
}) => {
  const { t } = useTranslation('workbench');
  const listRef = useRef<HTMLDivElement>(null);
  const allTabsRef = useRef<HTMLButtonElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver !== 'function') return;
    const measure = () => {
      const available = list.clientWidth + (allTabsRef.current?.offsetWidth ?? 0);
      const minWidth = tabs.length * 112 + Math.max(0, tabs.length - 1) * 4;
      setOverflow(available > 0 && minWidth > available);
      list
        .querySelector('[aria-selected="true"]')
        ?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measure();
    return () => observer.disconnect();
  }, [tabs.length]);

  const getTitle = (tab: BrowserTabInfo) =>
    tab.url === 'about:blank'
      ? t('browser.tabs.untitled')
      : tab.title.trim() || tab.url.trim() || t('browser.tabs.untitled');

  const captions = computeTabCaptions(tabs, getTitle);
  const order = tabs.map((tab) => tab.tabId).join('|');

  useLayoutEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, order, overflow]);

  if (tabs.length === 0) return null;

  return (
    <div
      className={cn('wb-browser-tab-strip', inTitlebar && 'is-titlebar')}
      role="tablist"
      aria-label={t('browser.tabs.list')}
      data-wb-browser-tab-strip
    >
      <div className="wb-browser-tab-list" ref={listRef} data-overflow={overflow}>
        {tabs.map((tab, index) => {
          const isActiveTab = activeTabId ? tab.tabId === activeTabId : tab.active;
          const isSharedTab = Boolean(sharedTabId && tab.tabId === sharedTabId);
          const resolved = captions.get(tab.tabId);
          const label = resolved?.label ?? getTitle(tab);
          const caption = resolved?.caption ?? label;
          const sameStart = resolved?.sameStart ?? false;
          const closeLabel = `${t('browser.closeTab')} · ${label}`;
          return (
            <div
              key={tab.tabId}
              className={cn('wb-browser-tab', isActiveTab && 'is-active')}
              data-active={isActiveTab ? 'true' : 'false'}
              data-shared={isSharedTab ? 'true' : 'false'}
              onPointerDown={inTitlebar ? (e) => e.stopPropagation() : undefined}
              onDoubleClick={inTitlebar ? (e) => e.stopPropagation() : undefined}
            >
              <DsButton
                variant="ghost"
                size="sm"
                role="tab"
                aria-selected={isActiveTab}
                title={label}
                aria-label={label}
                tabIndex={isActiveTab ? 0 : -1}
                onKeyDown={(event) => {
                  if (
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.nativeEvent.isComposing
                  ) {
                    return;
                  }
                  const next = {
                    ArrowLeft: (index + tabs.length - 1) % tabs.length,
                    ArrowRight: (index + 1) % tabs.length,
                    Home: 0,
                    End: tabs.length - 1,
                  }[event.key];
                  if (next == null && event.key !== 'Delete') return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (next == null) {
                    onCloseTab(tab.tabId);
                    return;
                  }
                  listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
                  if (next !== index) onSelectTab(tabs[next]!.tabId);
                }}
                className="wb-browser-tab-trigger"
                onClick={() => onSelectTab(tab.tabId)}
              >
                <TabFavicon url={tab.faviconUrl} loading={tab.loading} />
                <span
                  className="min-w-0 truncate"
                  dir={sameStart && caption === label ? 'rtl' : 'auto'}
                >
                  <bdi>{caption}</bdi>
                </span>
                {isSharedTab ? (
                  <LinkSimple
                    size={12}
                    weight="bold"
                    aria-hidden
                    className="wb-browser-tab-shared"
                    data-testid="wb-browser-tab-shared-badge"
                  />
                ) : null}
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={closeLabel}
                title={closeLabel}
                tabIndex={isActiveTab ? 0 : -1}
                className="wb-browser-tab-close"
                onClick={() => onCloseTab(tab.tabId)}
              >
                <X size={12} weight="bold" aria-hidden />
              </DsButton>
            </div>
          );
        })}
      </div>
      {overflow && (
        <AppMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <AppMenuTrigger asChild>
            <DsButton
              ref={allTabsRef}
              size="sm"
              variant="ghost"
              className="wb-browser-all-tabs"
              data-testid="wb-browser-all-tabs"
              aria-label={t('browser.allTabs')}
              onPointerDown={inTitlebar ? (event) => event.stopPropagation() : undefined}
            >
              {tabs.length}
              <CaretDown size={12} aria-hidden />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end">
            {tabs.map((tab) => {
              let site = '';
              try {
                site = new URL(tab.url).host;
              } catch {
                site = '';
              }
              return (
                <AppMenuItem
                  key={tab.tabId}
                  checked={tab.tabId === activeTabId}
                  onClick={() => onSelectTab(tab.tabId)}
                >
                  <span className="wb-browser-tab-summary">
                    {getTitle(tab)}
                    <small>
                      {site}
                      {tab.tabId === sharedTabId ? ` · ${t('browser.sharedTabMarker')}` : ''}
                    </small>
                  </span>
                </AppMenuItem>
              );
            })}
          </AppMenuContent>
        </AppMenu>
      )}
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t('browser.newTab')}
        title={t('browser.newTab')}
        className="wb-browser-tab-add"
        onPointerDown={inTitlebar ? (e) => e.stopPropagation() : undefined}
        onDoubleClick={inTitlebar ? (e) => e.stopPropagation() : undefined}
        onClick={onNewTab}
      >
        <Plus size={14} weight="bold" aria-hidden />
      </DsButton>
    </div>
  );
};
