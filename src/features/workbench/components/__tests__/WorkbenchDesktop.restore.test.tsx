import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkbenchDesktop } from '../WorkbenchDesktop';
import { makeWin, registerTestApp } from '../../core/__tests__/testUtils';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import { workbenchBus } from '../../core/workbenchBus';
import { flushSnapshot, WORKBENCH_SNAPSHOT_KEY } from '../../core/snapshot';
import {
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

  render(<WorkbenchDesktop />);
  fireEvent.click(await screen.findByTestId('wb-empty-restore-session'));
  const store = useWindowStore.getState;
  await waitFor(() => expect(store().windows.present).toBeDefined());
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
});
