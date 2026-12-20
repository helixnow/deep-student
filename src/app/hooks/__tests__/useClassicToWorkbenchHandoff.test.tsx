import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useClassicToWorkbenchHandoff } from '../useClassicToWorkbenchHandoff';

const hooks = vi.hoisted(() => ({
  load: vi.fn<() => Promise<void>>(),
  consume: vi.fn(),
  enabled: vi.fn(),
  launch: vi.fn(),
  openChat: vi.fn(),
  openPage: vi.fn(),
}));
vi.mock('../../workbench/load', () => ({ loadWorkbenchHost: hooks.load }));
vi.mock('@/features/workbench/apps/registerAll', () => ({}));
vi.mock('@/features/workbench/apps/chat/newSession', () => ({ openChatSession: hooks.openChat }));
vi.mock('@/shared/workbenchHost', () => ({
  consumeWorkbenchHandoff: hooks.consume,
  isWorkbenchHostEnabled: hooks.enabled,
  isPdfPageActivationType: (id: string) => id === 'textbook',
  launchWorkbenchApp: hooks.launch,
  openWorkbenchPdfPage: hooks.openPage,
}));
vi.mock('@/utils/platform', () => ({ isMobilePlatform: () => false }));

function toggle() {
  let resolve!: () => void;
  const loading = new Promise<void>(done => { resolve = done; });
  hooks.load.mockReturnValueOnce(loading);
  const hook = renderHook(({ active, session }) => useClassicToWorkbenchHandoff(active, 'chat-v2', session),
    { initialProps: { active: false, session: 'first' } });
  hook.rerender({ active: true, session: 'first' });
  return { ...hook, finish: () => act(async () => { resolve(); await loading; }) };
}

describe('classic to workbench transition', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hooks.load.mockResolvedValue(undefined);
    hooks.enabled.mockReturnValue(true);
  });

  it('leaves the saved route alone if the switch was cancelled before host registration', async () => {
    const view = toggle();
    view.rerender({ active: false, session: 'first' });
    hooks.enabled.mockReturnValue(false);
    await view.finish();
    expect(hooks.consume).not.toHaveBeenCalled();
    expect(hooks.openChat).not.toHaveBeenCalled();
  });

  it('ignores late work from an earlier toggle even after re-enabling the desktop', async () => {
    const view = toggle();
    view.rerender({ active: false, session: 'first' });
    view.rerender({ active: true, session: 'second' });
    await waitFor(() => expect(hooks.openChat).toHaveBeenCalledWith('second', 'api'));
    await view.finish();
    expect(hooks.consume).toHaveBeenCalledTimes(1);
    expect(hooks.openChat).toHaveBeenCalledTimes(1);
  });

  it('does not consume a pending route after the shell unmounts', async () => {
    const view = toggle();
    view.unmount();
    await view.finish();
    expect(hooks.consume).not.toHaveBeenCalled();
  });

  it.each(['page:0', 'page:9007199254740993'])('still opens the book with an invalid saved location %s', async (innerRoute) => {
    hooks.consume.mockReturnValue({ appType: 'textbook', resourceId: 'chapter1', innerRoute });
    const view = toggle();
    await view.finish();
    await waitFor(() => expect(hooks.launch).toHaveBeenCalledWith({
      typeId: 'textbook', instanceKey: 'chapter1', payload: undefined, reason: 'api',
    }));
    expect(hooks.openPage).not.toHaveBeenCalled();
  });

  it('keeps the transition alive across unrelated rerenders and resumes a saved page once', async () => {
    hooks.consume.mockReturnValue({ appType: 'textbook', resourceId: 'chapter1', innerRoute: 'page:12' });
    const view = toggle();
    view.rerender({ active: true, session: 'second' });
    await view.finish();
    await waitFor(() => expect(hooks.openPage).toHaveBeenCalledWith({
      typeId: 'textbook', resourceId: 'chapter1', page: 12,
    }));
    expect(hooks.consume).toHaveBeenCalledTimes(1);
    expect(hooks.openChat).not.toHaveBeenCalled();
  });
});
