import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  gate: vi.fn(),
  show: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('../gates', async (original) => ({
  ...await original<typeof import('../gates')>(),
  resolveBrowserLaunchability: bridge.gate,
  assertBrowserLaunchable: async () => undefined,
}));
vi.mock('../contentWindow', () => ({
  showBrowserContentWindow: bridge.show,
  ensureBrowserContentWindow: async () => true,
  closeBrowserContentWindow: async () => undefined,
  hideBrowserContentWindow: async () => undefined,
}));

import { useBrowserSession } from '../hooks/useBrowserSession';
import { useBrowserSessionStore } from '../sessionStore';
import {
  __applyControlModePayloadForTest,
  __applyNavigationBlockedPayloadForTest,
  __resetControlModeSyncForTest,
} from '../controlModeSync';

const store = useBrowserSessionStore.getState;
const page = {
  id: 'session-a', activeTabId: 'tab-a', url: 'https://learn.example/first',
  title: 'First', loading: false, controlMode: 'user',
};
const source = { url: 'https://learn.example/source', showContent: true, fromAgent: false };

describe('browser launch and restoration through the session hook and command adapter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    __resetControlModeSyncForTest();
    store().reset();
    bridge.gate.mockResolvedValue({ open: true });
    bridge.show.mockResolvedValue(true);
  });
  afterEach(cleanup);

  it('keeps the first address typed before the empty host response', async () => {
    bridge.invoke.mockResolvedValue(null);
    const { result } = renderHook(() => useBrowserSession());
    await act(async () => result.current.setAddressDraft('未完成的检索'));
    expect(bridge.invoke).toHaveBeenCalledWith('browser_get_state', {});
    expect(result.current.addressDraft).toBe('未完成的检索');
  });

  it('restores the live native page and its stop control without losing ongoing edits', async () => {
    bridge.invoke.mockResolvedValue({ ...page, loading: true });
    const { result } = renderHook(() => useBrowserSession());
    await act(async () => result.current.setAddressDraft('typed while restoring'));
    expect(result.current).toMatchObject({
      currentUrl: page.url, addressDraft: 'typed while restoring', loading: true, contentVisible: true,
    });
    expect(bridge.show).not.toHaveBeenCalled();
  });

  it('does not make an explicitly hidden session visible on remount', async () => {
    await store().hydrateFromRust(page);
    await store().hideContent();
    bridge.invoke.mockResolvedValue(page);
    const { result } = renderHook(() => useBrowserSession());
    await act(async () => {});
    expect(result.current.contentVisible).toBe(false);
  });

  it('opens the user-selected source during native loading and keeps the user origin', async () => {
    await store().hydrateFromRust(page);
    store().setLoading(true);
    bridge.invoke.mockImplementation(async (command: string) =>
      command === 'browser_navigate' ? { ...page, url: source.url } : page);
    const { result } = renderHook(() => useBrowserSession({ launchPayload: source }));
    await act(async () => {});
    expect(bridge.invoke).toHaveBeenCalledWith('browser_navigate', {
      sessionId: page.id, url: source.url, fromAgent: false,
    });
    expect(result.current.currentUrl).toBe(source.url);
    expect(bridge.show).toHaveBeenCalledWith(page.id);
  });

  it('does not let a late gate check erase an already failed launch or its retry address', async () => {
    let release!: () => void;
    bridge.gate.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ open: true });
    }));
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'browser_open_session') throw new Error('offline');
      return null;
    });
    const { result } = renderHook(() => useBrowserSession({ launchPayload: source }));
    await act(async () => {});
    expect(result.current.lastError).toContain('offline');
    await act(async () => release());
    expect(result.current.lastError).toContain('offline');
    expect(result.current.addressDraft).toBe(source.url);
  });

  it('keeps a stop available while waiting for takeover, even after a control snapshot', async () => {
    await store().hydrateFromRust(page);
    let release!: () => void;
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'browser_take_over') {
        __applyControlModePayloadForTest({ sessionId: page.id, controlMode: 'user', reason: 'user_takeover' });
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return page;
    });
    const navigation = store().navigate(source.url);
    await act(async () => {});
    const busy = store().loading;
    store().stopLoading();
    release();
    await navigation;
    expect(busy).toBe(true);
    expect(bridge.invoke).not.toHaveBeenCalledWith('browser_navigate', expect.anything());
  });

  it('accepts a retry immediately on policy rollback, before the blocked RPC settles', async () => {
    await store().hydrateFromRust(page);
    let release!: () => void;
    bridge.invoke.mockImplementation(async (command: string, args: { url?: string }) => {
      if (command === 'browser_navigate' && args.url === 'https://blocked.example/') {
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return command === 'browser_navigate' ? { ...page, url: args.url } : page;
    });
    const first = store().navigate('https://blocked.example/');
    await act(async () => {});
    __applyNavigationBlockedPayloadForTest({
      sessionId: page.id, currentUrl: page.url, url: 'https://blocked.example/', reason: 'blocked',
    });
    const retry = store().navigate(source.url);
    release();
    await expect(Promise.all([first, retry])).resolves.toBeDefined();
    expect(store()).toMatchObject({ currentUrl: source.url, lastError: null });
  });

  it('never restores content visibility from a promise belonging to a closed window', async () => {
    await store().hydrateFromRust(page);
    let release!: () => void;
    bridge.show.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve(true);
    }));
    const showing = store().showContent();
    store().reset();
    release();
    await showing;
    expect(store()).toMatchObject({ sessionId: null, contentVisible: false });
  });

  it('forwards agent provenance to the host for both new-tab commands and cold starts', async () => {
    const tab = { tabId: 'tab-b', active: true, url: source.url, title: 'Source' };
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'browser_new_tab') return tab;
      if (command === 'browser_list_tabs') return [tab];
      return { ...page, activeTabId: tab.tabId, url: source.url };
    });
    await store().createTab(source.url, { fromAgent: true });
    await store().createTab(source.url, { fromAgent: true });
    expect(bridge.invoke).toHaveBeenCalledWith('browser_open_session', { url: source.url, fromAgent: true });
    expect(bridge.invoke).toHaveBeenCalledWith('browser_new_tab', {
      sessionId: page.id, url: source.url, fromAgent: true,
    });
  });

  it('does not clear a reopened session when the previous close command returns late', async () => {
    await store().hydrateFromRust(page);
    let release!: () => void;
    bridge.invoke.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(null);
    }));
    const close = store().closeSession();
    await store().hydrateFromRust({ ...page, id: 'session-b', title: 'Reopened' });
    release();
    await close;
    expect(store()).toMatchObject({ sessionId: 'session-b', title: 'Reopened' });
  });

  it('keeps the empty new-tab surface local until an address is submitted', async () => {
    await store().createTab();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it.each(['createTab', 'switchTab'] as const)('rejects an empty %s receipt instead of fabricating a tab', async (action) => {
    await store().hydrateFromRust(page);
    bridge.invoke.mockResolvedValue(null);
    await expect(store()[action]('tab-b')).rejects.toMatchObject({ code: 'BROWSER_API_ERROR' });
    expect(store()).toMatchObject({ activeTabId: page.activeTabId, currentUrl: page.url });
  });

  it('keeps host:port addresses on the URL route', async () => {
    bridge.invoke.mockResolvedValue(page);
    await store().navigate('learn.example:8443/lesson?id=1');
    expect(bridge.invoke).toHaveBeenCalledWith('browser_open_session', {
      url: 'https://learn.example:8443/lesson?id=1', fromAgent: false,
    });
  });
});
