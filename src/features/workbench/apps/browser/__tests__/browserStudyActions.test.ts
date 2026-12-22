import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  vfsUpload: vi.fn(),
  vfsDelete: vi.fn(async () => undefined),
  notesSaveAsset: vi.fn(),
  notesDeleteAsset: vi.fn(async () => true),
  updateNoteContent: vi.fn(),
  deleteNote: vi.fn(async () => ({ ok: true, value: undefined })),
  saveTextAsNote: vi.fn(),
  notifySaveTextAsNoteResult: vi.fn(),
  saveTextAsNoteAndNotify: vi.fn(),
  appendTextToNoteAndNotify: vi.fn(),
  saveAnkiCards: vi.fn(),
  emitFlashcardsChanged: vi.fn(),
  requestFlashcardsDueRefresh: vi.fn(),
  isWorkbenchHostEnabled: vi.fn(() => true),
  launchWorkbenchApp: vi.fn(),
  openUrl: vi.fn(async () => undefined),
  notify: vi.fn(),
  upsertAnchorEdges: vi.fn(async () => undefined),
  videoControl: vi.fn(),
  captureVideoMoment: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/api/vfsFileApi', () => ({
  vfsFileApi: {
    upload: (...args: unknown[]) => mocks.vfsUpload(...args),
    delete: (...args: unknown[]) => mocks.vfsDelete(...args),
  },
}));

vi.mock('@/utils/notesApi', () => ({
  NotesAPI: {
    saveAsset: (...args: unknown[]) => mocks.notesSaveAsset(...args),
    deleteAsset: (...args: unknown[]) => mocks.notesDeleteAsset(...args),
  },
}));

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: {
    updateNoteContent: (...args: unknown[]) => mocks.updateNoteContent(...args),
    deleteNote: (...args: unknown[]) => mocks.deleteNote(...args),
  },
}));

vi.mock('@/shared/notes', () => ({
  deriveNoteTitle: (text: string, fallback?: string) => text.slice(0, 30) || fallback || '笔记',
  saveTextAsNote: (...args: unknown[]) => mocks.saveTextAsNote(...args),
  notifySaveTextAsNoteResult: (...args: unknown[]) => mocks.notifySaveTextAsNoteResult(...args),
  saveTextAsNoteAndNotify: (...args: unknown[]) => mocks.saveTextAsNoteAndNotify(...args),
  appendTextToNoteAndNotify: (...args: unknown[]) => mocks.appendTextToNoteAndNotify(...args),
}));

vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: (...args: unknown[]) => mocks.saveAnkiCards(...args),
  },
}));

vi.mock('@/features/flashcards', () => ({
  emitFlashcardsChanged: (...args: unknown[]) => mocks.emitFlashcardsChanged(...args),
}));

vi.mock('@/events/flashcards', () => ({
  requestFlashcardsDueRefresh: mocks.requestFlashcardsDueRefresh,
}));

vi.mock('@/shared/workbenchHost', () => ({
  isWorkbenchHostEnabled: () => mocks.isWorkbenchHostEnabled(),
  launchWorkbenchApp: (...args: unknown[]) => mocks.launchWorkbenchApp(...args),
}));

vi.mock('@/utils/urlOpener', () => ({
  openUrl: (...args: unknown[]) => mocks.openUrl(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mocks.notify(...args),
}));

vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({
    anchors: {
      upsertAnchorEdges: mocks.upsertAnchorEdges,
      registerAnchorRevealHandler: vi.fn(() => () => {}),
    },
  }),
}));

vi.mock('@/features/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/browser')>();
  return {
    ...actual,
    browserApi: {
      ...actual.browserApi,
      videoControl: (...args: unknown[]) => mocks.videoControl(...args),
      captureVideoMoment: (...args: unknown[]) => mocks.captureVideoMoment(...args),
    },
  };
});

import { useBrowserSessionStore } from '@/features/browser';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';
import {
  buildBrowserVideoAnchor,
  buildCanonicalVideoTimestampUrl,
  isSameVideoLessonUrl,
  captureCourseVideoNoteMoment,
  createBrowserFlashcardAndEnqueue,
  escapeMarkdownLinkLabel,
  executeBrowserAnchorReveal,
  saveBrowserExcerptAsNote,
} from '../browserStudyActions';

describe('browserStudyActions Wave 3 real study closures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isWorkbenchHostEnabled.mockReturnValue(true);
    mocks.vfsUpload.mockResolvedValue({ sourceId: 'img_asset_101' });
    mocks.notesSaveAsset.mockImplementation(async (noteId: string, _b64: string, ext = 'png') => ({
      absolute_path: `/abs/notes_assets/_global/${noteId}/asset_1.${ext}`,
      relative_path: `notes_assets\\_global\\${noteId}\\asset_1.${ext}`,
    }));
    mocks.updateNoteContent.mockResolvedValue({
      ok: true,
      value: { id: 'note_created_1', name: 'Attention' },
    });
    mocks.saveTextAsNote.mockResolvedValue({
      ok: true,
      noteId: 'note_created_1',
      title: 'Attention',
      landed: 'root',
    });
    mocks.saveTextAsNoteAndNotify.mockResolvedValue({
      ok: true,
      noteId: 'note_created_1',
      title: 'Attention',
      landed: 'root',
    });
    mocks.appendTextToNoteAndNotify.mockResolvedValue({
      ok: true,
      noteId: 'note_course_1',
      title: '线性代数 MIT 18.06',
    });
    mocks.saveAnkiCards.mockResolvedValue({
      savedIds: ['anki_card_88'],
      taskId: 'task_1',
    });
    mocks.invoke.mockResolvedValue({ states: [{ ankiCardId: 'anki_card_88' }] });
    useBrowserSessionStore.getState().reset();
  });

  it('keeps separate host deduplication scopes for two distinct source passages', async () => {
    for (const prefix of ['乙组', '乙组', '甲组']) {
      await createBrowserFlashcardAndEnqueue({
        selectionText: '同一句', pageUrl: 'https://example.org/lesson', prefix, suffix: '记录数据。',
      });
    }
    const [first, retry, second] = mocks.saveAnkiCards.mock.calls.map(args => args[0]);
    expect(first.documentId).toBe(retry.documentId);
    expect(first.cards[0].id).toBe(retry.cards[0].id);
    expect(first.documentId).not.toBe(second.documentId);
    expect(first.cards[0].fields.SourceUrl).not.toBe(second.cards[0].fields.SourceUrl);
  });

  it('keeps a preformatted example intact and honors page-only captures', async () => {
    const semanticMarkdown = '```\nfor v in values:\n    print(v)\n```';
    const pageUrl = 'https://example.org/lesson';
    await createBrowserFlashcardAndEnqueue({ pageUrl, semanticMarkdown, pageOnly: true });
    const saved = mocks.saveAnkiCards.mock.calls[0][0].cards[0];
    expect(saved.back).toBe(semanticMarkdown);
    expect(saved.fields.SourceUrl).toBe(pageUrl);
    await saveBrowserExcerptAsNote({ pageUrl, semanticMarkdown, pageOnly: true });
    expect(mocks.saveTextAsNoteAndNotify.mock.calls[0][0].content).toContain(semanticMarkdown);
  });

  it('saves a long excerpt even when text fragments exceed the locator budget', async () => {
    const input = { selectionText: '热'.repeat(54), pageUrl: 'https://example.com/test-page.html' };
    expect(await saveBrowserExcerptAsNote(input)).toMatchObject({ ok: true });
    const content = mocks.saveTextAsNoteAndNotify.mock.calls[0][0].content;
    expect(content).toContain(input.selectionText);
    expect(content).toContain('[打开原网页](' + input.pageUrl + ')');
    expect(await createBrowserFlashcardAndEnqueue(input)).toMatchObject({ ok: true });
    const card = mocks.saveAnkiCards.mock.calls[0][0].cards[0];
    expect(card.back).toBe(input.selectionText);
    expect(card.fields.SourceUrl).toBe(input.pageUrl);
  });

  it('persists note screenshots via NotesAPI.saveAsset into notes_assets/... and escapes bracketed titles (P1-4)', async () => {
    expect(escapeMarkdownLinkLabel('[2401.12345] Attention\nIs All You Need')).toBe(
      '\\[2401.12345\\] Attention Is All You Need',
    );

    const res = await saveBrowserExcerptAsNote({
      semanticMarkdown: 'Scaled Dot-Product Attention:\n\n$$\\text{Attention}(Q,K,V)$$',
      imageDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      pageUrl: 'https://arxiv.org/abs/1706.03762',
      pageTitle: '[1706.03762] Attention Is All You Need\n(NeurIPS)',
    });

    expect(res).toEqual({ ok: true, noteId: 'note_created_1' });
    expect(mocks.vfsUpload).not.toHaveBeenCalled();
    expect(mocks.notesSaveAsset).toHaveBeenCalledWith(
      'note_created_1',
      'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      'webp',
    );
    expect(mocks.updateNoteContent).toHaveBeenCalledTimes(1);
    const [, updatedMd] = mocks.updateNoteContent.mock.calls[0];
    expect(updatedMd).toContain('notes_assets/_global/note_created_1/asset_1.webp');
    expect(updatedMd).toContain('\\[1706.03762\\] Attention Is All You Need (NeurIPS)');
    expect(updatedMd).toContain('ds-anchor://v1/custom/browser');
    expect(updatedMd).toContain('#:~:text=');
    expect(mocks.notifySaveTextAsNoteResult).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, noteId: 'note_created_1' }),
    );
    expect(mocks.upsertAnchorEdges).toHaveBeenCalledTimes(1);
  });

  it('never swallows NotesAPI.saveAsset failure as fake success and rolls back incomplete note (P1-4)', async () => {
    mocks.notesSaveAsset.mockRejectedValueOnce(new Error('Storage write failed'));

    const res = await saveBrowserExcerptAsNote({
      semanticMarkdown: 'Important lemma',
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      pageUrl: 'https://example.edu/lemma',
      pageTitle: 'Lemma 1',
    });

    expect(res).toEqual({ ok: false, error: 'Storage write failed' });
    expect(mocks.deleteNote).toHaveBeenCalledWith('note_created_1');
    expect(mocks.notifySaveTextAsNoteResult).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith('error', expect.any(String));
  });

  it('saves the image and confirms a resolved enqueue even with no new queue entries', async () => {
    mocks.invoke.mockResolvedValueOnce({ enqueued: 0 });
    const res = await createBrowserFlashcardAndEnqueue({
      semanticMarkdown: '微积分基本定理\n$$\\int_a^b f(x)\\,dx = F(b) - F(a)$$',
      imageDataUrl: 'data:image/png;base64,QUFCQg==',
      pageUrl: 'https://example.edu/calculus/ftc',
      pageTitle: '微积分讲义',
    });

    expect(res).toEqual({
      ok: true, persisted: true, queued: true, cardIds: ['anki_card_88'],
      savedCardIds: ['anki_card_88'], unconfirmedCardIds: [],
    });
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    expect(mocks.saveAnkiCards.mock.calls[0][0].options.max_cards_per_mistake).toBe(1);
    const savedCard = mocks.saveAnkiCards.mock.calls[0][0].cards[0];
    expect(savedCard.images).toEqual(['vfs://img_asset_101']);
    expect(savedCard.fields._source_origin).toBe('browser_capture');
    expect(savedCard.fields._source_anchor).toMatch(/^ds-anchor:\/\/v1\/custom\/browser/);

    expect(mocks.invoke).toHaveBeenCalledWith('fsrs_enqueue_cards', {
      ankiCardIds: ['anki_card_88'],
    });
    expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.emitFlashcardsChanged).toHaveBeenCalledWith('browser-capture');

    expect(mocks.notify).toHaveBeenCalledWith('success', expect.any(String), undefined,
      expect.objectContaining({ replaceKey: 'flashcard-queue:anki_card_88' }));
    expect(mocks.vfsDelete).not.toHaveBeenCalled();
  });

  const capture = {
    semanticMarkdown: '微积分基本定理',
    imageDataUrl: 'data:image/png;base64,QUFCQg==',
    pageUrl: 'https://example.edu/calculus/ftc',
    pageTitle: '微积分讲义',
  };

  it('cleans up only the new image when saving fails and never queues an unsaved card', async () => {
    mocks.saveAnkiCards.mockRejectedValueOnce(new Error('db write failed'));
    expect(await createBrowserFlashcardAndEnqueue(capture)).toEqual({
      ok: false, persisted: false, queued: false, error: 'db write failed',
      savedCardIds: [], unconfirmedCardIds: [],
    });
    expect(mocks.vfsDelete).toHaveBeenCalledWith('img_asset_101');
    mocks.saveAnkiCards.mockResolvedValueOnce({ savedIds: [' ', ''], failed: [{ error: 'empty' }] });
    expect(await createBrowserFlashcardAndEnqueue({ ...capture, imageDataUrl: 'vfs://old' }))
      .toMatchObject({ persisted: false, error: 'empty' });
    expect(mocks.vfsDelete).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.emitFlashcardsChanged).not.toHaveBeenCalled();
    expect(mocks.upsertAnchorEdges).not.toHaveBeenCalled();
  });

  it('keeps the image, library update and source edge when the only enqueue fails', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('queue busy'));
    expect(await createBrowserFlashcardAndEnqueue(capture)).toEqual({
      ok: false, persisted: true, queued: false, cardIds: ['anki_card_88'],
      savedCardIds: ['anki_card_88'], unconfirmedCardIds: ['anki_card_88'],
    });
    expect(mocks.vfsDelete).not.toHaveBeenCalled();
    expect(mocks.emitFlashcardsChanged).toHaveBeenCalledWith('browser-capture');
    expect(mocks.upsertAnchorEdges).toHaveBeenCalledWith([expect.objectContaining({
      sourceResourceId: 'anki_card_88', targetAnchor: expect.objectContaining({ namespace: 'browser' }),
    })]);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledWith('warning', expect.any(String), undefined,
      expect.objectContaining({ replaceKey: 'flashcard-queue:anki_card_88' }));
    await mocks.notify.mock.calls[0][3].action.onClick();
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenLastCalledWith('fsrs_enqueue_cards', { ankiCardIds: ['anki_card_88'] });
    expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the newer browser success and its action when an older same-card retry fails late', async () => {
    const input = { selectionText: 'same passage', pageUrl: capture.pageUrl };
    const busy = new Error('busy');
    let rejectRetry!: (error: Error) => void;
    mocks.invoke.mockRejectedValueOnce(busy)
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectRetry = reject; }))
      .mockResolvedValueOnce({ enqueued: 0 });

    await createBrowserFlashcardAndEnqueue(input);
    const retry = mocks.notify.mock.calls[0][3].action.onClick;
    const older = retry();
    expect(await createBrowserFlashcardAndEnqueue(input)).toMatchObject({ queued: true });
    rejectRetry(busy);
    await older;
    await retry();

    expect(mocks.notify.mock.calls.map(([type, , , options]) => [type, options.replaceKey])).toEqual([
      ['warning', 'flashcard-queue:anki_card_88'],
      ['success', 'flashcard-queue:anki_card_88'],
    ]);
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    mocks.notify.mock.calls[1][3].action.onClick();
    expect(mocks.launchWorkbenchApp).toHaveBeenCalledWith({ typeId: 'flashcards', reason: 'api' });
  });

  it('suppresses a late initial browser success without disabling the newer warning', async () => {
    let confirm!: () => void;
    mocks.invoke.mockImplementationOnce(() => new Promise<void>(resolve => { confirm = resolve; }))
      .mockRejectedValueOnce(new Error('busy'));
    const older = createBrowserFlashcardAndEnqueue(capture);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    expect(await createBrowserFlashcardAndEnqueue(capture)).toMatchObject({ queued: false });
    confirm();
    expect(await older).toMatchObject({ queued: true });
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    await mocks.notify.mock.calls[0][3].action.onClick();
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    expect(mocks.notify.mock.calls.map(([type]) => type)).toEqual(['warning', 'success']);
  });

  it('trims and deduplicates saved, duplicate and mapped IDs and retries only the shrinking pending set', async () => {
    mocks.saveAnkiCards.mockResolvedValueOnce({
      savedIds: [' c ', 'a', ' ', 'c'], duplicatedIds: [' a', 'b '],
      cardIdMappings: [{ persistedId: 'b' }, { persistedId: ' d ' }],
    });
    const busy = new Error('busy');
    mocks.invoke.mockRejectedValueOnce(busy).mockResolvedValueOnce({ enqueued: 0 })
      .mockRejectedValueOnce(busy).mockResolvedValueOnce({ enqueued: 1 });
    const result = await createBrowserFlashcardAndEnqueue(capture);
    expect(result).toMatchObject({
      ok: false, persisted: true, queued: false,
      savedCardIds: ['c', 'a', 'b', 'd'], unconfirmedCardIds: ['c', 'b'],
    });
    expect(mocks.upsertAnchorEdges).toHaveBeenCalledWith(result.savedCardIds.map(sourceResourceId =>
      expect.objectContaining({ sourceResourceId, targetAnchor: expect.objectContaining({ namespace: 'browser' }) })
    ));
    expect(mocks.emitFlashcardsChanged).toHaveBeenCalledWith('browser-capture');
    expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(1);

    let rejectPending!: (error: Error) => void;
    mocks.invoke.mockResolvedValueOnce({ enqueued: 0 })
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectPending = reject; }));
    const retry = mocks.notify.mock.calls[0][3].action.onClick;
    const first = retry();
    await retry();
    expect(mocks.invoke).toHaveBeenCalledTimes(6);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(2));
    rejectPending(busy);
    await first;
    expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(2);
    await mocks.notify.mock.calls[1][3].action.onClick();
    await retry(); // A stale click after confirmation must have no effect.
    expect(mocks.invoke.mock.calls).toEqual(['c', 'a', 'b', 'd', 'c', 'b', 'b'].map(id =>
      ['fsrs_enqueue_cards', { ankiCardIds: [id] }]));
    expect(mocks.notify.mock.calls.map(([type, , , options]) => [type, options.replaceKey])).toEqual([
      ['warning', 'flashcard-queue:a,b,c,d'],
      ['warning', 'flashcard-queue:a,b,c,d'],
      ['success', 'flashcard-queue:a,b,c,d'],
    ]);
    expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(3);
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    expect(mocks.vfsUpload).toHaveBeenCalledTimes(1);
    expect(mocks.vfsDelete).not.toHaveBeenCalled();
    expect(mocks.upsertAnchorEdges).toHaveBeenCalledTimes(1);
    expect(mocks.emitFlashcardsChanged).toHaveBeenCalledTimes(1);
  });

  it('captures course video moment via NotesAPI.saveAsset: creates note on 1st click and CAS-appends on 2nd click', async () => {
    expect(
      buildCanonicalVideoTimestampUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2', 252),
    ).toBe('https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=252');
    expect(
      buildCanonicalVideoTimestampUrl(
        'https://www.icourse163.org/learn/PKU-1001#/learn/content?type=detail&id=99',
        88,
      ),
    ).toBe('https://www.icourse163.org/learn/PKU-1001#/learn/content?type=detail&id=99');

    mocks.captureVideoMoment.mockResolvedValue({
      ok: true,
      imageDataUrl: 'data:image/jpeg;base64,RlJBTUUx',
      currentTime: 252,
      duration: 1200,
      pageUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      pageTitle: '线性代数 MIT 18.06',
      activeCaptionText: '列空间是所有列向量的线性组合',
    });

    const first = await captureCourseVideoNoteMoment({
      sessionId: 'bs_1',
      fallbackUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
    });
    expect(first).toMatchObject({
      ok: true,
      noteId: 'note_created_1',
      timestampLabel: '04:12',
      appended: false,
    });
    expect(mocks.saveTextAsNote).toHaveBeenCalledTimes(1);
    expect(mocks.notesSaveAsset).toHaveBeenCalledWith(
      'note_created_1',
      'data:image/jpeg;base64,RlJBTUUx',
      'jpg',
    );
    expect(mocks.vfsUpload).not.toHaveBeenCalled();

    const second = await captureCourseVideoNoteMoment({
      sessionId: 'bs_1',
      fallbackUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      existingNoteId: first.noteId,
    });
    expect(second).toMatchObject({
      ok: true,
      noteId: 'note_course_1',
      appended: true,
    });
    expect(mocks.appendTextToNoteAndNotify).toHaveBeenCalledTimes(1);
    expect(mocks.appendTextToNoteAndNotify.mock.calls[0][0].content).toContain('04:12');
    expect(mocks.appendTextToNoteAndNotify.mock.calls[0][0].content).toContain(
      'notes_assets/_global/note_created_1/asset_1.jpg',
    );
  });

  it.each([
    ['https://www.youtube.com/shorts/a', 'https://www.youtube.com/shorts/b'],
    ['https://www.youtube.com/embed/first', 'https://www.youtube.com/embed/second'],
    ['https://lessons.example/#/course/one', 'https://lessons.example/#/course/two'],
  ])('keeps different lessons apart even when they share a player shell: %s', (first, second) => {
    expect(isSameVideoLessonUrl(first, second)).toBe(false);
    expect(isSameVideoLessonUrl(first, buildCanonicalVideoTimestampUrl(first, 15))).toBe(true);
  });

  it('does not append a frame from another lesson to the original note', async () => {
    mocks.captureVideoMoment.mockResolvedValueOnce({
      ok: true, pageUrl: 'https://lessons.example/two', currentTime: 45, activeCaptionText: 'Other lesson',
    });
    const result = await captureCourseVideoNoteMoment({
      sessionId: 's1', existingNoteId: 'note-one', fallbackUrl: 'https://lessons.example/one',
    });
    expect(result.ok).toBe(false);
    expect(mocks.appendTextToNoteAndNotify).not.toHaveBeenCalled();
    expect(mocks.saveTextAsNoteAndNotify).not.toHaveBeenCalled();
  });

  it.each(['failed', 'superseded'])('does not seek in the wrong tab after a %s switch', async (outcome) => {
    const pageUrl = 'https://lessons.example/one';
    const { anchor } = buildBrowserVideoAnchor({ pageUrl, timeSec: 32 });
    useBrowserSessionStore.setState({
      sessionId: 's1', activeTabId: 't2', currentUrl: 'https://lessons.example/two',
      tabs: [{ tabId: 't1', url: pageUrl, title: 'First', active: false }],
    });
    const switchTab = vi.fn(async () => {
      if (outcome === 'failed') throw new Error('tab closed');
      useBrowserSessionStore.setState({ activeTabId: 't3', currentUrl: pageUrl });
    });
    expect(await executeBrowserAnchorReveal(anchor, { switchTab })).toBe(false);
    expect(switchTab).toHaveBeenCalledWith('t1');
    expect(mocks.videoControl).not.toHaveBeenCalled();
  });

  it('does not acknowledge a failed navigation or leave a seek for a later visit', async () => {
    const { anchor } = buildBrowserVideoAnchor({ pageUrl: 'https://lessons.example/one', timeSec: 32 });
    const navigate = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await executeBrowserAnchorReveal(anchor, { sessionId: 's1', navigate });
    expect(result).toBe(false);
    expect(useBrowserSessionStore.getState().pendingAnchorReveal).toBeNull();
  });

  it('does not apply an old seek response to a second tab showing the same URL', async () => {
    const pageUrl = 'https://lessons.example/one';
    const { anchor } = buildBrowserVideoAnchor({ pageUrl, timeSec: 32 });
    useBrowserSessionStore.setState({ sessionId: 's1', activeTabId: 't1', currentUrl: pageUrl });
    mocks.videoControl.mockImplementationOnce(async () => {
      useBrowserSessionStore.setState({ activeTabId: 't2' });
      return { hasVideo: true, currentTime: 32 };
    });
    await executeBrowserAnchorReveal(anchor);
    expect(useBrowserSessionStore.getState().activeVideo).toBeNull();
  });

  it('reveals browser video anchor with 0ms seek in Workbench, or falls back to openUrl outside Workbench', async () => {
    mocks.videoControl.mockResolvedValue({
      hasVideo: true,
      currentTime: 252,
      duration: 1200,
      paused: false,
      playbackRate: 1,
    });
    const navigateSpy = vi.fn(async () => undefined);

    const parsed = parseSemanticAnchor(
      'ds-anchor://v1/custom/browser?id=vid_1234567890abcdef&loc=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1xx411c7mD%3Fp%3D2%26t%3D252&p.baseUrl=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1xx411c7mD%3Fp%3D2&p.mode=video&p.timeSec=252',
    );
    expect(parsed?.kind).toBe('custom');
    if (!parsed || parsed.kind !== 'custom') throw new Error('expected custom anchor');

    await executeBrowserAnchorReveal(parsed, {
      sessionId: 'bs_1',
      currentUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=10',
      tabs: [],
      navigate: navigateSpy,
    });
    expect(mocks.videoControl).toHaveBeenCalledWith('bs_1', { action: 'seek', timeSec: 252 });
    expect(navigateSpy).not.toHaveBeenCalled();

    mocks.videoControl.mockClear();
    await executeBrowserAnchorReveal(parsed, {
      sessionId: 'bs_1',
      currentUrl: 'https://arxiv.org/abs/1706.03762',
      tabs: [],
      navigate: navigateSpy,
    });
    expect(navigateSpy).toHaveBeenCalledWith(
      'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=252',
      { forceUserControl: true },
    );
    expect(useBrowserSessionStore.getState().pendingAnchorReveal).toMatchObject({
      mode: 'video',
      timeSec: 252,
    });

    mocks.launchWorkbenchApp.mockClear();
    mocks.isWorkbenchHostEnabled.mockReturnValue(false);
    const revealedOutside = await executeBrowserAnchorReveal(parsed);
    expect(revealedOutside).toBe(true);
    expect(mocks.openUrl).toHaveBeenCalledWith('https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=252');
    expect(mocks.launchWorkbenchApp).not.toHaveBeenCalled();
  });
});
