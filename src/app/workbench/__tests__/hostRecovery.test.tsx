import React, { Suspense } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { setup, desktop } = vi.hoisted(() => ({
  setup: vi.fn(() => () => {}),
  desktop: vi.fn(() => null),
}));
vi.mock('@/features/workbench/agent/bridge', () => ({ setupAgentBridge: setup }));
vi.mock('@/features/workbench/agent/stageManager', () => ({ stageManager: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('@/features/workbench/components/WorkbenchDesktop', () => ({ default: desktop }));

class Boundary extends React.Component<React.PropsWithChildren> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <div data-testid="fatal" /> : this.props.children; }
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  vi.doMock('../host-runtime', () => { throw new Error('host chunk unavailable'); });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.doUnmock('../host-runtime');
  (await import('../host-runtime')).uninstallWorkbenchHost();
});

it.each([false, true])('isolates a failed host preload during mount and recovers in place (desktop: %s)', async active => {
  const { loadWorkbenchHost } = await import('../load');
  const { LazyAgentBridge, LazyWorkbenchDesktop, prewarmWorkbenchDesktop } = await import('../lazyDesktop');
  const { getWorkbenchHostBridge } = await import('@/shared/workbenchHost');
  const { workbenchBus } = await import('@/features/workbench/core/workbenchBus');

  const navigation = vi.spyOn(workbenchBus, 'registerLegacyFallback');

  function Shell({ enabled }: { enabled: boolean }) {
    return <Boundary>
      <Suspense fallback={null}><LazyAgentBridge workbenchActive={enabled} /></Suspense>
      {enabled
        ? <Suspense fallback={null}><LazyWorkbenchDesktop /></Suspense>
        : <div data-testid="classic" />}
    </Boundary>;
  }

  const first = loadWorkbenchHost();
  const rejection = expect(first).rejects.toThrow();
  expect(loadWorkbenchHost()).toBe(first);
  prewarmWorkbenchDesktop();
  const { rerender } = render(<Shell enabled={active} />);
  await act(async () => { await rejection; await vi.dynamicImportSettled(); });
  expect(screen.queryByTestId('fatal')).toBeNull();
  if (!active) {
    expect(screen.getByTestId('classic')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    rerender(<Shell enabled />);
  }
  expect(await screen.findByRole('alert')).toBeVisible();
  const retry = screen.getByRole('button');
  await act(async () => {
    fireEvent.click(retry);
    await expect(loadWorkbenchHost()).rejects.toThrow();
  });
  expect(retry).toBeEnabled();
  expect(getWorkbenchHostBridge()).toBeNull();
  expect(workbenchBus.isEnabled()).toBe(false);
  expect(navigation).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
  expect(desktop).not.toHaveBeenCalled();

  vi.doUnmock('../host-runtime');
  await act(async () => {
    if (active) fireEvent.click(retry);
    else await loadWorkbenchHost();
  });
  await waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
  expect(getWorkbenchHostBridge()).not.toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByTestId('fatal')).toBeNull();
  expect(navigation).toHaveBeenCalledTimes(1);
  expect(desktop).toHaveBeenCalled();
  expect(workbenchBus.isEnabled()).toBe(true);
});
