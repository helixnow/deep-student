import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  takeOver: vi.fn(), navigate: vi.fn(), openSession: vi.fn(), getState: vi.fn(),
  goBack: vi.fn(), goForward: vi.fn(), reload: vi.fn(),
}));
vi.mock('../browserApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserApi')>(),
  ...api,
}));
vi.mock('../contentWindow', () => ({
  ensureBrowserContentWindow: vi.fn(async () => true),
  closeBrowserContentWindow: vi.fn(async () => {}),
  hideBrowserContentWindow: vi.fn(async () => {}),
  showBrowserContentWindow: vi.fn(async () => true),
}));

import { useBrowserSessionStore } from '../sessionStore';
import { __applyControlModePayloadForTest } from '../controlModeSync';

describe('B18 navigation cancellation during slow takeover', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useBrowserSessionStore.getState().reset();
    useBrowserSessionStore.setState({ sessionId: 'b18-session' });
  });

  it.each([['back', 'goBack'], ['forward', 'goForward'], ['reload', 'reload']] as const)(
    'dispatches %s when the host emits takeover before the RPC resolves',
    async (action, command) => {
      const initial = { ...useBrowserSessionStore.getState(), canGoBack: true, canGoForward: true };
      useBrowserSessionStore.setState(initial);
      api.getState.mockResolvedValue(initial);
      api.takeOver.mockImplementationOnce(async () => {
        __applyControlModePayloadForTest({
          sessionId: initial.sessionId, controlMode: 'user', reason: 'user_takeover',
        });
        return initial;
      });
      api[command].mockResolvedValue({ ...initial, title: 'Confirmed' });
      await initial[action]();
      expect(api[command]).toHaveBeenCalledOnce();
      expect(useBrowserSessionStore.getState().title).toBe('Confirmed');
    },
  );

  it('does not let mount hydration cancel an already submitted launch URL', async () => {
    const state = useBrowserSessionStore.getState();
    api.navigate.mockResolvedValue({ ...state, currentUrl: 'https://launch.example/' });
    api.getState.mockResolvedValue(state);
    const navigation = state.navigate('https://launch.example/');
    await state.hydrateFromRust();
    await navigation;
    expect(useBrowserSessionStore.getState().currentUrl).toBe('https://launch.example/');
  });

  it.each(['resolved', 'rejected'] as const)('does not dispatch a stopped navigation after takeover %s', async (outcome) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    api.takeOver.mockImplementationOnce(() => new Promise<void>((res, rej) => { resolve = res; reject = rej; }));
    const navigation = useBrowserSessionStore.getState().navigate('https://stopped.example');
    expect(api.takeOver).toHaveBeenCalledTimes(1);
    useBrowserSessionStore.getState().stopLoading();
    if (outcome === 'resolved') resolve();
    else reject(new Error('takeover unavailable'));
    await navigation;
    expect(api.navigate).not.toHaveBeenCalled();
    expect(api.openSession).not.toHaveBeenCalled();
    expect(useBrowserSessionStore.getState().loading).toBe(false);
  });
});
