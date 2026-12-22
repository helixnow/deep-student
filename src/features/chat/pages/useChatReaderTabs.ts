import { useCallback, useMemo, useState, type SetStateAction } from 'react';
import { createTab, isTabDirty, type OpenTab, type SplitViewState } from '@/features/learning-hub';
import type { ResourceType } from '@/features/learning-hub/types';
import type { ChatPreviewSource } from '@/utils/sourceWindowId';

export interface OpenApp extends ChatPreviewSource {
  id: string;
  type: ResourceType;
  title: string;
  filePath?: string;
}

export type ReaderTab = OpenTab & ChatPreviewSource;
interface ReaderState {
  tabs: ReaderTab[];
  parked: OpenTab[];
  focusedRight?: boolean;
  activeTabId: string | null;
  splitView: SplitViewState | null;
}

const emptyReader: ReaderState = { tabs: [], parked: [], activeTabId: null, splitView: null };

function activeApp(state: ReaderState): OpenApp | null {
  const targetId = state.focusedRight && state.splitView ? state.splitView.rightTabId : state.activeTabId;
  const tab = state.tabs.find(item => item.tabId === targetId);
  if (!tab) return null;
  const { resourceId: id, type, title, dstuPath: filePath, sourceWindowId, sourceSessionId, sourceMessageId } = tab;
  return { id, type, title, filePath, sourceWindowId, sourceSessionId, sourceMessageId };
}

function selectTab(state: ReaderState, activeTabId: string): ReaderState {
  if (!state.tabs.some(tab => tab.tabId === activeTabId)) return state;
  return { ...state, activeTabId, focusedRight: false, splitView: state.splitView?.rightTabId === activeTabId ? null : state.splitView };
}

export function useChatReaderTabs() {
  const [state, setState] = useState(emptyReader);
  const setOpenApp = useCallback((update: SetStateAction<OpenApp | null>) => {
    setState(previous => {
      const app = typeof update === 'function' ? update(activeApp(previous)) : update;
      if (!app) return { ...previous, activeTabId: null, splitView: null };
      const existing = previous.tabs.find(tab => tab.resourceId === app.id);
      const parked = previous.parked.find(tab => tab.resourceId === app.id);
      const tab: ReaderTab = {
        ...(existing ?? parked ?? createTab({
          type: app.type, resourceId: app.id, title: app.title,
          dstuPath: app.filePath || (app.id.startsWith('/') ? app.id : '/' + app.id),
        })),
        title: existing?.title && (!app.title || app.title === 'PDF') ? existing.title : app.title,
        ...(app.sourceMessageId ? {
          sourceMessageId: app.sourceMessageId,
          sourceSessionId: app.sourceSessionId,
          sourceWindowId: app.sourceWindowId,
        } : {}),
      };
      const tabs = existing ? previous.tabs.map(t => t === existing ? tab : t) : [...previous.tabs, tab];
      return selectTab({ ...previous, tabs, parked: previous.parked.filter(t => t !== parked) }, tab.tabId);
    });
  }, []);
  // Session switches are synchronous. Keep dirty editors mounted offscreen, with
  // no old conversation origin or visible tabs in the next session.
  const resetReader = useCallback(() => setState(s => {
    const parked = [...s.parked, ...s.tabs].filter(isTabDirty).map(tab => ({
      tabId: tab.tabId, type: tab.type, resourceId: tab.resourceId,
      title: tab.title, dstuPath: tab.dstuPath, openedAt: tab.openedAt,
    }));
    return parked.length ? { ...emptyReader, parked } : emptyReader;
  }), []);
  const focusPane = useCallback((tabId: string) => setState(s => {
    if (!s.splitView) return s;
    const focusedRight = tabId === s.splitView.rightTabId;
    return !!s.focusedRight === focusedRight ? s : { ...s, focusedRight };
  }), []);
  const select = useCallback((id: string) => setState(s => selectTab(s, id)), []);
  const split = useCallback((id: string | null) => setState(s => {
    if (!id) return {
      ...s, activeTabId: s.focusedRight && s.splitView ? s.splitView.rightTabId : s.activeTabId,
      focusedRight: false, splitView: null,
    };
    const left = s.activeTabId === id ? s.tabs.find(tab => tab.tabId !== id)?.tabId : s.activeTabId;
    if (!left || !s.tabs.some(tab => tab.tabId === id)) return s;
    return { ...s, activeTabId: left, focusedRight: false, splitView: { rightTabId: id } };
  }), []);
  const closeTab = useCallback((id: string) => setState(s => {
    const index = s.tabs.findIndex(tab => tab.tabId === id);
    if (index < 0) return s;
    const tabs = s.tabs.filter(tab => tab.tabId !== id);
    const next = tabs[Math.min(index, tabs.length - 1)];
    const activeTabId = s.activeTabId === id ? next?.tabId ?? null : s.activeTabId;
    const rightId = s.splitView?.rightTabId;
    return { ...s, tabs, activeTabId, splitView: rightId === id || rightId === activeTabId ? null : s.splitView };
  }), []);
  const setTabs = useCallback((update: SetStateAction<OpenTab[]>) => setState(s => ({
    ...s, tabs: typeof update === 'function' ? update(s.tabs) : update,
  })), []);
  const rename = useCallback((id: string, title: string) => setState(s => {
    const target = s.tabs.find(tab => tab.tabId === id);
    if (!target || target.title === title) return s;
    return { ...s, tabs: s.tabs.map(tab => tab === target ? { ...tab, title } : tab) };
  }), []);
  const openApp = useMemo(() => activeApp(state), [state]);
  const mountedTabs = useMemo(() => state.parked.length ? [...state.tabs, ...state.parked] : state.tabs, [state.tabs, state.parked]);
  return { ...state, mountedTabs, focusPane, openApp, setOpenApp, resetReader, select, split, closeTab, rename, setTabs };
}
