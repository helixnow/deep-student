/**
 * useBrowserTabsAttachment — 聊天输入区多标签页上下文附加 Hook（`@tab` 与 `+` 菜单）
 *
 * 读取内置学习浏览器当前已打开的标签页列表，支持将单个或全部标签页一键附加为
 * 会话结构化上下文引用芯片（ContextRef），并在可用时同步授权会话标签页与提取当前页正文快照。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StoreApi } from 'zustand';
import {
  browserApi,
  getBrowserStateApi,
  listBrowserTabsApi,
  shareBrowserTabApi,
  useBrowserSessionStore,
  type BrowserTabInfo,
} from '@/features/browser';
import { isMobilePlatform } from '@/utils/platform';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { serializeSelectionRefData } from '../../context/selectionRef';
import { SELECTION_TYPE_ID } from '../../context/definitions/selection';
import type { ChatStore } from '../../core/types/store';
import { resourceStoreApi } from '../../resources';
import type { ContextRef } from '../../resources/types';
import { getErrorMessage } from '@/utils/errorUtils';
import { useTranslation } from 'react-i18next';

export interface AttachableBrowserTab {
  id: string;
  title: string;
  url: string;
  host: string;
  active: boolean;
  attached: boolean;
  browserSessionId?: string | null;
}

export interface UseBrowserTabsAttachmentOptions {
  chatSessionId?: string | null;
  store: StoreApi<ChatStore>;
  pendingContextRefs?: readonly ContextRef[];
}

export interface UseBrowserTabsAttachmentResult {
  openTabs: AttachableBrowserTab[];
  refreshBrowserTabs: () => Promise<void>;
  attachBrowserTabById: (tabId: string) => Promise<boolean>;
  attachAllBrowserTabs: () => Promise<number>;
}

const EXTRACT_ACTIVE_TAB_MAX_CHARS = 12_000;

function extractTabHost(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function isAttachableUrl(rawUrl: string, rawTitle: string): boolean {
  const url = rawUrl.trim();
  const title = rawTitle.trim();
  if (!url && !title) return false;
  if (url === 'about:blank' && (!title || title === 'about:blank')) return false;
  return true;
}

function resolveTabId(tab: BrowserTabInfo & { id?: string }): string {
  if (typeof tab.tabId === 'string' && tab.tabId.trim() !== '') return tab.tabId.trim();
  if (typeof tab.id === 'string' && tab.id.trim() !== '') return tab.id.trim();
  return '';
}

export function formatBrowserTabDisplayName(tab: {
  title?: string;
  url?: string;
  host?: string;
}): string {
  const title = (tab.title ?? '').trim();
  const url = (tab.url ?? '').trim();
  const host = (tab.host ?? extractTabHost(url)).trim();

  if (title && host && !title.toLowerCase().includes(host.toLowerCase())) {
    return `${title} · ${host}`;
  }
  return title || host || url;
}

interface BrowserStoreSnapshot {
  sessionId: string | null;
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  currentUrl: string;
  title: string;
}

function readBrowserStoreSnapshot(): BrowserStoreSnapshot {
  if (typeof useBrowserSessionStore?.getState !== 'function') {
    return {
      sessionId: null,
      tabs: [],
      activeTabId: null,
      currentUrl: '',
      title: '',
    };
  }
  const state = useBrowserSessionStore.getState() as {
    sessionId?: string | null;
    tabs?: BrowserTabInfo[];
    activeTabId?: string | null;
    currentUrl?: string;
    title?: string;
    pageTitle?: string;
  };
  const resolvedTitle =
    typeof state.title === 'string' && state.title !== ''
      ? state.title
      : typeof state.pageTitle === 'string'
        ? state.pageTitle
        : '';
  return {
    sessionId: state.sessionId ?? null,
    tabs: Array.isArray(state.tabs) ? state.tabs : [],
    activeTabId: state.activeTabId ?? null,
    currentUrl: typeof state.currentUrl === 'string' ? state.currentUrl : '',
    title: resolvedTitle,
  };
}

export function useBrowserTabsAttachment({
  chatSessionId,
  store,
  pendingContextRefs = [],
}: UseBrowserTabsAttachmentOptions): UseBrowserTabsAttachmentResult {
  const { t } = useTranslation('chatV2');
  const [storeSnapshot, setStoreSnapshot] = useState<BrowserStoreSnapshot>(() =>
    readBrowserStoreSnapshot(),
  );
  const [fetchedSessionId, setFetchedSessionId] = useState<string | null>(null);
  const [fetchedTabs, setFetchedTabs] = useState<BrowserTabInfo[]>([]);
  const attachedTabResourceMapRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (typeof useBrowserSessionStore?.subscribe !== 'function') {
      return undefined;
    }
    setStoreSnapshot(readBrowserStoreSnapshot());
    return useBrowserSessionStore.subscribe((next) => {
      const nextTyped = next as {
        sessionId?: string | null;
        tabs?: BrowserTabInfo[];
        activeTabId?: string | null;
        currentUrl?: string;
        title?: string;
        pageTitle?: string;
      };
      const nextTitle =
        typeof nextTyped.title === 'string' && nextTyped.title !== ''
          ? nextTyped.title
          : typeof nextTyped.pageTitle === 'string'
            ? nextTyped.pageTitle
            : '';
      setStoreSnapshot((prev) => {
        const nextTabs = Array.isArray(nextTyped.tabs) ? nextTyped.tabs : [];
        if (
          prev.sessionId === (nextTyped.sessionId ?? null)
          && prev.tabs === nextTabs
          && prev.activeTabId === (nextTyped.activeTabId ?? null)
          && prev.currentUrl === (nextTyped.currentUrl ?? '')
          && prev.title === nextTitle
        ) {
          return prev;
        }
        return {
          sessionId: nextTyped.sessionId ?? null,
          tabs: nextTabs,
          activeTabId: nextTyped.activeTabId ?? null,
          currentUrl: nextTyped.currentUrl ?? '',
          title: nextTitle,
        };
      });
      if (!nextTyped.sessionId) {
        setFetchedSessionId(null);
        setFetchedTabs([]);
      }
    });
  }, []);

  const refreshBrowserTabs = useCallback(async () => {
    if (isMobilePlatform()) return;
    try {
      let resolvedSessionId = storeSnapshot.sessionId ?? fetchedSessionId;
      if (!resolvedSessionId && typeof getBrowserStateApi === 'function') {
        const snapshot = (await getBrowserStateApi().catch(() => null)) as {
          sessionId?: string | null;
          id?: string | null;
        } | null;
        const resolvedFromState = snapshot?.sessionId || snapshot?.id || null;
        if (resolvedFromState) {
          resolvedSessionId = resolvedFromState;
          setFetchedSessionId(resolvedFromState);
        }
      }
      if (resolvedSessionId && typeof listBrowserTabsApi === 'function') {
        const tabs = await listBrowserTabsApi(resolvedSessionId).catch(() => null);
        if (Array.isArray(tabs)) {
          setFetchedTabs(tabs);
        }
      }
    } catch (refreshErr) {
      void refreshErr;
    }
  }, [fetchedSessionId, storeSnapshot.sessionId]);

  useEffect(() => {
    if (!isMobilePlatform() && storeSnapshot.sessionId && storeSnapshot.tabs.length === 0) {
      void refreshBrowserTabs();
    }
  }, [refreshBrowserTabs, storeSnapshot.sessionId, storeSnapshot.tabs.length]);

  const activeResourceIds = useMemo(
    () => new Set(pendingContextRefs.map((ref) => ref.resourceId)),
    [pendingContextRefs],
  );
  const activeDisplayNames = useMemo(
    () => new Set(pendingContextRefs.map((ref) => (ref.displayName ?? '').trim()).filter(Boolean)),
    [pendingContextRefs],
  );

  const openTabs = useMemo<AttachableBrowserTab[]>(() => {
    if (isMobilePlatform()) return [];
    const effectiveSessionId = storeSnapshot.sessionId ?? fetchedSessionId;
    const rawTabs: BrowserTabInfo[] =
      storeSnapshot.tabs.length > 0
        ? storeSnapshot.tabs
        : fetchedTabs.length > 0
          ? fetchedTabs
          : isAttachableUrl(storeSnapshot.currentUrl, storeSnapshot.title)
            ? [
                {
                  tabId: storeSnapshot.activeTabId || effectiveSessionId || 'active-browser-tab',
                  title: storeSnapshot.title,
                  url: storeSnapshot.currentUrl,
                  active: true,
                },
              ]
            : [];

    return rawTabs
      .filter((tab) => isAttachableUrl(tab.url ?? '', tab.title ?? ''))
      .map((tab, index) => {
        const id = resolveTabId(tab as BrowserTabInfo & { id?: string }) || `browser-tab-${index + 1}`;
        const url = (tab.url ?? '').trim();
        const title = (tab.title ?? '').trim();
        const host = extractTabHost(url);
        const displayName = formatBrowserTabDisplayName({ title, url, host });
        const mappedResourceId = attachedTabResourceMapRef.current.get(id);
        const attached = Boolean(
          (mappedResourceId && activeResourceIds.has(mappedResourceId))
          || (displayName && activeDisplayNames.has(displayName)),
        );
        return {
          id,
          title: title || host || url,
          url,
          host,
          active: Boolean(tab.active || (storeSnapshot.activeTabId && id === storeSnapshot.activeTabId)),
          attached,
          browserSessionId: effectiveSessionId,
        };
      });
  }, [
    activeDisplayNames,
    activeResourceIds,
    fetchedSessionId,
    fetchedTabs,
    storeSnapshot.activeTabId,
    storeSnapshot.currentUrl,
    storeSnapshot.title,
    storeSnapshot.sessionId,
    storeSnapshot.tabs,
  ]);

  const attachSingleTabInternal = useCallback(
    async (
      tab: AttachableBrowserTab,
      options?: { silentToast?: boolean; skipShareRpc?: boolean },
    ): Promise<boolean> => {
      try {
        const effectiveBrowserSessionId = tab.browserSessionId ?? storeSnapshot.sessionId ?? fetchedSessionId;
        if (!options?.skipShareRpc && effectiveBrowserSessionId && chatSessionId && typeof shareBrowserTabApi === 'function') {
          void shareBrowserTabApi({
            sessionId: effectiveBrowserSessionId,
            chatSessionId,
            tabId: tab.id,
          }).catch(() => undefined);
        }

        let extractedMarkdown = '';
        if (
          tab.active
          && effectiveBrowserSessionId
          && typeof browserApi?.extractContent === 'function'
        ) {
          const extracted = await browserApi
            .extractContent(effectiveBrowserSessionId, { maxChars: EXTRACT_ACTIVE_TAB_MAX_CHARS })
            .catch(() => null);
          if (extracted?.markdown?.trim()) {
            extractedMarkdown = extracted.markdown.trim();
          }
        }

        const displayName = formatBrowserTabDisplayName(tab);
        const locator = tab.url || `tab:${tab.id}`;
        const headerLines = [
          `Title: ${tab.title || displayName}`,
          tab.url ? `URL: ${tab.url}` : '',
          `Browser Tab ID: ${tab.id}`,
        ].filter(Boolean);
        const snapshotText = extractedMarkdown
          ? `${headerLines.join('\n')}\n\n${extractedMarkdown}`
          : headerLines.join('\n');

        const createResult = await resourceStoreApi.createOrReuse({
          type: 'retrieval',
          data: serializeSelectionRefData({
            text: snapshotText,
            source: {
              kind: 'document',
              sourceId: `browser-tab:${tab.id}`,
              locator,
              title: displayName,
            },
          }),
          sourceId: `browser-tab:${tab.id}`,
          metadata: {
            title: displayName,
            selectionKind: 'document',
            locator,
          },
        });

        attachedTabResourceMapRef.current.set(tab.id, createResult.resourceId);

        const contextRef: ContextRef = {
          resourceId: createResult.resourceId,
          hash: createResult.hash,
          typeId: SELECTION_TYPE_ID,
          displayName,
        };
        store.getState().addContextRef(contextRef);

        if (!options?.silentToast) {
          showGlobalNotification(
            'success',
            t('inputBar.plusMenu.browserTabAttached', { title: displayName }),
          );
        }
        return true;
      } catch (error: unknown) {
        showGlobalNotification(
          'error',
          t('inputBar.plusMenu.browserTabAttachFailed', { error: getErrorMessage(error) }),
        );
        return false;
      }
    },
    [chatSessionId, fetchedSessionId, store, storeSnapshot.sessionId, t],
  );

  const attachBrowserTabById = useCallback(
    async (tabId: string): Promise<boolean> => {
      const target = openTabs.find((item) => item.id === tabId);
      if (!target) return false;
      return attachSingleTabInternal(target, { silentToast: false });
    },
    [attachSingleTabInternal, openTabs],
  );

  const attachAllBrowserTabs = useCallback(async (): Promise<number> => {
    if (openTabs.length === 0) return 0;
    const effectiveBrowserSessionId =
      openTabs[0]?.browserSessionId ?? storeSnapshot.sessionId ?? fetchedSessionId;
    const tabIds = openTabs.map((item) => item.id).filter(Boolean);
    if (effectiveBrowserSessionId && chatSessionId && tabIds.length > 0 && typeof shareBrowserTabApi === 'function') {
      void shareBrowserTabApi({
        sessionId: effectiveBrowserSessionId,
        chatSessionId,
        tabIds,
      }).catch(() => undefined);
    }
    let attachedCount = 0;
    for (const tab of openTabs) {
      const ok = await attachSingleTabInternal(tab, { silentToast: true, skipShareRpc: true });
      if (ok) attachedCount += 1;
    }
    if (attachedCount > 0) {
      showGlobalNotification(
        'success',
        t('inputBar.plusMenu.browserTabsAllAttached', { count: attachedCount }),
      );
    }
    return attachedCount;
  }, [attachSingleTabInternal, chatSessionId, fetchedSessionId, openTabs, storeSnapshot.sessionId, t]);

  return {
    openTabs,
    refreshBrowserTabs,
    attachBrowserTabById,
    attachAllBrowserTabs,
  };
}
