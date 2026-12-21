import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  getState: vi.fn(),
  navigate: vi.fn(),
  newTab: vi.fn(),
  switchTab: vi.fn(),
  closeTab: vi.fn(),
  listTabs: vi.fn(),
  promoteToInteractive: vi.fn(),
  reconnectRemote: vi.fn(),
}));

vi.mock('../browserApi', async () => {
  const actual = await vi.importActual<typeof import('../browserApi')>('../browserApi');
  return {
    ...actual,
    ...apiMocks,
  };
});

import { INITIAL_BROWSER_SESSION_STATE, useBrowserSessionStore } from '../sessionStore';

describe('useBrowserSessionStore tab sync & headless promotion', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useBrowserSessionStore.getState().reset();
    useBrowserSessionStore.setState({
      ...INITIAL_BROWSER_SESSION_STATE,
      sessionId: 'bs_1',
      currentUrl: 'https://docs.example.com',
      title: 'Docs',
      addressDraft: 'https://docs.example.com',
      tabs: [
        { tabId: 't1', url: 'https://docs.example.com', title: 'Docs', active: true },
        { tabId: 't2', url: 'about:blank', title: '', active: false },
      ],
      activeTabId: 't1',
    });
  });

  it('restores the selected history without replacing an address typed while fetching it', async () => {
    const state = useBrowserSessionStore.getState();
    const activeTab = { ...state.tabs[1]!, url: 'https://b.example/', active: true };
    const history = [{ url: activeTab.url }, { url: 'https://b.example/next' }];
    apiMocks.switchTab.mockResolvedValueOnce(activeTab);
    apiMocks.listTabs.mockResolvedValueOnce([activeTab]);
    apiMocks.getState.mockImplementationOnce(async () => {
      state.setAddressDraft('new search');
      return {
        ...state, currentUrl: activeTab.url, activeTabId: activeTab.tabId,
        history, historyIndex: 0, canGoForward: true,
      };
    });
    await state.switchTab('t2');
    expect(useBrowserSessionStore.getState()).toMatchObject({
      currentUrl: activeTab.url, addressDraft: 'new search', history, historyIndex: 0, canGoForward: true,
    });
  });

  it('ignores a delayed list response after switching tabs', async () => {
    const state = useBrowserSessionStore.getState();
    const switched = state.tabs.map((tab) => ({ ...tab, active: tab.tabId === 't2' }));
    let resolveList!: (tabs: typeof state.tabs) => void;
    apiMocks.listTabs.mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }))
      .mockResolvedValueOnce(switched);
    const staleList = state.refreshTabs();
    apiMocks.switchTab.mockResolvedValueOnce(switched[1]);
    await state.switchTab('t2');
    resolveList(state.tabs);
    await staleList;
    expect(useBrowserSessionStore.getState()).toMatchObject({
      activeTabId: 't2', currentUrl: 'about:blank', tabs: switched,
    });
  });

  it('does not let a late switch reply replace a newer selection', async () => {
    const state = useBrowserSessionStore.getState();
    let resolveSwitch!: (tab: typeof state.tabs[number]) => void;
    apiMocks.switchTab.mockImplementationOnce(() => new Promise((resolve) => { resolveSwitch = resolve; }))
      .mockResolvedValueOnce(state.tabs[0]);
    apiMocks.listTabs.mockResolvedValue(state.tabs);
    const staleSwitch = state.switchTab('t2');
    await state.switchTab('t1');
    resolveSwitch({ ...state.tabs[1]!, active: true });
    await staleSwitch;
    expect(useBrowserSessionStore.getState()).toMatchObject({
      activeTabId: 't1', currentUrl: state.currentUrl, title: state.title,
    });
  });

  it('preserves the address being edited when closing a background tab', async () => {
    const state = useBrowserSessionStore.getState();
    state.setAddressDraft('unfinished search');
    apiMocks.closeTab.mockResolvedValueOnce({ closed: true, remainingCount: 1, activeTab: state.tabs[0] });
    apiMocks.listTabs.mockResolvedValueOnce([state.tabs[0]]);
    await state.closeTab('t2');
    expect(useBrowserSessionStore.getState().addressDraft).toBe('unfinished search');
  });

  it('uses the next active tab from close even if list refresh fails', async () => {
    const state = useBrowserSessionStore.getState();
    const activeTab = { ...state.tabs[1]!, active: true };
    apiMocks.closeTab.mockResolvedValueOnce({ closed: true, remainingCount: 1, activeTab });
    apiMocks.listTabs.mockRejectedValueOnce(new Error('list unavailable'));
    await state.closeTab('t1');
    expect(useBrowserSessionStore.getState()).toMatchObject({
      activeTabId: 't2', currentUrl: 'about:blank', tabs: [activeTab],
    });
  });

  it.each(['create', 'switch', 'close'])('isolates %s from pending navigation and stale page state', async (action) => {
    const state = useBrowserSessionStore.getState();
    const activeTab = { ...state.tabs[1]!, active: true };
    useBrowserSessionStore.setState({
      canGoBack: true, historyIndex: 1, cachedSurfaceSnapshotUrl: 'data:image/png;base64,old',
    });
    let resolveNav!: (snapshot: typeof state) => void;
    apiMocks.navigate.mockImplementationOnce(() => new Promise((resolve) => { resolveNav = resolve; }));
    const navigation = state.navigate('https://old.example/', { forceUserControl: false });
    apiMocks.listTabs.mockResolvedValueOnce([activeTab]);
    if (action === 'create') {
      apiMocks.newTab.mockResolvedValueOnce(activeTab);
      await state.createTab();
    } else if (action === 'switch') {
      apiMocks.switchTab.mockResolvedValueOnce(activeTab);
      await state.switchTab('t2');
    } else {
      apiMocks.closeTab.mockResolvedValueOnce({ closed: true, remainingCount: 1, activeTab });
      await state.closeTab('t1');
    }
    resolveNav({ ...state, currentUrl: 'https://old.example/', canGoBack: true });
    await navigation;
    expect(useBrowserSessionStore.getState()).toMatchObject({
      activeTabId: 't2', currentUrl: 'about:blank', canGoBack: false, addressDraft: '',
      cachedSurfaceSnapshotUrl: null, loading: false,
    });
  });

  it('restores the unsubmitted text for each tab and forgets it on close', async () => {
    const store = useBrowserSessionStore.getState;
    const [first, second] = store().tabs;
    const activate = async (tab: typeof first) => {
      const tabs = [first!, second!].map((entry) => ({ ...entry, active: entry.tabId === tab!.tabId }));
      apiMocks.switchTab.mockResolvedValueOnce(tabs.find((entry) => entry.active));
      apiMocks.listTabs.mockResolvedValueOnce(tabs);
      await store().switchTab(tab!.tabId);
    };
    store().setAddressDraft('first draft');
    await activate(second);
    expect(store().addressDraft).toBe('');
    store().setAddressDraft('第二页草稿');
    await activate(first);
    expect(store().addressDraft).toBe('first draft');
    await activate(second);
    expect(store().addressDraft).toBe('第二页草稿');
    apiMocks.closeTab.mockResolvedValueOnce({ closed: true, remainingCount: 1, activeTab: first });
    apiMocks.listTabs.mockResolvedValueOnce([first]);
    await store().closeTab('t2');
    await activate(second);
    expect(store().addressDraft).toBe('');
  });

  it('rejects a refused close and leaves the actual active tab in place', async () => {
    const state = useBrowserSessionStore.getState();
    apiMocks.closeTab.mockResolvedValueOnce({ closed: false, tabId: 't1' });
    await expect(state.closeTab('t1')).rejects.toMatchObject({ command: 'browser_close_tab' });
    expect(useBrowserSessionStore.getState()).toMatchObject({ tabs: state.tabs, activeTabId: 't1' });
  });

  it('does not overwrite a new tab with an earlier remote reconnection', async () => {
    const state = useBrowserSessionStore.getState();
    let resolveReconnect!: (value: typeof state) => void;
    apiMocks.reconnectRemote.mockImplementationOnce(() => new Promise((resolve) => { resolveReconnect = resolve; }));
    const reconnect = state.reconnectRemote();
    const active = { ...state.tabs[1]!, active: true };
    apiMocks.switchTab.mockResolvedValueOnce(active);
    apiMocks.listTabs.mockResolvedValueOnce([active]);
    await state.switchTab('t2');
    resolveReconnect(state);
    await reconnect;
    expect(useBrowserSessionStore.getState()).toMatchObject({
      activeTabId: 't2', currentUrl: 'about:blank', loading: false, addressDraft: '',
    });
  });

  it('clears the previous tab list and page data when the host restored a different session', async () => {
    const state = useBrowserSessionStore.getState();
    useBrowserSessionStore.setState({ cachedSurfaceSnapshotUrl: 'old-frame', remoteDisconnected: true });
    apiMocks.getState.mockResolvedValueOnce({
      ...state, sessionId: 'bs_2', currentUrl: 'https://new.example/', activeTabId: 't1',
    });
    await state.hydrateFromRust();
    expect(useBrowserSessionStore.getState()).toMatchObject({
      sessionId: 'bs_2', tabs: [], cachedSurfaceSnapshotUrl: null, remoteDisconnected: false,
      addressDraft: 'https://new.example/',
    });
  });

  it('switchTab unconditionally clears stale title and blanks addressDraft for about:blank', async () => {
    apiMocks.switchTab.mockResolvedValueOnce({
      tabId: 't2',
      url: 'about:blank',
      title: '',
      active: true,
    });
    apiMocks.listTabs.mockResolvedValueOnce([
      { tabId: 't1', url: 'https://docs.example.com', title: 'Docs', active: false },
      { tabId: 't2', url: 'about:blank', title: '', active: true },
    ]);

    await useBrowserSessionStore.getState().switchTab('t2');

    const state = useBrowserSessionStore.getState();
    expect(state.activeTabId).toBe('t2');
    expect(state.currentUrl).toBe('about:blank');
    expect(state.title).toBe('');
    expect(state.addressDraft).toBe('');
  });

  it('closeTab resets session state when remainingCount === 0', async () => {
    apiMocks.closeTab.mockResolvedValueOnce({ closed: true, remainingCount: 0 });

    await useBrowserSessionStore.getState().closeTab('t1');

    const state = useBrowserSessionStore.getState();
    expect(state.sessionId).toBeNull();
    expect(state.tabs).toEqual([]);
    expect(state.activeTabId).toBeNull();
    expect(state.currentUrl).toBe('');
    expect(state.title).toBe('');
    expect(state.addressDraft).toBe('');
    expect(apiMocks.listTabs).not.toHaveBeenCalled();
  });

  it('closeTab resets session state when closed is true and refreshed tabs list is empty', async () => {
    apiMocks.closeTab.mockResolvedValueOnce({ closed: true });
    apiMocks.listTabs.mockResolvedValueOnce([]);

    await useBrowserSessionStore.getState().closeTab('t1');

    const state = useBrowserSessionStore.getState();
    expect(state.sessionId).toBeNull();
    expect(state.tabs).toEqual([]);
    expect(state.activeTabId).toBeNull();
    expect(state.currentUrl).toBe('');
    expect(state.title).toBe('');
    expect(state.addressDraft).toBe('');
  });

  it('promoteToInteractive invokes browserApi.promoteToInteractive and marks contentVisible', async () => {
    apiMocks.promoteToInteractive.mockResolvedValueOnce('embedded');

    const mode = await useBrowserSessionStore.getState().promoteToInteractive();

    expect(mode).toBe('embedded');
    expect(apiMocks.promoteToInteractive).toHaveBeenCalledWith('bs_1');
    expect(useBrowserSessionStore.getState().contentVisible).toBe(true);
  });
});
