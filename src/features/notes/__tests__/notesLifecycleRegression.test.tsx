import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import { VfsError, VfsErrorCode } from '@/shared/result';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  getContent: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  setMetadata: vi.fn(),
  search: vi.fn(),
  createNote: vi.fn(),
  importMarkdownContent: vi.fn(),
  createFromStagedUpload: vi.fn(),
  stageIncomingFile: vi.fn(),
  finishIncomingShare: vi.fn(),
  readIncomingImage: vi.fn(),
  saveImageAsset: vi.fn(),
  trash: vi.fn(),
  restore: vi.fn(),
  injectToChat: vi.fn(async () => ({ success: true })),
  isContentDirty: vi.fn(() => false),
  saveContentNow: vi.fn(async () => true),
  registerContentSaveHandler: vi.fn(() => () => {}),
  crepeMarkdown: '',
  crepeSetMarkdown: vi.fn(),
  crepeOnChange: null as ((md: string) => void) | null,
  crepeOnDocumentChange: null as (() => void) | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: unknown) => {
    if (command === 'vfs_get_attachment_content') return mocks.readIncomingImage(args);
    if (command === 'notes_save_asset') return mocks.saveImageAsset(args);
    if (command === 'notes_state_list') return [];
    if (command === 'notes_state_put') return { id: 'draft-1', revision: 1 };
    if (command === 'notes_state_delete') return true;
    return null;
  }),
  convertFileSrc: (path: string) => path,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@/features/notes/NoteFormatGate', () => ({
  NoteFormatGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false }),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    delete: mocks.trash,
    restore: mocks.restore,
    get: (...args: unknown[]) => mocks.get(...args),
    getContent: (...args: unknown[]) => mocks.getContent(...args),
    list: (...args: unknown[]) => mocks.list(...args),
    create: (...args: unknown[]) => mocks.create(...args),
    update: (...args: unknown[]) => mocks.update(...args),
    setMetadata: (...args: unknown[]) => mocks.setMetadata(...args),
    search: (...args: unknown[]) => mocks.search(...args),
    watch: () => () => {},
  },
  updatedAtToVersionToken: (ms?: number | null) =>
    typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined,
}));

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: {
    createNote: (...args: unknown[]) => mocks.createNote(...args),
    importMarkdownContent: (...args: unknown[]) => mocks.importMarkdownContent(...args),
    getNoteContent: vi.fn(async () => ({ ok: true, value: '' })),
    searchNotes: vi.fn(async () => ({ ok: true, value: [] })),
    listNotes: vi.fn(async () => ({ ok: true, value: [] })),
  },
}));

vi.mock('@/dstu/adapters/attachmentDstuAdapter', () => ({
  attachmentDstuAdapter: {
    createFromStagedUpload: (...args: unknown[]) => mocks.createFromStagedUpload(...args),
  },
}));

vi.mock('@/features/workbench/apps/content/contentDirtyRegistry', () => ({
  isContentDirty: (...args: unknown[]) => mocks.isContentDirty(...args),
  saveContentNow: (...args: unknown[]) => mocks.saveContentNow(...args),
  registerContentSaveHandler: (...args: unknown[]) => mocks.registerContentSaveHandler(...args),
  registerContentDirtyChecker: () => () => {},
}));

vi.mock('@/shared/content', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/content')>();
  return {
    ...actual,
    isContentDirty: (...args: unknown[]) => mocks.isContentDirty(...args),
    saveContentNow: (...args: unknown[]) => mocks.saveContentNow(...args),
    registerContentSaveHandler: (...args: unknown[]) => mocks.registerContentSaveHandler(...args),
    registerContentDirtyChecker: () => () => {},
  };
});

vi.mock('@/features/notes/markdownWindowSettings', () => ({
  loadInitialLineWindowSetting: async () => 120,
}));

vi.mock('@/features/learning-hub/hooks/useVfsContextInject', () => ({
  useVfsContextInject: () => ({ injectToChat: mocks.injectToChat }),
}));

vi.mock('../../../../mobile/src/shell/android-native', () => ({
  stageIncomingFile: (...args: unknown[]) => mocks.stageIncomingFile(...args),
  finishIncomingShare: (...args: unknown[]) => mocks.finishIncomingShare(...args),
  retryIncomingShare: vi.fn(),
  listenAndroidShares: vi.fn(async () => ({ remove: () => {} })),
}));

vi.mock('@/components/crepe', () => ({
  CrepeEditor: ({
    defaultValue = '',
    onChange,
    onDocumentChange,
    onReady,
  }: {
    defaultValue?: string;
    onChange?: (md: string) => void;
    onDocumentChange?: () => void;
    onReady?: (api: any) => void;
  }) => {
    const initializedRef = React.useRef(false);
    if (!initializedRef.current) {
      mocks.crepeMarkdown = defaultValue;
      initializedRef.current = true;
    }
    mocks.crepeOnChange = onChange ?? null;
    mocks.crepeOnDocumentChange = onDocumentChange ?? null;

    React.useEffect(() => {
      const api = {
        getMarkdown: () => mocks.crepeMarkdown,
        setMarkdown: (next: string, opts?: { addToHistory?: boolean }) => {
          mocks.crepeSetMarkdown(next, opts);
          mocks.crepeMarkdown = next;
          onDocumentChange?.();
          return true;
        },
        normalizeMarkdown: (md: string) => md,
        isReadonly: () => false,
        focus: vi.fn(),
        focusStart: vi.fn(),
        focusEnd: vi.fn(),
        getCrepe: () => null,
        acquireReviewLease: () => () => {},
      };
      onReady?.(api);
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    return <div className="ProseMirror" data-testid="mock-windowed-pm" tabIndex={0} />;
  },
}));

import NoteContentView, {
  resetNoteContentViewSettingCacheForTests,
} from '@/features/learning-hub/apps/views/NoteContentView';
import { resetDailyNoteInFlightForTests } from '@/shared/notes';
import { ShareDialog } from '../../../../mobile/src/shell/incoming-share';
import { sessionManager } from '@/features/chat/core/session/sessionManager';

function makeLongLines(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, idx) => `${prefix} line ${idx + 1}`);
}

describe('Notes Lifecycle End-to-End Regression Suite', () => {
  let getClientRectsSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    getClientRectsSpy = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue(
      [{ width: 480, height: 800 }] as unknown as DOMRectList,
    );
    resetNoteContentViewSettingCacheForTests();
    resetDailyNoteInFlightForTests();
    mocks.isContentDirty.mockReturnValue(false);
    mocks.saveContentNow.mockResolvedValue(true);
    mocks.crepeMarkdown = '';
  });

  afterEach(() => {
    getClientRectsSpy?.mockRestore();
    getClientRectsSpy = null;
    cleanup();
  });

  it('[P0-1] preserves all 500 lines on Keep Both and avoids suffix duplication on lossless 3-way merge & subsequent edits in windowed NoteContentView', async () => {
    const baseLines = makeLongLines('Base', 500);
    const baseFull = `${baseLines.join('\n')}\n`;

    const remoteLinesA = [...baseLines];
    remoteLinesA[449] = 'Remote edited line 450 in unloaded suffix';
    const remoteFullA = `${remoteLinesA.join('\n')}\n`;

    let diskMarkdown = baseFull;
    let diskUpdatedAt = 1_000;

    const noteNode: DstuNode = {
      id: 'note_long_500',
      sourceId: 'note_long_500',
      path: '/note_long_500',
      type: 'note',
      name: '高等代数长讲义',
      createdAt: 500,
      updatedAt: diskUpdatedAt,
      metadata: { tags: [] },
    };

    mocks.get.mockImplementation(async () => ({
      ok: true,
      value: { ...noteNode, updatedAt: diskUpdatedAt },
    }));
    mocks.getContent.mockImplementation(async () => ({
      ok: true,
      value: diskMarkdown,
    }));
    mocks.search.mockResolvedValue({ ok: true, value: [] });
    mocks.createNote.mockResolvedValue({
      ok: true,
      value: { id: 'note_copy_500', name: '高等代数长讲义 (冲突副本)' },
    });

    let forceNextUpdateConflict = false;
    mocks.update.mockImplementation(async (_path: string, content: string) => {
      if (forceNextUpdateConflict) {
        forceNextUpdateConflict = false;
        return {
          ok: false,
          error: new VfsError(VfsErrorCode.CONFLICT, 'version mismatch'),
        };
      }
      diskMarkdown = content;
      diskUpdatedAt += 1_000;
      return {
        ok: true,
        value: { ...noteNode, updatedAt: diskUpdatedAt },
      };
    });

    render(<NoteContentView node={noteNode} isActive />);
    await screen.findByTestId('mock-windowed-pm');

    // Verify NoteContentView windowed the 500-line document to its 120-line prefix
    expect(mocks.crepeMarkdown.split('\n').length).toBeLessThan(150);

    // 1) User edits line 2 in the 120-line visible prefix while remote modified line 450
    diskMarkdown = remoteFullA;
    diskUpdatedAt = 2_000;
    forceNextUpdateConflict = true;

    const editedVisibleA = mocks.crepeMarkdown.replace('Base line 2', 'Local edited line 2');
    act(() => {
      mocks.crepeMarkdown = editedVisibleA;
      mocks.crepeOnDocumentChange?.();
      mocks.crepeOnChange?.(editedVisibleA);
    });

    // Trigger manual save (Ctrl+S) -> hits CONFLICT -> clean 3-way merge bar appears!
    const pm = screen.getByTestId('mock-windowed-pm');
    act(() => pm.focus());
    await act(async () => {
      fireEvent.keyDown(pm, { key: 's', ctrlKey: true });
    });

    const mergeBtn = await screen.findByTestId('notes-conflict-apply-merged');
    await act(async () => {
      fireEvent.click(mergeBtn);
    });

    // Saved merged document must have exact 500 lines (both line 2 AND line 450, ZERO duplicated suffix!)
    await waitFor(() => {
      expect(diskMarkdown).toContain('Local edited line 2');
    });
    expect(diskMarkdown).toContain('Remote edited line 450 in unloaded suffix');
    expect(diskMarkdown.trimEnd().split('\n')).toHaveLength(500);

    // 2) Now trigger an overlapping conflict on line 2 and click Keep Both ("另存为冲突副本")
    const remoteLinesB = [...diskMarkdown.trimEnd().split('\n')];
    remoteLinesB[1] = 'Remote conflicting edit on line 2';
    const remoteFullB = `${remoteLinesB.join('\n')}\n`;
    diskMarkdown = remoteFullB;
    diskUpdatedAt = 5_000;
    forceNextUpdateConflict = true;

    const editedMineB = mocks.crepeMarkdown.replace(
      'Local edited line 2',
      'My unmerged draft on line 2',
    );
    act(() => {
      mocks.crepeMarkdown = editedMineB;
      mocks.crepeOnDocumentChange?.();
      mocks.crepeOnChange?.(editedMineB);
    });

    await act(async () => {
      fireEvent.keyDown(pm, { key: 's', ctrlKey: true });
    });

    const keepBothBtn = await screen.findByRole('button', { name: /另存为冲突副本/ });
    await act(async () => {
      fireEvent.click(keepBothBtn);
    });

    // Keep Both copy MUST contain all 500 lines (including line 500), never truncated to 120 lines!
    expect(mocks.createNote).toHaveBeenCalledTimes(1);
    const savedCopyBody = mocks.createNote.mock.calls[0]![1] as string;
    expect(savedCopyBody).toContain('My unmerged draft on line 2');
    expect(savedCopyBody).toContain('Base line 500');
    expect(savedCopyBody.trimEnd().split('\n')).toHaveLength(500);

    // Subsequent edit + save on the main note must NOT duplicate the 380-line tail
    const afterKeepBothEdit = mocks.crepeMarkdown.replace(
      'Remote conflicting edit on line 2',
      'Post-conflict clean edit on line 2',
    );
    act(() => {
      mocks.crepeMarkdown = afterKeepBothEdit;
      mocks.crepeOnDocumentChange?.();
      mocks.crepeOnChange?.(afterKeepBothEdit);
    });
    await act(async () => {
      fireEvent.keyDown(pm, { key: 's', ctrlKey: true });
    });

    await waitFor(() => {
      expect(diskMarkdown).toContain('Post-conflict clean edit on line 2');
    });
    expect(diskMarkdown.trimEnd().split('\n')).toHaveLength(500);
  });

  it.each([true, false])('reads image bytes instead of a document summary for shared notes (available %s)', async (available) => {
    const share = {
      id: 'a1224193-8627-4956-bfd3-96ffd45c2f48', receivedAt: Date.now(),
      files: [{ id: 'b', name: 'b.png', mime: 'image/png' }],
    };
    const noteId = 'note_a122419386274956bfd396ffd45c2f48';
    const onDone = vi.fn();
    mocks.stageIncomingFile.mockResolvedValueOnce({ uploadId: 'b', size: 3 });
    mocks.createFromStagedUpload.mockResolvedValueOnce({
      ok: true, value: { id: 'file_4', name: 'b.png', type: 'image' },
    });
    mocks.readIncomingImage.mockResolvedValueOnce({ found: available, content: available ? 'data:image/png;base64,YWJj' : null });
    mocks.saveImageAsset.mockResolvedValue({ relative_path: 'notes_assets/f/b.png' });
    mocks.importMarkdownContent.mockResolvedValueOnce({ ok: true, value: { id: noteId, type: 'note', name: '分享' } });
    mocks.finishIncomingShare.mockResolvedValueOnce(undefined);
    render(<ShareDialog share={share} onRetry={vi.fn()} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: '新建笔记并打开' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(mocks.readIncomingImage).toHaveBeenCalledWith({ attachmentId: 'file_4' });
    if (available) {
      expect(mocks.saveImageAsset).toHaveBeenCalledWith(expect.objectContaining({ noteId, base64Data: 'YWJj' }));
    } else {
      expect(mocks.saveImageAsset).not.toHaveBeenCalled();
    }
    const lastLine = mocks.importMarkdownContent.mock.calls[0][1].split('\n').at(-1);
    expect(lastLine).toBe(available ? '![b.png](notes_assets/f/b.png)' : '[b.png](vfs://file_4)');
  });

  it('escapes Markdown in shared filenames without merging separate files that share a name', async () => {
    const name = '讲义[版本]_(1)_ 100%# & 💡.pdf';
    const share = {
      id: 'e893ef97-781d-4f12-9311-1a06761c2acb', receivedAt: Date.now(),
      files: ['a', 'b'].map(id => ({ id, name, mime: 'application/pdf' })),
    };
    mocks.stageIncomingFile.mockImplementation(async file => ({ uploadId: file.id, size: 3 }));
    mocks.createFromStagedUpload.mockImplementation(async ({ uploadId }) =>
      ({ ok: true, value: { id: 'file_' + uploadId, name, type: 'file' } }));
    mocks.importMarkdownContent.mockResolvedValueOnce({
      ok: true, value: { id: 'note_e893ef97781d4f1293111a06761c2acb', type: 'note', name: '分享' },
    });
    const onDone = vi.fn();
    render(<ShareDialog share={share} onRetry={vi.fn()} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: '新建笔记并打开' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    const body = mocks.importMarkdownContent.mock.calls[0][1] as string;
    const label = '讲义\\[版本\\]\\_(1)\\_ 100%# \\& 💡.pdf';
    expect(body.split('\n').filter(line => line.includes('vfs://'))).toEqual([
      '[' + label + '](vfs://file_a)', '[' + label + '](vfs://file_b)',
    ]);
  });

  it('reimports a cleaned file if closing the share failed before native acknowledgement', async () => {
    const share = {
      id: 'recover-file', receivedAt: Date.now(),
      files: ['a', 'b'].map(id => ({ id, name: id + '.pdf', mime: 'application/pdf', path: '/tmp/' + id })),
    };
    const onDone = vi.fn();
    const open = () => render(<ShareDialog share={share} onRetry={vi.fn()} onDone={onDone} />);
    mocks.stageIncomingFile.mockImplementation(async (file) => ({ uploadId: file.id, size: 1 }))
      .mockResolvedValueOnce({ uploadId: 'a', size: 1 })
      .mockRejectedValueOnce(new Error('second file failed'));
    mocks.createFromStagedUpload.mockImplementation(async ({ uploadId, name }) =>
      ({ ok: true, value: { id: uploadId, name, type: 'file', metadata: { createdForShare: true } } }));
    mocks.get.mockResolvedValueOnce({ ok: true, value: { id: 'a', name: 'a.pdf', type: 'file' } });
    mocks.trash.mockResolvedValueOnce({ ok: true });
    mocks.finishIncomingShare.mockRejectedValueOnce(new Error('finish failed')).mockResolvedValueOnce(undefined);
    const first = open();
    const save = () => fireEvent.click(screen.getByRole('button', { name: '存入资料库' }));
    save();
    await screen.findByText('second file failed');
    fireEvent.click(screen.getByText('关闭'));
    await screen.findByText('finish failed');
    expect(mocks.trash).toHaveBeenCalledWith('/a');
    expect(onDone).not.toHaveBeenCalled();
    first.unmount();
    open();
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(mocks.stageIncomingFile.mock.calls.map(([file]) => file.id)).toEqual(['a', 'b', 'a', 'b']);
  });

  it('only acknowledges a mixed share after the user restores the trashed file with its original ID', async () => {
    const a = { id: 'file_a', type: 'file', name: 'A.pdf' };
    const b = { id: 'file_b', type: 'file', name: 'B.png' };
    const key = 'dstu-incoming-share:recover-files';
    localStorage.setItem(key, JSON.stringify({ nodes: { a, b }, attached: [] }));
    mocks.get.mockImplementation(async path => ({
      ok: true, value: path === '/file_a' ? a : { ...b, metadata: { deletedAt: '2026-01-01' } },
    }));
    mocks.restore.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'restore failed' } })
      .mockResolvedValueOnce({ ok: true, value: b });
    const onDone = vi.fn();
    render(<ShareDialog share={{ id: 'recover-files', receivedAt: Date.now(), files: [
      { id: 'a', name: a.name, mime: 'application/pdf', path: '/tmp/a.pdf' },
      { id: 'b', name: b.name, mime: 'image/png', path: '/tmp/b.png' },
    ] }} onRetry={vi.fn()} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: '存入资料库' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('B.png');
    expect(mocks.restore).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '恢复并继续' }));
    await screen.findByText('restore failed');
    expect(mocks.finishIncomingShare).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toContain('file_b');
    fireEvent.click(screen.getByRole('button', { name: '恢复并继续' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(mocks.restore).toHaveBeenCalledWith('/file_b');
    expect(mocks.stageIncomingFile).not.toHaveBeenCalled();
    expect(mocks.finishIncomingShare).toHaveBeenCalledOnce();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it.each(['new-note', 'daily-note'])('retains a share when its previous %s has been trashed', async action => {
    const id = 'resume-' + action;
    const key = 'dstu-incoming-share:' + id;
    localStorage.setItem(key, JSON.stringify(action === 'new-note'
      ? { nodes: { text: { id: 'note_old', type: 'note', name: 'Old note' } }, attached: [] }
      : { nodes: {}, attached: [], dailyAppendedId: 'note_old' }));
    mocks.get.mockResolvedValueOnce({ ok: true, value: null });
    const onDone = vi.fn();
    render(<ShareDialog share={{ id, text: 'recoverable content', receivedAt: Date.now() }} onRetry={vi.fn()} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: action === 'new-note' ? '新建笔记并打开' : /追加到今日学习笔记/ }));
    await screen.findByText(/从回收站恢复后重试/);
    expect(onDone).not.toHaveBeenCalled();
    expect(mocks.finishIncomingShare).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toContain('note_old');
    localStorage.removeItem(key);
  });

  it('does not attach the journal or stale files when resuming a text share after a failed daily append', async () => {
    const current = vi.spyOn(sessionManager, 'getCurrentSessionId').mockReturnValue('session-share');
    try {
      localStorage.setItem('dstu-incoming-share:resume', JSON.stringify({
        nodes: {
          daily: { id: 'private-journal', type: 'note', name: 'Diary' },
          stale: { id: 'old-file', type: 'file', name: 'Old' },
        },
        attached: [],
      }));
      mocks.importMarkdownContent.mockResolvedValueOnce({
        ok: true, value: { id: 'selected-text', type: 'note', name: 'Shared text' },
      });
      const onDone = vi.fn();
      render(<ShareDialog
        share={{ id: 'resume', text: 'selected text', receivedAt: Date.now() }}
        onRetry={vi.fn()}
        onDone={onDone}
      />);
      fireEvent.click(screen.getByRole('button', { name: '添加到对话' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(mocks.injectToChat).toHaveBeenCalledTimes(1);
      expect(mocks.injectToChat).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'selected-text' }));
    } finally {
      current.mockRestore();
    }
  });

  it('[P1-2] enables note & daily-journal capture for PDF shares via DsDialog, enforces OCC retry, and refuses to overwrite dirty open notes', async () => {
    mocks.stageIncomingFile.mockResolvedValue({ uploadId: 'up_pdf_1', size: 2048 });
    mocks.createFromStagedUpload.mockResolvedValue({
      ok: true,
      value: { id: 'file_pdf_1', name: 'lecture-slides.pdf', type: 'file' },
    });
    mocks.finishIncomingShare.mockResolvedValue(undefined);

    const now = new Date();
    const localDateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const dailyNode: DstuNode = {
      id: 'note_daily_today',
      sourceId: 'note_daily_today',
      path: '/note_daily_today',
      type: 'note',
      name: '2026-12-07 复习',
      createdAt: 1_000,
      updatedAt: 3_000,
      metadata: {
        props: {
          _daily_date: localDateKey,
          study_mastery: 'learning',
          study_review_date: '2026-12-08',
        },
      },
    };

    mocks.list.mockResolvedValue({ ok: true, value: [dailyNode] });
    mocks.get.mockResolvedValue({ ok: true, value: dailyNode });
    mocks.getContent.mockResolvedValue({ ok: true, value: '# 今日计划\n' });

    // Case A: Note is dirty in an open editor and cannot be flushed -> aborts before dstu.update!
    mocks.isContentDirty.mockReturnValue(true);
    mocks.saveContentNow.mockResolvedValue(false);

    const onDone = vi.fn();
    render(
      <ShareDialog
        share={{
          id: 'share_pdf_1',
          receivedAt: Date.now(),
          canRetry: false,
          files: [{ id: 'f1', name: 'lecture-slides.pdf', mime: 'application/pdf', path: '/tmp/a.pdf' }],
        }}
        onRetry={vi.fn()}
        onDone={onDone}
      />,
    );

    // Renders DsDialog (aria-modal="true", no raw <dialog>) AND shows note capture actions for PDF-only share
    expect(document.querySelector('dialog')).toBeNull();
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: '新建笔记并打开' })).toBeInTheDocument();
    const appendDailyBtn = screen.getByRole('button', { name: /追加到今日学习笔记/ });

    await act(async () => {
      fireEvent.click(appendDailyBtn);
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(/未保存/);
    expect(mocks.update).not.toHaveBeenCalled();

    // Case B: Editor flushes cleanly; 1st dstu.update hits CONFLICT, 2nd retries with fresh expectedUpdatedAtMs and succeeds
    mocks.isContentDirty.mockReturnValue(false);
    mocks.get
      .mockResolvedValueOnce({ ok: true, value: { id: 'file_pdf_1', name: 'lecture-slides.pdf', type: 'file' } })
      .mockResolvedValueOnce({ ok: true, value: { ...dailyNode, updatedAt: 3_000 } })
      .mockResolvedValueOnce({ ok: true, value: { ...dailyNode, updatedAt: 4_500 } });
    mocks.update
      .mockResolvedValueOnce({
        ok: false,
        error: new VfsError(VfsErrorCode.CONFLICT, 'concurrent edit'),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { ...dailyNode, updatedAt: 5_000 },
      });

    await act(async () => {
      fireEvent.click(appendDailyBtn);
    });

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.update.mock.calls[0]![3]).toEqual({ expectedUpdatedAtMs: 3_000 });
    expect(mocks.update.mock.calls[1]![3]).toEqual({ expectedUpdatedAtMs: 4_500 });
    expect(mocks.update.mock.calls[1]![1]).toContain('[lecture-slides.pdf](vfs://file_pdf_1)');
  });

  it('[P1-5/Engine] resets unsavedDocChangeRef and dirty flag when canvas:content-changed syncs external content', async () => {
    const node: DstuNode = {
      id: 'note_canvas_sync',
      sourceId: 'note_canvas_sync',
      path: '/note_canvas_sync',
      type: 'note',
      name: '画布协同笔记',
      createdAt: 100,
      updatedAt: 200,
      metadata: { tags: [] },
    };
    mocks.get.mockResolvedValue({ ok: true, value: node });
    mocks.getContent.mockResolvedValue({ ok: true, value: '# 初始内容\n' });
    mocks.search.mockResolvedValue({ ok: true, value: [] });

    const saveStates: string[] = [];
    render(
      <NoteContentView
        node={node}
        isActive
        onSaveStateChange={(state) => saveStates.push(state)}
      />,
    );
    await screen.findByTestId('mock-windowed-pm');
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      window.dispatchEvent(
        new CustomEvent('canvas:content-changed', {
          detail: { noteId: 'note_canvas_sync', newContent: '# 画布外部已落盘新内容\n' },
        }),
      );
    });

    expect(mocks.crepeMarkdown).toBe('# 画布外部已落盘新内容\n');
    expect(saveStates[saveStates.length - 1]).toBe('saved');

    // Second consecutive canvas:content-changed must also apply cleanly (proves unsavedDocChangeRef was reset)
    act(() => {
      window.dispatchEvent(
        new CustomEvent('canvas:content-changed', {
          detail: { noteId: 'note_canvas_sync', newContent: '# 画布外部第二次同步\n' },
        }),
      );
    });
    expect(mocks.crepeMarkdown).toBe('# 画布外部第二次同步\n');
    expect(saveStates[saveStates.length - 1]).toBe('saved');
  });
});
