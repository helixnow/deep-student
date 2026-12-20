import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { CrepeEditorApi } from '@/components/crepe';
import { fullDocumentRecoveryStore } from '../fullDocument';
import { useNoteSaveEngine } from './useNoteSaveEngine';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const noteId = 'note_undo';
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function mount(onSave = vi.fn(async (_text: string) => {}), tabKey?: string, normalize = false) {
  const windowId = tabKey ? 'window' : undefined;
  const editorNoteIdRef = { current: noteId };
  const currentRenderedNoteRef = { current: noteId };
  const lifecycleApiRef = { current: normalize
    ? { normalizeMarkdown: (raw: string) => raw, getCrepe: () => null } as unknown as CrepeEditorApi : null };
  const programmaticUpdateRef = { current: false };
  const sourceModeRef = { current: false };
  const dropZoneRef = { current: null };
  const params = { noteId, onSave, initialContent: normalize ? 'A\n' : 'A' };
  const hook = renderHook((props: typeof params) => useNoteSaveEngine({
    ...props, editorApi: null, readOnly: false, effectiveReadOnly: false,
    dirtyRegistryKey: { typeId: 'note', instanceKey: props.noteId },
    hostInstanceId: tabKey ?? 'hub', acrWindowId: windowId, lifecycleApiRef, editorNoteIdRef,
    currentRenderedNoteRef, programmaticUpdateRef, sourceModeRef, dropZoneRef, onCharCountChange: vi.fn(),
  }), {
    initialProps: params,
  });
  return {
    ...hook, onSave, lifecycleApiRef, sourceModeRef,
    edit: (text: string) => act(() => {
      hook.result.current.handleDocumentChange();
      hook.result.current.handleChange(text);
    }),
    switchTo: (id: string, save: typeof onSave) => {
      editorNoteIdRef.current = id;
      currentRenderedNoteRef.current = id;
      hook.rerender({ noteId: id, initialContent: 'second', onSave: save });
    },
  };
}

beforeEach(() => {
  fullDocumentRecoveryStore().clear();
  fullDocumentRecoveryStore('window').clear();
  vi.useFakeTimers();
  vi.mocked(invoke).mockImplementation(async (command, args: any) =>
    command === 'notes_state_list' ? [] : { ...args?.request, revision: 1, deleted: command === 'notes_state_delete' });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('note save ownership', () => {
  it('protects a literal source-mode newline on window close until it has been saved', async () => {
    const hook = mount();
    hook.sourceModeRef.current = true;
    hook.edit('A\n');
    const closing = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(hook.result.current.isCurrentNoteDirty()).toBe(true);
    expect(closing()).toBe(false);
    await act(async () => { await hook.result.current.flushNoteDraft(); });
    expect(hook.onSave.mock.calls).toEqual([['A\n']]);
    expect(closing()).toBe(true);
  });

  it.each([false, true])('isolates a manual save failure after switching notes (second save: %s)', async saveNext => {
    let reject!: (reason: Error) => void;
    const save = vi.fn((_text: string) => new Promise<void>((_, fail) => { reject = fail; }));
    const hook = mount(save);
    hook.edit('last change to the first note');
    let saving!: Promise<void>;
    act(() => { saving = hook.result.current.handleManualSave(); });
    const second = vi.fn(async (_text: string) => {});
    hook.switchTo('note_2', second);
    let nextSaving: Promise<void> | undefined;
    if (saveNext) {
      hook.edit('second edit');
      act(() => { nextSaving = hook.result.current.handleManualSave(); });
    }
    await act(async () => {
      reject(Object.assign(new Error('offline'), { isNonRetryable: true }));
      await expect(saving).rejects.toThrow('offline');
      if (nextSaving) await expect(nextSaving).resolves.toBeUndefined();
    });
    expect(hook.result.current.saveStatus).toBe('saved');
    expect(hook.result.current.contentRef.current).toBe(saveNext ? 'second edit' : 'second');
    expect(second.mock.calls).toEqual(saveNext ? [['second edit']] : []);
    expect(fullDocumentRecoveryStore().get(noteId)?.markdown).toBe('last change to the first note');
  });

  it('does not overwrite a failed draft from another pane of the same window', async () => {
    const fail = vi.fn(async (_text: string): Promise<void> => {
      throw Object.assign(new Error('offline'), { isNonRetryable: true });
    });
    const left = mount(fail, 'main');
    const right = mount(fail, 'mirror');
    left.edit('left version');
    right.edit('right version');
    await act(async () => {
      await expect(left.result.current.flushNoteDraft()).rejects.toThrow('offline');
      await expect(right.result.current.flushNoteDraft()).rejects.toThrow('offline');
    });
    const keys = vi.mocked(invoke).mock.calls.flatMap(([command, args]) =>
      command === 'notes_state_put' ? [(args as { request: { key: string } }).request.key] : []);
    expect(new Set(keys).size).toBe(2);
    fail.mockResolvedValue(undefined);
    await act(async () => { await left.result.current.flushNoteDraft(); });
    expect(left.result.current.recoveryDraft).toBeNull();
    expect(right.result.current.recoveryDraft?.markdown).toBe('right version');
  });

  it('keeps the untouched suffix in both recoverable versions of a windowed note', async () => {
    const hook = mount();
    const tail = '\n\n## Remaining section\nDo not truncate this text.\n';
    hook.lifecycleApiRef.current = {
      getCrepe: () => null, isDocumentWindowed: () => true,
      getMarkdown: () => 'changed', getFullMarkdown: () => 'changed' + tail,
    } as unknown as CrepeEditorApi;
    hook.edit('changed');
    await tick(450);
    expect(hook.onSave).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('notes_state_put', {
      request: expect.objectContaining({
        note_id: noteId,
        value: expect.objectContaining({ markdown: 'changed' + tail, previous_markdown: 'A' + tail }),
      }),
    });
    await tick(1200);
    // The parent still expects a prefix and composes the storage write itself.
    expect(hook.onSave.mock.calls).toEqual([['changed']]);
    expect(invoke).toHaveBeenCalledWith('notes_state_delete', expect.anything());
  });

  it('checkpoints new edits during a slow write and retains them when that write succeeds', async () => {
    let finish!: () => void;
    const save = vi.fn(async (_text: string) => {}).mockImplementationOnce(() =>
      new Promise<void>(resolve => { finish = resolve; }));
    const hook = mount(save);
    hook.edit('first');
    await tick(1500);
    hook.edit('second');
    await tick(450);
    expect(invoke).toHaveBeenCalledWith('notes_state_put', {
      request: expect.objectContaining({ value: expect.objectContaining({ markdown: 'second' }) }),
    });
    await act(async () => { finish(); await hook.result.current.inFlightSaveRef.current; });
    expect(invoke).not.toHaveBeenCalledWith('notes_state_delete', expect.anything());
    await tick(1100);
    expect(save.mock.calls).toEqual([['first'], ['second']]);
    expect(invoke).toHaveBeenCalledWith('notes_state_delete', expect.anything());
  });

  it('never offers a window prefix as a complete recovery draft when the suffix is unavailable', async () => {
    const hook = mount();
    hook.lifecycleApiRef.current = {
      getCrepe: () => null, isDocumentWindowed: () => true,
      getMarkdown: () => 'prefix', getFullMarkdown: () => { throw new Error('tail unavailable'); },
    } as unknown as CrepeEditorApi;
    hook.edit('prefix');
    await tick(1700);
    expect(hook.result.current.saveStatus).toBe('failed');
    expect(hook.result.current.isCurrentNoteDirty()).toBe(true);
    expect(hook.onSave).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('notes_state_put', expect.anything());
    expect(hook.result.current.recoveryDraft).toBeNull();
    hook.lifecycleApiRef.current = null;
  });

  it('ignores a late draft storage retry after switching to another note', async () => {
    const hook = mount();
    await tick(0);
    let resolveRetry!: (rows: unknown[]) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }));
    act(() => hook.result.current.retryDraftPersistence());
    hook.switchTo('note_2', vi.fn(async (_text: string) => {}));
    await tick(0);
    await act(async () => {
      resolveRetry([{ note_id: noteId, type: 'draft', key: 'first-note-draft', revision: 1,
        deleted: false, value: { markdown: 'original note only' } }]);
    });
    expect(hook.result.current.recoveredDrafts).toEqual([]);
  });

  it('keeps the new selection when a previous draft discard finishes late', async () => {
    const hook = mount();
    await tick(0);
    const first = { noteId, markdown: 'first draft', error: 'offline', persistenceId: 'first', persistenceRevision: 1 };
    const second = { ...first, markdown: 'second draft', persistenceId: 'second' };
    act(() => hook.result.current.setRecoveryDraft(first));
    let finish!: () => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ deleted: true, revision: 2 });
    }));
    let pending!: Promise<void>;
    await act(async () => { pending = hook.result.current.discardRecoveryDraft(); });
    act(() => hook.result.current.setRecoveryDraft(second));
    await act(async () => { finish(); await pending; });
    expect(hook.result.current.recoveryDraft).toEqual(second);
  });
});
