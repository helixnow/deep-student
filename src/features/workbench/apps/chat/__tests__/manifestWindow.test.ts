import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordComposerEdit } from '@/shared/chat/composerEdits';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { actOnAgentWindow, observeAgentWindow, revertAgentUndo } from '../../../core/agentRuntime';
import { resetAgentUndoJournalForTests } from '../../../core/agentUndoJournal';
import { appRegistry } from '../../../core/appRegistry';
import { resetWindowStoreForTests, useWindowStore } from '../../../core/windowStore';
import {
  clearWindowActivation, markWindowActivationPending, markWindowActivationReady, workbenchBus,
} from '../../../core/workbenchBus';
import { CHAT_APP_TYPE_ID, CHAT_SESSION_APP_TYPE_ID, registerChatApp } from '../definitions';
import { stableRevision } from '../../agentManifestUtils';

const sessionId = 'shared-session';
const target = { typeId: CHAT_APP_TYPE_ID, instanceKey: sessionId };
let ready = true;
let draft = 'original';
const setInputValue = vi.fn((value: string) => { draft = value; });
const setOtherInput = vi.fn();
const observed = {
  sessionStatus: 'idle', currentStreamingMessageId: null, messageOrder: [], attachments: [], queuedMessages: [],
};
const otherStore = { getState: () => ({ ...observed, sessionId: 'other', inputValue: 'other text', setInputValue: setOtherInput }) };
const store = { getState: () => ({ ...observed, sessionId, inputValue: draft, setInputValue }) };

// Concurrent dynamic imports can bypass a module factory mock. Spy on the
// singleton so all windows observe the same store readiness.
beforeEach(() => {
  const sessions: { get(id: string): { getState(): { setInputValue(value: string): void } } | undefined } = sessionManager;
  const get = vi.spyOn(sessions, 'get').mockImplementation((id) => {
    if (!ready) return undefined;
    if (id === sessionId) return store;
    return id === 'other' ? otherStore : undefined;
  });
  const current = vi.spyOn(sessionManager, 'getCurrentSessionId').mockReturnValue(sessionId);
  return () => {
    get.mockRestore();
    current.mockRestore();
  };
});

afterEach(() => {
  vi.useRealTimers();
  ready = true;
  resetWindowStoreForTests();
  setInputValue.mockClear();
  setOtherInput.mockClear();
  draft = 'original';
});

function submitDraft(content = 'updated') {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  const pending = manifest.execute!({ ...target, windowId }, {
    name: 'setInput', args: { sessionId, content },
  });
  return { windowId, pending };
}

it('rejects an agent draft when the same session reopens in a different window', async () => {
  const { windowId, pending } = submitDraft();
  useWindowStore.getState().closeWindow(windowId);
  const reopened = useWindowStore.getState().openWindow(target);
  expect(reopened).not.toBe(windowId);
  expect(useWindowStore.getState().windows[windowId]).toBeUndefined();

  await expect(pending).resolves.toMatchObject({ handled: false, code: 'WINDOW_NOT_FOUND' });
  expect(setInputValue).not.toHaveBeenCalled();
  expect(draft).toBe('original');
});

it('writes the agent draft exactly once while the original window remains open', async () => {
  const { pending } = submitDraft();
  await expect(pending).resolves.toMatchObject({ handled: true, acknowledged: true, changed: true });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('updated');
  expect(draft).toBe('updated');
});

it.each([
  ['main', 'detached'],
  ['detached', 'main'],
  ['agent', 'detached'],
  ['detached', 'agent'],
] as const)('keeps the newer draft across %s then %s while the store is cold', async (first, second) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  registerChatApp();
  const detachedTarget = { typeId: CHAT_SESSION_APP_TYPE_ID, instanceKey: sessionId };
  const main = { ...target, windowId: useWindowStore.getState().openWindow(target) };
  const detached = { ...detachedTarget, windowId: useWindowStore.getState().openWindow(detachedTarget) };
  const write = async (source: string, content: string) => {
    const payload = { sessionId, content };
    if (source === 'agent') {
      return appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!.execute!(main, { name: 'setInput', args: payload });
    }
    const ctx = source === 'main' ? main : detached;
    return appRegistry.get(ctx.typeId)!.onActivation!({ ...ctx, action: 'setInput', payload });
  };

  ready = false;
  const older = write(first, 'older');
  const newer = write(second, 'newer');
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  expect(setInputValue).not.toHaveBeenCalled();
  ready = true;
  await vi.runAllTimersAsync();
  await expect(older).resolves.toMatchObject({ handled: false, code: 'DELIVERY_FAILED' });
  await expect(newer).resolves.toMatchObject({ handled: true, acknowledged: true });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('newer');
});

it.each([
  [CHAT_APP_TYPE_ID, CHAT_SESSION_APP_TYPE_ID],
  [CHAT_SESSION_APP_TYPE_ID, CHAT_APP_TYPE_ID],
  [CHAT_APP_TYPE_ID, CHAT_APP_TYPE_ID],
] as const)('keeps only the newer bus draft across readiness changes (%s then %s)', async (first, second) => {
  registerChatApp();
  const wasEnabled = workbenchBus.isEnabled();
  const open = (typeId: string) => useWindowStore.getState().openWindow({ typeId, instanceKey: sessionId });
  const write = (typeId: string, content: string) => workbenchBus.activateDetailed({
    typeId, instanceKey: sessionId, action: 'setInput', payload: { sessionId, content },
  });
  const olderWindow = open(first);
  const newerWindow = open(second);
  workbenchBus.setEnabled(true);
  try {
    markWindowActivationPending(olderWindow);
    const older = write(first, 'older');
    markWindowActivationReady(newerWindow);
    const newer = await write(second, 'newer');
    markWindowActivationReady(olderWindow);
    await expect(older).resolves.toMatchObject({ delivered: true, result: { handled: false, code: 'DELIVERY_FAILED' } });
    expect(newer).toMatchObject({ delivered: true, result: { handled: true, acknowledged: true } });
    expect(setInputValue).toHaveBeenCalledExactlyOnceWith('newer');
  } finally {
    clearWindowActivation(olderWindow);
    clearWindowActivation(newerWindow);
    workbenchBus.setEnabled(wasEnabled);
  }
});

it.each([CHAT_APP_TYPE_ID, CHAT_SESSION_APP_TYPE_ID])('preserves manual edits during %s activation', async (typeId) => {
  registerChatApp();
  const wasEnabled = workbenchBus.isEnabled();
  const windowId = useWindowStore.getState().openWindow({ typeId, instanceKey: sessionId });
  const request = { typeId, instanceKey: sessionId, action: 'setInput', payload: { sessionId, content: 'queued' } };
  workbenchBus.setEnabled(true);
  try {
    markWindowActivationPending(windowId);
    const pending = workbenchBus.activateDetailed(request);
    recordComposerEdit(sessionId);
    draft = 'typed while waiting';
    markWindowActivationReady(windowId);
    await expect(pending).resolves.toMatchObject({ result: { handled: false, code: 'DELIVERY_FAILED' } });
    expect(setInputValue).not.toHaveBeenCalled();
    expect(draft).toBe('typed while waiting');

    const fresh = workbenchBus.activateDetailed(request);
    recordComposerEdit('other');
    await expect(fresh).resolves.toMatchObject({ result: { handled: true } });
    expect(setInputValue).toHaveBeenCalledExactlyOnceWith('queued');
  } finally {
    clearWindowActivation(windowId);
    workbenchBus.setEnabled(wasEnabled);
  }
});

it('keeps a pending draft through other sessions, focus and invalid writes', async () => {
  const { handleChatActivation, handleChatSessionActivation } = await import('../register');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const open = (typeId: string, instanceKey: string) => ({
    windowId: useWindowStore.getState().openWindow({ typeId, instanceKey }), instanceKey,
  });
  const main = open(CHAT_APP_TYPE_ID, sessionId);
  const sibling = open(CHAT_SESSION_APP_TYPE_ID, sessionId);
  const other = open(CHAT_SESSION_APP_TYPE_ID, 'other');
  ready = false;
  const sharedDraft = handleChatActivation({ ...main, action: 'setInput', payload: 'shared' });
  const separateDraft = handleChatSessionActivation({ ...other, action: 'setInput', payload: 'independent' });
  const focus = handleChatSessionActivation({ ...sibling, action: 'focusInput' });
  await expect(handleChatSessionActivation({
    ...sibling, action: 'setInput', payload: { content: 42 },
  })).resolves.toMatchObject({ handled: false, code: 'DELIVERY_FAILED' });
  await expect(handleChatSessionActivation({
    ...sibling, action: 'setInput', payload: { sessionId: 'other', content: 'invalid' },
  })).resolves.toMatchObject({ handled: false, code: 'INVALID_ARGS' });
  await vi.advanceTimersByTimeAsync(50);
  ready = true;
  await vi.runAllTimersAsync();
  await expect(sharedDraft).resolves.toMatchObject({ handled: true });
  await expect(separateDraft).resolves.toMatchObject({ handled: true });
  await expect(focus).resolves.toMatchObject({ handled: false, code: 'DELIVERY_FAILED' });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('shared');
  expect(setOtherInput).toHaveBeenCalledExactlyOnceWith('independent');
});

it.each(['replacement', ''])('restores the draft loaded before a cold agent write of "%s"', async (content) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  ready = false;
  const { windowId, pending } = submitDraft(content);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  draft = 'restored while opening';
  ready = true;
  await vi.runAllTimersAsync();

  const result = await pending;
  expect(result).toMatchObject({ handled: true, acknowledged: true, changed: true });
  expect(draft).toBe(content);
  if (!result || typeof result !== 'object' || !('undo' in result) || !result.undo) throw new Error('Expected an undo action');
  const inverse = result.undo.inverse;
  if (Array.isArray(inverse)) throw new Error('Expected one inverse draft write');
  expect(inverse.args).toEqual({ sessionId, content: 'restored while opening' });
  expect(inverse).toHaveProperty('expectedInputRevision', stableRevision(content));
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  await expect(manifest.execute!({ ...target, windowId }, inverse)).resolves.toMatchObject({ handled: true });
  expect(draft).toBe('restored while opening');
});

it('does not offer undo for unchanged or superseded content', async () => {
  await expect(submitDraft('original').pending).resolves.toMatchObject({
    handled: false, changed: false, code: 'ACTION_UNAVAILABLE',
  });
  setInputValue.mockImplementationOnce(() => { draft = 'subsequent user edit'; });
  const result = await submitDraft('superseded').pending;
  expect(result).toMatchObject({ handled: false, changed: false, code: 'ACTION_UNAVAILABLE' });
  expect(result).not.toHaveProperty('undo');
});

it('propagates a rejected store write and allows a fresh request', async () => {
  const failure = new Error('write rejected');
  setInputValue.mockImplementationOnce(() => { throw failure; });
  await expect(submitDraft().pending).rejects.toBe(failure);
  expect(draft).toBe('original');
  await expect(submitDraft().pending).resolves.toMatchObject({ handled: true, changed: true });
});

it('does not undo a later edit even when replaying the serialized inverse', async () => {
  const { windowId, pending } = submitDraft();
  const result = await pending;
  if (!result || typeof result !== 'object' || !('undo' in result) || !result.undo) throw new Error('Expected an undo action');
  const inverse = JSON.parse(JSON.stringify(result.undo.inverse));
  draft = 'later edit';
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  await expect(manifest.execute!({ ...target, windowId }, inverse)).resolves.toMatchObject({
    handled: false, code: 'STALE_OBSERVATION',
  });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('updated');
  expect(draft).toBe('later edit');
});

async function writeAndSerializeUndo(content: string) {
  const { windowId, pending } = submitDraft(content);
  const result = await pending;
  if (!result || typeof result !== 'object' || !('undo' in result) || !result.undo) throw new Error('Expected an undo action');
  const inverse = JSON.parse(JSON.stringify(result.undo.inverse));
  expect(inverse).toHaveProperty('expectedComposerChain', expect.any(String));
  return () => appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!.execute!({ ...target, windowId }, inverse);
}

it.each(['typed', 'recalled', 'same text', 'direct activation'])('rejects a stale inverse after a %s replacement', async mode => {
  const undo = await writeAndSerializeUndo('same');
  if (mode === 'direct activation') {
    const { handleChatActivation } = await import('../register');
    const windowId = useWindowStore.getState().openWindow(target);
    await expect(handleChatActivation({ ...target, windowId, action: 'setInput', payload: 'same' }))
      .resolves.toMatchObject({ acknowledged: true });
  } else {
    if (mode !== 'same text') {
      draft = mode === 'typed' ? 'different' : '';
      recordComposerEdit(sessionId);
    }
    draft = 'same';
    recordComposerEdit(sessionId);
  }
  setInputValue.mockClear();
  await expect(undo()).resolves.toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
  expect(setInputValue).not.toHaveBeenCalled();
  expect(draft).toBe('same');
});

it('keeps consecutive serialized inverses valid across edits in another session', async () => {
  const first = await writeAndSerializeUndo('one');
  const second = await writeAndSerializeUndo('two');
  recordComposerEdit('other');
  await expect(second()).resolves.toMatchObject({ handled: true });
  expect(draft).toBe('one');
  await expect(first()).resolves.toMatchObject({ handled: true });
  expect(draft).toBe('original');
});

it('does not skip a newer write of the same text, but unwinds all three writes in reverse order', async () => {
  const first = await writeAndSerializeUndo('one');
  const second = await writeAndSerializeUndo('two');
  const third = await writeAndSerializeUndo('one');
  await expect(first()).resolves.toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
  expect(draft).toBe('one');
  for (const [undo, expected] of [[third, 'two'], [second, 'one'], [first, 'original']] as const) {
    await expect(undo()).resolves.toMatchObject({ handled: true });
    expect(draft).toBe(expected);
  }
});

it('does not advance the undo identity for unchanged or rejected writes', async () => {
  const undo = await writeAndSerializeUndo('one');
  await expect(submitDraft('one').pending).resolves.toMatchObject({ changed: false });
  setInputValue.mockImplementationOnce(() => { throw new Error('rejected'); });
  await expect(submitDraft('two').pending).rejects.toThrow('rejected');
  await expect(undo()).resolves.toMatchObject({ handled: true });
  expect(draft).toBe('original');
});

it('does not issue a new inverse if a subscriber takes ownership of matching text', async () => {
  setInputValue.mockImplementationOnce(value => {
    draft = value;
    recordComposerEdit(sessionId);
  });
  const result = await submitDraft().pending;
  expect(result).toMatchObject({ handled: false, changed: false });
  expect(result).not.toHaveProperty('undo');
  expect(draft).toBe('updated');
});

it('does not replay a legacy inverse over matching manual input', async () => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  recordComposerEdit(sessionId);
  const ctx = { ...target, windowId, reverting: true, observation: draftObservation(windowId) };
  await expect(manifest.execute!(ctx, {
    name: 'setInput', args: { sessionId, content: 'old' },
  })).resolves.toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
  expect(setInputValue).not.toHaveBeenCalled();
});

it.each(['same text', 'different text', 'switch', 'unobserved target'])(
  'reserves the draft before the runtime awaits observation (%s)', async mode => {
    registerChatApp();
    const windowId = useWindowStore.getState().openWindow({ typeId: CHAT_APP_TYPE_ID });
    const before = await observeAgentWindow({ windowId });
    const args = mode === 'unobserved target' ? { sessionId: 'other', content: 'late' } : { content: 'late' };
    const receipt = actOnAgentWindow({
      windowId, observationRevision: before.revision, actions: [{ name: 'setInput', args }],
    });
    if (mode === 'switch') {
      vi.mocked(sessionManager.getCurrentSessionId).mockReturnValue('other');
    } else if (mode !== 'unobserved target') {
      recordComposerEdit(sessionId);
      draft = mode === 'same text' ? 'original' : 'user edit';
    }
    const result = await receipt;
    expect(result.verified).toBe(false);
    expect(result.undoToken).toBeUndefined();
    expect(setInputValue).not.toHaveBeenCalled();
    expect(setOtherInput).not.toHaveBeenCalled();
  },
);

it.each([true, false])('keeps an undo on the written session if a subscriber switches windows (continue: %s)', async keepGoing => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow({ typeId: CHAT_APP_TYPE_ID });
  const before = await observeAgentWindow({ windowId });
  setInputValue.mockImplementationOnce(value => {
    draft = value;
    vi.mocked(sessionManager.getCurrentSessionId).mockReturnValue('other');
  });
  try {
    const receipt = await actOnAgentWindow({
      windowId, observationRevision: before.revision, stopOnFailure: !keepGoing,
      actions: [{ name: 'setInput', args: { content: '' } }, { name: 'setInput', args: { content: 'second' } }],
    });
    expect(receipt.verified).toBe(false);
    expect(receipt.observation.state.sessionId).toBe(sessionId);
    expect(receipt.undoToken).toBeTruthy();
    expect(setOtherInput).not.toHaveBeenCalled();
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: false });
    vi.mocked(sessionManager.getCurrentSessionId).mockReturnValue(sessionId);
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(draft).toBe('original');
  } finally {
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it('runs and unwinds a batch even when the same action object is submitted twice', async () => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  const first = { name: 'setInput', args: { sessionId, content: 'one' } };
  try {
    const result = await actOnAgentWindow({
      windowId, observationRevision: before.revision,
      actions: [first, { name: 'setInput', args: { sessionId, content: 'two' } }, first],
    });
    expect(result.verified).toBe(true);
    expect(result.undoToken).toBeTruthy();
    await expect(revertAgentUndo(result.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(setInputValue.mock.calls.flat()).toEqual(['one', 'two', 'one', 'two', 'one', 'original']);
  } finally {
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it('rechecks a restored inverse after waiting for the session to load', async () => {
  const undo = await writeAndSerializeUndo('same');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  ready = false;
  const replay = undo();
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  recordComposerEdit(sessionId);
  ready = true;
  await vi.runAllTimersAsync();
  await expect(replay).resolves.toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('same');
  expect(draft).toBe('same');
});

function draftObservation(windowId: string, observedSession = sessionId) {
  return {
    ...target, windowId, version: 1 as const, revision: 'before', observedAt: Date.now(), title: 'Chat',
    focused: true, dirty: false, busy: false, selection: [], availableActions: ['setInput'], entities: [],
    affordances: { roots: [], nodeCount: 0, maxDepth: 0, truncated: false },
    state: { sessionId: observedSession, inputValueRevision: stableRevision(draft) },
  };
}

it('rejects an implicit target that drifted from the observed session but honors an explicit one', async () => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow({ typeId: CHAT_APP_TYPE_ID });
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  const ctx = { ...target, windowId, instanceKey: null, observation: draftObservation(windowId, 'other') };
  await expect(manifest.execute!(ctx, { name: 'setInput', args: { content: 'implicit' } })).resolves.toMatchObject({
    handled: false, code: 'STALE_OBSERVATION',
  });
  expect(setInputValue).not.toHaveBeenCalled();
  await expect(manifest.execute!(ctx, { name: 'setInput', args: { sessionId, content: 'explicit' } })).resolves.toMatchObject({
    handled: true, changed: true,
  });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('explicit');
});

it.each([true, false])('rechecks the draft before legacy undo (edited during retry: %s)', async (edited) => {
  const { windowId, pending } = submitDraft();
  await pending;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  const ctx = { ...target, windowId };
  const observation = draftObservation(windowId);
  ready = false;
  const replay = manifest.execute!({ ...ctx, observation }, {
    name: 'setInput', args: { sessionId, content: 'original' },
    expect: [{ kind: 'state_equals', path: 'inputValueRevision', value: stableRevision('original') }],
  });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  if (edited) draft = 'typed while waiting';
  ready = true;
  await vi.runAllTimersAsync();
  await expect(replay).resolves.toMatchObject(edited
    ? { handled: false, code: 'STALE_OBSERVATION' }
    : { handled: true, changed: true });
  expect(draft).toBe(edited ? 'typed while waiting' : 'original');
});

it('drops an in-flight write even when the same definition is registered again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  ready = false;
  const { pending } = submitDraft();
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  const owner = appRegistry.get(CHAT_APP_TYPE_ID)!;
  appRegistry.unregister(CHAT_APP_TYPE_ID, owner);
  appRegistry.register(owner);
  ready = true;
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ handled: false, code: 'DELIVERY_FAILED' });
  expect(setInputValue).not.toHaveBeenCalled();
  await expect(submitDraft().pending).resolves.toMatchObject({ handled: true, changed: true });
});

it('does not deliver a cancelled agent request when the store becomes available', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  const controller = new AbortController();
  ready = false;
  const pending = manifest.execute!({ ...target, windowId, signal: controller.signal }, {
    name: 'setInput', args: { sessionId, content: 'cancelled' },
  });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  controller.abort();
  ready = true;
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ handled: false, code: 'CANCELLED' });
  expect(setInputValue).not.toHaveBeenCalled();
});

it('rejects an action that lost registration during preflight even if the same definition returns', async () => {
  registerChatApp();
  const owner = appRegistry.get(CHAT_APP_TYPE_ID)!;
  const windowId = useWindowStore.getState().openWindow(target);
  const ctx = { ...target, windowId };
  const action = { name: 'setInput', args: { sessionId, content: 'updated' } };
  appRegistry.unregister(CHAT_APP_TYPE_ID, owner);
  const stale = owner.agentManifest!.execute!(ctx, action);
  appRegistry.register(owner);

  await expect(stale).resolves.toMatchObject({ handled: false, code: 'ACTION_UNAVAILABLE' });
  expect(setInputValue).not.toHaveBeenCalled();
  await expect(owner.agentManifest!.execute!(ctx, action)).resolves.toMatchObject({ handled: true });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('updated');
});

it.each([CHAT_APP_TYPE_ID, CHAT_SESSION_APP_TYPE_ID])('rejects a queued %s write after removal or replacement', async (typeId) => {
  registerChatApp();
  const owner = appRegistry.get(typeId)!;
  const windowId = useWindowStore.getState().openWindow({ typeId, instanceKey: sessionId });
  const request = { windowId, instanceKey: sessionId, action: 'setInput', payload: 'queued' };
  appRegistry.unregister(typeId, owner);
  const removed = owner.onActivation!(request);
  appRegistry.register({ ...owner });
  const replaced = owner.onActivation!(request);
  appRegistry.unregister(typeId);
  appRegistry.register(owner);

  await expect(removed).resolves.toMatchObject({ handled: false, code: 'ACTION_UNAVAILABLE' });
  await expect(replaced).resolves.toMatchObject({ handled: false, code: 'ACTION_UNAVAILABLE' });
  expect(setInputValue).not.toHaveBeenCalled();
  await expect(owner.onActivation!(request)).resolves.toMatchObject({ handled: true });
  expect(setInputValue).toHaveBeenCalledExactlyOnceWith('queued');
});

it.each(['stale undo', 'edited undo', 'setter error', 'same activation', 'manual edit'])(
  'keeps a reserved draft unless a newer input takes ownership (%s)', async mode => {
    const { reserveDraft } = await import('../agentManifest');
    const { activateChatWindow } = await import('../register');
    const undo = await writeAndSerializeUndo('same');
    if (mode === 'stale undo') {
      await writeAndSerializeUndo('other');
      await writeAndSerializeUndo('same');
    }
    if (mode === 'edited undo') recordComposerEdit(sessionId);
    const windowId = useWindowStore.getState().openWindow(target);
    const request = { ...target, windowId, action: 'setInput', payload: 'queued' };
    const release = reserveDraft(CHAT_APP_TYPE_ID, request);
    try {
      if (mode === 'manual edit') recordComposerEdit(sessionId);
      else if (mode === 'same activation') {
        await expect(activateChatWindow({ ...request, payload: 'same' })).resolves.toMatchObject({ acknowledged: true });
      } else if (mode === 'setter error') {
        setInputValue.mockImplementationOnce(() => { throw new Error('write refused'); });
        await expect(activateChatWindow({ ...request, payload: 'later' })).rejects.toThrow('write refused');
      } else {
        await expect(undo()).resolves.toMatchObject({ handled: false, code: 'STALE_OBSERVATION' });
      }
      setInputValue.mockClear();
      const result = await activateChatWindow(request);
      if (mode === 'manual edit' || mode === 'same activation') {
        expect(result).toMatchObject({ handled: false });
        expect(setInputValue).not.toHaveBeenCalled();
        expect(draft).toBe('same');
      } else {
        expect(result).toMatchObject({ acknowledged: true });
        expect(setInputValue).toHaveBeenCalledExactlyOnceWith('queued');
      }
    } finally {
      release?.();
    }
  }
);

it.each(['stale undo', 'setter error'])('resumes a cold draft after a newer %s', async mode => {
  const { activateChatWindow } = await import('../register');
  const undo = await writeAndSerializeUndo('same');
  recordComposerEdit(sessionId);
  setInputValue.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const windowId = useWindowStore.getState().openWindow(target);
  const write = (payload: string) => activateChatWindow({ ...target, windowId, action: 'setInput', payload });
  ready = false;
  const older = write('queued');
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(50);
  if (mode === 'setter error') setInputValue.mockImplementationOnce(() => { throw new Error('write refused'); });
  const rejected = mode === 'stale undo'
    ? expect(undo()).resolves.toMatchObject({ handled: false, code: 'STALE_OBSERVATION' })
    : expect(write('later')).rejects.toThrow('write refused');
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(25);
  ready = true;
  await vi.runAllTimersAsync();
  await rejected;
  await expect(older).resolves.toMatchObject({ acknowledged: true });
  expect(setInputValue.mock.calls.map(([value]) => value)).toEqual(mode === 'stale undo' ? ['queued'] : ['later', 'queued']);
  expect(draft).toBe('queued');
});

it.each([true, false])('preserves undo when a committed draft cannot take focus (continue: %s)', async keepGoing => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  try {
    const pending = actOnAgentWindow({
      windowId, observationRevision: before.revision, stopOnFailure: !keepGoing,
      actions: [
        { name: 'setInput', args: { content: 'first' } },
        { name: 'setInput', args: { content: '', focus: true } },
        { name: 'setInput', args: { content: 'last' } },
      ],
    });
    await vi.dynamicImportSettled();
    await vi.runAllTimersAsync();
    const receipt = await pending;
    expect(receipt).toMatchObject({ status: 'partial', verified: false });
    expect(receipt.results[1]).toMatchObject({ handled: true, changed: true, verified: false, code: 'DELIVERY_FAILED' });
    expect(receipt.results).toHaveLength(keepGoing ? 3 : 2);
    expect(draft).toBe(keepGoing ? 'last' : '');
    expect(receipt.undoToken).toBeTruthy();
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(draft).toBe('original');
  } finally {
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it('rejects an explicit focus target outside the observed session before dispatch', async () => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow({ typeId: CHAT_APP_TYPE_ID });
  const before = await observeAgentWindow({ windowId });
  const receipt = await actOnAgentWindow({
    windowId, observationRevision: before.revision,
    actions: [{ name: 'focusInput', args: { sessionId: 'other' } }],
  });
  expect(receipt.results[0]).toMatchObject({ handled: false, changed: false, code: 'STALE_OBSERVATION' });
});

it.each(['write', 'clear', 'edit', 'observe'])('retains only the committed draft inverse when the surface disappears (%s)', async mode => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  const manifest = appRegistry.getAgentManifest(CHAT_APP_TYPE_ID)!;
  const observe = vi.spyOn(manifest, 'observe');
  const content = mode === 'clear' ? '' : 'changed';
  setInputValue.mockImplementationOnce(value => {
    draft = value;
    if (mode === 'observe') observe.mockImplementation(() => { throw new Error('unavailable'); });
    else useWindowStore.getState().closeWindow(windowId);
  });
  try {
    const receipt = await actOnAgentWindow({
      windowId, observationRevision: before.revision, stopOnFailure: false,
      actions: [{ name: 'setInput', args: { content } }, { name: 'setInput', args: { content: 'later' } }],
    });
    expect(receipt).toMatchObject({ status: 'partial', verified: false });
    expect(receipt.results).toHaveLength(1);
    expect(receipt.results[0]).toMatchObject({
      handled: true, changed: true, verified: false, code: mode === 'observe' ? 'OBSERVE_FAILED' : 'WINDOW_NOT_FOUND',
    });
    expect(draft).toBe(content);
    expect(receipt.undoToken).toBeTruthy();
    if (mode !== 'observe') expect(useWindowStore.getState().openWindow(target)).not.toBe(windowId);
    else observe.mockRestore();
    if (mode === 'edit') recordComposerEdit(sessionId);
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: mode !== 'edit' });
    expect(draft).toBe(mode === 'edit' ? content : 'original');
  } finally {
    observe.mockRestore();
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it('keeps an undoable write when its pending focus is cancelled', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  const abort = new AbortController();
  try {
    const pending = actOnAgentWindow({
      windowId, observationRevision: before.revision,
      actions: [{ name: 'setInput', args: { content: '', focus: true } }],
    }, { signal: abort.signal });
    await vi.dynamicImportSettled();
    expect(draft).toBe('');
    abort.abort();
    await vi.runAllTimersAsync();
    const receipt = await pending;
    expect(receipt.results[0]).toMatchObject({ handled: true, changed: true, verified: false, code: 'CANCELLED' });
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(draft).toBe('original');
  } finally {
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it.each(['focus', 'type'])('keeps a draft bound to its original window when a popup changes %s targeting', async by => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  setInputValue.mockImplementationOnce(value => {
    draft = value;
    useWindowStore.getState().openWindow({ typeId: CHAT_SESSION_APP_TYPE_ID, instanceKey: 'other' });
  });
  try {
    const receipt = await actOnAgentWindow({
      ...(by === 'type' ? { typeId: CHAT_APP_TYPE_ID } : {}),
      observationRevision: before.revision, actions: [{ name: 'setInput', args: { content: 'changed' } }],
    });
    expect(receipt.observation.windowId).toBe(windowId);
    expect(receipt.observation.state.sessionId).toBe(sessionId);
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(draft).toBe('original');
    expect(setOtherInput).not.toHaveBeenCalled();
  } finally {
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it('keeps the undo token while the old store is closing, then consumes it after a committed inverse', async () => {
  registerChatApp();
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  const controller = new AbortController();
  controller.abort();
  const live = store.getState;
  try {
    const receipt = await actOnAgentWindow({
      windowId, observationRevision: before.revision, actions: [{ name: 'setInput', args: { content: 'changed' } }],
    });
    store.getState = () => ({ ...live(), getSendSignal: () => controller.signal });
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: false });
    expect(draft).toBe('changed');
    store.getState = live;
    setInputValue.mockImplementationOnce(value => {
      draft = value;
      useWindowStore.getState().closeWindow(windowId);
    });
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(draft).toBe('original');
    await expect(revertAgentUndo(receipt.undoToken!)).rejects.toMatchObject({ code: 'UNDO_NOT_FOUND' });
  } finally {
    store.getState = live;
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});

it.each(['write', 'inverse', 'replacement'])('journals a committed step when the handler retires during %s', async mode => {
  registerChatApp();
  const owner = appRegistry.get(CHAT_APP_TYPE_ID)!;
  const windowId = useWindowStore.getState().openWindow(target);
  const before = await observeAgentWindow({ windowId });
  const retire = (value: string) => {
    draft = value;
    appRegistry.unregister(CHAT_APP_TYPE_ID, owner);
    if (mode === 'replacement') appRegistry.register({ ...owner, agentManifest: undefined });
  };
  const restore = () => {
    if (appRegistry.get(CHAT_APP_TYPE_ID) === owner) return;
    appRegistry.unregister(CHAT_APP_TYPE_ID);
    appRegistry.register(owner);
  };
  try {
    if (mode === 'write') setInputValue.mockImplementationOnce(retire);
    const receipt = await actOnAgentWindow({
      windowId, observationRevision: before.revision, stopOnFailure: false,
      actions: ['first', '', 'last'].map(content => ({ name: 'setInput', args: { content } })),
    });
    expect(receipt.undoToken).toBeTruthy();
    if (mode === 'write') {
      expect(receipt).toMatchObject({ status: 'partial', verified: false });
      expect(receipt.results).toHaveLength(1);
      expect(draft).toBe('first');
    } else {
      expect(draft).toBe('last');
      setInputValue.mockImplementationOnce(retire);
      await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: false });
      expect(draft).toBe('');
    }
    restore();
    await expect(revertAgentUndo(receipt.undoToken!)).resolves.toMatchObject({ reverted: true });
    expect(draft).toBe('original');
    expect(setInputValue.mock.calls.map(([value]) => value)).toEqual(
      mode === 'write' ? ['first', 'original'] : ['first', '', 'last', '', 'first', 'original'],
    );
  } finally {
    restore();
    resetAgentUndoJournalForTests({ clearStorage: true });
  }
});
