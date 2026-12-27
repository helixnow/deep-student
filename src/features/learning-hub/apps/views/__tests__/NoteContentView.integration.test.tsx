import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACK_PRIORITY, handleAndroidBack, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { MobileResourceMenuContext } from '@/components/layout/MobileResourceMenuContext';
import type { DstuNode } from '@/dstu';
import { VfsError, VfsErrorCode } from '@/shared/result';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  getContent: vi.fn(),
  setMetadata: vi.fn(),
  update: vi.fn(),
  search: vi.fn(),
  invoke: vi.fn(),
  loadLineWindow: vi.fn(async () => 120),
  renameSync: vi.fn(async (_request: unknown) => ({
    scanFailed: false,
    updatedSources: 1,
    rewrittenLinks: 1,
    skippedDirtySources: 0,
    failedSources: 0,
    truncated: false,
  })),
  requestIntent: vi.fn(),
  isMobile: false,
  editorProps: null as any,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    get: mocks.get,
    getContent: mocks.getContent,
    setMetadata: mocks.setMetadata,
    update: mocks.update,
    search: mocks.search,
    watch: () => () => {},
  },
  updatedAtToVersionToken: (ms: number | null | undefined) =>
    typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined,
}));

vi.mock('@/features/notes/markdownWindowSettings', () => ({
  loadInitialLineWindowSetting: () => mocks.loadLineWindow(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/stores/systemStatusStore', () => ({
  useSystemStatusStore: Object.assign(
    (selector: (state: { maintenanceMode: boolean }) => unknown) => selector({ maintenanceMode: false }),
    { getState: () => ({ maintenanceMode: false }) },
  ),
}));

vi.mock('@/shared/notes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/notes')>();
  return {
    ...actual,
    syncWikiLinksAfterNoteRename: (req: unknown) => mocks.renameSync(req),
  };
});

vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => mocks.isMobile,
}));

vi.mock('@/components/layout', () => ({
  useMobileSubviewChrome: () => false,
}));

vi.mock('@/features/learning-hub/navigation/pendingLearningHubIntent', () => ({
  requestLearningHubIntent: (...args: unknown[]) => mocks.requestIntent(...args),
}));

vi.mock('@/features/notes/components/NoteGlyph', () => ({
  NoteGlyph: ({ noteId }: { noteId: string }) => <span data-testid={`glyph-${noteId}`} />,
}));

vi.mock('@/features/notes/NotesCrepeEditor', () => ({
  NotesCrepeEditor: (props: any) => {
    mocks.editorProps = props;
    return (
      <div className="notes-crepe-shell" data-note-id={props.noteId} data-testid="mock-crepe-editor">
        <div data-testid="mock-header-actions">{props.headerActions}</div>
        <div className="ProseMirror" tabIndex={0} data-testid="mock-prosemirror" />
      </div>
    );
  },
}));

vi.mock('@/features/notes/NotesContextPanel', () => ({
  NotesContextPanel: ({ beforeOutline }: { beforeOutline?: React.ReactNode }) => (
    <div data-testid="mock-context-panel">{beforeOutline}</div>
  ),
}));

vi.mock('@/features/notes/components/NoteLearningPropertiesSection', () => ({
  NoteLearningPropertiesSection: () => <div data-testid="mock-learning-props" />,
}));

import { UnifiedAppPanel } from '../../UnifiedAppPanel';
import NoteContentView, { resetNoteContentViewSettingCacheForTests } from '../NoteContentView';

const ok = <T,>(value: T) => ({ ok: true as const, value });

function makeNode(overrides: Partial<DstuNode> = {}): DstuNode {
  return {
    id: 'note_cur',
    sourceId: overrides.id ?? 'note_cur',
    path: '/folder_a/note_cur',
    type: 'note',
    name: '线性代数讲义',
    createdAt: 1000,
    updatedAt: 2000,
    metadata: { tags: ['高数', '_system:pinned'] },
    ...overrides,
  };
}

describe('NoteContentView integration — barrel diet, IPC waterfall, backlinks & find-in-page, rename sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNoteContentViewSettingCacheForTests();
    mocks.isMobile = false;
    mocks.editorProps = null;
    mocks.get.mockImplementation(async (path: string) => ok(makeNode({ path })));
    mocks.getContent.mockImplementation(async (path: string) => {
      if (path === '/note_src') {
        return ok('课前请先预习 [[线性代数讲义#特征值]] 的定义与性质。');
      }
      return ok('正文关联 [[矩阵分解]] 与未创建笔记 [[奇异值推导]]。\n');
    });
    mocks.setMetadata.mockResolvedValue(ok(undefined));
    mocks.search.mockResolvedValue(ok([]));
    mocks.invoke.mockRejectedValue(new Error('tauri unavailable in unit test'));
  });

  afterEach(() => {
    cleanup();
  });

  it('cuts static @/features/notes barrel imports, lazy-loads heavy side panels, and keeps zero Emoji', () => {
    const sourcePath = resolve(
      process.cwd(),
      'src/features/learning-hub/apps/views/NoteContentView.tsx',
    );
    const raw = readFileSync(sourcePath, 'utf8');
    const withoutComments = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

    const staticBarrelImport =
      /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]@\/features\/notes(?:\/index(?:\.tsx?)?)?['"]/m;
    const staticContextPanelImport =
      /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]@\/features\/notes\/NotesContextPanel['"]/m;
    const staticLearningPropsImport =
      /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]@\/features\/notes\/components\/NoteLearningPropertiesSection['"]/m;

    expect(staticBarrelImport.test(withoutComments)).toBe(false);
    expect(staticContextPanelImport.test(withoutComments)).toBe(false);
    expect(staticLearningPropsImport.test(withoutComments)).toBe(false);
    expect(withoutComments).toMatch(/React\.lazy\(\s*\(\)\s*=>\s*import\(\s*['"]@\/features\/notes\/NotesContextPanel['"]\s*\)/);
    expect(withoutComments).toMatch(/React\.lazy\(\s*\(\)\s*=>\s*import\(\s*['"]@\/features\/notes\/components\/NoteLearningPropertiesSection['"]\s*\)/);
    expect(/\p{Extended_Pictographic}/u.test(raw)).toBe(false);
  });

  it('routes owned and legacy links only while the standalone note is active', async () => {
    const node = makeNode();
    const view = render(<NoteContentView node={node} isActive />);
    const open = (source?: string) => fireEvent(window, new CustomEvent('DSTU_OPEN_NOTE', {
      detail: { noteId: 'note_other', source },
    }));
    open('note_tool_preview');
    open('pdf-selection');
    await waitFor(() => expect(mocks.requestIntent).toHaveBeenCalledTimes(1));
    expect(mocks.requestIntent).toHaveBeenCalledWith('learningHubOpenNote', {
      noteId: 'note_other', source: 'pdf-selection',
    });
    open();
    expect(mocks.requestIntent).toHaveBeenLastCalledWith('learningHubOpenNote', {
      noteId: 'note_other', source: 'wikilink',
    });
    view.rerender(<NoteContentView node={node} isActive={false} />);
    open('mention');
    view.rerender(<NoteContentView node={node} isActive hostWindowId="workbench" />);
    open('mention');
    expect(mocks.requestIntent).toHaveBeenCalledTimes(2);
  });

  it('scopes insert commands to the editable note and keeps independent focus owners', async () => {
    const view = render(<NoteContentView node={makeNode()} isActive hostWindowId="one" />);
    await screen.findByTestId('mock-crepe-editor');
    const api = { executeCommand: vi.fn(async (_id: string) => true), insertImageFromDevice: vi.fn(), isReadonly: vi.fn(() => false) };
    act(() => mocks.editorProps.onEditorReady(api));
    const insert = () => {
      fireEvent(window, new Event('NOTES_INSERT_MATH'));
      fireEvent(window, new Event('NOTES_INSERT_IMAGE'));
    };
    insert();
    expect(api.executeCommand.mock.calls[0][0]).toBe('math');
    api.isReadonly.mockReturnValue(true);
    insert();
    expect(api.executeCommand).toHaveBeenCalledTimes(1);
    expect(api.insertImageFromDevice).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('note-content-context-trigger'));
    const panel = () => view.container.querySelector('aside.notes-properties-panel');
    const focus = (ownerId: string, enabled: boolean, scopeId = 'one') =>
      fireEvent(window, new CustomEvent('notes:focus-mode-changed', { detail: { ownerId, enabled, scopeId } }));
    focus('A', true, 'two');
    expect(panel()).toBeInTheDocument();
    focus(' A ', true);
    focus(' ', true);
    focus('A', false);
    expect(panel()).toBeNull();
    focus('', false);
    expect(panel()).toBeInTheDocument();
  });

  it('keeps the editor and its draft across display path, title and breadcrumb changes', async () => {
    const panel = (dstuPath: string, title: string, folder?: string) => (
      <UnifiedAppPanel type="note" resourceId="note_cur" dstuPath={dstuPath} title={title} isActive
        noteBreadcrumbs={folder ? [{ id: 'folder', title: folder, type: 'folder' }] : undefined} />
    );
    const { rerender } = render(panel('/课程/讲义', '讲义'));
    const editor = await screen.findByTestId('mock-prosemirror');
    editor.textContent = '未保存段落';
    const loads = mocks.get.mock.calls.length;
    expect(mocks.editorProps.breadcrumbs[0].title).toBe('课程');
    rerender(panel('/归档/讲义', '讲义'));
    expect(mocks.editorProps.breadcrumbs[0].title).toBe('归档');
    expect(screen.getByTestId('mock-prosemirror')).toBe(editor);
    rerender(panel('/归档/讲义', '新标题'));
    expect(mocks.editorProps.initialTitle).toBe('新标题');
    rerender(panel('/归档/讲义', '新标题', '工作区'));
    expect(mocks.editorProps.breadcrumbs[0].title).toBe('工作区');
    expect(screen.getByTestId('mock-prosemirror')).toBe(editor);
    expect(editor.textContent).toBe('未保存段落');
    expect(mocks.get).toHaveBeenCalledTimes(loads);
    expect(mocks.getContent.mock.calls).toEqual([['/note_cur']]);
  });

  it('collapses open/switch IPC waterfall by running OCC snapshot concurrently with cached line window setting and avoiding prop-echo reloads', async () => {
    const nodeA = makeNode({ id: 'note_1', path: '/note_1', name: 'Note 1', updatedAt: 1000 });
    const { rerender } = render(<NoteContentView node={nodeA} isActive />);

    await screen.findByTestId('mock-crepe-editor');
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.getContent).toHaveBeenCalledTimes(1);
    expect(mocks.loadLineWindow).toHaveBeenCalledTimes(1);

    // Same noteId with updated metadata/name from parent echo should NOT re-fetch content
    rerender(<NoteContentView node={{ ...nodeA, name: 'Note 1 Renamed', updatedAt: 1500 }} isActive />);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.getContent).toHaveBeenCalledTimes(1);

    // Switching to another note reuses cached line-window setting within the mounted view
    const nodeB = makeNode({ id: 'note_2', path: '/note_2', name: 'Note 2', updatedAt: 2000 });
    rerender(<NoteContentView node={nodeB} isActive />);
    await waitFor(() => expect(mocks.editorProps?.noteId).toBe('note_2'));
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.getContent).toHaveBeenCalledTimes(2);
    expect(mocks.loadLineWindow).toHaveBeenCalledTimes(1);
  });

  it('forces fresh dstu.get + dstu.getContent when retrying after a load error', async () => {
    mocks.getContent.mockResolvedValueOnce({
      ok: false,
      error: new VfsError(VfsErrorCode.UNKNOWN, 'disk read failed'),
    });

    const node = makeNode();
    render(<NoteContentView node={node} isActive />);

    const retryBtn = await screen.findByRole('button', { name: '重试' });
    expect(mocks.get).toHaveBeenCalledTimes(1);

    fireEvent.click(retryBtn);
    await screen.findByTestId('mock-crepe-editor');
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.getContent).toHaveBeenCalledTimes(2);
  });

  it('uses labelled icon buttons for standalone mobile previews outside a resource menu', async () => {
    mocks.isMobile = true;
    render(<NoteContentView node={makeNode()} isActive />);
    await screen.findByTestId('mock-crepe-editor');
    for (const action of ['find', 'backlinks', 'context']) {
      const control = screen.getByTestId(`note-content-${action}-trigger`);
      expect(control).toHaveRole('button');
      expect(control).toHaveAccessibleName();
      expect(control.textContent).toBe('');
    }
  });

  it('exposes Find-in-Page and Backlinks menu items on mobile, supports Android back dismissal, and navigates on backlink click', async () => {
    mocks.isMobile = true;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'notes_get_backlinks') {
        return [
          {
            sourceId: 'note_src',
            sourceTitle: '高等代数总复习',
            heading: '特征值',
            alias: null,
            position: 21,
            sourceUpdatedAt: new Date(3000).toISOString(),
          },
        ];
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const keySpy = vi.fn();
    const viewBack = vi.fn(() => true);
    const unregisterView = registerBackHandler(viewBack, BACK_PRIORITY.view);

    try {
      render(
        <MobileResourceMenuContext.Provider value={{ element: document.createElement('div'), close: vi.fn() }}>
          <NoteContentView node={makeNode()} isActive />
        </MobileResourceMenuContext.Provider>,
      );
      await screen.findByTestId('mock-crepe-editor');
      const proseSurface = screen.getByTestId('mock-prosemirror');
      proseSurface.addEventListener('keydown', keySpy);

      // 1) Find-in-page trigger dispatches Ctrl+F onto focused editor surface
      const findTrigger = screen.getByTestId('note-content-find-trigger');
      expect(findTrigger).toHaveAttribute('role', 'menuitem');
      fireEvent.click(findTrigger);
      expect(keySpy).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'f', ctrlKey: true }),
      );

      // 2) Backlinks trigger opens DsDialog with incoming backlinks & unresolved ghost links
      const backlinksTrigger = screen.getByTestId('note-content-backlinks-trigger');
      fireEvent.click(backlinksTrigger);

      const incomingButton = await screen.findByRole('button', { name: /高等代数总复习/ });
      expect(incomingButton).toBeInTheDocument();
      expect(screen.getByText('[[奇异值推导]]')).toBeInTheDocument();

      // 3) Android hardware back closes the backlinks dialog first without invoking view back
      act(() => {
        expect(handleAndroidBack()).toBe(true);
      });
      expect(viewBack).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });

      // 4) Re-open and click incoming backlink -> closes dialog and navigates via learningHubOpenNote
      fireEvent.click(backlinksTrigger);
      const reopenedIncoming = await screen.findByRole('button', { name: /高等代数总复习/ });
      fireEvent.click(reopenedIncoming);

      await waitFor(() => {
        expect(mocks.requestIntent).toHaveBeenCalledWith('learningHubOpenNote', {
          noteId: 'note_src',
          source: 'wikilink',
        });
      });
      proseSurface.removeEventListener('keydown', keySpy);
    } finally {
      unregisterView();
    }
  });

  it('keeps block IDs out of mobile snippets while routing incoming labels and outgoing blocks', async () => {
    const { consumeNotesHeadingTarget } = await import('@/features/notes/headingTargetBridge');
    const { consumeNotesFindRequest } = await import('@/events/notesFindQuery');
    mocks.isMobile = true;
    const prefix = '参考 [[课程#定义]]\n\n<br />\n\n<!-- ds:block-id=blk_origin -->\n\n';
    const body = prefix + '[证据](ds-block://note/note_cur#blk_current) [[目标|别名]]';
    mocks.getContent.mockImplementation(async (path: string) => ok(path === '/note_src'
      ? body : '[出处](ds-block://note/note_course#blk_source)'));
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'notes_get_outgoing_links') return [{
        targetId: 'note_course', targetTitle: '改名后的课程', heading: '^blk_source', alias: '出处', position: 0,
        linkType: 'noteref', resolved: true,
      }];
      if (cmd === 'notes_get_backlinks') return [{
        sourceId: 'note_src', sourceTitle: '引用文章', heading: '^blk_current', alias: '证据',
        position: new TextEncoder().encode(prefix).length, sourceUpdatedAt: new Date(3000).toISOString(),
      }];
      throw new Error('unused');
    });
    render(<NoteContentView node={makeNode()} isActive />);
    await screen.findByTestId('mock-crepe-editor');
    const trigger = screen.getByTestId('note-content-backlinks-trigger');
    fireEvent.click(trigger);
    const source = await screen.findByRole('button', { name: /引用文章/ });
    expect(source).toHaveTextContent('参考 课程#定义 证据 别名');
    expect(screen.getByRole('dialog').textContent).not.toMatch(/\[\[|<br|ds-block|blk_|block-id/);
    fireEvent.click(source);
    expect(consumeNotesFindRequest('note_src')).toMatchObject({ query: '证据' });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: /改名后的课程/ }));
    expect(consumeNotesHeadingTarget('note_course')).toBe('^blk_source');
  });

  it('locates the incoming URI in its source instead of publishing the destination heading', async () => {
    const { consumeNotesHeadingTarget } = await import('@/features/notes/headingTargetBridge');
    const { consumeNotesFindRequest } = await import('@/events/notesFindQuery');
    const source = 'note_route';
    const prefix = '📘见 [课文](';
    mocks.getContent.mockImplementation(async (path: string) => ok(path === '/note_route'
      ? prefix + 'note://note_cur#章节) 后文' : '[[线代#导论]]'));
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'notes_get_outgoing_links') return [{
        targetId: 'note_course', targetTitle: '数学课程', heading: '导论', alias: null, position: 0,
        linkType: 'wikilink', resolved: true,
      }];
      if (cmd === 'notes_get_backlinks') return [{
        sourceId: source, sourceTitle: '课后练习', heading: '章节', alias: '课文',
        position: new TextEncoder().encode(prefix).length, sourceUpdatedAt: new Date(3000).toISOString(),
      }];
      throw new Error('unused');
    });
    render(<NoteContentView node={makeNode()} isActive />);
    await screen.findByTestId('mock-crepe-editor');
    const trigger = screen.getByTestId('note-content-backlinks-trigger');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: /课后练习/ }));
    expect(consumeNotesHeadingTarget(source)).toBeNull();
    expect(consumeNotesFindRequest(source)).toMatchObject({ noteId: source, query: '课文' });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: /数学课程/ }));
    expect(consumeNotesHeadingTarget('note_course')).toBe('导论');
  });

  it('triggers syncWikiLinksAfterNoteRename only on committed title changes and preserves sync across note-switch flush', async () => {
    const nodeA = makeNode({ id: 'note_a', path: '/note_a', name: 'Old Lecture' });
    const nodeB = makeNode({ id: 'note_b', path: '/note_b', name: 'Next Lecture' });
    mocks.get.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === '/note_a' ? nodeA : nodeB,
    }));

    const { rerender } = render(<NoteContentView node={nodeA} isActive />);
    await screen.findByTestId('mock-crepe-editor');

    // No-op commit with identical trimmed title does zero IPC & zero rename sync
    await act(async () => {
      await mocks.editorProps.onTitleChange('  Old Lecture  ');
    });
    expect(mocks.setMetadata).not.toHaveBeenCalled();
    expect(mocks.renameSync).not.toHaveBeenCalled();

    // Simulate note-switch flush: capture note_a's onTitleChange before switching to note_b
    const commitNoteATitle = mocks.editorProps.onTitleChange as (title: string) => Promise<void>;
    rerender(<NoteContentView node={nodeB} isActive />);
    await waitFor(() => expect(mocks.editorProps?.noteId).toBe('note_b'));

    await act(async () => {
      await commitNoteATitle('Renamed Lecture');
    });

    expect(mocks.setMetadata).toHaveBeenCalledWith(
      '/note_a',
      { title: 'Renamed Lecture' },
      expect.any(String),
    );
    await waitFor(() => {
      expect(mocks.renameSync).toHaveBeenCalledTimes(1);
    });
    expect(mocks.renameSync).toHaveBeenCalledWith(
      expect.objectContaining({
        noteId: 'note_a',
        oldTitle: 'Old Lecture',
        newTitle: 'Renamed Lecture',
      }),
    );
    // Active view remains note_b's title without cross-note state pollution
    expect(mocks.editorProps.initialTitle).toBe('Next Lecture');
  });
});
