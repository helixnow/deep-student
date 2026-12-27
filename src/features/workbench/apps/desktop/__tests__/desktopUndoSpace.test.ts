import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { StudySpaceChangedEventDetail } from '@/shared/study-space/types';
import { setAgentControlMode } from '../../../agent/gates';
import * as chatApp from '../../chat/register';
import { getDockPinned, setDockPinned, subscribeDockPinned } from '../../../components/DockPinnedStore';
import { makeWin, registerTestApp } from '../../../core/__tests__/testUtils';
import {
  actOnAgentWindow, getVirtualAgentManifest, observeAgentWindow, registerVirtualAgentTarget, revertAgentUndo,
} from '../../../core/agentRuntime';
import { getAgentUndo, recordAgentUndo, resetAgentUndoJournalForTests } from '../../../core/agentUndoJournal';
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
  setAgentControlMode('follow');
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

const launchChat = { name: 'launchApp', args: { typeId: 'chat' } };
const openChat = { name: 'openSearchResult', args: { kind: 'chat', id: 'temp' } };
const pinChat = { name: 'pinApp', args: { typeId: 'chat' } };
const moveAfterOpen = { ...move, args: { ...move.args, x: 500 } };

async function launchBatch(first: typeof launchChat | typeof openChat, second: typeof pinChat | typeof moveAfterOpen) {
  vi.mocked(invoke).mockImplementation(async name => (name === 'chat_v2_get_session' ? { id: 'temp' } : []) as never);
  return workbenchBus.actAgent({
    typeId: 'desktop', observationRevision: (await workbenchBus.observeAgent({ typeId: 'desktop' })).revision,
    actions: [first, second],
  }, session);
}

for (const open of [launchChat, openChat]) {
  it.each([pinChat, moveAfterOpen])(`continues ${open.name} with $name and reverts only the latter`, async second => {
    state().hydrate([state().windows.a, makeWin({ id: 'b' })], {});
    const receipt = await launchBatch(open, second);
    expect(receipt.status).toBe('completed');
    expect(receipt.undoToken).toBeTruthy();
    const chat = Object.values(state().windows).find(win => win.typeId === 'chat')!;
    expect(chat).toBeDefined();
    expect(getDockPinned()).toEqual(second.name === 'pinApp' ? ['chat'] : []);
    expect(state().windows.a.frame.x).toBe(second.name === 'moveWindow' ? 500 : 20);
    expect(getAgentUndo(receipt.undoToken!)?.inverse.map(item => item.name))
      .toEqual([second.name === 'pinApp' ? 'unpinApp' : 'moveWindow']);
    expect((await workbenchBus.revertAgentAction(receipt.undoToken!, session)).reverted).toBe(true);
    expect(state().windows[chat.id]).toBeDefined();
    expect(state().windows.a.frame.x).toBe(20);
    expect(getDockPinned()).toEqual([]);
  });

  it.each(['sync', 'microtask'])(`does not adopt a %s user edit during ${open.name}`, async timing => {
    const stop = useWindowStore.subscribe((next, previous) => {
      if (next.windows === previous.windows) return;
      stop();
      const edit = () => state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
      if (timing === 'sync') edit();
      else queueMicrotask(edit);
    });
    const receipt = await launchBatch(open, moveAfterOpen).finally(stop);
    expect(receipt.results[0].handled).toBe(true);
    expect(receipt.results[1]).toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
    expect(receipt.undoToken).toBeUndefined();
    expect(state().windows.a.frame.x).toBe(300);
  });
}

for (const timing of ['sync', 'microtask']) {
  it.each(['switch', 'unmount', 'live unmount'])(`checkpoints the original window before a ${timing} %s`, async interruption => {
    const live = interruption === 'live unmount';
    const receipt = await workbenchBus.actAgent({
      typeId: 'desktop', observationRevision: (await workbenchBus.observeAgent({ typeId: 'desktop' })).revision,
      actions: live ? [move] : [pin, move],
    }, session);
    const token = receipt.undoToken!;
    expect(token).toBeTruthy();
    await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot: buildSnapshot(), activeStagePreset: 'freeform-desktop' });
    let switched: Promise<void> | undefined;
    const stop = useWindowStore.subscribe((next, previous) => {
      if (next.windows === previous.windows) return;
      stop();
      const interrupt = () => {
        if (interruption === 'switch') switched = handleStudySpaceChanged(space('second'), { setDockPinned });
        else unregister();
      };
      if (timing === 'sync') interrupt();
      else queueMicrotask(interrupt);
    });
    const result = await workbenchBus.revertAgentAction(token, session).finally(stop);
    await switched;
    if (live) {
      expect(result.reverted).toBe(true);
      expect(result.observation?.state).toMatchObject({ windowStates: { a: { x: 20 } } });
      expect(state().windows.a.frame.x).toBe(20);
      expect(getAgentUndo(token)).toBeNull();
      return;
    }
    expect(result).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
    expect(getDockPinned()).toEqual(['test-app']);
    resetAgentUndoJournalForTests();
    expect(getAgentUndo(token)?.inverse.map(action => action.name)).toEqual(['unpinApp']);
    expect(getAgentUndo(token)?.expectedState).toMatchObject({ dockPinned: ['test-app'], windowStates: { a: { x: 20 } } });
    if (interruption === 'switch') {
      expect(state().windows.a.frame.x).toBe(140);
      await handleStudySpaceChanged(space('first'), { setDockPinned });
    } else unregister = registerDesktopAgentTarget();
    expect(state().windows.a.frame.x).toBe(20);
    expect((await workbenchBus.revertAgentAction(token, session)).reverted).toBe(true);
    expect(getDockPinned()).toEqual([]);
  });
}

for (const mode of ['background', 'follow'] as const) {
  it.each(['new', 'open', 'minimized'])(`publishes only the final focus for a ${mode} launch (%s)`, async kind => {
    setAgentControlMode(mode);
    if (kind !== 'new') {
      const chat = makeWin({ id: 'existing', zIndex: 1, typeId: 'chat', minimized: kind === 'minimized' });
      state().hydrate([chat, state().windows.a], {});
    }
    const focus: string[] = [];
    const stop = useWindowStore.subscribe((next, previous) => {
      if (next.windows !== previous.windows) focus.push(next.focusStack.at(-1)!);
    });
    const receipt = await launchBatch(launchChat, pinChat).finally(stop);
    expect(receipt.status).toBe('completed');
    const chats = Object.values(state().windows).filter(win => win.typeId === 'chat');
    expect(chats).toHaveLength(1);
    const chat = chats[0];
    if (kind !== 'new') expect(chat.id).toBe('existing');
    expect(chat.minimized).toBe(false);
    expect(focus).toEqual([mode === 'follow' ? chat.id : 'a']);
    expect(getDockPinned()).toEqual(['chat']);
    expect((await workbenchBus.revertAgentAction(receipt.undoToken!, session)).reverted).toBe(true);
    expect(getDockPinned()).toEqual([]);
    expect(state().focusStack.at(-1)).toBe(focus[0]);
    expect(state().windows[chat.id].minimized).toBe(false);
  });
}

it.each(['open', 'minimized', 'focused'])('can pin after navigating an existing %s chat', async kind => {
  const chat = makeWin({
    id: 'existing', typeId: 'chat', instanceKey: 'temp', minimized: kind === 'minimized',
    zIndex: kind === 'focused' ? 2000 : 1,
  });
  state().hydrate([chat, state().windows.a], {});
  const receipt = await launchBatch(openChat, pinChat);
  expect(receipt.status).toBe('completed');
  expect(getDockPinned()).toEqual(['chat']);
  expect(state().focusStack).toEqual(['a', 'existing']);
  expect((await workbenchBus.revertAgentAction(receipt.undoToken!, session)).reverted).toBe(true);
  expect(getDockPinned()).toEqual([]);
  expect(state().focusStack).toEqual(['a', 'existing']);
});

it('keeps a user change during a read between opening a chat and moving a window', async () => {
  const lookup = holdRequest('chat_v2_search_content');
  const pending = workbenchBus.actAgent({
    typeId: 'desktop', observationRevision: (await workbenchBus.observeAgent({ typeId: 'desktop' })).revision,
    actions: [launchChat, { name: 'globalSearch', args: { query: 'title', kinds: ['chat'] } }, moveAfterOpen],
  }, session);
  await lookup.ready;
  state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  lookup.release([]);
  const receipt = await pending;
  expect(receipt.results.map(result => result.handled)).toEqual([true, true, false]);
  expect(receipt.results[2].code).toBe('STALE_OBSERVATION');
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(300);
});

for (const open of [launchChat, openChat]) {
  it.each(['last', 'middle'])(`replays only the moves around ${open.name} (%s)`, async position => {
    vi.mocked(invoke).mockImplementation(async name => (name === 'chat_v2_get_session' ? { id: 'temp' } : []) as never);
    const middle = position === 'middle';
    const receipt = await workbenchBus.actAgent({
      typeId: 'desktop', observationRevision: (await workbenchBus.observeAgent({ typeId: 'desktop' })).revision,
      actions: middle ? [move, open, moveAfterOpen] : [move, open],
    }, session);
    expect(receipt.status).toBe('completed');
    expect(receipt.undoToken).toBeTruthy();
    expect(state().windows.a.frame.x).toBe(middle ? 500 : 140);
    const chat = state().focusStack.at(-1)!;
    expect(state().windows[chat].typeId).toBe('chat');
    const journal = getAgentUndo(receipt.undoToken!);
    expect(journal?.inverse.map(item => item.name)).toEqual(middle ? ['moveWindow', 'moveWindow'] : ['moveWindow']);
    expect(journal?.expectedState).toMatchObject({ windowStates: { a: { x: middle ? 500 : 140 } } });
    expect((await workbenchBus.revertAgentAction(receipt.undoToken!, session)).reverted).toBe(true);
    expect(state().windows.a.frame.x).toBe(20);
    expect(state().windows[chat].typeId).toBe('chat');
    expect(state().focusStack.at(-1)).toBe(chat);
  });
}

it.each(['unverified', 'reentrant'])('does not issue a descriptor across a launch (%s)', async interruption => {
  const stop = useWindowStore.subscribe((next, previous) => {
    if (interruption !== 'reentrant' || next.windows === previous.windows ||
        !Object.values(next.windows).some(win => win.typeId === 'chat')) return;
    stop();
    next.moveWindow('a', { ...next.windows.a.frame, x: 300 });
  });
  const receipt = await workbenchBus.actAgent({
    typeId: 'desktop', observationRevision: (await workbenchBus.observeAgent({ typeId: 'desktop' })).revision,
    actions: [move, interruption === 'reentrant' ? launchChat : {
      ...launchChat, expect: [{ kind: 'state_equals', path: 'dockPinned', value: ['chat'] }],
    }],
  }, session).finally(stop);
  expect(receipt.results[1].verified).toBe(interruption === 'reentrant');
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(interruption === 'reentrant' ? 300 : 140);
});

it('never falls back to a descriptor when ordinary layout binding fails after a launch', async () => {
  const stop = useWindowStore.subscribe((next, previous) => {
    if (next.windows === previous.windows || next.windows.a.frame.x !== 500) return;
    stop();
    // A viewport change resets history even when the original size returns.
    next.setDesktopSize({ w: 1400, h: 900 });
    next.setDesktopSize(previous.desktopSize);
  });
  const receipt = await launchBatch(launchChat, moveAfterOpen).finally(stop);
  expect(receipt.status).toBe('completed');
  expect(receipt.undoToken).toBeUndefined();
  expect(state().windows.a.frame.x).toBe(500);
});

async function relaunchBatch(
  open: typeof launchChat | typeof openChat,
  hide: boolean,
  sequence: 'plain' | 'surrounded' | 'trailing move' = 'plain',
) {
  const surrounded = sequence === 'surrounded';
  vi.mocked(invoke).mockImplementation(async name => (name === 'chat_v2_get_session' ? { id: 'temp' } : []) as never);
  state().hydrate([state().windows.a, makeWin({ id: 'b' })], {});
  if (!surrounded) workbenchBus.launch({ typeId: 'chat', instanceKey: 'temp', reason: 'api' });
  const id = hide ? state().focusStack.at(-1)! : 'a';
  const change = {
    name: hide ? 'minimizeWindow' : 'focusWindow', args: { windowId: id }, targetRef: desktopWindowRef(id),
  };
  const receipt = await workbenchBus.actAgent({
    typeId: 'desktop', observationRevision: (await workbenchBus.observeAgent({ typeId: 'desktop' })).revision,
    actions: [
      ...(surrounded ? [open] : []), move, change, open,
      ...(sequence === 'plain' ? [] : [moveAfterOpen]),
    ],
  }, session);
  expect(receipt.status).toBe('completed');
  expect(receipt.undoDurability).toBe('persistent');
  const chat = Object.values(state().windows).find(win => win.typeId === 'chat')!;
  expect(chat.minimized).toBe(false);
  const token = receipt.undoToken!;
  const expected = [hide ? 'restoreWindow' : 'focusWindow', 'moveWindow'];
  if (sequence !== 'plain') expected.unshift('moveWindow');
  expect(getAgentUndo(token)?.inverse.map(item => item.name)).toEqual(expected);
  return { token, chat };
}

for (const open of [launchChat, openChat]) {
  for (const reload of [false, true]) {
    const source = reload ? 'reloaded' : 'live';
    it.each(['focus', 'two launches', 'restore', 'background restore'])(
      `finishes a ${source} undo after ${open.name} has already satisfied %s`, async kind => {
        const surrounded = kind === 'two launches';
        const background = kind === 'background restore';
        if (background) setAgentControlMode('background');
        const { token, chat } = await relaunchBatch(open, kind.includes('restore'), surrounded ? 'surrounded' : 'plain');
        const foreground = background && open === launchChat ? 'b' : chat.id;
        expect(state().focusStack.at(-1)).toBe(foreground);
        expect(state().windows.a.frame.x).toBe(surrounded ? 500 : 140);
        if (reload) resetAgentUndoJournalForTests();
        const changes: number[] = [];
        const stop = useWindowStore.subscribe((next, previous) => {
          if (next.windows !== previous.windows) changes.push(next.windows.a.frame.x);
        });
        const result = await workbenchBus.revertAgentAction(token, session).finally(stop);
        expect(result.reverted).toBe(true);
        expect(changes).toEqual(surrounded ? [140, 20] : [20]);
        expect(state().windows.a.frame.x).toBe(20);
        expect(state().windows[chat.id]).toBe(chat);
        expect(state().focusStack.at(-1)).toBe(foreground);
        resetAgentUndoJournalForTests();
        expect(getAgentUndo(token)).toBeNull();
      },
    );
  }
}

it('executes a focus inverse when a background launch left a different window focused', async () => {
  setAgentControlMode('background');
  const { token, chat } = await relaunchBatch(launchChat, false);
  expect(state().focusStack.at(-1)).toBe('a');
  expect((await workbenchBus.revertAgentAction(token, session)).reverted).toBe(true);
  expect(state().focusStack.at(-1)).toBe(chat.id);
  expect(state().windows.a.frame.x).toBe(20);
});

it.each(['before', 'synchronous', 'microtask'])('preserves an external edit around a satisfied inverse (%s)', async timing => {
  const { token } = await relaunchBatch(openChat, false, 'surrounded');
  const edit = () => state().moveWindow('a', { ...state().windows.a.frame, x: 300 });
  if (timing === 'before') edit();
  const stop = useWindowStore.subscribe((next, previous) => {
    if (next.windows === previous.windows) return;
    stop();
    if (timing === 'microtask') queueMicrotask(edit);
    else edit();
  });
  const result = await workbenchBus.revertAgentAction(token, session).finally(stop);
  expect(result).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
  resetAgentUndoJournalForTests();
  // A synchronous override prevents acknowledgement of the first move.
  expect(getAgentUndo(token)?.inverse).toHaveLength(timing === 'microtask' ? 2 : 3);
  expect((await workbenchBus.revertAgentAction(token, session)).code).toBe('UNDO_CONFLICT');
  expect(state().windows.a.frame.x).toBe(300);
});

for (const hide of [false, true]) {
  it.each(['target', 'postcondition', 'extra condition', 'missing condition', 'unknown action', 'approval', 'session'])(
    `does not skip a ${hide ? 'restore' : 'focus'} inverse with the wrong %s`, async kind => {
      const { token } = await relaunchBatch(launchChat, hide);
      resetAgentUndoJournalForTests();
      const action = getAgentUndo(token)!.inverse[0];
      if (kind === 'target') action.targetRef = desktopWindowRef('b');
      if (kind === 'postcondition') action.expect = [{ kind: 'state_equals', path: 'dockPinned', value: [] }];
      if (kind === 'extra condition') action.expect!.push({ kind: 'state_equals', path: 'dockPinned', value: [] });
      if (kind === 'missing condition') delete action.expect;
      if (kind === 'unknown action') action.name = 'invalid';
      const result = await workbenchBus.revertAgentAction(token, {
        sessionId: kind === 'session' ? 'other' : session.sessionId,
        approvalRiskCeiling: kind === 'approval' ? 'read' : 'medium',
      });
      expect(result.reverted).toBe(false);
      expect(state().windows.a.frame.x).toBe(140);
      expect(getAgentUndo(token)?.inverse).toHaveLength(2);
    },
  );
}

for (const open of [launchChat, openChat]) {
  for (const mode of ['follow', 'background'] as const) {
    for (const hide of [false, true]) {
      it.each(['snapshot', 'synchronous', 'microtask'])(
        `resumes ${hide ? 'restore' : 'focus'} after ${mode} ${open.name} and order compaction (%s)`, async timing => {
          setAgentControlMode(mode);
          const { token, chat } = await relaunchBatch(open, hide, timing === 'snapshot' ? 'plain' : 'trailing move');
          const snapshot = structuredClone(buildSnapshot());
          const order = snapshot.windows.sort((a, b) => a.zIndex - b.zIndex);
          expect(order.map(win => win.zIndex)).not.toEqual([10, 11, 12]);
          if (timing === 'snapshot') {
            resetAgentUndoJournalForTests();
            state().hydrate(snapshot.windows, snapshot.tilingRatios ?? {});
          } else {
            await saveSpaceWorkbenchEntry({ spaceKey: 'second', snapshot, activeStagePreset: 'freeform-desktop' });
            let switched: Promise<void> | undefined;
            const stop = useWindowStore.subscribe((next, previous) => {
              if (next.windows === previous.windows) return;
              stop();
              const change = () => { switched = handleStudySpaceChanged(space('second'), { setDockPinned }); };
              if (timing === 'synchronous') change();
              else queueMicrotask(change);
            });
            const aborted = await workbenchBus.revertAgentAction(token, session).finally(stop);
            expect(aborted).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
            await switched;
            expect(state().windows.a.frame.x).toBe(500);
            resetAgentUndoJournalForTests();
            await handleStudySpaceChanged(space('first'), { setDockPinned });
          }
          expect(getAgentUndo(token)?.inverse).toHaveLength(2);
          expect(getAgentUndo(token)?.expectedState).toMatchObject({
            zOrder: order.map(win => win.id), windowStates: { a: { x: 140 } },
          });
          expect(state().windows.a.frame.x).toBe(140);
          expect(order.map(win => state().windows[win.id].zIndex)).toEqual([10, 11, 12]);
          expect((await revertAgentUndo(token, session)).reverted).toBe(true);
          expect(state().windows.a.frame.x).toBe(20);
          expect(state().windows[chat.id].minimized).toBe(false);
          expect(state().focusStack.at(-1)).toBe(hide && mode === 'background' && open === launchChat ? 'b' : chat.id);
          resetAgentUndoJournalForTests();
          expect(getAgentUndo(token)).toBeNull();
        },
      );
    }
  }
}

async function expectOrderConflict(token: string) {
  const { windows } = state();
  const pinned = getDockPinned();
  expect(await revertAgentUndo(token, session)).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
  expect(state().windows).toBe(windows);
  expect(getDockPinned()).toEqual(pinned);
  expect(getAgentUndo(token)?.inverse).toHaveLength(2);
}

it.each(['empty', 'merged'])('only accepts compacted startup snapshots on an empty desktop (%s)', async kind => {
  const { token, chat } = await relaunchBatch(openChat, false);
  const snapshot = structuredClone(buildSnapshot());
  resetAgentUndoJournalForTests();
  state().hydrate(kind === 'merged' ? [chat] : [], {});
  state().hydrate(snapshot.windows, snapshot.tilingRatios ?? {}, { preserveExisting: true });
  expect(state().focusStack).toEqual(['b', 'a', chat.id]);
  expect(state().focusStack.map(id => state().windows[id].zIndex)).toEqual([10, 11, 12]);
  if (kind === 'merged') {
    await expectOrderConflict(token);
  } else {
    expect((await revertAgentUndo(token, session)).reverted).toBe(true);
    expect(state().windows.a.frame.x).toBe(20);
  }
});

it.each([
  'reordered', 'tie', 'fraction', 'invalid', 'missing', 'duplicate', 'unknown', 'invalid id',
  'title', 'position', 'visibility', 'dock', 'manual renumbering',
])('rejects an altered restore even after compaction (%s)', async kind => {
  const { token, chat } = await relaunchBatch(openChat, false);
  const { windows } = structuredClone(buildSnapshot());
  const [b, a] = windows.sort((l, r) => l.zIndex - r.zIndex);
  expect([b.id, a.id]).toEqual(['b', 'a']);
  if (kind === 'reordered') [a.zIndex, b.zIndex] = [b.zIndex, a.zIndex];
  if (kind === 'tie') b.zIndex = a.zIndex;
  if (kind === 'fraction') b.zIndex += 0.5;
  if (kind === 'invalid') b.zIndex = 0;
  if (kind === 'missing') Reflect.deleteProperty(b, 'zIndex');
  if (kind === 'duplicate') windows.push({ ...a });
  if (kind === 'unknown') b.id = 'unknown';
  if (kind === 'invalid id') windows.push({ ...a, id: '' });
  if (kind === 'title') b.title = 'Edited';
  if (kind === 'position') b.frame.x += 1;
  if (kind === 'visibility') b.minimized = true;
  if (kind === 'dock') setDockPinned(['chat']);
  resetAgentUndoJournalForTests();
  if (kind === 'manual renumbering') {
    useWindowStore.setState({
      windows: Object.fromEntries(windows.map((win, i) => [win.id, { ...win, zIndex: 10 + i }])),
    });
  } else {
    state().hydrate(windows, {});
  }
  expect(state().focusStack.at(-1)).toBe(chat.id);
  await expectOrderConflict(token);
});

it.each([
  'tie', 'reversed', 'negative', 'fraction', 'overflow', 'string', 'missing', 'null',
  'unknown', 'duplicate', 'missing window', 'missing order', 'truncated',
])('rejects an ambiguous order in the persisted receipt (%s)', async kind => {
  const { token } = await relaunchBatch(openChat, false);
  resetAgentUndoJournalForTests();
  state().hydrate(structuredClone(buildSnapshot()).windows, {});
  const expected = getAgentUndo(token)!.expectedState;
  const windows = expected.windowStates as Record<string, Record<string, unknown>>;
  const b = windows.b;
  if (kind === 'tie') b.zIndex = windows.a.zIndex;
  if (kind === 'reversed') [b.zIndex, windows.a.zIndex] = [windows.a.zIndex, b.zIndex];
  if (kind === 'negative') b.zIndex = -1;
  if (kind === 'fraction') b.zIndex = 11.5;
  if (kind === 'overflow') windows[(expected.zOrder as string[])[2]].zIndex = 2000;
  if (kind === 'string') b.zIndex = '11';
  if (kind === 'missing') delete b.zIndex;
  if (kind === 'null') b.zIndex = null;
  if (kind === 'unknown') windows.unknown = { ...b };
  if (kind === 'duplicate') (expected.zOrder as string[])[0] = 'a';
  if (kind === 'missing window') delete windows.b;
  if (kind === 'missing order') delete expected.zOrder;
  if (kind === 'truncated') expected.windowsTruncated = true;
  await expectOrderConflict(token);
});

it('compares similarly shaped application state exactly even after a window replacement', async () => {
  const typeId = 'order-test';
  const execute = vi.fn();
  const observed = {
    windowCount: 1, windowsTruncated: false, zOrder: ['a'], windowStates: { a: { zIndex: 10 } },
  };
  registerTestApp(typeId, {
    agentManifest: { ...desktopAgentManifest, observe: () => ({ state: observed }), execute },
  });
  state().hydrate([makeWin({ id: 'a', typeId, zIndex: 13 })], {});
  const { token } = recordAgentUndo({
    ...session, typeId, windowId: 'old', instanceKey: null, requiredRisk: 'low',
    expectedRevision: 'old', expectedState: { ...observed, windowStates: { a: { zIndex: 13 } } },
    inverse: [pin],
  })!;
  expect(await revertAgentUndo(token, session)).toMatchObject({ reverted: false, code: 'UNDO_CONFLICT' });
  expect(execute).not.toHaveBeenCalled();
});
