import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrepeEditorApi } from '@/components/crepe/types';
import { getNoteEditorsInWindow, type NotePaneAccess } from '../noteEditorRegistry';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import {
  __resetContentDirtyRegistry,
  flushAllDirtyContent,
  isContentDirty,
  normalizeResourceInstanceKey,
  registerContentDirtyChecker,
  registerContentSaveHandler,
  sameResourceInstance,
  saveContentNow,
} from '@/shared/content';
import {
  POST_COMPOSITION_GUARD_MS,
  getNoteEditor,
  isWithinPostCompositionWindow,
  openAndNavigateDailyNote,
  registerNoteEditor,
  subscribeNoteEditorReady,
  unregisterNoteEditor,
} from '@/shared/notes';

const { dstuCreate, dstuList, isHostEnabledMock, launchWorkbenchMock } = vi.hoisted(() => ({
  dstuCreate: vi.fn(),
  dstuList: vi.fn(),
  isHostEnabledMock: vi.fn(() => false),
  launchWorkbenchMock: vi.fn(() => false),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    list: dstuList,
    create: dstuCreate,
  },
}));

vi.mock('@/shared/workbenchHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/workbenchHost')>();
  return {
    ...actual,
    isWorkbenchHostEnabled: isHostEnabledMock,
    launchWorkbenchNote: launchWorkbenchMock,
  };
});

describe('shared content & notes registries', () => {
  beforeEach(() => {
    __resetContentDirtyRegistry();
    dstuList.mockReset();
    dstuCreate.mockReset();
    isHostEnabledMock.mockReset();
    isHostEnabledMock.mockReturnValue(false);
    launchWorkbenchMock.mockReset();
    launchWorkbenchMock.mockReturnValue(false);
  });

  it('normalizes resource identities, tracks dirty checkers, and flushes save handlers across shells', async () => {
    expect(normalizeResourceInstanceKey('/course/ch1/n_1')).toBe('n_1');
    expect(sameResourceInstance('/course/n_1', 'n_1')).toBe(true);

    let dirty = true;
    const disposeChecker = registerContentDirtyChecker('note', '/course/n_1', () => dirty);
    expect(isContentDirty('note', 'n_1')).toBe(true);

    const saveSpy = vi.fn(async () => {
      dirty = false;
    });
    const disposeSave = registerContentSaveHandler('note', 'n_1', saveSpy);
    expect(await flushAllDirtyContent()).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(isContentDirty('note', 'n_1')).toBe(false);

    dirty = true;
    expect(await saveContentNow('note', '/course/n_1')).toBe(true);
    expect(isContentDirty('note', 'n_1')).toBe(false);

    disposeSave();
    disposeChecker();
  });

  it('registers, resolves, and notifies Crepe/Tiptap noteEditorRegistry subscribers without upward layer coupling', () => {
    const mockEditor = { getMarkdown: () => '# Note' } as unknown as CrepeEditorApi;
    const staleEditor = { getMarkdown: () => '# Old' } as unknown as CrepeEditorApi;
    const readySpy = vi.fn();
    const unsub = subscribeNoteEditorReady('note_shared_1', readySpy);

    registerNoteEditor('note_shared_1', mockEditor);
    expect(getNoteEditor('note_shared_1')).toBe(mockEditor);
    expect(readySpy).toHaveBeenCalledWith(mockEditor);

    // Guarded unregister ignores stale editor instances
    unregisterNoteEditor('note_shared_1', staleEditor);
    expect(getNoteEditor('note_shared_1')).toBe(mockEditor);

    unregisterNoteEditor('note_shared_1', mockEditor);
    expect(getNoteEditor('note_shared_1')).toBeUndefined();
    unsub();
  });

  it.each(['main', 'mirror'])('keeps the other live draft when the %s editor closes first', (first) => {
    const id = 'note_split';
    const main = { getMarkdown: () => 'main draft' } as CrepeEditorApi;
    const mirror = { getMarkdown: () => 'mirror draft' } as CrepeEditorApi;
    const other = { getMarkdown: () => 'other window' } as CrepeEditorApi;
    const ready = vi.fn();
    const unsubscribe = subscribeNoteEditorReady(id, ready, 'workspace');
    try {
      registerNoteEditor(id, other, 'other');
      expect(ready).not.toHaveBeenCalled();
      // The content view and the editor host publish the same API.
      for (const editor of [main, mirror]) {
        registerNoteEditor(id, editor, 'workspace');
        registerNoteEditor(id, editor, 'workspace');
      }
      expect(ready).toHaveBeenCalledExactlyOnceWith(main);
      expect(getNoteEditor(id, 'workspace')).toBe(mirror);
      const [closing, survivor] = first === 'main' ? [main, mirror] : [mirror, main];
      unregisterNoteEditor(id, closing, 'workspace');
      unregisterNoteEditor(id, closing, 'workspace');
      expect(getNoteEditor(id, 'workspace')).toBe(survivor);
      const current = vi.fn();
      subscribeNoteEditorReady(id, current, 'workspace')();
      expect(current).toHaveBeenCalledExactlyOnceWith(survivor);
      unregisterNoteEditor(id, survivor, 'workspace');
      expect(getNoteEditor(id, 'workspace')).toBeUndefined();
      expect(getNoteEditor(id, 'other')).toBe(other);
    } finally {
      unsubscribe();
      unregisterNoteEditor(id);
    }
  });

  it('ignores late cleanup from a replaced editor and preserves the unscoped fallback', () => {
    const id = 'note_replaced';
    const legacy = { getMarkdown: () => 'legacy' } as CrepeEditorApi;
    const previous = { getMarkdown: () => 'previous' } as CrepeEditorApi;
    const current = { getMarkdown: () => 'current' } as CrepeEditorApi;
    try {
      registerNoteEditor(id, legacy);
      registerNoteEditor(id, previous, 'workspace');
      registerNoteEditor(id, current, 'workspace');
      unregisterNoteEditor(id, previous, 'workspace');
      expect(getNoteEditor(id, 'workspace')).toBe(current);
      unregisterNoteEditor(id, current, 'workspace');
      expect(getNoteEditor(id, 'workspace')).toBe(legacy);
      unregisterNoteEditor(id, legacy);
      expect(getNoteEditor(id)).toBeUndefined();
    } finally {
      unregisterNoteEditor(id);
    }
  });

  it('takes an exact-window snapshot for pane actions without borrowing a legacy or remote editor', () => {
    const id = 'note_windows';
    const legacy = { getMarkdown: () => 'legacy' } as CrepeEditorApi;
    let pane: 'main' | 'right' = 'main';
    const notePane: NotePaneAccess = {
      pane: () => pane, dirty: () => false, revision: () => '1', save: async current => current(),
    };
    const main = Object.assign({ getMarkdown: () => 'main' } as CrepeEditorApi, { notePane });
    const right = { getMarkdown: () => 'right' } as CrepeEditorApi;
    const other = { getMarkdown: () => 'other' } as CrepeEditorApi;
    try {
      registerNoteEditor(id, legacy);
      registerNoteEditor(id, other, 'other');
      registerNoteEditor(id, main, 'workspace');
      registerNoteEditor(id, right, 'workspace');
      unregisterNoteEditor(id, right, 'workspace');
      expect(getNoteEditor(id, 'workspace')).toBe(main);
      registerNoteEditor(id, right, 'workspace');
      registerNoteEditor(id, main, 'workspace');
      const snapshot = getNoteEditorsInWindow(id, 'workspace');
      expect(snapshot).toEqual([right, main]);
      expect(snapshot[0].notePane).toBeUndefined();
      expect(snapshot[1]).toBe(main);
      expect(snapshot[1].notePane?.pane()).toBe('main');
      pane = 'right';
      expect(snapshot[1].notePane?.pane()).toBe('right');
      unregisterNoteEditor(id, main, 'workspace');
      expect(snapshot).toEqual([right, main]);
      expect(getNoteEditorsInWindow(id, 'workspace')).toEqual([right]);
      unregisterNoteEditor(id, right, 'workspace');
      expect(getNoteEditorsInWindow(id, 'workspace')).toEqual([]);
      expect(getNoteEditorsInWindow(id, 'other')).toEqual([other]);
      expect(getNoteEditor(id, 'workspace')).toBe(legacy);
    } finally {
      unregisterNoteEditor(id);
    }
  });

  it('enforces 80ms post-compositionend guard window accurately', () => {
    expect(POST_COMPOSITION_GUARD_MS).toBe(80);
    expect(isWithinPostCompositionWindow(-Infinity, 1000)).toBe(false);
    expect(isWithinPostCompositionWindow(1000, 1000)).toBe(true);
    expect(isWithinPostCompositionWindow(1000, 1079)).toBe(true);
    expect(isWithinPostCompositionWindow(1000, 1080)).toBe(false);
  });

  it('creates/opens daily note and routes via workbench host or DSTU_OPEN_NOTE cross-shell handoff', async () => {
    const dailyNode = {
      id: 'daily_today',
      sourceId: 'daily_today',
      path: '/daily_today',
      name: '2026-12-07',
      type: 'note' as const,
      createdAt: 1,
      updatedAt: 1,
    };
    dstuList.mockResolvedValue({ ok: true, value: [dailyNode] });

    const openedEvents: Array<Record<string, unknown>> = [];
    const disposeDstuOpen = registerEventEntries([
      {
        target: 'window',
        type: 'DSTU_OPEN_NOTE',
        listener: (e: Event) => {
          openedEvents.push((e as CustomEvent).detail as Record<string, unknown>);
        },
      },
    ]);
    try {
      await openAndNavigateDailyNote({ now: new Date(2026, 11, 7, 9, 0) });
      expect(openedEvents).toEqual([
        { noteId: 'daily_today', source: 'save-as-note' },
      ]);

      isHostEnabledMock.mockReturnValueOnce(true);
      launchWorkbenchMock.mockReturnValueOnce(true);
      await openAndNavigateDailyNote({ now: new Date(2026, 11, 7, 9, 0) });
      expect(launchWorkbenchMock).toHaveBeenCalledWith('daily_today', '2026-12-07');
      // Workbench host handled navigation -> no extra DSTU_OPEN_NOTE fallback event
      expect(openedEvents).toHaveLength(1);
    } finally {
      disposeDstuOpen();
    }
  });
});
