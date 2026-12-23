import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { pathApi } from '@/dstu';
import * as processing from '../libraryAttachmentProcessing';
import {
  COMPOSER_PICKER_FOLDER_LIMIT,
  ComposerResourcePicker,
} from '../ComposerResourcePicker';
import { createChatStore } from '../../../core/store/createChatStore';
import { sessionManager } from '../../../core/session/sessionManager';

const { list, search, getRefs, createResource, getResource, isMultimodal } = vi.hoisted(() => ({
  list: vi.fn(),
  search: vi.fn(),
  getRefs: vi.fn(),
  createResource: vi.fn(),
  getResource: vi.fn(),
  isMultimodal: vi.fn(async () => false),
}));

vi.mock('@/dstu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/dstu')>();
  return { ...actual, dstu: { ...actual.dstu, list, search } };
});
vi.mock('../../../context/vfsRefApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../context/vfsRefApi')>();
  return { ...actual, vfsRefApi: { ...actual.vfsRefApi, getResourceRefsV2: getRefs } };
});
vi.mock('../../../resources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../resources')>();
  return { ...actual, resourceStoreApi: { ...actual.resourceStoreApi, createOrReuse: createResource, get: getResource } };
});
vi.mock('../../../hooks/useAvailableModels', () => ({ isCurrentChatModelMultimodal: isMultimodal }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

beforeEach(() => {
  // A short search page also checks the following window for visible results.
  search.mockResolvedValue({ ok: true, value: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('composer resource picker', () => {
  it.each([true, false])('adds to its own conversation when a main window is present: %s', async (mainOpen) => {
    const main = sessionManager.getOrCreate('main-resource-picker');
    const independent = createChatStore('independent-resource-picker');
    sessionManager.setCurrentSessionId(mainOpen ? main.getState().sessionId : null);
    const note = { id: 'note_scoped', sourceId: 'note_scoped', name: 'Calculus notes', type: 'note' };
    list.mockResolvedValue({ ok: true, value: [note] });
    getRefs.mockResolvedValue({ ok: true, value: { refs: [{ sourceId: note.id }], totalCount: 1 } });
    createResource.mockResolvedValue({ resourceId: 'resource-scoped', hash: 'hash' });
    const onClose = vi.fn();

    try {
      render(<ComposerResourcePicker store={independent} onClose={onClose} />);
      fireEvent.click(await screen.findByRole('button', { name: note.name }));

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(independent.getState().attachments).toMatchObject([{ sourceId: note.id, resourceId: 'resource-scoped' }]);
      expect(independent.getState().pendingContextRefs).toMatchObject([{ resourceId: 'resource-scoped' }]);
      expect(main.getState().attachments).toEqual([]);
      expect(main.getState().pendingContextRefs).toEqual([]);
    } finally {
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy('main-resource-picker');
    }
  });

  it('shows one result for each PDF ID while preserving distinct files with identical names', async () => {
    const pdf = { id: 'file_a', name: '课件.pdf', path: '/课件.pdf', type: 'textbook' };
    list.mockResolvedValueOnce({ ok: true, value: [] });
    search.mockResolvedValueOnce({ ok: true, value: [
      pdf, { ...pdf, type: 'file' }, { ...pdf, id: 'file_b' }, { ...pdf, id: 'file_b', type: 'file' },
    ] });
    render(<ComposerResourcePicker store={createChatStore('pdf-search')} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '课件' } });
    const choices = await screen.findAllByRole('button', { name: /^课件\.pdf/ });
    expect(choices).toHaveLength(2);
    expect(choices[0]).toHaveAccessibleName(/file_a$/);
    expect(choices[1]).toHaveAccessibleName(/file_b$/);
  });

  it('shows byte counts in the visible and accessible labels for PDFs with the same name', async () => {
    const pdf = { id: 'file_one', name: '讲义.pdf', path: '/file_one', type: 'textbook', size: 25125 };
    list.mockResolvedValueOnce({ ok: true, value: [pdf, { ...pdf, id: 'file_two', size: 24750 }] });
    render(<ComposerResourcePicker store={createChatStore('pdf-twins')} onClose={vi.fn()} />);
    const choices = await screen.findAllByRole('button', { name: /^讲义\.pdf/ });
    expect(choices).toHaveLength(2);
    expect(choices[0]).toHaveTextContent(/25\D?125/);
    expect(choices[1]).toHaveAccessibleName(/24\D?750/);
    expect(choices[1]?.title).toBe(choices[1]?.getAttribute('aria-label'));
  });

  it('uses session model2OverrideId for multimodal image injection and hides internal __*__ memory nodes', async () => {
    const store = createChatStore('override-vision-picker');
    store.getState().setChatParams({
      modelId: 'text-only-default',
      model2OverrideId: 'vision-override-pro',
    });
    isMultimodal.mockImplementation(
      async (_modelId?: string | null, overrideId?: string | null) =>
        overrideId === 'vision-override-pro',
    );

    const visiblePdf = {
      id: 'tb_scanned_physics',
      sourceId: 'tb_scanned_physics',
      name: 'ScannedPhysics.pdf',
      path: '/Physics/ScannedPhysics.pdf',
      type: 'textbook',
    };
    const hiddenProfile = {
      id: 'note_profile',
      sourceId: 'note_profile',
      name: '__learner_profile__.md',
      path: '/记忆/__learner_profile__.md',
      type: 'note',
    };
    const hiddenSystemSnapshot = {
      id: 'note_sys',
      sourceId: 'note_sys',
      name: 'snapshot',
      path: '/记忆/__system__/snapshot',
      type: 'note',
    };
    const hiddenSystemFolder = {
      id: 'fld_sys',
      name: '__system__',
      path: '/记忆/__system__',
      type: 'folder',
    };

    list.mockResolvedValue({
      ok: true,
      value: [visiblePdf, hiddenProfile, hiddenSystemSnapshot, hiddenSystemFolder],
    });
    getRefs.mockResolvedValue({ ok: true, value: { refs: [{ sourceId: visiblePdf.id }], totalCount: 1 } });
    createResource.mockResolvedValue({ resourceId: 'res-pdf-1', hash: 'hash-pdf-1' });
    const onClose = vi.fn();

    render(<ComposerResourcePicker store={store} onClose={onClose} />);
    const pdfBtn = await screen.findByRole('button', { name: visiblePdf.name });
    expect(screen.queryByRole('button', { name: hiddenProfile.name })).toBeNull();
    expect(screen.queryByRole('button', { name: hiddenSystemSnapshot.name })).toBeNull();
    expect(screen.queryByRole('button', { name: hiddenSystemFolder.name })).toBeNull();

    fireEvent.click(pdfBtn);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(isMultimodal).toHaveBeenCalledWith('text-only-default', 'vision-override-pro');
    expect(store.getState().attachments[0]?.injectModes).toEqual({ pdf: ['image'] });
  });

  it('requests a raised limit for non-root folders (>50 items) and supports loading additional pages', async () => {
    const store = createChatStore('subfolder-pagination-picker');
    const courseFolder = {
      id: 'fld_linear_algebra',
      name: 'Linear Algebra',
      path: '/Linear Algebra',
      type: 'folder',
    };
    const firstBatch = Array.from({ length: COMPOSER_PICKER_FOLDER_LIMIT }, (_, idx) => ({
      id: `note_${idx + 1}`,
      sourceId: `note_${idx + 1}`,
      name: `Lecture ${idx + 1}`,
      path: `/Linear Algebra/Lecture ${idx + 1}`,
      type: 'note',
    }));
    const secondBatch = [
      {
        id: 'note_201',
        sourceId: 'note_201',
        name: 'Lecture 201',
        path: '/Linear Algebra/Lecture 201',
        type: 'note',
      },
    ];

    list
      .mockResolvedValueOnce({ ok: true, value: [courseFolder] })
      .mockResolvedValueOnce({ ok: true, value: firstBatch })
      .mockResolvedValueOnce({ ok: true, value: secondBatch });

    render(<ComposerResourcePicker store={store} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: courseFolder.name }));

    // Item #65 (beyond old 50-item cap) is immediately reachable
    expect(await screen.findByRole('button', { name: 'Lecture 65' })).toBeInTheDocument();
    expect(list).toHaveBeenNthCalledWith(2, '/', {
      folderId: courseFolder.id,
      limit: COMPOSER_PICKER_FOLDER_LIMIT,
      offset: 0,
    });

    // Load more fetches subsequent page beyond COMPOSER_PICKER_FOLDER_LIMIT
    const loadMoreBtn = screen.getByRole('button', { name: /加载更多|Load more|resourceView\.loadMore/i });
    fireEvent.click(loadMoreBtn);
    expect(await screen.findByRole('button', { name: 'Lecture 201' })).toBeInTheDocument();
    expect(list).toHaveBeenNthCalledWith(3, '/', {
      folderId: courseFolder.id,
      limit: COMPOSER_PICKER_FOLDER_LIMIT,
      offset: COMPOSER_PICKER_FOLDER_LIMIT,
    });
  });

  it('renders left-aligned file rows with semantic icons, subfolder breadcrumb navigation, and search clear', async () => {
    const store = createChatStore('redesigned-picker-layout');
    const folder = { id: 'fld_ml', name: 'Machine Learning', path: '/Machine Learning', type: 'folder' };
    const note = { id: 'note_1', sourceId: 'note_1', name: 'Taylor Expansion Summary', path: '/note_1', type: 'note' };
    const pdf = { id: 'tb_1', sourceId: 'tb_1', name: 'Lecture05.pdf', path: '/tb_1', type: 'textbook' };
    const mindmap = { id: 'mm_1', sourceId: 'mm_1', name: 'Eigenvalue Map', path: '/mm_1', type: 'mindmap' };
    const subNote = { id: 'note_sub', sourceId: 'note_sub', name: 'Distributed Training', path: '/Machine Learning/note_sub', type: 'note' };

    list
      .mockResolvedValueOnce({ ok: true, value: [folder, note, pdf, mindmap] })
      .mockResolvedValueOnce({ ok: true, value: [subNote] })
      .mockResolvedValueOnce({ ok: true, value: [folder, note, pdf, mindmap] })
      .mockResolvedValueOnce({ ok: true, value: [folder, note, pdf, mindmap] });
    search.mockResolvedValueOnce({ ok: true, value: [mindmap] });

    render(<ComposerResourcePicker store={store} onClose={vi.fn()} />);

    const folderBtn = await screen.findByRole('button', { name: folder.name });
    const noteBtn = screen.getByRole('button', { name: note.name });
    const pdfBtn = screen.getByRole('button', { name: pdf.name });
    const mindmapBtn = screen.getByRole('button', { name: mindmap.name });

    for (const btn of [folderBtn, noteBtn, pdfBtn, mindmapBtn]) {
      expect(btn.className).toContain('!justify-start');
      expect(btn.className).toContain('text-left');
      expect(btn.className).toContain('!font-normal');
      expect(btn.className).toContain('!rounded-none');
      expect(btn.querySelector('[data-slot="leading-icon"] svg')).toBeTruthy();
      expect(btn.querySelector('[data-slot="trailing-indicator"] svg')).toBeTruthy();
    }

    // Drill into folder -> header shows back button + current folder breadcrumb
    fireEvent.click(folderBtn);
    expect(await screen.findByRole('button', { name: subNote.name })).toBeInTheDocument();
    const header = screen.getByTestId('composer-resource-picker-header');
    const backBtn = within(header).getByRole('button', { name: /返回|Back|common:back/i });
    expect(within(header).getByText(folder.name)).toBeInTheDocument();

    // Navigate back to root
    fireEvent.click(backBtn);
    expect(await screen.findByRole('button', { name: note.name })).toBeInTheDocument();

    // Search and clear via one-click clear button
    const searchInput = screen.getByRole('searchbox');
    fireEvent.change(searchInput, { target: { value: 'Eigen' } });
    await waitFor(() => expect(search).toHaveBeenCalledWith('Eigen', { limit: COMPOSER_PICKER_FOLDER_LIMIT }));
    expect(await screen.findByRole('button', { name: mindmap.name })).toBeInTheDocument();

    const clearBtn = screen.getByRole('button', { name: /清除搜索|Clear search|common\.clearSearch/i });
    fireEvent.click(clearBtn);
    expect((searchInput as HTMLInputElement).value).toBe('');
    expect(await screen.findByRole('button', { name: note.name })).toBeInTheDocument();
  });
});

describe('composer resource picker navigation and references', () => {
  const folder = { id: 'fld_course', type: 'folder', name: 'Course' };
  const file = { id: 'file_one', type: 'file', name: 'Course.txt', size: 10, path: '/file_one' };
  const page = Array.from({ length: COMPOSER_PICKER_FOLDER_LIMIT }, (_, i) => ({
    id: `note_${i}`, type: 'note', name: `Lesson ${i}`,
  }));
  const success = (value: unknown) => ({ ok: true, value });
  const reference = (sourceId: string, name: string) => success({ refs: [{ sourceId, name, resourceHash: 'same' }] });
  const loadMore = /加载更多|Load more/i;
  const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

  it('invalidates a late folder page before the debounce elapses and restores focus on clear', async () => {
    let finish!: (value: unknown) => void;
    list.mockResolvedValueOnce(success([folder])).mockResolvedValueOnce(success(page))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(success(page));
    render(<ComposerResourcePicker store={createChatStore('debounce')} onClose={vi.fn()} />);
    await click(folder.name);
    await click(loadMore);
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: 'old' } });
    await act(async () => finish(success([file])));
    expect(screen.queryByText(file.name)).toBeNull();
    await click(/清除搜索|Clear search/i);
    expect(input).toHaveFocus();
    expect(await screen.findByRole('button', { name: loadMore })).toBeEnabled();
  });

  it('keeps the first search page on failure and retries the same per-type offset', async () => {
    list.mockResolvedValueOnce(success([]));
    search.mockResolvedValueOnce(success([...page, file]))
      .mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'Page unavailable' } })
      .mockResolvedValueOnce(success([file, { ...file, id: 'file_two', name: 'Lesson 201' }]));
    render(<ComposerResourcePicker store={createChatStore('retry-page')} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Lesson' } });
    await click(loadMore);
    expect(await screen.findByRole('alert')).toHaveTextContent('Page unavailable');
    expect(screen.getByText('Lesson 1')).toBeInTheDocument();
    await click(/重试|Retry/i);
    expect(await screen.findByText('Lesson 201')).toBeInTheDocument();
    expect(screen.getAllByText(file.name)).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
    for (const n of [2, 3]) expect(search).toHaveBeenNthCalledWith(n, 'Lesson', {
      limit: COMPOSER_PICKER_FOLDER_LIMIT, offset: COMPOSER_PICKER_FOLDER_LIMIT,
    });
  });

  it('labels equal names and sizes by current folder, preserves chosen order and skips the same source', async () => {
    const store = createChatStore('duplicate-names');
    const twin = { ...file, id: 'file_two', path: '/file_two' };
    list.mockResolvedValue(success([file, twin]));
    vi.spyOn(pathApi, 'getResourceLocation').mockImplementation(async id => ({
      id, resourceType: 'file', folderId: 'fld_' + id,
      folderPath: id === file.id ? 'Semester/North/Final' : 'Semester/South/Final',
      fullPath: 'Old/' + id,
    }));
    getRefs.mockImplementation(async ([id]) => reference(id, file.name));
    createResource.mockImplementation(async ({ sourceId }) => ({ resourceId: 'ref-' + sourceId, hash: 'same' }));
    const close = vi.fn();
    const { unmount } = render(<ComposerResourcePicker store={store} onClose={close} />);
    const south = await screen.findByRole('button', { name: /Course\.txt.*South/ });
    expect(south).toHaveTextContent('South');
    expect(south).toHaveTextContent('Semester/South/Final');
    expect(south.title).toBe(south.getAttribute('aria-label'));
    expect(south.title).not.toContain('Old');
    fireEvent.click(south);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    unmount();
    render(<ComposerResourcePicker store={store} onClose={close} />);
    expect(await screen.findByRole('button', { name: /Course\.txt.*South/ })).toBeDisabled();
    await click(/Course\.txt.*North/);
    await waitFor(() => expect(close).toHaveBeenCalledTimes(2));
    expect(store.getState().attachments).toMatchObject([
      { sourceId: twin.id, fileCue: expect.stringContaining('South') },
      { sourceId: file.id, fileCue: expect.stringContaining('North') },
    ]);
    expect(store.getState().attachments.map(item => item.fileCue)).toEqual(['South', 'North']);
    expect(store.getState().pendingContextRefs.map(ref => ref.resourceId)).toEqual(['ref-file_two', 'ref-file_one']);
    expect(isMultimodal).not.toHaveBeenCalled();
  });

  it('rejects a source recycled during creation and retries with its new title once', async () => {
    const store = createChatStore('late-trash');
    const close = vi.fn();
    list.mockResolvedValue(success([file]));
    getRefs.mockResolvedValueOnce(reference(file.id, file.name)).mockResolvedValueOnce(success({ refs: [] }))
      .mockResolvedValue(reference(file.id, 'Restored.txt'));
    createResource.mockResolvedValue({ resourceId: 'reference', hash: 'hash' });
    render(<ComposerResourcePicker store={store} onClose={close} />);
    await click(file.name);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.any(String)));
    expect(store.getState().attachments).toHaveLength(0);
    expect(store.getState().pendingContextRefs).toHaveLength(0);
    expect(close).not.toHaveBeenCalled();
    const row = screen.getByRole('button', { name: file.name });
    fireEvent.click(row);
    fireEvent.click(row);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(store.getState().attachments).toMatchObject([{ name: 'Restored.txt', sourceId: file.id }]);
    expect(store.getState().pendingContextRefs).toMatchObject([{ displayName: 'Restored.txt' }]);
    expect(createResource).toHaveBeenCalledTimes(2);
  });

  it('uses only the available PDF mode in both the visible attachment and its reference', async () => {
    const store = createChatStore('text-only-pdf');
    const pdf = { ...file, name: 'Course.pdf', type: 'textbook' };
    list.mockResolvedValue(success([pdf]));
    getRefs.mockResolvedValue(reference(pdf.id, pdf.name));
    createResource.mockResolvedValue({ resourceId: 'text-pdf', hash: 'hash' });
    vi.spyOn(processing, 'fetchLibraryAttachmentProcessing').mockResolvedValue({
      status: 'ready', processingStatus: { stage: 'completed', readyModes: ['text'] },
    });
    const close = vi.fn();
    render(<ComposerResourcePicker store={store} onClose={close} />);
    await click(pdf.name);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(store.getState().attachments[0].injectModes).toEqual({ pdf: ['text'] });
    expect(store.getState().pendingContextRefs[0].injectModes).toEqual({ pdf: ['text'] });
  });

  it('keeps both native and scanned pages in the selected PDF and its pending reference', async () => {
    const store = createChatStore('mixed-pdf');
    const pdf = { ...file, name: 'Mixed.pdf', type: 'textbook' };
    list.mockResolvedValue(success([pdf]));
    getRefs.mockResolvedValue(reference(pdf.id, pdf.name));
    createResource.mockResolvedValue({ resourceId: 'mixed-pdf', hash: 'hash' });
    vi.spyOn(processing, 'fetchLibraryAttachmentProcessing').mockResolvedValue({
      status: 'ready', processingStatus: { stage: 'completed', readyModes: ['text', 'image', 'ocr'] },
    });
    const close = vi.fn();
    render(<ComposerResourcePicker store={store} onClose={close} />);
    await click(pdf.name);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(store.getState().attachments[0].injectModes).toEqual({ pdf: ['text', 'ocr'] });
    expect(store.getState().pendingContextRefs[0].injectModes).toEqual({ pdf: ['text', 'ocr'] });
  });

  it('finds a tail after the host has filtered a reserved name from a full search window', async () => {
    list.mockResolvedValueOnce(success([]));
    const tail = { id: 'note_last', type: 'note', name: 'Last lesson' };
    search.mockImplementation(async (_keyword, { offset, limit }) => success(
      offset === undefined ? page.slice(1) : offset === page.length && limit > 1 ? [tail] : [],
    ));
    render(<ComposerResourcePicker store={createChatStore('hidden-page')} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Lesson' } });
    await click(loadMore);
    expect(await screen.findByRole('button', { name: tail.name })).toHaveFocus();
    expect(screen.getAllByText(tail.name)).toHaveLength(1);
  });

  it('retains a short search page while retrying a failed check for later results', async () => {
    list.mockResolvedValueOnce(success([]));
    search.mockResolvedValueOnce(success([page[0]]))
      .mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'Try again' } })
      .mockResolvedValueOnce(success([page[1]]))
      .mockResolvedValueOnce(success([]));
    render(<ComposerResourcePicker store={createChatStore('retry-tail')} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Lesson' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
    expect(screen.getByText('Lesson 0')).toBeInTheDocument();
    await click(/重试|Retry/i);
    expect(await screen.findByText('Lesson 1')).toBeInTheDocument();
    expect(screen.getByText('Lesson 0')).toBeInTheDocument();
    expect(search).toHaveBeenNthCalledWith(3, 'Lesson', {
      limit: COMPOSER_PICKER_FOLDER_LIMIT, offset: COMPOSER_PICKER_FOLDER_LIMIT,
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('rejects an incorrect source and leaves the row ready for retry', async () => {
    const store = createChatStore('mismatched-id');
    const onClose = vi.fn();
    list.mockResolvedValue(success([file]));
    getRefs.mockResolvedValueOnce(reference('file_unrelated', file.name))
      .mockResolvedValue(reference(file.id, file.name));
    createResource.mockResolvedValue({ resourceId: 'ref-correct', hash: 'same' });
    render(<ComposerResourcePicker store={store} onClose={onClose} />);
    await click(file.name);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.any(String)));
    expect(createResource).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await click(file.name);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(store.getState().attachments).toMatchObject([{ sourceId: file.id }]);
  });

  it('matches a restored note by source across revisions and keeps unrelated namesakes available', async () => {
    const store = createChatStore('restored-source');
    const onClose = vi.fn();
    const saved = { resourceId: 'res_saved', hash: 'old', typeId: 'note', displayName: 'Report' };
    store.getState().addContextRef(saved);
    const notes = ['note_1', 'note_2'].map(id => ({ id, type: 'note', name: 'Report', path: '/' + id }));
    list.mockResolvedValue(success(notes));
    getResource.mockResolvedValue({
      id: saved.resourceId, hash: saved.hash, type: 'note', data: '', sourceId: 'note_1', createdAt: 0, refCount: 1,
    });
    getRefs.mockImplementation(async ([id]) => reference(id, 'Report'));
    createResource.mockResolvedValue({ resourceId: 'res_other', hash: 'new' });
    render(<ComposerResourcePicker store={store} onClose={onClose} />);
    await click(/Report.*note_1/);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.any(String)));
    expect(createResource).not.toHaveBeenCalled();
    await click(/Report.*note_2/);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(store.getState().pendingContextRefs.map(ref => ref.resourceId)).toEqual(['res_saved', 'res_other']);
    expect(store.getState().attachments).toMatchObject([{ sourceId: 'note_2' }]);
  });

  it('retires an in-flight selection across A → B → A without releasing a newer selection', async () => {
    const a = createChatStore('picker-a');
    const b = createChatStore('picker-b');
    const close = vi.fn();
    let first!: (result: unknown) => void;
    let second!: (result: unknown) => void;
    list.mockResolvedValue(success([file]));
    getRefs.mockResolvedValue(reference(file.id, file.name));
    createResource.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
    const picker = (store: typeof a) => <ComposerResourcePicker store={store} onClose={close} />;
    const view = render(picker(a));
    await click(file.name);
    await waitFor(() => expect(createResource).toHaveBeenCalledOnce());
    view.rerender(picker(b));
    view.rerender(picker(a));
    await click(file.name);
    await waitFor(() => expect(createResource).toHaveBeenCalledTimes(2));
    await act(async () => first({ resourceId: 'res_stale', hash: 'same' }));
    expect(screen.getByRole('button', { name: file.name })).toBeDisabled();
    expect(close).not.toHaveBeenCalled();
    await act(async () => second({ resourceId: 'res_latest', hash: 'same' }));
    expect(close).toHaveBeenCalledOnce();
    expect(a.getState().attachments).toMatchObject([{ resourceId: 'res_latest' }]);
    expect(a.getState().pendingContextRefs).toMatchObject([{ resourceId: 'res_latest' }]);
    expect(b.getState().attachments).toHaveLength(0);
    expect(b.getState().pendingContextRefs).toHaveLength(0);
  });
});
