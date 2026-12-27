import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { consumeNotesFindRequest, publishNotesFindQuery } from '@/events/notesFindQuery';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editorViewCtx, parserCtx } from '@milkdown/kit/core';
import { TextSelection } from '@milkdown/prose/state';
import { startExcerptDrag } from '@/ui-kernel/services/excerpt-dnd';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { readCrepeLinkHref } from '@/components/crepe/crepeViewAccess';
import { vfsFileApi, type UploadFileResult } from '@/api/vfsFileApi';
import type { FullDocumentSearchApi } from './fullDocument';
import { createMarkdownWindow, composeWindowedSave } from './markdownWindow';
import { aiReviewSessionKey, readAIReviewSession, storeAIReviewSession } from './aiReviewModel';
import { clearPendingNotesQuoteTargetsForTests, publishNotesQuoteTarget } from './quoteTarget';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), get: vi.fn(), metadata: vi.fn(), copy: vi.fn(async () => true), export: vi.fn(async () => ({ canceled: false, path: '/test.md' })) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({ useTauriDragAndDrop: () => ({ isDragging: false }) }));
vi.mock('@/features/generative-ui/components/GenerativeUIPanel', () => ({ GenerativeUIPanel: () => null }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: mocks.copy }));
vi.mock('@/utils/fileManager', () => ({ fileManager: { saveTextFile: mocks.export } }));
vi.mock('@/dstu', () => ({ dstu: { get: mocks.get, setMetadata: mocks.metadata, watch: () => () => {}, list: async () => ({ ok: true, value: [] }) },
  updatedAtToVersionToken: (value: number) => new Date(value).toISOString() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/i18n', async () => ({ default: (await import('../../../tests/ct/mocks/react-i18next')).i18n }));
import { NotesCrepeEditor } from './NotesCrepeEditor';
import { NotesChromeSlotContext } from './notesChromeSlot';
import i18n from '@/i18n';

let api: FullDocumentSearchApi | null = null;
const onReady = (value: unknown) => { api = value as FullDocumentSearchApi | null; };
const format = (noteId: string) => ({ note_id: noteId, content_format: 'markdown-legacy', format_version: 1, serializer_version: 'markdown-v1', required_capabilities: [], updated_at: '2026-09-22T00:00:00.000Z' });
const node = (props: Record<string, unknown> = {}) => ({ id: 'note_host', type: 'note', path: '/note_host', name: 'Host', updatedAt: Date.UTC(2026, 8, 22), metadata: { props } });
beforeEach(() => {
  api = null; vi.clearAllMocks(); storeAIReviewSession(aiReviewSessionKey('note_host'), null);
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'notes_get_format') return format(args.noteId);
    if (command === 'notes_state_list') return [];
    if (command === 'notes_state_put') return { ...args.request, revision: 1, deleted: false };
    if (command === 'notes_state_delete') return { ...args.request, revision: 2, deleted: true };
    return null;
  });
  mocks.get.mockResolvedValue({ ok: true, value: node() });
  mocks.metadata.mockResolvedValue({ ok: true, value: null });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1024);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(768);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1024, 768));
  vi.mocked(window.matchMedia).mockImplementation(query => ({ matches: /min-width|prefers-reduced-motion/.test(query), media: query,
    onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }));
});
afterEach(async () => { cleanup(); await new Promise(resolve => setTimeout(resolve, 0)); });
async function mount(markdown: string, onSave = vi.fn(async (_text: string) => {})) {
  const result = render(<NotesCrepeEditor noteId="note_host" initialContent={markdown} initialTitle="Host" onEditorReady={onReady} onSave={onSave} />);
  await waitFor(() => expect(api?.getCrepe()).toBeTruthy(), { timeout: 4000 });
  return { ...result, onSave };
}
function select(text: string) {
  const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
  let from = -1;
  view.state.doc.descendants((node, pos) => { if (node.isText && node.text?.includes(text)) from = pos + node.text.indexOf(text); });
  expect(from).toBeGreaterThanOrEqual(0);
  act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, from + text.length))));
}
/** 模板库对话框：预置一个个人模板，打开后选中它（打开即捕获文档基线与插入点） */
async function openPersonalTemplate(markdown: string, learningPreset?: Record<string, string>) {
  localStorage.setItem('notes.personalTemplates.v1', JSON.stringify([{ id: 'personal:it', title: 'IT template', summary: '', markdown, revision: 1, ...(learningPreset ? { learningPreset } : {}) }]));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:toolbar.page_actions', 'More note actions') }));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:toolbar.note_templates', 'Note templates') }));
  fireEvent.click(await screen.findByRole('button', { name: 'IT template' }));
  expect(screen.queryAllByRole('alert').map(el => el.textContent)).toEqual([]);
}
async function previewTemplate(text: string) {
  await openPersonalTemplate(text);
  await screen.findByRole('button', { name: '插入当前位置' });
}
async function dropCue(text: string, imageDataUrl?: string, target?: Element, clientY = 15) {
  const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
  // onReady provides the view before React runs the drop registration effect.
  await waitFor(() => expect(view.dom.closest('.notes-editor-content')?.getAttribute('data-ds-excerpt-drop')).toBe('idle'));
  vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0 });
  const formats = new Map<string, string>();
  const dataTransfer = {
    setData: (key: string, value: string) => formats.set(key, value),
    getData: (key: string) => formats.get(key) ?? '',
    get types() { return [...formats.keys()]; },
    files: [],
  } as unknown as DataTransfer;
  startExcerptDrag({ dataTransfer }, {
    excerptKind: imageDataUrl ? 'region-image' : 'transcript-cue', text, sourceTitle: 'Commute',
    imageDataUrl, anchor: { kind: 'media', resourceId: 'audio', startMs: 49000, quote: text },
  });
  expect(dataTransfer.getData('text/plain')).toContain('ds-anchor://');
  // jsdom does not supply the DragEvent constructor checked by Milkdown.
  vi.stubGlobal('DragEvent', MouseEvent);
  try {
    fireEvent.drop(target ?? view.dom, { dataTransfer, clientX: 12, clientY });
  } finally {
    vi.unstubAllGlobals();
  }
  return { view, dataTransfer };
}

describe('real Notes host entrances', () => {
  it('keeps a hidden integral intact when editing a heading after a shell example is loaded', async () => {
    const integral = '$$\n\\int_0^1 x^{60} \\,dx = \\frac{1}{61}\n$$';
    const source = [
      '# Review', '', '~~~sh', '$$', '~~~', '', ...Array(94).fill(''),
      'Exercise', '', integral, '', 'End',
    ].join('\n');
    const initial = createMarkdownWindow(source, 100);
    await mount(initial.loadedMarkdown);
    const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
    act(() => view.dispatch(view.state.tr.insertText('Exam ', 1)));
    const saved = composeWindowedSave(api!.getMarkdown(), source, initial.loadedLineCount, initial.hasMore);
    expect(saved).toContain('# Exam Review');
    expect(saved).toContain('sh\n$$\n');
    expect(saved).toContain(integral);
  });

  it.each([
    '# Test\n\n$$\nx=1\n$$$', '# Test\n\n$$ formula\nx=1\n$$', '# Test\n\n    $$',
    '# Test\n\n- $$\n  x=1\n  $$', '# Test\n\n<pre>\n$$\n</pre>',
    '# Test\n\n- ~~~sh\n  $$\n  ~~~', '# Test\n\n<!--\n$$\n-->',
    '# Test\n\n- $$\n  x=1\n  $$\n\n10%\r20%\r30%',
    '\uFEFF- $$\n  x=1\n  $$\n\n# Test', '\uFEFF$$\nx=1\n$$\n\n# Test',
  ])(
    'reopens the whole shell block and following heading after %j',
    async prefix => {
      const lines = prefix.split('\n');
      const source = [
        ...lines, ...Array(598 - lines.length).fill(''),
        '~~~sh', '$$', 'echo hi', '~~~', '', '# After', ...Array(496).fill(''),
      ].join('\n');
      const initial = createMarkdownWindow(source, 600);
      await mount(initial.loadedMarkdown);
      const ctx = api!.getCrepe()!.editor.ctx;
      const view = ctx.get(editorViewCtx);
      select('Test');
      act(() => view.dispatch(view.state.tr.insertText('Edited Test')));
      const saved = composeWindowedSave(api!.getMarkdown(), source, initial.loadedLineCount, initial.hasMore);
      const reopened = ctx.get(parserCtx)(saved)!;
      const blocks: string[] = [];
      reopened.forEach(node => {
        if (node.type.name === 'heading' || node.attrs.language === 'sh') blocks.push(node.textContent);
      });
      expect(blocks).toEqual(['Edited Test', '$$\necho hi', 'After']);
      expect(initial.loadedLineCount).toBe(602);
    },
  );

  it('locates the latest backlink when a retained tab becomes active before it is visible', async () => {
    const noteId = 'note_repeat';
    const slot = document.createElement('div');
    let reportVisibility!: (visible: boolean) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.matches('.notes-crepe-shell')) {
          reportVisibility = (isIntersecting) => this.callback(
            [{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver,
          );
        }
      }
      disconnect() {}
    });
    const tab = (active: boolean) => (
      <NotesChromeSlotContext.Provider value={slot}>
        <div hidden={!active}>
          <NotesCrepeEditor noteId={noteId} isActive={active} onEditorReady={onReady}
            initialContent={'[[Field notes#Data]]\n\n[[Field notes]]\n\nSummary'} />
        </div>
      </NotesChromeSlotContext.Provider>
    );
    const h = render(tab(true));
    await waitFor(() => expect(api?.getCrepe()).toBeTruthy(), { timeout: 4000 });
    act(() => reportVisibility(true));
    act(() => publishNotesFindQuery({ noteId, query: 'Field notes#Data' }));
    fireEvent.keyDown(await screen.findByDisplayValue('Field notes#Data'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('search')).toBeNull());

    h.rerender(tab(false));
    act(() => reportVisibility(false));
    h.rerender(tab(true));
    act(() => publishNotesFindQuery({
      noteId, query: 'Field notes', match: { index: 1, before: '', after: '' }, readFirst: true,
    }));
    act(() => reportVisibility(true));
    expect(await screen.findByDisplayValue('Field notes')).toBeVisible();
    expect(await screen.findByText('2/2')).toBeVisible();
    expect(consumeNotesFindRequest(noteId)).toBeNull();
  });

  it('preserves a cold-start search hit when lazy translations finish loading', async () => {
    publishNotesFindQuery({ noteId: 'note_host', query: 'answer.pdf' });
    const markdown = 'See answer.pdf';
    const h = await mount(markdown);
    const find = await screen.findByDisplayValue('answer.pdf');
    // The test translator is cached by namespace. Replace its function as i18next
    // does when the requested language resources become available.
    const translation = renderHook(() => useTranslation(['notes', 'common', 'chatV2']));
    const changedTranslator = vi.spyOn(translation.result.current, 't');
    try {
      h.rerender(<NotesCrepeEditor noteId="note_host" initialContent={markdown} initialTitle="Host" onEditorReady={onReady} onSave={h.onSave} />);
      expect(find).toHaveFocus();
      expect(await screen.findByText('1/1')).toBeVisible();
    } finally {
      changedTranslator.mockRestore();
    }
  });

  it.each([true, false])('returns focus after find closes only if another search has not taken it (new search: %s)', async (openSearch) => {
    const media = vi.mocked(window.matchMedia).getMockImplementation()!;
    vi.mocked(window.matchMedia).mockImplementation(query => query.includes('prefers-reduced-motion')
      ? { ...media(query), matches: false } : media(query));
    publishNotesFindQuery({ noteId: 'note_host', query: 'answer.pdf' });
    await mount('See answer.pdf');
    const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
    const find = await screen.findByDisplayValue('answer.pdf');
    expect(find).toHaveFocus();
    fireEvent.keyDown(find, { key: 'Escape' });
    expect(find.closest('[role="search"]')).toHaveAttribute('data-state', 'closing');
    expect(document.body).toHaveFocus();
    const palette = render(<input type="search" aria-label="Global search" />);
    const search = palette.getByLabelText('Global search');
    if (openSearch) act(() => search.focus());
    await waitFor(() => expect(find).not.toBeInTheDocument());
    expect(openSearch ? search : view.dom).toHaveFocus();
  });

  it('appends a cue in the blank space below the note, never in its title or at the old cursor', async () => {
    const h = await mount('Before\n\nAfter\n');
    const surface = h.container.querySelector('.notes-editor-content')!;
    const title = surface.querySelector('.notes-document-header')!;
    select('Before');
    await dropCue('Wrong target', undefined, title, 780);
    const { view } = await dropCue('Last cue', undefined, surface, 780);
    const saved = api!.getFullDocument().markdown;
    expect(saved).not.toContain('Wrong target');
    expect(saved).toMatch(/^Before\n\nAfter\n\n> Last cue/);
    expect(view.dom.querySelectorAll('blockquote a')).toHaveLength(1);
  });

  it('shows a readable media title and time in the preview and keeps the actual link', async () => {
    const uri = 'ds-anchor://v1/media/audio?t=49000&label=Commute.mp3';
    const h = await mount('[Listen](' + uri + ')');
    const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0 });
    act(() => view.focus());
    fireEvent.mouseMove(view.dom.querySelector('a')!);
    const preview = await waitFor(() => {
      const link = h.container.querySelector('.milkdown-link-preview .link-display');
      expect(link?.textContent).toBe('Commute.mp3 · 00:49');
      return link!;
    });
    const reveal = vi.spyOn(getAppKernel().anchors, 'reveal');
    try {
      fireEvent.click(preview);
      expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'audio', startMs: 49000 }), expect.anything());
      expect(readCrepeLinkHref(view.dom.querySelector('a')!, view)).toBe(uri);
    } finally {
      reveal.mockRestore();
    }
  });

  it.each([
    ['Bring a table of travel times.', undefined],
    ['x = (a + b', undefined],
    ['Take the same route :)', 'vfs://frame(1)'],
  ] as const)('inserts the transcript once and retains the playable link for %s', async (text, imageUrl) => {
    await mount('Before\n\nAfter\n');
    const { view, dataTransfer } = await dropCue(text, imageUrl);
    await waitFor(() => expect(view.dom.querySelectorAll('blockquote a')).toHaveLength(1));
    const saved = api!.getFullDocument().markdown;
    expect(saved.split(text)).toHaveLength(2);
    expect(saved.match(/ds-anchor:\/\/v1\/media\/audio\?t=49000/g)).toHaveLength(1);
    expect(view.dom.textContent).not.toContain('ds-anchor://');
    expect(view.state.doc.firstChild?.textContent).toBe('Before');
    expect(view.state.doc.lastChild?.textContent).toBe('After');
    expect(view.dom.querySelector('blockquote')?.textContent).toContain(text);
    expect(view.dom.textContent).not.toContain('undefined');
    const link = view.dom.querySelector('blockquote a')!;
    const destination = readCrepeLinkHref(link, view);
    expect(parseSemanticAnchor(destination!)).toMatchObject({ kind: 'media', startMs: 49000, quote: text });
    expect(dataTransfer.getData('text/plain')).toContain('](' + destination + ')');
    if (imageUrl) expect(saved).toContain('vfs://frame%281%29');
  });

  it('leaves excerpt backlinks to the committed note instead of publishing a draft', async () => {
    await mount('Before\n\nAfter\n');
    const upsert = vi.spyOn(getAppKernel().anchors, 'upsertAnchorEdges');
    try {
      await dropCue('Pending transcript');
      expect(api!.getFullDocument().markdown).toContain('ds-anchor://v1/media/audio?t=49000');
      expect(upsert).not.toHaveBeenCalled();
    } finally {
      upsert.mockRestore();
    }
  });

  it('never links a note closed while its video still was uploading', async () => {
    const h = await mount('Unchanged\n');
    const upsert = vi.spyOn(getAppKernel().anchors, 'upsertAnchorEdges');
    let finish!: (result: UploadFileResult) => void;
    const pending = new Promise<UploadFileResult>(resolve => { finish = resolve; });
    const upload = vi.spyOn(vfsFileApi, 'upload').mockReturnValueOnce(pending);
    try {
      await dropCue('Remember the example', 'data:image/png;base64,AA==');
      expect(upload).toHaveBeenCalledOnce();
      h.unmount();
      await act(async () => { finish({ sourceId: 'frame' } as UploadFileResult); await pending; });
      expect(upsert).not.toHaveBeenCalled();
      expect(h.onSave).not.toHaveBeenCalled();
    } finally {
      upload.mockRestore();
      upsert.mockRestore();
    }
  });

  it('does not record a backlink if the editor rejects the insertion', async () => {
    await mount('Unchanged\n');
    const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
    const upsert = vi.spyOn(getAppKernel().anchors, 'upsertAnchorEdges');
    const dispatch = vi.spyOn(view, 'dispatch').mockImplementation(() => {});
    try {
      await dropCue('Remember the example');
      expect(dispatch).toHaveBeenCalled();
      expect(view.dom.textContent).toBe('Unchanged');
      expect(upsert).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
      upsert.mockRestore();
    }
  });

  it('does not rewrite the terminal empty paragraph of an untouched legacy note on close', async () => {
    const original = 'First\n\n<br />\n\nSecond\n\n<br />\n\n';
    const h = await mount(original);
    await act(async () => { await api!.flushPendingSave!(); });
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:toolbar.page_actions', 'More note actions') }));
    fireEvent.click(screen.getByRole('button', { name: /Markdown 源码/ }));
    expect(api!.getMarkdown()).toBe(original);
    h.unmount();
    expect(h.onSave).not.toHaveBeenCalled();
  });

  it('inserts at the remembered selection after preview inputs take focus and persists the full document', async () => {
    const h = await mount('# Keep\n\n😀 before target after\n\n## Tail\n\nUntouched\n');
    select('target');
    const original = api!.getFullDocument().markdown;
    await previewTemplate('replacement');
    fireEvent.click(screen.getByRole('button', { name: '插入当前位置' }));
    await waitFor(() => expect(h.onSave).toHaveBeenCalled());
    expect(api!.getFullDocument().markdown).toBe(original.replace('target', 'replacement'));
    expect(h.onSave).toHaveBeenLastCalledWith(original.replace('target', 'replacement'));
  });

  it('recomputes candidates from the actual selection for selection/block/section and leaves untouched text intact', async () => {
    await mount('# Keep\n\nIntro\n\n## Part\n\nleft target right\n\n### Child\n\nChild body\n\n## Tail\n\nTail body\n');
    select('target');
    const original = api!.getFullDocument().markdown;
    act(() => window.dispatchEvent(new CustomEvent('canvas:ai-edit-request', { detail: {
      requestId: 'scope-ui', noteId: 'note_host', operation: 'set', content: 'CHANGED',
    } })));
    fireEvent.click(await screen.findByRole('button', { name: '更多审阅选项' }));
    const scope = await screen.findByRole('combobox', { name: 'AI 编辑范围' });
    fireEvent.change(scope, { target: { value: 'selection' } });
    await waitFor(() => expect(readAIReviewSession(aiReviewSessionKey('note_host'))?.candidate).toBe(original.replace('target', 'CHANGED')));
    fireEvent.change(scope, { target: { value: 'block' } });
    await waitFor(() => expect(readAIReviewSession(aiReviewSessionKey('note_host'))?.candidate).toContain('## Part\n\nCHANGED'));
    expect(readAIReviewSession(aiReviewSessionKey('note_host'))?.candidate).toContain('### Child');
    fireEvent.change(scope, { target: { value: 'section' } });
    await waitFor(() => expect(readAIReviewSession(aiReviewSessionKey('note_host'))?.candidate).not.toContain('Child body'));
    expect(readAIReviewSession(aiReviewSessionKey('note_host'))?.candidate).toContain('# Keep\n\nIntro');
    expect(readAIReviewSession(aiReviewSessionKey('note_host'))?.candidate).toContain('## Tail\n\nTail body');
    expect(api!.getFullDocument().markdown).toBe(original);
  });

  it('fills preset fields without replacing existing user props and sends their fresh CAS token', async () => {
    mocks.get.mockResolvedValue({ ok: true, value: node({ study_course: 'User course', custom: 'keep' }) });
    await mount('target\n'); select('target');
    await openPersonalTemplate('template', { course: 'Preset course', chapter: 'New chapter' });
    // 应用模板时自动只填入未设置的学习属性
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notes:personalTemplates.append') }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith('/note_host', { props: { study_course: 'User course', custom: 'keep', study_chapter: 'New chapter' } }, '2026-09-22T00:00:00.000Z'));
  });

  it('does not mount Crepe for future formats and copies/exports the complete original bytes', async () => {
    const raw = '<!-- ds:future-v99 -->\n\n:::unknown payload\nTAIL\n';
    mocks.invoke.mockImplementation(async (command, args) => command === 'notes_get_format'
      ? { ...format(args.noteId), serializer_version: 'markdown-v99' }
      : command === 'notes_history_current' ? { content_md: raw, title: 'Future', updated_at: 'token' } : null);
    const save = vi.fn();
    const h = render(<NotesCrepeEditor noteId="note_host" initialContent="prefix only" onEditorReady={onReady} onSave={save} />);
    expect(await screen.findByLabelText('完整笔记原文')).toHaveTextContent('TAIL');
    expect(h.container.querySelector('.ProseMirror')).toBeNull(); expect(api).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '复制完整原文' }));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith(raw));
    fireEvent.click(screen.getByRole('button', { name: '导出原文' }));
    await waitFor(() => expect(mocks.export).toHaveBeenCalledWith(expect.objectContaining({ content: raw })));
    h.unmount(); expect(save).not.toHaveBeenCalled();
  });
});

describe('knowledge-base quote target', () => {
  afterEach(clearPendingNotesQuoteTargetsForTests);
  const scrolledTo = (text: string) => vi.mocked(Element.prototype.scrollIntoView).mock.contexts
    .find(el => (el as HTMLElement).textContent?.trim() === text) as HTMLElement | undefined;

  it('scrolls to and flashes the block a retrieval chunk starts in, leaving the selection alone', async () => {
    const paragraph = '若存在非零向量 x 使 Ax = λx，则称 λ 为特征值。';
    await mount(`# 线性代数\n\n## 特征值\n\n${paragraph}\n\n1. 求特征多项式\n2. 解特征方程\n\n## 二次型\n\n可以通过正交变换化为标准形。\n`);
    const view = api!.getCrepe()!.editor.ctx.get(editorViewCtx);
    const selection = view.state.selection.from;
    act(() => publishNotesQuoteTarget({ noteId: 'note_host', quote: '向量 x 使 Ax = λx，则称 λ 为特征值。\n1. 求特征多项式\n2. 解特征方程\n## 二次型' }));
    await waitFor(() => expect(scrolledTo(paragraph)).toBeTruthy());
    expect(scrolledTo(paragraph)!.classList.contains('crepe-heading-locate-flash')).toBe(true);
    expect(view.state.selection.from).toBe(selection);
  });

  it('consumes a target published before the editor mounts', async () => {
    publishNotesQuoteTarget({ noteId: 'note_host', quote: '可以通过正交变换化为标准形。' });
    await mount('# 线性代数\n\n第一段\n\n可以通过正交变换化为标准形。\n');
    await waitFor(() => expect(scrolledTo('可以通过正交变换化为标准形。')).toBeTruthy());
  });
});
