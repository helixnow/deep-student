import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { deleteNoteDraft, loadNoteDrafts, newDurableDraft, persistNoteDraft } from './noteDraftPersistence';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
describe('durable failed drafts', () => {
  it('does not use a newer draft revision to delete the version selected in another pane', async () => {
    let revision = 0;
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (args.request.expected_revision !== (revision || null)) throw new Error('notes.state_conflict');
      return { ...args.request, revision: ++revision, deleted: command === 'notes_state_delete' };
    });
    const first = newDurableDraft('first', 'offline', undefined, 'window');
    await persistNoteDraft('same-note', first);
    const selected = { ...first };
    const newer = newDurableDraft('newer', 'offline', undefined, 'window', first);
    await persistNoteDraft('same-note', newer);
    await expect(deleteNoteDraft('same-note', selected)).rejects.toThrow('notes.state_conflict');
    expect(revision).toBe(2);
    await deleteNoteDraft('same-note', newer);
    expect(revision).toBe(3);
  });

  it('serializes updates and deletes using backend-confirmed CAS revisions', async () => {
    const requests: any[] = [];
    vi.mocked(invoke).mockImplementation(async (_command, args: any) => {
      requests.push(args.request);
      return { ...args.request, revision: requests.length, deleted: _command === 'notes_state_delete' };
    });
    const first = newDurableDraft('first', 'offline', 'before', 'window');
    const second = newDurableDraft('second', 'offline', 'before', 'window', first);
    await Promise.all([persistNoteDraft('draft-note', first), persistNoteDraft('draft-note', second)]);
    await deleteNoteDraft('draft-note', second);
    expect(requests.map(request => request.expected_revision)).toEqual([null, 1, 2]);
    expect(requests[1].value.markdown).toBe('second');
  });
  it('does not overwrite a newer revision when a slow hydration returns old rows', async () => {
    let resolveLoad!: (rows: unknown) => void;
    const draft = newDurableDraft('new', 'offline', undefined, 'window');
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === 'notes_state_list') return new Promise(resolve => { resolveLoad = resolve; });
      return { ...args.request, revision: 5, deleted: false };
    });
    const loading = loadNoteDrafts('slow-note');
    await persistNoteDraft('slow-note', draft);
    resolveLoad([{ note_id: 'slow-note', type: 'draft', key: draft.persistenceId, revision: 1, deleted: false, value: { markdown: 'old' } }]);
    await loading;
    await persistNoteDraft('slow-note', newDurableDraft('newer', 'offline', undefined, 'window', draft));
    expect(invoke).toHaveBeenLastCalledWith('notes_state_put', expect.objectContaining({ request: expect.objectContaining({ expected_revision: 5 }) }));
  });
  it('preserves the draft and surfaces a CAS conflict instead of retrying with a fresh token', async () => {
    const draft = newDurableDraft('mine', 'offline', undefined, 'window');
    vi.mocked(invoke).mockRejectedValue(new Error('notes.state_conflict'));
    const calls = vi.mocked(invoke).mock.calls.length;
    await expect(persistNoteDraft('conflict-note', draft)).rejects.toThrow('notes.state_conflict');
    expect(vi.mocked(invoke).mock.calls).toHaveLength(calls + 1);
    expect(draft.markdown).toBe('mine');
    expect(draft.persistenceRevision).toBeUndefined();
  });
});

describe('P0-3 save engine debounce crash protection, zombie draft cleanup, and 5 MiB cap', () => {
  it('aligns MAX_NOTE_CONTENT_BYTES to 5 MiB while rejecting > 5 MiB payloads', async () => {
    const { assertNoteContentSize, MAX_NOTE_CONTENT_BYTES } = await import('./fullDocument');
    expect(MAX_NOTE_CONTENT_BYTES).toBe(5 * 1024 * 1024);
    expect(() => assertNoteContentSize('a'.repeat(2 * 1024 * 1024))).not.toThrow();
    expect(() => assertNoteContentSize('a'.repeat(MAX_NOTE_CONTENT_BYTES + 1))).toThrow();
  });

  it('persists unsaved draft during the 1500ms debounce window and deletes it once save succeeds', async () => {
    const { act, renderHook } = await import('@testing-library/react');
    const {
      AUTO_SAVE_DEBOUNCE_MS,
      DRAFT_PERSIST_DEBOUNCE_MS,
      useNoteSaveEngine,
    } = await import('./hooks/useNoteSaveEngine');

    vi.useFakeTimers();
    try {
      const stateOps: Array<{ cmd: string; req: any }> = [];
      vi.mocked(invoke).mockImplementation(async (command, args: any) => {
        if (command === 'notes_state_list') return [];
        if (command === 'notes_state_put' || command === 'notes_state_delete') {
          stateOps.push({ cmd: command, req: args.request });
          return {
            ...args.request,
            revision: stateOps.length,
            deleted: command === 'notes_state_delete',
          };
        }
        return null;
      });

      const onSave = vi.fn(async () => {});
      const lifecycleApiRef = { current: null };
      const editorNoteIdRef = { current: 'note-crash-guard' };
      const currentRenderedNoteRef = { current: 'note-crash-guard' };
      const programmaticUpdateRef = { current: false };
      const dropZoneRef = { current: null };

      const { result, unmount } = renderHook(() =>
        useNoteSaveEngine({
          noteId: 'note-crash-guard',
          initialContent: 'initial',
          initialTitle: 'Crash Guard',
          onSave,
          readOnly: false,
          effectiveReadOnly: false,
          hostInstanceId: 'win-1',
          editorApi: null,
          lifecycleApiRef,
          editorNoteIdRef,
          currentRenderedNoteRef,
          programmaticUpdateRef,
          dropZoneRef,
          onCharCountChange: vi.fn(),
        }),
      );

      await act(async () => {
        await Promise.resolve();
      });

      act(() => {
        result.current.handleChange('initial + unsaved typing');
      });

      // Advance past 400ms draft checkpoint, still well before 1500ms auto-save
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DRAFT_PERSIST_DEBOUNCE_MS + 20);
      });

      expect(onSave).not.toHaveBeenCalled();
      expect(stateOps.filter((op) => op.cmd === 'notes_state_put')).toHaveLength(1);
      expect(stateOps[0]!.req.value.markdown).toBe('initial + unsaved typing');

      // Advance past 1500ms auto-save -> real save succeeds and cleans up the durable draft
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_SAVE_DEBOUNCE_MS);
      });

      expect(onSave).toHaveBeenCalledWith('initial + unsaved typing');
      expect(stateOps.filter((op) => op.cmd === 'notes_state_delete')).toHaveLength(1);
      expect(stateOps[1]!.req.key).toBe(stateOps[0]!.req.key);

      unmount();
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('deletes SQLite durable draft and clears recoveredDrafts on restoreRecoveryDraft and saveRecoveryAs', async () => {
    const { act, renderHook, waitFor } = await import('@testing-library/react');
    const { useNoteSaveEngine } = await import('./hooks/useNoteSaveEngine');
    const deletedKeys: string[] = [];

    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === 'notes_state_list') {
        return [
          {
            note_id: 'note-zombie',
            type: 'draft',
            key: 'draft_zombie_1',
            revision: 3,
            deleted: false,
            value: { markdown: 'recovered body 1', error: 'crash', window_id: 'win-1' },
          },
          {
            note_id: 'note-zombie',
            type: 'draft',
            key: 'draft_zombie_2',
            revision: 4,
            deleted: false,
            value: { markdown: 'recovered body 2', error: 'crash', window_id: 'win-1' },
          },
        ];
      }
      if (command === 'notes_state_delete') {
        deletedKeys.push(args.request.key);
        return { ...args.request, revision: (args.request.expected_revision ?? 0) + 1, deleted: true };
      }
      if (command === 'notes_review_save_as') {
        return {
          noteId: 'note-copy-1',
          revision: 1,
          markdown: args.markdown,
          updatedAt: '2026-12-06T00:00:00.000Z',
        };
      }
      return null;
    });

    let docMarkdown = 'disk baseline';
    const editorApi = {
      getCrepe: () => null,
      getFullDocument: () => ({ noteId: 'note-zombie', revision: 1, markdown: docMarkdown }),
      replaceFullDocument: vi.fn(async (next: string) => {
        docMarkdown = next;
        return { noteId: 'note-zombie', revision: 2, markdown: next };
      }),
    } as any;

    const lifecycleApiRef = { current: editorApi };
    const editorNoteIdRef = { current: 'note-zombie' };
    const currentRenderedNoteRef = { current: 'note-zombie' };
    const programmaticUpdateRef = { current: false };
    const dropZoneRef = { current: null };

    const { result, unmount } = renderHook(() =>
      useNoteSaveEngine({
        noteId: 'note-zombie',
        initialContent: 'disk baseline',
        initialTitle: 'Zombie Note',
        onSave: vi.fn(async () => {}),
        readOnly: false,
        effectiveReadOnly: false,
        hostInstanceId: 'win-1',
        editorApi,
        lifecycleApiRef,
        editorNoteIdRef,
        currentRenderedNoteRef,
        programmaticUpdateRef,
        dropZoneRef,
        onCharCountChange: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.recoveredDrafts).toHaveLength(2));

    // 1. Select first recovered draft and restore it -> must delete from SQLite and remove from recoveredDrafts
    act(() => {
      result.current.setRecoveryDraft({ ...result.current.recoveredDrafts[0]!, noteId: 'note-zombie' });
    });
    await act(async () => {
      await result.current.restoreRecoveryDraft();
    });
    expect(deletedKeys).toEqual(['draft_zombie_1']);
    expect(result.current.recoveryDraft).toBeNull();
    expect(result.current.recoveredDrafts.map((d) => d.persistenceId)).toEqual(['draft_zombie_2']);

    // 2. Select second recovered draft and saveRecoveryAs -> must also delete from SQLite and clear recoveredDrafts
    act(() => {
      result.current.setRecoveryDraft({ ...result.current.recoveredDrafts[0]!, noteId: 'note-zombie' });
    });
    await act(async () => {
      await result.current.saveRecoveryAs();
    });
    expect(deletedKeys).toEqual(['draft_zombie_1', 'draft_zombie_2']);
    expect(result.current.recoveryDraft).toBeNull();
    expect(result.current.recoveredDrafts).toEqual([]);

    unmount();
  });
});
