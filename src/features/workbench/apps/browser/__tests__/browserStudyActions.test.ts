import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  vfsUpload: vi.fn(),
  saveTextAsNoteAndNotify: vi.fn(),
  appendTextToNoteAndNotify: vi.fn(),
  saveAnkiCards: vi.fn(),
  emitFlashcardsChanged: vi.fn(),
  requestFlashcardsDueRefresh: vi.fn(),
  launchWorkbenchApp: vi.fn(),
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
  },
}));

vi.mock('@/shared/notes', () => ({
  deriveNoteTitle: (text: string, fallback?: string) => text.slice(0, 30) || fallback || '笔记',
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
  requestFlashcardsDueRefresh: (...args: unknown[]) => mocks.requestFlashcardsDueRefresh(...args),
}));

vi.mock('@/shared/workbenchHost', () => ({
  launchWorkbenchApp: (...args: unknown[]) => mocks.launchWorkbenchApp(...args),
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
  buildCanonicalVideoTimestampUrl,
  captureCourseVideoNoteMoment,
  createBrowserFlashcardAndEnqueue,
  executeBrowserAnchorReveal,
  saveBrowserExcerptAsNote,
} from '../browserStudyActions';

describe('browserStudyActions Wave 3 real study closures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.vfsUpload.mockResolvedValue({ sourceId: 'img_asset_101' });
    mocks.saveTextAsNoteAndNotify.mockResolvedValue({
      ok: true,
      noteId: 'note_created_1',
      title: 'Attention',
      landed: 'root',
    });
    mocks.appendTextToNoteAndNotify.mockResolvedValue({
      ok: true,
      noteId: 'note_course_1',
    });
    mocks.saveAnkiCards.mockResolvedValue({
      savedIds: ['anki_card_88'],
      taskId: 'task_1',
    });
    mocks.invoke.mockResolvedValue({ states: [{ ankiCardId: 'anki_card_88' }] });
    useBrowserSessionStore.getState().reset();
  });

  it('uploads screenshot to VFS and persists real note with #:~:text= + ds-anchor provenance', async () => {
    const res = await saveBrowserExcerptAsNote({
      semanticMarkdown: 'Scaled Dot-Product Attention:\n\n$$\\text{Attention}(Q,K,V)$$',
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      pageUrl: 'https://arxiv.org/abs/1706.03762',
      pageTitle: 'Attention Is All You Need',
    });

    expect(res).toEqual({ ok: true, noteId: 'note_created_1' });
    expect(mocks.vfsUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        mimeType: 'image/png',
        base64Content: 'iVBORw0KGgo=',
        fileType: 'image',
      }),
    );
    expect(mocks.saveTextAsNoteAndNotify).toHaveBeenCalledTimes(1);
    const noteArg = mocks.saveTextAsNoteAndNotify.mock.calls[0][0];
    expect(noteArg.content).toContain('vfs://img_asset_101');
    expect(noteArg.content).toContain('ds-anchor://v1/custom/browser');
    expect(noteArg.content).toContain('#:~:text=');
    expect(mocks.upsertAnchorEdges).toHaveBeenCalledTimes(1);
  });

  it('executes two-step save_anki_cards -> fsrs_enqueue_cards and refreshes due counter', async () => {
    const res = await createBrowserFlashcardAndEnqueue({
      semanticMarkdown: '微积分基本定理\n$$\\int_a^b f(x)\\,dx = F(b) - F(a)$$',
      imageDataUrl: 'data:image/png;base64,AABB',
      pageUrl: 'https://example.edu/calculus/ftc',
      pageTitle: '微积分讲义',
    });

    expect(res).toEqual({ ok: true, cardIds: ['anki_card_88'] });
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    const savedCard = mocks.saveAnkiCards.mock.calls[0][0].cards[0];
    expect(savedCard.images).toEqual(['vfs://img_asset_101']);
    expect(savedCard.fields._source_origin).toBe('browser_capture');
    expect(savedCard.fields._source_anchor).toMatch(/^ds-anchor:\/\/v1\/custom\/browser/);

    expect(mocks.invoke).toHaveBeenCalledWith('fsrs_enqueue_cards', {
      ankiCardIds: ['anki_card_88'],
    });
    expect(mocks.requestFlashcardsDueRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.emitFlashcardsChanged).toHaveBeenCalledWith('browser-capture');
  });

  it('captures course video moment: creates note on 1st click and CAS-appends on 2nd click while preserving Bilibili p= & MOOC hash', async () => {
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
      imageDataUrl: 'data:image/jpeg;base64,FRAME1',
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
    expect(mocks.saveTextAsNoteAndNotify).toHaveBeenCalledTimes(1);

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
    expect(mocks.appendTextToNoteAndNotify.mock.calls[0][0].content).toContain('vfs://img_asset_101');
  });

  it('reveals browser video anchor with 0ms seek when same video is already open, or navigates when closed', async () => {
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

    // Same BV & same p=2 (even with old t=10) -> seek directly without reloading page!
    await executeBrowserAnchorReveal(parsed, {
      sessionId: 'bs_1',
      currentUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=10',
      tabs: [],
      navigate: navigateSpy,
    });
    expect(mocks.videoControl).toHaveBeenCalledWith('bs_1', { action: 'seek', timeSec: 252 });
    expect(navigateSpy).not.toHaveBeenCalled();

    // Different page open -> stores pendingAnchorReveal & navigates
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
  });
});
