import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrepeEditorApi } from '@/components/crepe';
import type { CrepeEditorApiWithSafeRead } from '@/components/crepe/crepeApiBuilder';
import type { DstuNode } from '@/dstu';
import { addTypedEventListener } from '@/events';
import { VfsError, VfsErrorCode } from '@/shared/result';

const mocks = vi.hoisted(() => ({
  crepeMarkdown: 'Initial body',
  focusBlock: vi.fn(() => true),
  crepeThrowOnGetMarkdown: null as Error | null,
  crepeOnDocumentChange: null as (() => void) | null,
  crepeOnChange: null as ((md: string) => void) | null,
  showGlobalNotification: vi.fn(),
  watchListeners: new Set<(event: any) => void>(),
  dstuGet: vi.fn(),
  dstuGetContent: vi.fn(),
  dstuSetMetadata: vi.fn(),
  dstuUpdate: vi.fn(),
  headerOnTitleChange: null as ((title: string) => Promise<void>) | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args?: { noteId?: string }) => {
    if (command === 'notes_get_format') {
      return {
        note_id: args?.noteId,
        content_format: 'markdown-legacy',
        format_version: 1,
        serializer_version: 'markdown-v1',
        required_capabilities: [],
      };
    }
    if (command === 'notes_state_list') return [];
    if (command === 'notes_history_list') return { items: [], next_cursor: null };
    return null;
  }),
  convertFileSrc: (path: string) => path,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mocks.showGlobalNotification(...args),
}));

vi.mock('@/stores/systemStatusStore', () => ({
  useSystemStatusStore: Object.assign(
    (selector: (state: { maintenanceMode: boolean }) => unknown) => selector({ maintenanceMode: false }),
    { getState: () => ({ maintenanceMode: false }) },
  ),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    get: (...args: unknown[]) => mocks.dstuGet(...args),
    getContent: (...args: unknown[]) => mocks.dstuGetContent(...args),
    setMetadata: (...args: unknown[]) => mocks.dstuSetMetadata(...args),
    update: (...args: unknown[]) => mocks.dstuUpdate(...args),
    watch: (_pattern: string, cb: (event: any) => void) => {
      mocks.watchListeners.add(cb);
      return () => { mocks.watchListeners.delete(cb); };
    },
    list: async () => ({ ok: true, value: [] }),
  },
  updatedAtToVersionToken: (ms: number | null | undefined) =>
    typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined,
}));

vi.mock('@/features/notes/NoteFormatGate', () => ({
  NoteFormatGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/features/notes/markdownWindowSettings', () => ({
  loadInitialLineWindowSetting: async () => 500,
}));

vi.mock('@/features/notes/noteRelations', () => ({
  NOTE_RELATIONS_CHANGED: 'notes:relations-changed',
  isNoteRelationUsable: () => true,
  noteRelationsService: { list: async () => [], put: vi.fn(), delete: vi.fn(), referenceStatus: vi.fn() },
}));

vi.mock('@/features/notes/inlineCards/inlineCardSyncService', () => ({
  syncInlineCardsForNote: vi.fn(async () => undefined),
}));

vi.mock('@/features/notes/wikilinkNotesCache', () => ({
  buildWikilinkPluginHostConfig: () => ({}),
  getWikilinkNotesCache: () => [],
  refreshWikilinkNotesCache: vi.fn(async () => undefined),
}));

vi.mock('@/features/workbench/apps/notes/wikilinkRenameSync', () => ({
  syncWikiLinksAfterNoteRename: vi.fn(async () => ({
    scanFailed: false,
    updatedSources: 0,
    skippedDirtySources: 0,
    failedSources: 0,
    truncated: false,
  })),
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false }),
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => false,
  useBreakpoint: () => ({ isSmallScreen: false, isMobile: false, isTablet: false, isDesktop: true }),
}));

vi.mock('@/components/layout', () => ({
  useMobileSubviewChrome: () => false,
}));

vi.mock('@/features/notes/NotesContextPanel', () => ({
  NotesContextPanel: () => null,
}));

vi.mock('@/features/notes/components/MobileEditorToolbar', () => ({
  MobileEditorToolbar: () => null,
}));

vi.mock('@/features/notes/components/FindReplacePanel', () => ({
  FindReplacePanel: () => null,
}));

vi.mock('@/features/notes/components/NotesEditorHeader', () => ({
  NotesEditorHeader: ({
    initialTitle,
    onTitleChange,
  }: {
    initialTitle?: string;
    onTitleChange?: (title: string) => Promise<void>;
  }) => {
    mocks.headerOnTitleChange = onTitleChange ?? null;
    return <div data-testid="mock-header">{initialTitle}</div>;
  },
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/crepe', () => ({
  CrepeEditor: ({
    defaultValue,
    onReady,
    onDocumentChange,
    onChange,
  }: {
    defaultValue?: string;
    onReady?: (api: CrepeEditorApi) => void;
    onDocumentChange?: () => void;
    onChange?: (md: string) => void;
  }) => {
    mocks.crepeOnDocumentChange = onDocumentChange ?? null;
    mocks.crepeOnChange = onChange ?? null;
    React.useEffect(() => {
      mocks.crepeMarkdown = defaultValue ?? '';
      const api: CrepeEditorApiWithSafeRead = {
        getMarkdown: () => (mocks.crepeThrowOnGetMarkdown ? '' : mocks.crepeMarkdown),
        getMarkdownSafe: () => {
          if (mocks.crepeThrowOnGetMarkdown) {
            return { ok: false, error: mocks.crepeThrowOnGetMarkdown };
          }
          return { ok: true, markdown: mocks.crepeMarkdown };
        },
        setMarkdown: (md: string) => {
          mocks.crepeMarkdown = md;
          return true;
        },
        focus: vi.fn(),
        focusBlock: mocks.focusBlock,
        isReadonly: () => false,
        setReadonly: vi.fn(),
        scrollToHeading: vi.fn(),
        getCrepe: () => ({ editor: { ctx: { get: () => null } } } as any),
        destroy: vi.fn(async () => undefined),
        insertAtCursor: vi.fn(),
        agentInsert: vi.fn(() => null),
        agentSignal: vi.fn(),
        getDocEndPos: () => mocks.crepeMarkdown.length,
        resolveHeadingPos: () => null,
        wrapSelection: vi.fn(),
        toggleLinePrefix: vi.fn(),
        insertNewLineWithPrefix: vi.fn(),
        toggleBold: vi.fn(),
        toggleItalic: vi.fn(),
        toggleStrikethrough: vi.fn(),
        toggleInlineCode: vi.fn(),
        setHeading: vi.fn(),
        toggleBulletList: vi.fn(),
        toggleOrderedList: vi.fn(),
        toggleTaskList: vi.fn(),
        toggleBlockquote: vi.fn(),
        insertHr: vi.fn(),
        insertCodeBlock: vi.fn(),
        insertLink: vi.fn(),
        insertImage: vi.fn(),
        insertTable: vi.fn(),
      };
      onReady?.(api);
    }, [defaultValue, onReady]);
    return <div data-testid="mock-crepe-editor">{defaultValue}</div>;
  },
}));

import { NotesCrepeEditor } from '../NotesCrepeEditor';
import NoteContentView from '@/features/learning-hub/apps/views/NoteContentView';

function makeNode(overrides: Partial<DstuNode> = {}): DstuNode {
  return {
    id: 'note-1',
    path: '/note-1',
    type: 'note',
    name: 'Original Title',
    createdAt: 1000,
    updatedAt: 1000,
    metadata: { props: {}, tags: [] },
    ...overrides,
  };
}

describe('P17: flushNoteDraft, reading mode toggle, getMarkdownSafe, and NoteContentView OCC', () => {
  beforeEach(() => {
    mocks.crepeMarkdown = 'Initial body';
    mocks.crepeThrowOnGetMarkdown = null;
    mocks.crepeOnDocumentChange = null;
    mocks.crepeOnChange = null;
    mocks.headerOnTitleChange = null;
    mocks.showGlobalNotification.mockReset();
    mocks.focusBlock.mockClear();
    mocks.watchListeners.clear();
    mocks.dstuGet.mockReset();
    mocks.dstuGet.mockResolvedValue({ ok: true, value: makeNode() });
    mocks.dstuGetContent.mockReset();
    mocks.dstuGetContent.mockResolvedValue({ ok: true, value: 'Initial body' });
    mocks.dstuSetMetadata.mockReset();
    mocks.dstuUpdate.mockReset();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('retains a pending block target until its editor is active, even in reading mode', async () => {
    const { publishNotesHeadingTarget } = await import('../headingTargetBridge');
    const noteId = 'note-block-navigation';
    const props = { noteId, initialContent: 'Text', initialTitle: 'Title', readOnly: true, onSave: vi.fn() };
    publishNotesHeadingTarget({ noteId, heading: '^blk_source' });
    const { rerender } = render(<NotesCrepeEditor {...props} isActive={false} />);
    await screen.findByTestId('mock-crepe-editor');
    expect(mocks.focusBlock).not.toHaveBeenCalled();
    rerender(<NotesCrepeEditor {...props} isActive />);
    await waitFor(() => expect(mocks.focusBlock).toHaveBeenCalledWith('blk_source'));
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('awaits flushNoteDraft before entering reading mode and blocks transition on serialization failure', async () => {
    let resolveSave!: () => void;
    const onSave = vi.fn(() => new Promise<void>((resolve) => { resolveSave = resolve; }));
    const saveStates: string[] = [];

    render(
      <NotesCrepeEditor
        noteId="note-read-1"
        initialContent="Initial body"
        initialTitle="Title"
        onSave={onSave}
        onSaveStateChange={(state) => saveStates.push(state)}
      />,
    );

    const readBtn = screen.getByRole('button', { name: /阅读|reading_mode/i });
    expect(readBtn.getAttribute('aria-pressed')).toBe('false');

    // Simulate live edit + getMarkdown failure: must NOT save "" and must STAY in edit mode
    mocks.crepeMarkdown = 'Unsaved edits';
    act(() => {
      mocks.crepeOnDocumentChange?.();
    });
    mocks.crepeThrowOnGetMarkdown = new Error('serializer failed');

    fireEvent.click(readBtn);
    await waitFor(() => {
      expect(mocks.showGlobalNotification).toHaveBeenCalledWith('error', 'serializer failed');
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(readBtn.getAttribute('aria-pressed')).toBe('false');
    expect(saveStates.at(-1)).toBe('failed');

    // Now serialization succeeds: Edit -> Reading must await onSave before flipping aria-pressed
    mocks.crepeThrowOnGetMarkdown = null;
    fireEvent.click(readBtn);
    // Re-entrancy: second rapid click while flush is in flight should not trigger a duplicate save
    fireEvent.click(readBtn);

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith('Unsaved edits');
    });
    // Still in edit mode until save resolves
    expect(readBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      resolveSave();
    });

    await waitFor(() => {
      expect(readBtn.getAttribute('aria-pressed')).toBe('true');
    });
  });

  it('NoteContentView: guards metadata writes from watch self-echo, refreshes baseline after retry, and retries 3 metadata-only OCC conflicts', async () => {
    let diskUpdatedAt = 1000;
    let diskTitle = 'Original Title';
    let diskContent = 'Body v1';
    const externalUpdatedEvents: unknown[] = [];
    const stopExternalUpdated = addTypedEventListener('notes:external-updated', (detail) => {
      externalUpdatedEvents.push(detail);
    });

    mocks.dstuGet.mockImplementation(async () => ({
      ok: true,
      value: makeNode({ name: diskTitle, updatedAt: diskUpdatedAt }),
    }));
    mocks.dstuGetContent.mockImplementation(async () => ({
      ok: true,
      value: diskContent,
    }));

    const node = makeNode({ name: diskTitle, updatedAt: diskUpdatedAt });

    try {
      render(
        <NoteContentView
          node={node}
          isActive
          onTitleChange={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(mocks.headerOnTitleChange).not.toBeNull();
      });

      const contentReadsAfterInitialLoad = mocks.dstuGetContent.mock.calls.length;

      // 1. Title update hits a stale-baseline CONFLICT once, succeeds on retry (retried=true),
      //    and emits a watch echo while in flight. Must NOT trigger refreshFromDisk(false),
      //    AND MUST refresh lastKnownUpdatedAtRef to the new timestamp (2000).
      let setMetaCalls = 0;
      mocks.dstuSetMetadata.mockImplementation(async (_path: string, metadata: { title?: string }) => {
        setMetaCalls += 1;
        if (setMetaCalls === 1) {
          diskUpdatedAt = 1500;
          return {
            ok: false,
            error: new VfsError(VfsErrorCode.CONFLICT, 'stale version', false),
          };
        }
        diskTitle = metadata.title ?? diskTitle;
        diskUpdatedAt = 2000;
        // Fire self-echo watch event while metadata save is still in flight
        mocks.watchListeners.forEach((cb) => cb({
          type: 'updated',
          path: node.path,
          node: makeNode({ name: diskTitle, updatedAt: diskUpdatedAt }),
        }));
        return { ok: true, value: undefined };
      });

      await act(async () => {
        await mocks.headerOnTitleChange?.('Renamed Title');
      });

      // Watch self-echo was suppressed (only the single retry body-unchanged check ran, no notes:external-updated)
      expect(mocks.dstuGetContent.mock.calls.length).toBe(contentReadsAfterInitialLoad + 1);
      expect(externalUpdatedEvents).toHaveLength(0);

      // 2. Body save now sends updated baseline (2000) and survives 3 metadata-only OCC conflicts
      //    (where disk content still equals 'Body v1') before succeeding on the 4th write call!
      const seenExpectedTokens: Array<number | undefined> = [];
      let updateAttempt = 0;
      mocks.dstuUpdate.mockImplementation(
        async (_path: string, content: string, _type: string, opts?: { expectedUpdatedAtMs?: number }) => {
          seenExpectedTokens.push(opts?.expectedUpdatedAtMs);
          updateAttempt += 1;
          if (updateAttempt <= 3) {
            // Simulate concurrent metadata updates bumping updatedAt while body remains 'Body v1'
            diskUpdatedAt = 2000 + updateAttempt * 100;
            return {
              ok: false,
              error: new VfsError(VfsErrorCode.CONFLICT, 'metadata bumped', false),
            };
          }
          diskContent = content;
          diskUpdatedAt = 3000;
          return { ok: true, value: makeNode({ name: diskTitle, updatedAt: diskUpdatedAt }) };
        },
      );

      // Trigger manual save through NOTES_FORCE_SAVE or by editing + flush
      mocks.crepeMarkdown = 'Body v2';
      act(() => {
        mocks.crepeOnDocumentChange?.();
      });

      // Capture editor API via reading mode button (which invokes flushNoteDraft -> handleSave)
      const readBtn = screen.getByRole('button', { name: /阅读|reading_mode/i });
      fireEvent.click(readBtn);

      await waitFor(() => {
        expect(mocks.dstuUpdate).toHaveBeenCalledTimes(4);
      });

      // First attempt used baseline 2000 (proving retried===true DID refresh lastKnownUpdatedAtRef!)
      expect(seenExpectedTokens).toEqual([2000, 2100, 2200, 2300]);
      // Zero conflict notifications and zero force-refreshes
      expect(mocks.showGlobalNotification).not.toHaveBeenCalled();
      expect(externalUpdatedEvents).toHaveLength(0);
      expect(diskContent).toBe('Body v2');
    } finally {
      stopExternalUpdated();
    }
  });
});
