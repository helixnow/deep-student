import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPdfPageImageDataUrl } from '@/api/vfsRagApi';
import { addTypedEventListener } from '@/events/registry';
import { clearPendingMediaFocus } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { clearPendingNotesQuoteTargetsForTests, consumeNotesQuoteTarget } from '@/features/notes/quoteTarget';
import type { Block } from '../../../../core/types/block';
import { createChatStore } from '../../../../core/store/createChatStore';
import type { Message } from '../../../../core/types/message';
import { SourcePanelV2 } from '../../../../components/panels/SourcePanelV2';
import { extractSourcesFromMessageBlocks, resolveCitationSource } from '../../../../components/panels/sourceAdapter';
import { ContentBlock } from '../../content';

vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));
vi.mock('@/api/vfsRagApi', () => ({ getPdfPageImageDataUrl: vi.fn(async () => null) }));
const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => viewport.mobile }));

const disposers: Array<() => void> = [];
function listen(type = 'pdf-ref:open', target: 'document' | 'window' = 'document') {
  const received = vi.fn();
  disposers.push(addTypedEventListener(type, detail => received(detail), undefined, target));
  return received;
}

afterEach(() => {
  cleanup();
  disposers.splice(0).forEach(dispose => dispose());
  clearPendingMediaFocus('file_audio');
  clearPendingNotesQuoteTargetsForTests();
  viewport.mobile = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const rag = (id: string, sources: unknown[]): Block => ({
  messageId: 'm', id, type: 'rag', status: 'success', toolOutput: { sources },
});
const body = (content: string, id = 'answer'): Block => ({
  messageId: 'm', id, type: 'content', status: 'success', content,
});
const target = { title: '同名讲义', typeIndex: 1, sourceId: 'file_b', pageIndex: 3, snippet: '图乙' };

function chat(blocks: Block[], extra: Partial<Message> = {}) {
  const store = createChatStore('sess_citation_resolution');
  const message: Message = { id: 'm', role: 'assistant', timestamp: 1, blockIds: blocks.map(b => b.id), ...extra };
  store.setState({ blocks: new Map(blocks.map(b => [b.id, b])), messageMap: new Map([['m', message]]) });
  disposers.push(() => store.getState().disposeRuntimeTimers());
  return store;
}

function renderAnswer(sources: Block[], text: string) {
  const block = body(text);
  const store = chat([...sources, block]);
  const view = render(<div data-window-id="answer-window">
    <ContentBlock store={store} block={block} />
    <SourcePanelV2 store={store} messageId="m" />
  </div>);
  return { ...view, store };
}

function badges() {
  return [...document.querySelectorAll<HTMLButtonElement>('[data-citation-anchor] button')];
}
function preview(button: HTMLButtonElement) {
  fireEvent.keyDown(button, { key: 'ArrowDown' });
  return document.querySelector<HTMLElement>('[data-citation-popover][data-state="open"]')!;
}
function highlighted() {
  return document.querySelector('.usp-citation-pulse');
}

describe('answer citation identity across Markdown, preview, panel and dispatched locator', () => {
  it('chooses one complete numbered hit for both preview and navigation, even across retrieval blocks', async () => {
    const pdf = listen();
    const user = userEvent.setup();
    const missing = { title: '无 ID 同号片段', typeIndex: 1, snippet: '文本甲' };
    const blocks = [rag('r1', [missing]), rag('r2', [target])];
    renderAnswer(blocks, '证据 [知识库-1]，同一条 [1]');
    expect(preview(badges()[0])).toHaveTextContent('图乙');
    expect(badges()[0]).toHaveAccessibleName(/同名讲义.*4/);
    expect(document.querySelector('[data-citation-jump-cta]')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(pdf).toHaveBeenCalledExactlyOnceWith({
      sourceId: 'file_b', pageNumber: 4, quote: '图乙', sourceWindowId: 'answer-window',
    });
    expect(highlighted()).toHaveTextContent('图乙');
    expect(resolveCitationSource(extractSourcesFromMessageBlocks(blocks), 'rag', 1)?.id).toBe('r2-source-0');
    await user.pointer({ keys: '[TouchA]', target: badges()[1] });
    expect(pdf).toHaveBeenCalledTimes(1);
    const touchJump = document.querySelector<HTMLButtonElement>('[data-citation-popover][data-state="open"] [data-citation-jump-cta]')!;
    expect(touchJump).not.toBeNull();
    await user.pointer({ keys: '[TouchA]', target: touchJump });
    expect(pdf).toHaveBeenCalledTimes(2);
    expect(pdf.mock.calls[1]).toEqual(pdf.mock.calls[0]);
  });

  it('keeps independently numbered image and text hits distinct, including an explicit image suffix', async () => {
    const pdf = listen();
    const user = userEvent.setup();
    const { container } = renderAnswer([rag('r', [
      { citationTag: '[图片-1]', title: '图文共号', snippet: '文本甲' },
      { ...target, citationTag: '[图片-1]', source_type: 'multimodal_search', imageUrl: 'data:image/png;base64,AA==' },
      { ...target, citationTag: '[知识库-1]', sourceId: 'file_text', snippet: '正文丙', pageIndex: 0 },
    ])], '正文 [知识库-1:图片] 插图 [Image-1:image]');
    expect(badges()[0]).toHaveAccessibleName(/同名讲义.*1/);
    expect(preview(badges()[0])).toHaveTextContent('正文丙');
    fireEvent.click(badges()[0]);
    expect(highlighted()).toHaveTextContent('正文丙');
    expect(preview(badges()[1])).toHaveTextContent('图乙');
    const image = container.querySelector<HTMLElement>('.citation-image-open')!;
    expect(image).toHaveAccessibleName('同名讲义');
    await user.pointer({ keys: '[TouchA]', target: image.querySelector('img')! });
    expect(highlighted()).toHaveTextContent('图乙');
    image.focus();
    await user.keyboard(' ');
    expect(pdf.mock.calls.map(([event]) => [event.sourceId, event.pageNumber, event.quote])).toEqual([
      ['file_text', 1, '正文丙'], ['file_b', 4, '图乙'], ['file_b', 4, '图乙'],
    ]);
  });

  it('does not infer a target when two numbered hits explicitly point to different documents', () => {
    const pdf = listen();
    const { container } = renderAnswer([
      rag('one', [target]),
      rag('two', [{ ...target, sourceId: 'file_a', snippet: '另一份同名讲义' }]),
    ], '不确定 [知识库-1] [1]');
    expect(container.querySelector('[data-citation-orphan]')).toHaveTextContent('1');
    expect(container.querySelector('.chat-message-body')).toHaveTextContent('[1]');
    expect(badges()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('btn-toggle-source-panel'));
    expect(container.querySelectorAll('.usp-item-card')).toHaveLength(2);
    expect(pdf).not.toHaveBeenCalled();
  });

  it('does not replace a precise page by an earlier file without a page, or open a fractional page', () => {
    const pdf = listen();
    renderAnswer([rag('r', [
      { ...target, pageIndex: undefined, snippet: '仅文件名' },
      target,
      { ...target, pageIndex: 1.5, typeIndex: 2, snippet: '无效页码' },
    ])], '甲 [知识库-1] 乙 [知识库-2]');
    fireEvent.click(badges()[0]);
    fireEvent.click(badges()[1]);
    expect(pdf).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceId: 'file_b', pageNumber: 4 }));
    expect(highlighted()).toHaveTextContent('无效页码');
    expect(preview(badges()[1]).querySelector('[data-citation-locator="page"]')).toBeNull();
  });

  it('preserves declared historical indices and locators on citations and nested source metadata', () => {
    const pdf = listen();
    const audio = listen('media-ref:open');
    const note = listen('CHAT_OPEN_ATTACHMENT_PREVIEW', 'window');
    const saved = JSON.parse(JSON.stringify({
      ...body('', 'past'), citations: [
        { type: 'rag', title: '保存的讲义', snippet: '第 1 段', metadata: {
          type_index: 9, source_id: 'file_old', page_index: 0,
        } },
      ],
    })) as Block;
    renderAnswer([saved, rag('r', [
      { title: '录音', metadata: { citation_tag: '[知识库-5]', source_id: 'file_audio',
        timeRange: { startMs: 85432, endMs: 92000 }, page_index: 4 } },
      { title: '笔记', resourceId: 'note_old', snippet: '旧片段', pageIndex: 0 },
    ])], '[Doc-9] [来源-5] [1]');
    expect(badges()).toHaveLength(3);
    badges().forEach(button => fireEvent.click(button));
    expect(pdf).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceId: 'file_old', pageNumber: 1, quote: '第 1 段' }));
    expect(audio).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resourceId: 'file_audio', seconds: 85 }));
    expect(note).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'note_old', type: 'note' }));
    expect(consumeNotesQuoteTarget('note_old')).toBe('旧片段');
  });
});

describe('reply scope and changes to the active answer', () => {
  it('subscribes to the owning answer and routes a click only to its panel, apart from shared sources', () => {
    const pdf = listen();
    const a = body('[知识库-1]', 'a');
    const b = body('[知识库-1]', 'b');
    const aIds = ['r1', 'a'];
    const bIds = ['r2', 'b'];
    const sharedContext = { ragSources: [{ ...target, sourceId: 'file_shared', snippet: '共享' }] };
    const store = chat([rag('r1', [target]), a, rag('r2', [
      { ...target, sourceId: 'file_second', snippet: '仅回答二', pageIndex: 6 },
    ]), b], {
      blockIds: [], activeVariantId: 'v1', sharedContext,
      variants: [{ id: 'v1', modelId: 'one', status: 'success', createdAt: 1, blockIds: aIds }, { id: 'v2', modelId: 'two', status: 'success', createdAt: 2, blockIds: bIds }],
    });
    render(<>
      <ContentBlock store={store} block={a} />
      <SourcePanelV2 store={store} messageId="m" blockIds={aIds} />
      <ContentBlock store={store} block={b} />
      <SourcePanelV2 store={store} messageId="m" blockIds={bIds} />
      <SourcePanelV2 store={store} messageId="m" sharedContext={sharedContext} />
    </>);
    expect(badges()).toHaveLength(2);
    expect(preview(badges()[1])).toHaveTextContent('仅回答二');
    fireEvent.click(badges()[1]);
    expect(pdf).toHaveBeenCalledExactlyOnceWith({ sourceId: 'file_second', pageNumber: 7, quote: '仅回答二' });
    expect(screen.getAllByTestId('btn-toggle-source-panel').map(button => button.getAttribute('aria-expanded')))
      .toEqual(['false', 'true', 'false']);
  });

  it('uses the shared context when the reply has no private retrieval blocks', () => {
    const media = listen('media-ref:open');
    const block = body('[知识库-3]');
    const sharedContext = { ragSources: [{ title: '讲座', metadata: {
      source_id: 'file_audio', citation_tag: '[知识库-3]', timeRange: { startMs: 60001, endMs: 90000 },
    } }] };
    const store = chat([block], { sharedContext });
    render(<>
      <ContentBlock store={store} block={block} />
      <SourcePanelV2 store={store} messageId="m" sharedContext={sharedContext} />
    </>);
    expect(badges()).toHaveLength(1);
    expect(preview(badges()[0])).toHaveTextContent('01:00');
    fireEvent.click(badges()[0]);
    expect(media).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resourceId: 'file_audio', seconds: 60 }));
  });

  it('follows version switches and never opens the inactive version or its delayed preview', () => {
    vi.useFakeTimers();
    const pdf = listen();
    const a = body('[知识库-1]', 'a');
    const b = body('[知识库-1]', 'b');
    const store = chat([rag('r1', [target]), a, rag('r2', [
      { ...target, sourceId: 'file_second', snippet: '更正后', pageIndex: 8 },
    ]), b], {
      blockIds: [], activeVariantId: 'v1',
      variants: [
        { id: 'v1', modelId: 'one', status: 'success', createdAt: 1, meta: { versioned: true }, blockIds: ['r1', 'a'] },
        { id: 'v2', modelId: 'two', status: 'success', createdAt: 2, meta: { versioned: true }, blockIds: ['r2', 'b'] },
      ],
    });
    const answer = (block: Block) => <>
      <ContentBlock store={store} block={block} />
      <SourcePanelV2 store={store} messageId="m" />
    </>;
    const view = render(answer(a));
    expect(badges()).toHaveLength(1);
    fireEvent.mouseEnter(badges()[0].parentElement!);
    act(() => {
      const msg = store.getState().messageMap.get('m')!;
      store.setState({ messageMap: new Map([['m', { ...msg, activeVariantId: 'v2' }]]) });
    });
    view.rerender(answer(b));
    act(() => vi.advanceTimersByTime(200));
    expect(document.querySelector('[data-citation-popover]')).toBeNull();
    expect(preview(badges()[0])).toHaveTextContent('更正后');
    fireEvent.click(badges()[0]);
    expect(pdf).toHaveBeenCalledExactlyOnceWith({ sourceId: 'file_second', pageNumber: 9, quote: '更正后' });
    expect(highlighted()).toHaveTextContent('更正后');
  });

  it('isolates a second view of the same message in a different workspace window', () => {
    const pdf = listen();
    const block = body('[1]');
    const store = chat([rag('r', [target]), block]);
    render(<>{['left', 'right'].map(id => <div data-window-id={id} key={id}>
      <ContentBlock store={store} block={block} />
      <SourcePanelV2 store={store} messageId="m" />
    </div>)}</>);
    fireEvent.click(badges()[1]);
    expect(pdf).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceWindowId: 'right' }));
    expect(screen.getAllByTestId('btn-toggle-source-panel')[0]).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('citation panel targeting and lifetime', () => {
  it.each([[360, 740], [430, 850], [740, 360], [960, 700]])(
    'keeps the requested hit mounted across categories and pagination at %d × %d',
    (width, height) => {
      vi.useFakeTimers();
      viewport.mobile = width < 768;
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', height);
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
      const sources = Array.from({ length: 31 }, (_, i) => ({
        title: '同名资料 v' + i, typeIndex: i + 1, snippet: '片段' + i,
      }));
      const { container } = renderAnswer([rag('r', [
        { source_type: 'multimodal_search', typeIndex: 1, title: '另一组' },
        ...sources,
      ])], '[知识库-31]');
      container.style.width = width >= 768 ? '460px' : width + 'px';
      fireEvent.click(badges()[0]);
      expect(highlighted()).toHaveTextContent('片段30');
      const card = highlighted();
      act(() => vi.advanceTimersByTime(600));
      expect(scroll.mock.instances).toContain(card);
      expect(highlighted()).toBe(card);
      act(() => vi.advanceTimersByTime(1600));
      expect(highlighted()).toBeNull();
      expect(card).toBeInTheDocument();
    },
  );

  it.each([false, true])('isolates hidden controls and reveals the right answer on tap (mobile=%s)', async mobile => {
    viewport.mobile = mobile;
    const user = userEvent.setup();
    const title = '讲义' + 'longfilename'.repeat(10) + '-终稿.pdf';
    const { container } = renderAnswer([rag('r', [{ title, snippet: '来源甲' }, { title, snippet: '来源乙' }])],
      '阅读 [1] 与 [2]');
    const toggle = screen.getByTestId('btn-toggle-source-panel');
    const region = container.querySelector('.usp-collapse-wrapper')!;
    expect(region).toHaveAttribute('inert');
    expect(toggle).toHaveAttribute('aria-controls');
    expect(region).toContainElement(document.getElementById(toggle.getAttribute('aria-controls')!));
    await user.pointer({ keys: '[TouchA]', target: badges()[0] });
    const firstJump = document.querySelector<HTMLButtonElement>('[data-citation-popover][data-state="open"] [data-citation-jump-cta]')!;
    expect(firstJump).not.toBeNull();
    await user.pointer({ keys: '[TouchA]', target: firstJump });
    expect(region).not.toHaveAttribute('inert');
    await user.pointer({ keys: '[TouchA]', target: highlighted()! });
    expect(container.querySelector('.usp-inline-detail')).toHaveAccessibleName(title);
    expect(container.querySelector('.usp-inline-detail')).toHaveTextContent('来源甲');
    await user.pointer({ keys: '[TouchA]', target: badges()[1] });
    const secondJump = document.querySelector<HTMLButtonElement>('[data-citation-popover][data-state="open"] [data-citation-jump-cta]')!;
    expect(secondJump).not.toBeNull();
    await user.pointer({ keys: '[TouchA]', target: secondJump });
    expect(highlighted()).toHaveTextContent('来源乙');
    expect(container.querySelector('.usp-inline-detail')).toBeNull();
  });

  it('cancels pending citation scrolling when the reader closes the panel', () => {
    vi.useFakeTimers();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    renderAnswer([rag('r', [target])], '[1]');
    fireEvent.click(badges()[0]);
    const card = highlighted();
    fireEvent.click(screen.getByTestId('btn-toggle-source-panel'));
    act(() => vi.advanceTimersByTime(600));
    expect(scroll.mock.instances).not.toContain(card);
    expect(highlighted()).toBeNull();
  });

  it('retains the highlight timeout and scroll target when the same hit receives a longer snippet', () => {
    vi.useFakeTimers();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const { store } = renderAnswer([rag('r', [target])], '[1]');
    fireEvent.click(badges()[0]);
    act(() => {
      store.setState({ blocks: new Map(store.getState().blocks).set('r', rag('r', [
        { ...target, snippet: '图乙（完整原文）' },
      ])) });
    });
    expect(highlighted()).toHaveTextContent('完整原文');
    act(() => vi.advanceTimersByTime(700));
    expect(scroll.mock.instances).toContain(highlighted());
    act(() => vi.advanceTimersByTime(1400));
    expect(highlighted()).toBeNull();
  });

  it('does not carry a selection into a different hit that reuses the block position', () => {
    const { store, container } = renderAnswer([rag('r', [target])], '[1]');
    fireEvent.click(badges()[0]);
    fireEvent.click(highlighted()!);
    expect(container.querySelector('.usp-inline-detail')).toHaveTextContent('图乙');
    act(() => {
      store.setState({ blocks: new Map(store.getState().blocks).set('r', rag('r', [
        { ...target, sourceId: 'file_new', snippet: '另一篇文档' },
      ])) });
    });
    expect(highlighted()).toBeNull();
    expect(container.querySelector('.usp-inline-detail')).toBeNull();
  });
});

describe('retrieval ledger boundaries', () => {
  it('resolves repeated pages without treating the chunk position as the page identity', () => {
    const samePage = { ...target, source_type: 'multimodal_search', chunkIndex: 0, resourceId: 'res_b' };
    const otherHit = { ...samePage, chunkIndex: 3, imageUrl: 'data:image/jpeg;base64,AA==' };
    const bundle = extractSourcesFromMessageBlocks([
      rag('a', [samePage, { ...target, chunkIndex: 0 }]),
      rag('b', [otherHit, { ...target, chunkIndex: 3 }]),
    ]);
    expect(resolveCitationSource(bundle, 'multimodal', 1)?.id).toBe('b-source-0');
    expect(resolveCitationSource(bundle, 'rag', 1)).toBeNull();
    expect(resolveCitationSource(bundle, 'multimodal', 1.1)).toBeNull();
    expect(resolveCitationSource(bundle, 'rag', Number.NaN)).toBeNull();
  });

  it('requires an explicit link between internal and original IDs and converts historical page numbers once', () => {
    const internal = { title: '同名讲义', type_index: 1, source_id: 'res_b', page_number: 4 };
    const bundle = (extra: object) => extractSourcesFromMessageBlocks([rag('r', [internal, extra])]);
    expect(resolveCitationSource(bundle(target), 'rag', 1)).toBeNull();
    const linked = bundle({ ...target, resourceId: 'res_b' });
    expect(linked?.groups[0].items[0].pageIndex).toBe(3);
    expect(resolveCitationSource(linked, 'rag', 1)?.sourceId).toBe('file_b');
  });

  it('refuses conflicting page numbers, time ranges and web destinations for the same number', () => {
    const media = { ...target, typeIndex: 2, sourceId: 'file_audio', resourceType: 'media' };
    const bundle = extractSourcesFromMessageBlocks([
      rag('a', [target, { ...media, timeRange: { startMs: 100, endMs: 500 } }]),
      rag('b', [{ ...target, pageIndex: 4 }, { ...media, timeRange: { startMs: 500, endMs: 900 } }]),
      { ...rag('w', [{ typeIndex: 1, url: 'https://example.org/article' }]), type: 'web_search' },
      { ...rag('s', [{ typeIndex: 1, url: 'https://example.org/paper' }]), type: 'academic_search' },
    ]);
    expect(resolveCitationSource(bundle, 'rag', 1)).toBeNull();
    expect(resolveCitationSource(bundle, 'rag', 2)).toBeNull();
    expect(resolveCitationSource(bundle, 'web_search', 1)).toBeNull();
  });

  it('does not jump from a failed or pending retrieval and keeps the citation when page rendering fails', async () => {
    const pdf = listen();
    const previous = rag('r', [target]);
    const { store, container } = renderAnswer([{ ...previous, status: 'error', error: '离线' }], '[知识库-1:图片]');
    const update = (block: Block) => act(() => {
      store.setState({ blocks: new Map(store.getState().blocks).set(block.id, block) });
    });
    expect(badges()).toHaveLength(0);
    update({ ...previous, status: 'running' });
    expect(badges()).toHaveLength(0);
    expect(getPdfPageImageDataUrl).not.toHaveBeenCalled();
    expect(pdf).not.toHaveBeenCalled();
    update(rag('r', [{ ...target, sourceId: 'file_retry', resourceId: 'res_retry', resourceType: 'file' }]));
    await waitFor(() => expect(getPdfPageImageDataUrl).toHaveBeenCalledWith('res_retry', 3));
    await waitFor(() => expect(container.querySelector('.citation-image-open')).toBeNull());
    expect(preview(badges()[0])).toHaveTextContent('图乙');
    fireEvent.click(badges()[0]);
    expect(pdf).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceId: 'file_retry', pageNumber: 4 }));
  });

  it('does not combine the transcript of one file with an explicit marker for a different file', () => {
    const media = listen('media-ref:open');
    renderAnswer([rag('r', [
      { title: '录音', sourceId: 'file_other', mediaCitation: '[媒体@file_audio:02:20]', snippet: '另一段录音' },
    ])], '[1]');
    fireEvent.click(badges()[0]);
    expect(media).not.toHaveBeenCalled();
    expect(highlighted()).toHaveTextContent('另一段录音');
  });

  it('keeps transcript segment numbers out of the PDF route when time metadata is incomplete', () => {
    const pdf = listen();
    const media = listen('media-ref:open');
    renderAnswer([rag('r', [
      { ...target, sourceId: 'file_audio', resourceType: 'file', timeRange: { startMs: -1, endMs: 600 } },
    ])], '[1]');
    fireEvent.click(badges()[0]);
    expect(pdf).not.toHaveBeenCalled();
    expect(media).not.toHaveBeenCalled();
    expect(highlighted()).toHaveTextContent('图乙');
  });
});
