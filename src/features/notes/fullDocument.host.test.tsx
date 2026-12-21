import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotesTemplatePanelProps } from './components/NotesTemplatePanel';
import type { CrepeEditorApi } from '@/components/crepe';

type NotesEditorHeaderProps = React.ComponentProps<typeof import('./components/NotesEditorHeader').NotesEditorHeader>;

const state = vi.hoisted(() => ({
  selectionVisible: false,
  readonly: false,
  templateProps: null as NotesTemplatePanelProps | null,
  aiReviewOverrides: {} as Partial<ReturnType<typeof import('./aiReview').useAIReview>>,
  autoFocusTitle: [] as boolean[],
  deferReady: false,
  fireReady: null as (() => void) | null,
}));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({ useTauriDragAndDrop: () => ({ isDragging: false }) }));
vi.mock('@/features/notes/components/NotesEditorHeader', () => ({
  NotesEditorHeader: ({ charCount, autoFocusTitle }: NotesEditorHeaderProps) => {
    state.autoFocusTitle.push(Boolean(autoFocusTitle));
    return <><span data-testid="full-count">{charCount}</span></>;
  },
}));
vi.mock('@/features/notes/components/NotesTemplatePanel', () => ({
  NotesTemplatePanel: (props: NotesTemplatePanelProps) => {
    state.templateProps = props;
    return null;
  },
}));
vi.mock('./aiReview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aiReview')>();
  return {
    ...actual,
    useAIReview: vi.fn((...args: Parameters<typeof actual.useAIReview>) => ({
      ...actual.useAIReview(...args),
      ...state.aiReviewOverrides,
    })),
  };
});
vi.mock('@/features/notes/components/MobileEditorToolbar', () => ({ MobileEditorToolbar: () => null }));
vi.mock('@/features/generative-ui/components/GenerativeUIPanel', () => ({ GenerativeUIPanel: () => null }));
vi.mock('@/components/custom-scroll-area', () => ({ CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/shared/selection', () => ({
  useTextSelection: () => ({ selectedText: 'selected', selectionRect: null, isVisible: true, clear: vi.fn() }),
  SelectionToolbar: ({ isVisible, onAddAsContext }: { isVisible: boolean; onAddAsContext?: unknown }) => {
    state.selectionVisible = isVisible && !!onAddAsContext;
    return null;
  },
}));
vi.mock('@/components/crepe', () => ({
  CrepeEditor: ({ defaultValue, onReady, onChange, onDocumentChange, readonly }: any) => {
    const content = React.useRef(defaultValue);
    const latest = React.useRef({ onChange, onDocumentChange, readonly });
    latest.current = { onChange, onDocumentChange, readonly };
    state.readonly = readonly;
    React.useEffect(() => {
      const ready = () => onReady({
        getMarkdown: () => content.current,
        setMarkdown: (markdown: string) => {
          content.current = markdown;
          latest.current.onDocumentChange(); latest.current.onChange(markdown);
          return true;
        },
        isReadonly: () => latest.current.readonly,
        getCrepe: () => null, focus: vi.fn(),
      });
      if (state.deferReady) state.fireReady = ready;
      else ready();
    }, [onReady]);
    return <textarea aria-label="test note editor" readOnly={readonly} defaultValue={defaultValue}
      onChange={(event) => {
        content.current = event.target.value;
        latest.current.onDocumentChange();
        latest.current.onChange(content.current);
      }} />;
  },
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => command === 'notes_history_list' ? { items: [], next_cursor: null } : null),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
// Share the configured react-i18next mock's locale, namespace lookup and interpolation.
// Keep t stable: a new function per render recreates the host editor API.
vi.mock('@/i18n', async () => ({ default: (await import('../../../tests/ct/mocks/react-i18next')).i18n }));

import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n';
import { NotesCrepeEditor } from './NotesCrepeEditor';
import { useAIReview } from './aiReview';
import { aiReviewSessionKey, storeAIReviewSession } from './aiReviewModel';
import { fullDocumentRecoveryStore } from './fullDocument';
import { noteHostCoordinator } from './noteHostCoordinator';
import { publishNotesFindQuery, clearPendingNotesFindQueriesForTests } from '@/events/notesFindQuery';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(invoke).mockImplementation(async (command, args: any) => {
    if (command === 'notes_get_format') return { note_id: args.noteId, content_format: 'markdown-legacy', format_version: 1, serializer_version: 'markdown-v1', required_capabilities: [] };
    return command === 'notes_history_list' ? { items: [], next_cursor: null } : null;
  });
  state.selectionVisible = false;
  state.readonly = false;
  state.templateProps = null;
  state.aiReviewOverrides = {};
  state.autoFocusTitle = [];
  state.deferReady = false;
  state.fireReady = null;
  storeAIReviewSession(aiReviewSessionKey('host-note'), null);
  fullDocumentRecoveryStore().clear();
  clearPendingNotesFindQueriesForTests();
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
    matches: /min-width|prefers-reduced-motion/.test(query), media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, width: 1024, height: 768, right: 1024, bottom: 768, toJSON: () => ({}),
  });
});

describe('notes host reliability wiring', () => {
  it('recovers the final local version on reopen after an in-flight save hits a conflict', async () => {
    const id = 'conflict-reopen';
    const drafts = new Map<string, unknown>();
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === 'notes_get_format') return { note_id: args.noteId, content_format: 'markdown-legacy', format_version: 1, serializer_version: 'markdown-v1', required_capabilities: [] };
      if (command === 'notes_state_list' && args.request.type === 'draft') return [...drafts.values()];
      if (command === 'notes_state_put' && args.request.type === 'draft') {
        const row = { ...args.request, deleted: false, revision: 1 };
        drafts.set(row.key, row);
        return row;
      }
      return null;
    });
    let reject!: (error: Error) => void;
    const save = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    const first = render(<NotesCrepeEditor noteId={id} initialContent="base" onSave={save} />);
    const editor = await screen.findByRole('textbox', { name: 'test note editor' });
    fireEvent.change(editor, { target: { value: 'sent earlier' } });
    let pending!: Promise<void>;
    act(() => { pending = noteHostCoordinator.get(id)!.api.flushPendingSave!(); });
    fireEvent.change(editor, { target: { value: 'latest local text' } });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('notes:content-conflict', {
        detail: { noteId: id, mineContent: 'latest local text', serverContent: 'remote', restoreMine: vi.fn() },
      }));
      window.dispatchEvent(new CustomEvent('notes:external-updated', {
        detail: { noteId: id, force: true, content: 'remote' },
      }));
      reject(Object.assign(new Error('conflict'), { isNoteConflict: true }));
      await expect(pending).rejects.toThrow('conflict');
    });
    first.unmount();
    fullDocumentRecoveryStore().clear();
    render(<NotesCrepeEditor noteId={id} initialContent="remote" />);
    fireEvent.click(await screen.findByRole('button', { name: '查看草稿 1' }));
    expect(screen.getByText('latest local text')).toBeInTheDocument();
    expect(noteHostCoordinator.get(id)!.api.getFullDocument().markdown).toBe('remote');
  });

  it('leaves the comparison and recovery choices available when the host rejects a restore', async () => {
    render(<NotesCrepeEditor noteId="stale" initialContent="remote" />);
    await screen.findByRole('textbox', { name: 'test note editor' });
    const restoreMine = vi.fn(() => false);
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:content-conflict', {
        detail: { noteId: 'stale', mineContent: 'mine', serverContent: 'remote', restoreMine },
      }));
    });
    const compare = screen.getByRole('button', { name: /对比|Compare/, expanded: false });
    fireEvent.click(compare);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:editor.conflict_restore_mine') }));
    expect(restoreMine).toHaveBeenCalledOnce();
    expect(compare).toHaveAttribute('aria-expanded', 'true');
    expect(compare).toBeInTheDocument();
    expect(screen.getByRole('button', { name: i18n.t('notes:editorV2.conflict_keep_both') })).toBeEnabled();
  });

  it('does not overwrite an edit made after the conflict with either stale resolution', async () => {
    const save = vi.fn(async (_text: string) => {});
    const restoreMine = vi.fn();
    const original = 'top\n\nbottom';
    const remote = 'top\n\nremote';
    render(<NotesCrepeEditor noteId="edited" initialContent={remote} onSave={save} />);
    const editor = await screen.findByRole('textbox', { name: 'test note editor' });
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:content-conflict', {
        detail: { noteId: 'edited', mineContent: 'mine\n\nbottom', serverContent: remote, baseContent: original, restoreMine },
      }));
    });
    fireEvent.change(editor, { target: { value: 'new input' } });
    fireEvent.click(screen.getByTestId('notes-conflict-apply-merged'));
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:editor.conflict_restore_mine') }));
    expect(restoreMine).not.toHaveBeenCalled();
    expect(screen.getByTestId('notes-conflict-apply-merged')).toBeEnabled();
    await act(async () => { await noteHostCoordinator.get('edited')!.api.flushPendingSave!(); });
    expect(save.mock.calls).toEqual([['new input']]);
  });

  it('routes a note conflict to its originating window and still accepts legacy broadcasts', async () => {
    const id = 'multi-window-conflict';
    const left = render(<NotesCrepeEditor noteId={id} initialContent="base" acrWindowId="left" />);
    const right = render(<NotesCrepeEditor noteId={id} initialContent="base" acrWindowId="right" />);
    await waitFor(() => expect(noteHostCoordinator.all([id])).toHaveLength(2));
    const restoreMine = vi.fn();
    const conflict = (windowId?: string, noteId = id) => act(() => {
      window.dispatchEvent(new CustomEvent('notes:content-conflict', {
        detail: { noteId, windowId, mineContent: 'mine', serverContent: 'remote', restoreMine },
      }));
    });
    const banners = () => [left, right].map(view => Boolean(view.container.querySelector('.notes-conflict-banner')));
    conflict('right', 'different-note');
    expect(banners()).toEqual([false, false]);
    conflict('right');
    expect(banners()).toEqual([false, true]);
    // The owner installs the remote snapshot after dispatching the conflict.
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:external-updated', {
        detail: { noteId: id, windowId: 'right', force: true, content: 'remote' },
      }));
    });
    const bodies = noteHostCoordinator.all([id]).map(entry => [entry.windowId, entry.api.getFullDocument().markdown]);
    expect(Object.fromEntries(bodies)).toEqual({ left: 'base', right: 'remote' });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:editor.conflict_restore_mine') }));
    expect(restoreMine).toHaveBeenCalledOnce();
    expect(banners()).toEqual([false, false]);
    conflict();
    expect(banners()).toEqual([true, true]);
  });

  it('consumes a cold library query and publishes full draft statistics and outline content', async () => {
    const tail = '\n\n## Tail heading\nTAIL-QUERY';
    const outline = vi.fn();
    window.addEventListener('notes:content-changed', outline);
    publishNotesFindQuery({ noteId: 'host-note', query: 'TAIL-QUERY' });
    const extendEditorApi = (api: CrepeEditorApi) => ({ ...api, getFullMarkdown: () => api.getMarkdown() + tail });
    try {
      render(<NotesCrepeEditor noteId="host-note" initialContent="Prefix" extendEditorApi={extendEditorApi}
        windowingState={{ enabled: true, loadedLineCount: 1, totalLineCount: 4, hasMore: true }} />);
      await waitFor(() => expect(screen.getByRole('textbox', { name: '查找' })).toHaveValue('TAIL-QUERY'));
      expect(screen.getByTestId('full-count')).toHaveTextContent(String(('Prefix' + tail).replace(/\s/g, '').length));
      fireEvent.change(screen.getByRole('textbox', { name: 'test note editor' }), { target: { value: 'Live draft' } });
      await waitFor(() => expect(outline.mock.calls.at(-1)?.[0].detail.content).toBe('Live draft' + tail));
      expect(screen.getByTestId('full-count')).toHaveTextContent(String(('Live draft' + tail).replace(/\s/g, '').length));
    } finally { window.removeEventListener('notes:content-changed', outline); }
  });
  it('keeps citation selection available in read-only mode', async () => {
    render(<NotesCrepeEditor noteId="host-note" initialContent="original" readOnly />);
    await waitFor(() => expect(state.selectionVisible).toBe(true));
    expect(state.readonly).toBe(true);
    expect(state.templateProps).toBeNull();
  });

  it('first Escape collapses AI review without leaving focus; IME Escape does neither', async () => {
    const { container } = render(<NotesCrepeEditor noteId="host-note" initialContent="original" onSave={async () => {}} />);
    const editor = await screen.findByRole('textbox', { name: 'test note editor' });
    act(() => editor.focus());
    fireEvent.keyDown(editor, { key: 'u', ctrlKey: true, shiftKey: true });
    const shell = container.querySelector('.notes-crepe-shell')!;
    expect(shell.getAttribute('data-focus-mode')).toBe('true');
    act(() => window.dispatchEvent(new CustomEvent('canvas:ai-edit-request', { detail: {
      requestId: 'host-request', noteId: 'host-note', operation: 'set', content: 'candidate',
    } })));
    await screen.findByRole('button', { name: '全部撤回' });
    fireEvent.compositionStart(editor);
    // Some WebViews omit isComposing on Escape: the host composition ref must also block it.
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '继续审阅' })).toBeNull();
    expect(shell.getAttribute('data-focus-mode')).toBe('true');
    fireEvent.compositionEnd(editor);
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '继续审阅' })).toBeTruthy();
    expect(shell.getAttribute('data-focus-mode')).toBe('true');
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(shell.getAttribute('data-focus-mode')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '继续审阅' }));
    expect(screen.getByRole('button', { name: '全部撤回' })).toBeTruthy();
  });

  it('opens the real history panel from the page menu and consumes Escape before focus mode', async () => {
    const { container } = render(<NotesCrepeEditor noteId="host-note" initialContent="original" />);
    const editor = await screen.findByRole('textbox', { name: 'test note editor' });
    act(() => editor.focus());
    fireEvent.keyDown(editor, { key: 'u', ctrlKey: true, shiftKey: true });
    const shell = container.querySelector('.notes-crepe-shell')!;
    expect(shell).toHaveAttribute('data-focus-mode', 'true');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // 历史版本属于页面级命令：从「页面」菜单进入
    fireEvent.click(screen.getByRole('button', { name: /更多笔记操作|More note actions/ }));
    fireEvent.click(await screen.findByRole('button', { name: /历史版本|Version history/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('notes_history_list', {
      noteId: 'host-note', cursor: null, limit: 30, pinnedOnly: false,
    }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(shell).toHaveAttribute('data-focus-mode', 'true');

    act(() => editor.focus());
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(shell).toHaveAttribute('data-focus-mode', 'false');
  });

  it('offers a persistent undo for a direct agent write and refuses it once the user edits again', async () => {
    const onSave = vi.fn(async (_markdown: string) => {});
    render(<NotesCrepeEditor noteId="agent-note" initialTitle="Agent note" initialContent="original" onSave={onSave} />);
    const editor = await screen.findByRole('textbox', { name: 'test note editor' });
    fireEvent.change(editor, { target: { value: 'AI rewrite' } });
    // AI 改写已经落盘，撤销必须把原文重新写回
    await waitFor(() => expect(onSave.mock.calls.at(-1)?.[0]).toBe('AI rewrite'), { timeout: 4000 });
    act(() => { window.dispatchEvent(new CustomEvent('notes:agent-applied', { detail: { noteId: 'agent-note', before: 'original', after: 'AI rewrite' } })); });
    const undo = await screen.findByRole('button', { name: /撤销本次修改|Undo this change/ });
    fireEvent.click(undo);
    await waitFor(() => expect(onSave.mock.calls.at(-1)?.[0]).toBe('original'), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByRole('button', { name: /撤销本次修改|Undo this change/ })).not.toBeInTheDocument());

    fireEvent.change(editor, { target: { value: 'AI again' } });
    act(() => { window.dispatchEvent(new CustomEvent('notes:agent-applied', { detail: { noteId: 'agent-note', before: 'original', after: 'AI again' } })); });
    fireEvent.change(editor, { target: { value: 'AI again + my edit' } });
    fireEvent.click(await screen.findByRole('button', { name: /撤销本次修改|Undo this change/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /撤销本次修改|Undo this change/ })).toBeDisabled());
  });

  it('passes the complete unsaved draft and revision from the template panel through the full-document save path', async () => {
    let hiddenTail = '\n\n## Hidden tail\nDo not truncate this section.\n';
    const onSave = vi.fn(async (_markdown: string) => {});
    const replaceFullMarkdown = vi.fn<NonNullable<CrepeEditorApi['replaceFullMarkdown']>>();
    const extendEditorApi = (api: CrepeEditorApi): CrepeEditorApi => {
      replaceFullMarkdown.mockImplementation(async (markdown) => {
        hiddenTail = '';
        api.setMarkdown(markdown);
        await api.flushPendingSave!();
        return true;
      });
      return { ...api, getFullMarkdown: () => api.getMarkdown() + hiddenTail, replaceFullMarkdown };
    };
    render(<NotesCrepeEditor noteId="host-note" initialTitle="Full draft title" initialContent="Loaded prefix"
      onSave={onSave} extendEditorApi={extendEditorApi}
      windowingState={{ enabled: true, loadedLineCount: 1, totalLineCount: 5, hasMore: true }} />);
    await waitFor(() => expect(state.templateProps?.documentHost).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:toolbar.page_actions', 'More note actions') }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:toolbar.note_templates', 'Note templates') }));
    expect(state.templateProps?.open).toBe(true);
    expect(state.templateProps?.disabled).toBe(false);
    const host = state.templateProps!.documentHost!;
    expect(host.variables).toEqual({ title: 'Full draft title', locale: 'zh-CN' });
    const initial = host.getDocument();
    expect(initial.markdown).toBe('Loaded prefix' + hiddenTail);

    fireEvent.change(screen.getByRole('textbox', { name: 'test note editor' }), { target: { value: 'Unsaved prefix' } });
    const draft = host.getDocument();
    expect(draft).toEqual({ noteId: 'host-note', revision: expect.any(Number), markdown: 'Unsaved prefix' + hiddenTail });
    expect(draft.revision).toBeGreaterThan(initial.revision);
    expect(onSave).not.toHaveBeenCalled();

    // Same bytes with an obsolete revision must still fail, before the owning view writes.
    await act(async () => {
      await expect(host.replaceDocument('Stale template', { ...draft, revision: initial.revision }))
        .rejects.toThrow(i18n.t('notes:fullDocument.errors.baseline_changed'));
    });
    expect(replaceFullMarkdown).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();

    const replacement = draft.markdown + '\n## Applied template\n';
    await act(async () => { await expect(host.replaceDocument(replacement, draft)).resolves.toMatchObject({ noteId: draft.noteId, markdown: replacement }); });
    expect(replaceFullMarkdown).toHaveBeenCalledExactlyOnceWith(replacement, { expectedMarkdown: draft.markdown, baseline: draft });
    expect(onSave).toHaveBeenCalledExactlyOnceWith(replacement);
    const saved = host.getDocument();
    expect(saved.markdown).toBe(replacement);
    expect(saved.revision).toBeGreaterThan(draft.revision);
  });

  it('removes template replacement in reading mode and rejects a previously captured documentHost', async () => {
    const onSave = vi.fn(async () => {});
    render(<NotesCrepeEditor noteId="host-note" initialContent="original" onSave={onSave} />);
    await waitFor(() => expect(state.templateProps?.documentHost).toBeDefined());
    const host = state.templateProps!.documentHost!;
    const baseline = host.getDocument();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:toolbar.reading_mode') }));
    expect(state.readonly).toBe(true);
    expect(state.templateProps?.disabled).toBe(true);
    expect(state.templateProps?.documentHost).toBeUndefined();
    expect(state.templateProps?.open).toBe(false);

    await act(async () => {
      await expect(host.replaceDocument('Forbidden replacement', baseline))
        .rejects.toThrow(i18n.t('notes:fullDocument.errors.read_only'));
    });
    expect(host.getDocument()).toEqual(baseline);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('blocks stale autosave in every mounted instance after a committed update fails to refresh', async () => {
    const saveA = vi.fn(async () => {}), saveB = vi.fn(async () => {});
    const refreshA = vi.fn(async () => {});
    const refreshB = vi.fn(async () => { throw new Error('refresh B failed'); });
    const extendA = (api: CrepeEditorApi) => ({ ...api, refreshDocumentFromDisk: refreshA });
    const extendB = (api: CrepeEditorApi) => ({ ...api, refreshDocumentFromDisk: refreshB });
    render(<><NotesCrepeEditor noteId="multi-note" initialContent="original" acrWindowId="multi-a" onSave={saveA} extendEditorApi={extendA} />
      <NotesCrepeEditor noteId="multi-note" initialContent="original" acrWindowId="multi-b" onSave={saveB} extendEditorApi={extendB} /></>);
    await waitFor(() => expect(noteHostCoordinator.all(['multi-note'])).toHaveLength(2));
    const entries = noteHostCoordinator.all(['multi-note']);
    await act(async () => {
      await expect(noteHostCoordinator.withLockedNotes(['multi-note'], async () => {
        await noteHostCoordinator.flushPendingSaves(['multi-note']);
        noteHostCoordinator.invalidateNotes(['multi-note']);
        await noteHostCoordinator.refreshNotes(['multi-note']);
      })).rejects.toThrow('refresh B failed');
    });
    const failed = entries.find(entry => entry.windowId === 'multi-b')!;
    await expect(failed.api.flushPendingSave!()).rejects.toThrow('笔记操作尚未完成');
    expect(saveB).not.toHaveBeenCalled();
    expect(screen.getAllByRole('textbox', { name: 'test note editor' })[1]).toHaveAttribute('readonly');
    expect(screen.getByText('refresh B failed')).toBeInTheDocument();
  });

  it('offers slowly hydrated drafts without overwriting text typed during hydration', async () => {
    let resolveDrafts!: (value: unknown) => void;
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === 'notes_get_format') return { note_id: args.noteId, content_format: 'markdown-legacy', format_version: 1, serializer_version: 'markdown-v1', required_capabilities: [] };
      return command === 'notes_state_list' && args?.request?.type === 'draft'
        ? new Promise(resolve => { resolveDrafts = resolve; }) : null;
    });
    let api: CrepeEditorApi | null = null;
    render(<NotesCrepeEditor noteId="hydrate-note" initialContent="saved" onEditorReady={value => { api = value; }} />);
    await waitFor(() => expect(api).not.toBeNull());
    fireEvent.change(screen.getByRole('textbox', { name: 'test note editor' }), { target: { value: 'new live draft' } });
    await act(async () => { resolveDrafts([{ note_id: 'hydrate-note', type: 'draft', key: 'old', revision: 1, deleted: false,
      value: { markdown: 'old recovery', error: 'prior failure', window_id: 'old-window' } }]); });
    expect(api!.getFullDocument!().markdown).toBe('new live draft');
    fireEvent.click(screen.getByRole('button', { name: '查看草稿 1' }));
    expect(screen.getByText('prior failure')).toBeInTheDocument();
    expect(api!.getFullDocument!().markdown).toBe('new live draft');
    vi.mocked(invoke).mockResolvedValue(null);
  });

  it('routes each recovery choice and persistence retry to useAIReview with the owning note and window', async () => {
    const restoreCandidate = vi.fn(async (_id?: string) => {});
    const retryPersistence = vi.fn(async () => {});
    const options = [
      { id: 'candidate-a', windowId: 'old-window-a', createdAt: Date.UTC(2026, 8, 20, 9) },
      { id: 'candidate-b', windowId: 'old-window-b', createdAt: Date.UTC(2026, 8, 21, 10) },
    ];
    state.aiReviewOverrides = { recoveryOptions: options, persistenceStatus: 'error', persistenceError: 'Persistence failed', restoreCandidate, retryPersistence };
    const props = { noteId: 'host-note', initialContent: 'original', acrWindowId: 'host-window' };
    const { rerender } = render(<NotesCrepeEditor {...props} />);
    await waitFor(() => expect(useAIReview).toHaveBeenLastCalledWith({
      noteId: 'host-note', windowId: 'host-window', enabled: true,
      editorApi: expect.objectContaining({ getFullDocument: expect.any(Function), replaceFullDocument: expect.any(Function) }),
      host: { acquireReviewLease: expect.any(Function), resolveScope: expect.any(Function), saveAs: expect.any(Function), applyDocument: expect.any(Function) },
    }));
    expect(screen.getByRole('alert')).toHaveTextContent('Persistence failed');
    const recoveryButton = (index: number) => screen.getByRole('button', {
      name: i18n.t('notes:aiReview.restore_candidate', { index: index + 1, date: new Date(options[index].createdAt).toLocaleString() }),
    });
    fireEvent.click(recoveryButton(1));
    fireEvent.click(recoveryButton(0));
    expect(restoreCandidate.mock.calls).toEqual([['candidate-b'], ['candidate-a']]);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:retry') }));
    expect(retryPersistence).toHaveBeenCalledExactlyOnceWith();

    state.aiReviewOverrides.persistenceStatus = 'loading';
    rerender(<NotesCrepeEditor {...props} />);
    expect(recoveryButton(0)).toBeDisabled();
    expect(recoveryButton(1)).toBeDisabled();
    const retry = screen.getByRole('button', { name: i18n.t('common:retry') });
    expect(retry).toBeDisabled();
    fireEvent.click(recoveryButton(0));
    fireEvent.click(retry);
    expect(restoreCandidate).toHaveBeenCalledTimes(2);
    expect(retryPersistence).toHaveBeenCalledTimes(1);

    const choices = [recoveryButton(0), recoveryButton(1)];
    state.aiReviewOverrides = { ...state.aiReviewOverrides, persistenceStatus: 'saving', recoveryOptions: [] };
    rerender(<NotesCrepeEditor {...props} />);
    choices.forEach((choice) => expect(choice).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: i18n.t('common:retry') })).toBeDisabled();

    state.aiReviewOverrides = { ...state.aiReviewOverrides, persistenceStatus: 'saved', persistenceError: undefined };
    rerender(<NotesCrepeEditor {...props} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: i18n.t('common:retry') })).not.toBeInTheDocument();
  });
});

// Rust 版：新建笔记先聚焦标题，约 80ms 后正文编辑器就绪又把焦点抢走，用户紧接着打字会落进正文。
describe('RF-W09-new-note-title-focus: new note title focus waits for the body editor', () => {
  it('asks the header to focus the title only after the body editor is ready', async () => {
    state.deferReady = true;
    render(<NotesCrepeEditor noteId="host-note" initialContent="" />);
    await waitFor(() => expect(state.fireReady).not.toBeNull());
    expect(state.autoFocusTitle.length).toBeGreaterThan(0);
    expect(state.autoFocusTitle).not.toContain(true);

    act(() => state.fireReady?.());
    await waitFor(() => expect(state.autoFocusTitle.at(-1)).toBe(true));
  });

  it('does not ask for title focus when the note already has content', async () => {
    render(<NotesCrepeEditor noteId="host-note" initialContent="Body" />);
    await waitFor(() => expect(screen.getByTestId('full-count')).toBeInTheDocument());
    expect(state.autoFocusTitle).not.toContain(true);
  });
});
