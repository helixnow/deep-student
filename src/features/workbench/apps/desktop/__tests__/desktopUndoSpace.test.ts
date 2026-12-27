import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { StudySpaceChangedEventDetail } from '@/shared/study-space/types';
import * as chatApp from '../../chat/register';
import { getDockPinned, setDockPinned, subscribeDockPinned } from '../../../components/DockPinnedStore';
import { makeWin, registerTestApp } from '../../../core/__tests__/testUtils';
import {
  actOnAgentWindow, getVirtualAgentManifest, observeAgentWindow, registerVirtualAgentTarget, revertAgentUndo,
} from '../../../core/agentRuntime';
import { getAgentUndo, resetAgentUndoJournalForTests } from '../../../core/agentUndoJournal';
import { buildSnapshot, cancelPendingSnapshotSave, flushSnapshot, registerDockPinnedProvider } from '../../../core/snapshot';
import {
  bootInitialSpaceWorkbench, handleStudySpaceChanged, installSpaceSnapshotMirror, loadSpaceWorkbenchEntry,
  resetSpaceSnapshotsForTests, saveSpaceWorkbenchEntry,
} from '../../../core/spaceSnapshots';
import { resetStagePresetStoreForTests } from '../../../core/stagePresets';
import { resetWindowStoreForTests, useWindowStore } from '../../../core/windowStore';
import { workbenchBus } from '../../../core/workbenchBus';
import { desktopAgentManifest, desktopWindowRef } from '../agentManifest';
import { registerDesktopAgentTarget } from '../register';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const session = { sessionId: 'desktop-session' };
const state = useWindowStore.getState;
const move = { name: 'moveWindow', args: { windowId: 'a', x: 140, y: 20 }, targetRef: desktopWindowRef('a') };
const pin = { name: 'pinApp', args: { typeId: 'test-app' } };
const space = (spaceId: string): StudySpaceChangedEventDetail => ({
  spaceId, rootFolderId: 'root', defaultDeckId: null, targetRetention: 0.9,
  memoryScope: 'space_and_global', workbenchLayoutPreset: 'freeform_desktop',
});

let unregister: () => void;

beforeEach(async () => {
  localStorage.clear();
  unregister = registerDesktopAgentTarget();
  workbenchBus.setEnabled(true);
  registerTestApp('test-app');
  resetWindowStoreForTests();
  resetAgentUndoJournalForTests();
  resetStagePresetStoreForTests();
  resetSpaceSnapshotsForTests();
  registerDockPinnedProvider(getDockPinned);
  setDockPinned([]);
  (await bootInitialSpaceWorkbench('first')).complete();
  state().hydrate([makeWin({ id: 'a', title: 'Original', frame: { x: 20, y: 20, w: 400, h: 300 } })], {});
});

afterEach(() => {
  unregister();
  cancelPendingSnapshotSave();
  registerDockPinnedProvider(null);
  setDockPinned([]);
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
});

async function act(mixed = true) {
  const receipt = await actOnAgentWindow({
    typeId: 'desktop',
    observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: mixed ? [move, pin] : [move],
  }, session);
  expect(receipt.status).toBe('completed');
  expect(receipt.undoDurability).toBe('persistent');
  return receipt.undoToken!;
}

function deferPrune() {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    ready: started.promise, release: gate.resolve,
    async pruneWindows(windows: ReturnType<typeof buildSnapshot>['windows']) {
      started.resolve();
      await gate.promise;
      return windows;
    },
  };
}

it.each(['during', 'on release', 'with newer edit'])('guards the real space restore %s', async order => {
  const token = await act();
  const snapshot = buildSnapshot();
  await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot, activeStagePreset: 'freeform-desktop' });
  const edited = order === 'with newer edit';
  if (edited) state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  await handleStudySpaceChanged(space('second'), { setDockPinned });
  expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
  const { ready, release, pruneWindows } = deferPrune();
  const switching = handleStudySpaceChanged(space('first'), { pruneWindows, setDockPinned });
  await ready;
  const writes: Array<number | string[]> = [];
  const stopDock = subscribeDockPinned(() => writes.push(getDockPinned()));
  const stopWindows = useWindowStore.subscribe((next, prev) => {
    if (next.windows !== prev.windows) writes.push(next.windows.a.frame.x);
  });
  try {
    if (order !== 'during') release();
    const undo = await revertAgentUndo(token, session);
    expect(undo).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
    expect(getAgentUndo(token)?.inverse).toHaveLength(2);
  } finally {
    release();
    await switching;
    stopDock();
    stopWindows();
  }
  expect(writes).toEqual([edited ? 300 : 140]);
  expect(getDockPinned()).toEqual(['test-app']);
  expect((await revertAgentUndo(token, session)).reverted).toBe(!edited);
  expect(state().windows.a.frame.x).toBe(edited ? 300 : 20);
});

it.each(['mixed', 'reloaded', 'dock', 'hydrate'])('refuses a stale %s observation before the first write', async kind => {
  const token = await act(kind !== 'reloaded');
  if (kind === 'reloaded') resetAgentUndoJournalForTests();
  const pending = revertAgentUndo(token, session);
  if (kind === 'dock') setDockPinned(['test-app', 'other']);
  else if (kind === 'hydrate') state().hydrate(Object.values(state().windows), {});
  else state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  const current = state();
  const pinned = getDockPinned();
  expect(await pending).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
  expect(state().windows).toBe(current.windows);
  expect(getDockPinned()).toBe(pinned);
  expect(getAgentUndo(token)?.inverse).toHaveLength(kind === 'reloaded' ? 1 : 2);
});

it.each(['immediate', 'microtask'])('checkpoints only the source desktop on %s interruption of a Dock inverse', async order => {
  const token = await act();
  const snapshot = buildSnapshot();
  snapshot.windows[0].title = 'Second';
  await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot, activeStagePreset: 'freeform-desktop' });
  let switched: Promise<void> | undefined;
  const stop = subscribeDockPinned(() => {
    stop();
    const change = () => { switched = handleStudySpaceChanged(space('second'), { setDockPinned }); };
    if (order === 'immediate') change();
    else queueMicrotask(change);
  });
  expect(await revertAgentUndo(token, session)).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
  await switched;
  expect(state().windows.a.title).toBe('Second');
  expect(state().windows.a.frame.x).toBe(140);
  expect(getDockPinned()).toEqual(['test-app']);
  resetAgentUndoJournalForTests();
  const remaining = getAgentUndo(token);
  expect(remaining?.inverse.map(action => action.name)).toEqual(['moveWindow']);
  expect(remaining?.expectedState).toMatchObject({ dockPinned: [], windowStates: { a: { title: 'Original' } } });
  await handleStudySpaceChanged(space('first'), { setDockPinned });
  expect((await revertAgentUndo(token, session)).reverted).toBe(true);
  expect(state().windows.a.frame.x).toBe(20);
  expect(getDockPinned()).toEqual([]);
});

it('never copies a replacement desktop into a partially replayed receipt', async () => {
  const token = await act();
  const original = buildSnapshot();
  const stop = subscribeDockPinned(() => {
    stop();
    queueMicrotask(() => {
      state().setLayoutSpace('second');
      state().hydrate([{ ...original.windows[0], title: 'Replacement' }], {});
    });
  });
  expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
  expect(state().windows.a.title).toBe('Replacement');
  expect(getAgentUndo(token)?.expectedState).toMatchObject({
    dockPinned: [], windowStates: { a: { title: 'Original' } },
  });
  state().setLayoutSpace('first');
  state().hydrate(original.windows, {});
  expect((await revertAgentUndo(token, session)).reverted).toBe(true);
  expect(state().windows.a.frame.x).toBe(20);
});

function expectPinBlocked() {
  return expect(actOnAgentWindow({
    typeId: 'desktop', observationRevision: 'previous', actions: [pin],
  }, session)).rejects.toMatchObject({ code: 'STALE_OBSERVATION' });
}

it('rejects actions from the selection, hydration and Dock callbacks until all three have settled', async () => {
  await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot: buildSnapshot(), activeStagePreset: 'freeform-desktop' });
  const attempts: Promise<unknown>[] = [];
  const stop = useWindowStore.subscribe((next, prev) => {
    if (next.spaceId !== prev.spaceId || next.windows !== prev.windows) attempts.push(expectPinBlocked());
  });
  await handleStudySpaceChanged(space('second'), {
    setDockPinned: pinned => {
      setDockPinned(pinned);
      attempts.push(expectPinBlocked());
    },
  }).finally(stop);
  expect(attempts).toHaveLength(3);
  await Promise.all(attempts);
  expect(getDockPinned()).toEqual([]);
  await act();
});

it.each(['selection', 'hydrate', 'dock'])('does not release a newer restore on reentry during %s', async step => {
  const token = await act();
  await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot: buildSnapshot(), activeStagePreset: 'freeform-desktop' });
  const { ready, release, pruneWindows } = deferPrune();
  let returning: Promise<void> | undefined;
  const reenter = () => { returning ??= handleStudySpaceChanged(space('first'), { setDockPinned, pruneWindows }); };
  const stop = useWindowStore.subscribe((next, prev) => {
    if (next.spaceId !== 'second') return;
    if (step === 'selection' && next.spaceId !== prev.spaceId) reenter();
    if (step === 'hydrate' && next.windows !== prev.windows) reenter();
  });
  const onApplied = vi.fn();
  await handleStudySpaceChanged(space('second'), {
    onApplied, setDockPinned: () => { if (step === 'dock') reenter(); },
  }).finally(stop);
  expect(returning).toBeDefined();
  await ready;
  try {
    expect(onApplied).not.toHaveBeenCalled();
    expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
    expect(getAgentUndo(token)?.inverse).toHaveLength(2);
  } finally {
    release();
    await returning;
  }
  expect((await revertAgentUndo(token, session)).reverted).toBe(true);
  expect(state().windows.a.frame.x).toBe(20);
});

it.each(['disposed', 'failed'])('requires a fresh restore after an interrupted switch (%s)', async kind => {
  const token = await act();
  await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot: buildSnapshot(), activeStagePreset: 'freeform-desktop' });
  await handleStudySpaceChanged(space('second'), { setDockPinned });
  state().setTitle('a', 'Second');
  const attempt = handleStudySpaceChanged(space('first'), {
    isDisposed: () => kind === 'disposed',
    pruneWindows: async () => { throw new Error('pruning failed'); },
  });
  if (kind === 'failed') await expect(attempt).rejects.toThrow('pruning failed');
  else await attempt;
  expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
  await expectPinBlocked();
  const disposeMirror = installSpaceSnapshotMirror();
  await flushSnapshot().finally(disposeMirror);
  await handleStudySpaceChanged(space('first'), { setDockPinned });
  expect(state().windows.a.title).toBe('Original');
  expect((await revertAgentUndo(token, session)).reverted).toBe(true);
});

it('blocks mutations throughout asynchronous stage preset application', async () => {
  const started = Promise.withResolvers<void>();
  const chat = Promise.withResolvers<string>();
  vi.spyOn(chatApp, 'getCurrentChatSessionId').mockImplementationOnce(() => {
    started.resolve();
    return chat.promise;
  });
  registerTestApp('chat', { instanceMode: 'single' });
  registerTestApp('notes', { instanceMode: 'single' });
  const switching = handleStudySpaceChanged({ ...space('new'), workbenchLayoutPreset: 'split_notes_chat' });
  await started.promise;
  try {
    await expectPinBlocked();
    expect(getDockPinned()).toEqual([]);
  } finally {
    chat.resolve('session');
    await switching;
  }
  const receipt = await actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [pin],
  }, session);
  expect(receipt.status).toBe('completed');
  expect(getDockPinned()).toEqual(['test-app']);
});

it('rechecks the desktop after observing and before applying the first action', async () => {
  const pending = actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [move, pin],
  }, session);
  state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  await expect(pending).rejects.toMatchObject({ code: 'STALE_OBSERVATION' });
  expect(state().windows.a.frame.x).toBe(300);
  expect(getDockPinned()).toEqual([]);
});

it('does not claim an edit made while a mixed action is awaiting acknowledgement', async () => {
  const stop = subscribeDockPinned(() => {
    stop();
    queueMicrotask(() => state().moveWindow('a', { ...state().windows.a.frame, x: 300 }));
  });
  const receipt = await actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [move, pin],
  }, session);
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(300);
});

function holdRequest(command: string) {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<unknown>();
  vi.mocked(invoke).mockImplementation(async name => {
    if (name !== command) return [] as never;
    started.resolve();
    return result.promise as Promise<never>;
  });
  return { ready: started.promise, release: result.resolve };
}

it.each(['unchanged', 'moved', 'dock'])('does not grant a read-only search new authority (%s)', async edit => {
  const lookup = holdRequest('chat_v2_search_content');
  const pending = actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [move, pin, { name: 'globalSearch', args: { query: 'title', kinds: ['chat'] } }],
  }, session);
  await lookup.ready;
  if (edit === 'moved') state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  if (edit === 'dock') setDockPinned(['test-app', 'other']);
  lookup.release([]);
  const receipt = await pending;
  expect(receipt.results[2].handled).toBe(true);
  if (edit === 'unchanged') {
    expect((await revertAgentUndo(receipt.undoToken!, session)).reverted).toBe(true);
    expect(state().windows.a.frame.x).toBe(20);
    expect(getDockPinned()).toEqual([]);
  } else {
    expect(receipt.undoToken).toBeUndefined();
    expect(state().windows.a.frame.x).toBe(edit === 'moved' ? 300 : 140);
    expect(getDockPinned()).toEqual(edit === 'dock' ? ['test-app', 'other'] : ['test-app']);
  }
});

it.each(['pin', 'unpin'])('does not adopt a synchronous subscriber edit during %s', async step => {
  const token = step === 'unpin' ? await act() : null;
  const stop = subscribeDockPinned(() => {
    stop();
    state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  });
  if (token) {
    expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
    expect(getAgentUndo(token)?.expectedState).toMatchObject({ dockPinned: [], windowStates: { a: { x: 140 } } });
    expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
  } else {
    const receipt = await actOnAgentWindow({
      typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
      actions: [move, pin],
    }, session);
    expect(receipt.undoToken).toBeUndefined();
  }
  expect(state().windows.a.frame.x).toBe(300);
  if (token) {
    state().moveWindow('a', { ...state().windows.a.frame, x: 140 });
    expect((await revertAgentUndo(token, session)).reverted).toBe(true);
    expect(state().windows.a.frame.x).toBe(20);
  }
});

it.each(['unchanged', 'switched', 'returned', 'edited', 'remounted'])('checks the desktop at chat launch after verification (%s)', async edit => {
  const check = holdRequest('chat_v2_get_session');
  const pending = actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [{ name: 'openSearchResult', args: { kind: 'chat', id: 'temp' } }],
  }, session);
  await check.ready;
  if (edit === 'switched' || edit === 'returned') await handleStudySpaceChanged(space('second'), { setDockPinned });
  if (edit === 'returned') await handleStudySpaceChanged(space('first'), { setDockPinned });
  if (edit === 'remounted') {
    unregister();
    unregister = registerDesktopAgentTarget();
  }
  if (edit === 'edited') state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  const windows = state().windows;
  check.release({ id: 'temp' });
  const receipt = await pending;
  if (edit === 'unchanged') {
    expect(receipt.status).toBe('completed');
    expect(Object.values(state().windows).some(win => win.typeId === 'chat')).toBe(true);
  } else {
    expect(receipt.results[0]).toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
    expect(state().windows).toBe(windows);
  }
});

it.each(['before', 'after'])('keeps the remounted desktop in charge when a disposed restore settles %s boot', async order => {
  const token = await act();
  await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot: buildSnapshot(), activeStagePreset: 'freeform-desktop' });
  state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  await handleStudySpaceChanged(space('second'), { setDockPinned });
  const { ready, release, pruneWindows } = deferPrune();
  let disposed = false;
  const abandoned = handleStudySpaceChanged(space('first'), { setDockPinned, pruneWindows, isDisposed: () => disposed });
  await ready;
  disposed = true;
  if (order === 'before') {
    release();
    await abandoned;
  }
  const clean = installSpaceSnapshotMirror();
  try {
    const boot = await bootInitialSpaceWorkbench('first');
    expect((await revertAgentUndo(token, session)).code).toBe('UNDO_CONFLICT');
    await expectPinBlocked();
    await flushSnapshot();
    expect((await loadSpaceWorkbenchEntry('first'))?.snapshot.windows[0].frame.x).toBe(300);
    state().hydrate(boot.snapshot!.windows, boot.snapshot!.tilingRatios, { preserveExisting: true });
    await expectPinBlocked();
    setDockPinned(boot.snapshot!.dockPinned);
    expect(boot.complete()).toBe(true);
    release();
    await abandoned;
    expect(state().windows.a.frame.x).toBe(300);
    const receipt = await actOnAgentWindow({
      typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
      actions: [{ ...move, args: { ...move.args, x: 602 } }],
    }, session);
    expect(receipt.status).toBe('completed');
    await flushSnapshot();
    expect((await loadSpaceWorkbenchEntry('first'))?.snapshot.windows[0].frame.x).toBe(602);
  } finally {
    release();
    await abandoned;
    clean();
  }
});

it('stops before the first write after an interrupted read', async () => {
  const lookup = holdRequest('chat_v2_search_content');
  const pending = actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [{ name: 'globalSearch', args: { query: 'title', kinds: ['chat'] } }, move, pin],
  }, session);
  await lookup.ready;
  state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  lookup.release([]);
  const receipt = await pending;
  expect(receipt.results[1]).toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(300);
  expect(getDockPinned()).toEqual([]);
});

it.each(['window', 'dock'])('does not authorize a nested %s edit from a window subscriber', async edit => {
  const stop = useWindowStore.subscribe((next, previous) => {
    if (next.windows === previous.windows) return;
    stop();
    if (edit === 'window') next.moveWindow('a', { ...next.windows.a.frame, x: 300 });
    else setDockPinned(['other']);
  });
  const receipt = await actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [pin, move],
  }, session).finally(stop);
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(edit === 'window' ? 300 : 140);
  expect(getDockPinned()).toEqual(edit === 'dock' ? ['other'] : ['test-app']);
});

it('rejects requests without a desktop reader and cannot unregister a later target', async () => {
  unregister();
  expect(getVirtualAgentManifest('desktop')).toBeUndefined();
  expect(() => registerVirtualAgentTarget('desktop', desktopAgentManifest)).toThrow('Desktop reader required');
  await expect(observeAgentWindow({ typeId: 'desktop' })).rejects.toMatchObject({ code: 'WINDOW_NOT_FOUND' });
  const release = registerDesktopAgentTarget();
  unregister = registerDesktopAgentTarget();
  const target = getVirtualAgentManifest('desktop');
  expect(target).toBeDefined();
  release();
  expect(getVirtualAgentManifest('desktop')).toBe(target);
  expect(await act(false)).toBeTruthy();
});

it('stops an outstanding command when a subscriber replaces the desktop registration', async () => {
  const stop = subscribeDockPinned(() => {
    stop();
    unregister();
    unregister = registerDesktopAgentTarget();
  });
  const receipt = await actOnAgentWindow({
    typeId: 'desktop', observationRevision: (await observeAgentWindow({ typeId: 'desktop' })).revision,
    actions: [pin, move],
  }, session).finally(stop);
  expect(receipt.results[1]).toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(20);
});
