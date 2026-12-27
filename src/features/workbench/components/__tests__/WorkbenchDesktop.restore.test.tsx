import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getDockPinned, setDockPinned } from '../DockPinnedStore';
import { WorkbenchDesktop } from '../WorkbenchDesktop';
import { makeWin, registerTestApp } from '../../core/__tests__/testUtils';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import { getVirtualAgentManifest } from '../../core/agentRuntime';
import { workbenchBus } from '../../core/workbenchBus';
import { flushSnapshot, WORKBENCH_SNAPSHOT_KEY } from '../../core/snapshot';
import {
  ACTIVE_STUDY_SPACE_STORAGE_KEY,
  handleStudySpaceChanged,
  INBOX_SNAPSHOT_BUCKET_KEY,
  loadSpaceWorkbenchEntry,
  resetSpaceSnapshotsForTests,
  saveSpaceWorkbenchEntry,
} from '../../core/spaceSnapshots';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

afterEach(() => {
  cleanup();
  workbenchBus.setEnabled(false);
});

it('手动恢复空间快照仅剔除确实删除的资源，退场时退出仍保存最新布局', async () => {
  localStorage.clear();
  sessionStorage.clear();
  resetWindowStoreForTests({ w: 1280, h: 800 });
  resetSpaceSnapshotsForTests();
  workbenchBus.setEnabled(true);
  localStorage.setItem('desktop.workbenchRestoreSession', 'false');
  registerTestApp('image', {
    render: React.lazy(async () => ({ default: () => null })),
  });
  invoke.mockImplementation(async (command, args) => {
    if (command !== 'dstu_get') return null;
    if (args.path === '/offline') throw new Error('Network timeout');
    if (args.path === '/deleted') return null;
    return { id: 'present' };
  });
  const spaceKey = INBOX_SNAPSHOT_BUCKET_KEY;
  await saveSpaceWorkbenchEntry({
    spaceKey,
    activeStagePreset: 'freeform-desktop',
    snapshot: {
      version: 1,
      desktopSize: { w: 2560, h: 1600 },
      windows: ['offline', 'deleted', 'present'].map((id) => makeWin({
        id, typeId: 'image', instanceKey: id,
        frame: { x: 1200, y: 600, w: 400, h: 300 },
      })),
      dockPinned: ['image'],
      tilingRatios: {},
    },
  });

  const mounted = render(<WorkbenchDesktop />);
  expect(getVirtualAgentManifest('desktop')).toBeDefined();
  fireEvent.click(await screen.findByTestId('wb-empty-restore-session'));
  const store = useWindowStore.getState;
  expect(store().layoutRestoring).toBe(true);
  await waitFor(() => expect(store().windows.present).toBeDefined());
  expect(store().layoutRestoring).toBe(false);
  expect(invoke).toHaveBeenCalledWith('dstu_get', { path: '/offline' });
  expect(store().windows.deleted).toBeUndefined();
  expect(store().windows.offline).toBeDefined();
  expect(store().windows.present.frame).toEqual({ x: 600, y: 300, w: 400, h: 300 });
  await flushSnapshot();

  const shell = document.querySelector('[data-wb-window-id="present"]')!;
  await act(async () => { fireEvent.click(shell.querySelector('.wb-traffic-close')!); });
  expect(store().transientPhases?.present).toBe('closing');
  const detail = { pending: [] as Promise<void>[] };
  window.dispatchEvent(new CustomEvent('workbench:before-quit', { detail }));
  await Promise.all(detail.pending);
  const expected = [expect.objectContaining({ id: 'offline' })];
  expect(JSON.parse(localStorage.getItem(WORKBENCH_SNAPSHOT_KEY)!).windows).toEqual(expected);
  expect((await loadSpaceWorkbenchEntry(spaceKey))?.snapshot.windows).toEqual(expected);
  mounted.unmount();
  expect(getVirtualAgentManifest('desktop')).toBeUndefined();
});

it.each(['before', 'after'])('finishes a remount if the abandoned restore resolves %s the new one', async order => {
  localStorage.clear();
  sessionStorage.clear();
  resetWindowStoreForTests({ w: 1280, h: 800 });
  resetSpaceSnapshotsForTests();
  registerTestApp('image', { render: React.lazy(async () => ({ default: () => null })) });
  const store = useWindowStore.getState;
  const win = makeWin({
    id: 'page', typeId: 'image', instanceKey: 'page',
    frame: { x: 300, y: 20, w: 400, h: 300 },
  });
  await saveSpaceWorkbenchEntry({
    spaceKey: 'target', activeStagePreset: 'freeform-desktop',
    snapshot: { version: 1, windows: [win], tilingRatios: {}, dockPinned: ['image'] },
  });
  store().hydrate([{ ...win, frame: { ...win.frame, x: 140 } }], {});
  setDockPinned(['files']);
  localStorage.setItem(ACTIVE_STUDY_SPACE_STORAGE_KEY, 'target');
  localStorage.setItem('desktop.workbenchRestoreSession', 'true');
  const old = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let disposed = false;
  const switching = handleStudySpaceChanged({
    spaceId: 'target', rootFolderId: 'folder', defaultDeckId: null, targetRetention: 0.9,
    memoryScope: 'space_and_global', workbenchLayoutPreset: 'freeform_desktop',
  }, {
    isDisposed: () => disposed, setDockPinned,
    pruneWindows: async windows => { entered.resolve(); await old.promise; return windows; },
  });
  await entered.promise;
  disposed = true;
  if (order === 'before') {
    old.resolve();
    await switching;
  }

  const lookup = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  invoke.mockImplementation(async command => {
    if (command !== 'dstu_get') return null;
    lookup.resolve();
    await resume.promise;
    return { id: 'page' };
  });
  render(<WorkbenchDesktop />);
  try {
    await lookup.promise;
    expect(store().layoutRestoring).toBe(true);
    await flushSnapshot();
    expect((await loadSpaceWorkbenchEntry('target'))?.snapshot.windows[0].frame.x).toBe(300);
    await act(async () => { resume.resolve(); });
    await waitFor(() => expect(getDockPinned()).toEqual(['image']));
    old.resolve();
    await switching;
    expect(store().layoutRestoring).toBe(false);
    expect(store().windows.page.frame.x).toBe(300);
    act(() => store().moveWindow('page', { ...win.frame, x: 602 }));
    await flushSnapshot();
    expect((await loadSpaceWorkbenchEntry('target'))?.snapshot.windows[0].frame.x).toBe(602);
  } finally {
    resume.resolve();
    old.resolve();
    await switching;
  }
});
