import React, { Suspense } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useWindowStore, resetWindowStoreForTests } from '@/features/workbench/core/windowStore';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { getWorkbenchHostBridge } from '@/shared/workbenchHost';
import { LazyAgentBridge, LazyWorkbenchDesktop } from '../lazyDesktop';
import { installWorkbenchHost, uninstallWorkbenchHost } from '../host-runtime';

const host = vi.hoisted(() => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { release, ready, mounted: vi.fn(), loading: vi.fn() };
});
vi.mock('../load', () => ({ loadWorkbenchHost: () => host.ready }));
vi.mock('@/features/workbench/components/WorkbenchDesktop', () => {
  host.loading('desktop');
  return { default: () => { host.mounted('desktop', getWorkbenchHostBridge()); return null; } };
});
vi.mock('@/features/workbench/agent/AgentBridge', () => {
  host.loading('agent');
  return { AgentBridge: () => { host.mounted('agent', getWorkbenchHostBridge()); return null; } };
});

afterEach(() => {
  cleanup();
  uninstallWorkbenchHost();
  workbenchBus.setEnabled(false);
  resetWindowStoreForTests();
});

it('loads both shells in parallel and preserves synchronous launches and edits before mount', async () => {
  render(<Suspense fallback={null}>
    <LazyAgentBridge workbenchActive />
    <LazyWorkbenchDesktop />
  </Suspense>);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.loading).toHaveBeenCalledTimes(2);
  expect(host.mounted).not.toHaveBeenCalled();

  const state = useWindowStore.getState;
  workbenchBus.setEnabled(true);
  const req = { typeId: 'chat', instanceKey: 'early', reason: 'api' as const };
  const id = workbenchBus.launch(req)!;
  expect(state().windows[id].instanceKey).toBe('early');
  const before = state().windows[id].frame;
  const after = { ...before, x: before.x + 10 };
  const changes = vi.fn();
  const off = useWindowStore.subscribe(changes);
  try {
    state().commitGesture(id, after, null, true);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(state().windows[id].frame).toEqual(after);
  } finally {
    off();
  }

  await act(async () => {
    installWorkbenchHost();
    host.release();
  });
  const bridge = getWorkbenchHostBridge()!;
  expect(bridge).not.toBeNull();
  expect(host.mounted).toHaveBeenCalledWith('agent', bridge);
  expect(host.mounted).toHaveBeenCalledWith('desktop', bridge);
  expect(state().undoLayout()).toBe(true);
  expect(state().windows[id].frame).toEqual(before);
  expect(bridge.launch(req)).toBe(id);
  expect(Object.keys(state().windows)).toEqual([id]);
});
