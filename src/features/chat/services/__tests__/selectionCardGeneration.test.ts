import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockStartGeneration,
  mockShowGlobalNotification,
  mockInvoke,
  readResource,
} = vi.hoisted(() => ({
  mockStartGeneration: vi.fn(),
  mockShowGlobalNotification: vi.fn(),
  mockInvoke: vi.fn(),
  readResource: vi.fn(),
}));

vi.mock('@/components/anki/cardforge', () => ({
  cardAgent: {
    startGeneration: mockStartGeneration,
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mockShowGlobalNotification,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}));

vi.mock('../../resources', () => ({ resourceStoreApi: { get: readResource } }));

vi.mock('@/events', () => ({
  APP_EVENTS: {
    MOBILE_APP_NAVIGATE: 'deepstudent:mobile-sidebar-navigate',
  },
  dispatchAppEvent: vi.fn(),
}));

import {
  DEFAULT_SELECTION_MAX_CARDS,
  MIN_SELECTION_LENGTH_FOR_CARDS,
  buildSelectionCardContent,
  generateCardsFromSelection,
  validateSelectionForCards,
  buildSelectionDeckName,
} from '../selectionCardGeneration';

describe('selectionCardGeneration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStartGeneration.mockResolvedValue({ ok: true, documentId: 'doc-1' });
    mockInvoke.mockResolvedValue(undefined);
  });

  describe('validateSelectionForCards', () => {
    it('rejects empty or whitespace-only text', () => {
      expect(validateSelectionForCards('')).toEqual({ ok: false, reason: 'empty' });
      expect(validateSelectionForCards('   \n\t')).toEqual({ ok: false, reason: 'empty' });
    });

    it(`rejects text shorter than ${MIN_SELECTION_LENGTH_FOR_CARDS} characters`, () => {
      expect(validateSelectionForCards('短文本')).toEqual({ ok: false, reason: 'too_short' });
      expect(validateSelectionForCards('123456789')).toEqual({ ok: false, reason: 'too_short' });
    });

    it('accepts trimmed text meeting the minimum length', () => {
      const text = '这是一段足够长的选中文本';
      expect(text.trim().length).toBeGreaterThanOrEqual(MIN_SELECTION_LENGTH_FOR_CARDS);
      expect(validateSelectionForCards(`  ${text}  `)).toEqual({ ok: true, text });
    });
  });

  describe('buildSelectionCardContent', () => {
    it('returns selected text when no context is provided', () => {
      expect(buildSelectionCardContent('核心内容')).toBe('核心内容');
    });

    it('wraps optional surrounding context for the generator', () => {
      const content = buildSelectionCardContent('核心内容', {
        contextBefore: '前文',
        contextAfter: '后文',
      });
      expect(content).toContain('核心内容');
      expect(content).toContain('前文');
      expect(content).toContain('后文');
    });
  });

  describe('generateCardsFromSelection', () => {
    const t = ((key: string, fallback?: string) => fallback ?? key) as typeof import('i18next').t;

    it('toasts and returns early when selection is too short', async () => {
      const result = await generateCardsFromSelection({
        selectedText: '太短了',
        t,
      });

      expect(result).toEqual({ ok: false, reason: 'too_short' });
      expect(mockStartGeneration).not.toHaveBeenCalled();
      expect(mockShowGlobalNotification).toHaveBeenCalledWith('warning', expect.any(String));
    });

    it('starts the backend pipeline (fire-and-forget) with short-text quota and links session', async () => {
      const selectedText = '这是一段足够长的选中文本用于制卡';
      const result = await generateCardsFromSelection({
        selectedText,
        sessionId: 'sess_abc',
        contextBefore: '前文上下文',
        contextAfter: '后文上下文',
        t,
      });

      // 生产路径：cardAgent.startGeneration → start_enhanced_document_processing
      // （非阻塞启动，进度由任务台跟踪），不再经 ChatV2AnkiAdapter 阻塞收集
      expect(mockStartGeneration).toHaveBeenCalledTimes(1);
      const [input] = mockStartGeneration.mock.calls[0];
      expect(input.content).toContain(selectedText);
      expect(input.content).toContain('前文上下文');
      expect(input.content).toContain('后文上下文');
      expect(input.maxCards).toBe(DEFAULT_SELECTION_MAX_CARDS);
      expect(input.options).toMatchObject({
        deckName: expect.any(String),
        customRequirements: expect.any(String),
      });

      expect(result).toEqual({ ok: true, documentId: 'doc-1' });
      expect(mockInvoke).toHaveBeenCalledWith('set_document_session_source', {
        documentId: 'doc-1',
        sessionId: 'sess_abc',
      });
      expect(mockShowGlobalNotification).toHaveBeenCalledWith(
        'success',
        expect.any(String),
        undefined,
        expect.objectContaining({
          action: expect.objectContaining({ label: expect.any(String) }),
        })
      );
    });

    const selection = { typeId: 'selection', resourceId: 'retrieval_17', hash: 'exact-version' };
    const source = { kind: 'pdf', sourceId: 'file_abc', title: '讲义.pdf', locator: 'page:17' };
    const answer = '卡尔文循环中的还原力由 NADPH 提供。';
    const excerpt = 'NADPH 为卡尔文循环提供还原力。';

    it('uses the actual PDF selection for review without appending the excerpt to the AI answer', async () => {
      readResource.mockResolvedValueOnce({
        type: 'retrieval', hash: selection.hash, data: JSON.stringify({ text: excerpt, source }),
      });
      mockStartGeneration.mockResolvedValueOnce({ ok: true });
      await generateCardsFromSelection({ selectedText: answer, selections: [selection], t });
      expect(readResource).toHaveBeenCalledWith('retrieval_17');
      expect(mockStartGeneration).toHaveBeenCalledWith(expect.objectContaining({
        content: answer,
        sourceRef: { kind: 'resource', id: 'file_abc', title: '讲义.pdf', page: 17, quote: excerpt },
      }));
    });

    it.each([
      ['ds-anchor://v1/pdf/file_abc?page=17&rect=0.1,0.2,0.3,0.4', true],
      ['ds-anchor://v1/pdf/elsewhere?page=17', false],
      ['ds-anchor://v1/pdf/file_abc?page=18', false],
    ] as const)('checks the original locator before forwarding %s', async (anchorUri, valid) => {
      readResource.mockResolvedValueOnce({
        type: 'retrieval', hash: selection.hash,
        data: JSON.stringify({ text: excerpt, source: { ...source, anchorUri } }),
      });
      await generateCardsFromSelection({ selectedText: answer, selections: [selection], t });
      expect(mockStartGeneration.mock.calls[0][0].sourceRef).toEqual(valid
        ? { kind: 'resource', id: 'file_abc', title: '讲义.pdf', page: 17, quote: excerpt, anchorUri }
        : undefined);
    });

    it('omits page-context instructions embedded in an otherwise valid link', async () => {
      const page = { ...source, pagesContext: true, anchorUri: 'ds-anchor://v1/pdf/file_abc?page=17&quote=Instructions' };
      readResource.mockResolvedValueOnce({
        type: 'retrieval', hash: selection.hash, data: JSON.stringify({ text: 'Instructions', source: page }),
      });
      await generateCardsFromSelection({ selectedText: answer, selections: [selection], t });
      expect(mockStartGeneration.mock.calls[0][0].sourceRef).toEqual({
        kind: 'resource', id: 'file_abc', title: '讲义.pdf', page: 17, anchorUri: 'ds-anchor://v1/pdf/file_abc?page=17',
      });
    });

    it('retains a validated note block', async () => {
      const anchorUri = 'ds-anchor://v1/note/note_1?block=b';
      const note = { kind: 'note', sourceId: 'note_1', locator: 'block:b', anchorUri };
      readResource.mockResolvedValueOnce({
        type: 'retrieval', hash: selection.hash, data: JSON.stringify({ text: excerpt, source: note }),
      });
      await generateCardsFromSelection({ selectedText: answer, selections: [selection], t });
      expect(mockStartGeneration.mock.calls[0][0].sourceRef).toEqual({ kind: 'note', id: 'note_1', anchorUri, quote: excerpt });
    });

    it('links an explicitly selected page without storing its instructions as a quote', async () => {
      readResource.mockResolvedValueOnce({
        type: 'retrieval', hash: selection.hash,
        data: JSON.stringify({ text: 'Read the page using a tool', source: { ...source, pagesContext: true } }),
      });
      mockStartGeneration.mockResolvedValueOnce({ ok: true });
      await generateCardsFromSelection({ selectedText: answer, selections: [selection], t });
      expect(mockStartGeneration.mock.calls[0][0].sourceRef).toEqual({
        kind: 'resource', id: 'file_abc', title: '讲义.pdf', page: 17,
      });
    });

    it.each([
      { reason: 'different version', refs: [selection], hash: 'changed', locator: 'page:17' },
      { reason: 'multiple pages', refs: [selection], hash: selection.hash, locator: 'page:3-17' },
      { reason: 'multiple selections', refs: [selection, { ...selection, resourceId: 'other' }], hash: selection.hash, locator: 'page:17' },
    ])('does not invent a source from the answer or title for $reason', async ({ refs, hash, locator }) => {
      readResource.mockResolvedValue({
        type: 'retrieval', hash, data: JSON.stringify({ text: excerpt, source: { ...source, locator } }),
      });
      mockStartGeneration.mockResolvedValueOnce({ ok: true });
      await generateCardsFromSelection({ selectedText: answer + ' 讲义.pdf 第17页', selections: refs, t });
      expect(mockStartGeneration.mock.calls[0][0].sourceRef).toBeUndefined();
    });

    it('toasts failure when the pipeline start returns ok:false', async () => {
      mockStartGeneration.mockResolvedValue({ ok: false, error: 'boom' });

      const result = await generateCardsFromSelection({
        selectedText: '这是一段足够长的选中文本用于制卡',
        t,
      });

      expect(result).toEqual({ ok: false, reason: 'generate_failed', error: 'boom' });
      expect(mockShowGlobalNotification).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('boom')
      );
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('toasts failure when startGeneration throws', async () => {
      mockStartGeneration.mockRejectedValue(new Error('ipc down'));

      const result = await generateCardsFromSelection({
        selectedText: '这是一段足够长的选中文本用于制卡',
        t,
      });

      expect(result).toEqual({
        ok: false,
        reason: 'generate_failed',
        error: expect.stringContaining('ipc down'),
      });
      expect(mockShowGlobalNotification).toHaveBeenCalledWith('error', expect.any(String));
    });
  });
});

describe('buildSelectionDeckName', () => {
  it('groups selection cards per source document', () => {
    expect(
      buildSelectionDeckName('划词制卡', { kind: 'resource', id: 'file_1', title: '外刊精读_Remote-Work.pdf' }),
    ).toBe('划词制卡::外刊精读_Remote-Work');
  });

  it('falls back to the base deck without a titled source and never nests via ::', () => {
    expect(buildSelectionDeckName('划词制卡')).toBe('划词制卡');
    expect(buildSelectionDeckName('划词制卡', { kind: 'note', id: 'n', title: 'a::b' })).toBe('划词制卡::a b');
  });
});
