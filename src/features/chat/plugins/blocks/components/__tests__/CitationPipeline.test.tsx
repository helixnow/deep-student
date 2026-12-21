import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RagBlock } from '../../rag';
import { ContentBlock } from '../../content';
import type { Block } from '../../../../core/types/block';
import { extractSourcesFromMessageBlocks } from '../../../../components/panels/sourceAdapter';
import UnifiedSourcePanel from '../../../../components/panels/UnifiedSourcePanel';
import { MarkdownRenderer } from '../../../../components/renderers/MarkdownRenderer';
import { clearPendingNotesQuoteTargetsForTests, consumeNotesQuoteTarget } from '@/features/notes/quoteTarget';
import { clearPendingMediaFocus } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { openUrl } from '@/utils/urlOpener';
import { hasCitations, parseCitationId, parseCitations } from '../../../../utils/citationParser';
import { generateMindmapCitation, parseMindmapCitations } from '../../../../utils/mindmapCitationParser';
import { makeCitationRemarkPlugin } from '../../../../utils/citationRemarkPlugin';

vi.mock('@/utils/urlOpener', () => ({ openUrl: vi.fn() }));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));

const cleanups: (() => void)[] = [];
function watch(target: Document | Window, type: string) {
  const spy = vi.fn();
  const listener = (event: Event) => spy((event as CustomEvent).detail);
  target.addEventListener(type, listener);
  cleanups.push(() => target.removeEventListener(type, listener));
  return spy;
}

afterEach(() => {
  cleanup();
  cleanups.splice(0).forEach(stop => stop());
  clearPendingNotesQuoteTargetsForTests();
  clearPendingMediaFocus('file_audio');
  vi.clearAllMocks();
});

function answer(messageId: string, sourceId: string, inherited = false) {
  const block = (type: Block['type']): Block => ({
    id: messageId + '-' + type, messageId, type, status: 'success', content: '', createdAt: 1,
  });
  const rag: Block = {
    ...block('rag'), toolOutput: [
      { typeIndex: 2, sourceId, title: 'Lecture', snippet: '原文摘录', resourceType: 'pdf', pageIndex: 5 },
      { typeIndex: 1, sourceId: 'note_' + messageId, title: 'Lecture', snippet: '引文段落', pageIndex: 0 },
      { typeIndex: 3, sourceId: 'file_audio', title: 'Lecture', timeRange: { startMs: 90123, endMs: 94500 } },
    ],
  };
  const web: Block = {
    ...block('web_search'), toolOutput: [
      { typeIndex: 1, title: 'Lecture', snippet: 'Web', url: 'https://example.org/source' },
    ],
  };
  const content = { ...block('content'), content: '原文[知识库-2] 笔记[1] 录音[来源-3] 网页[Web-1]' };
  const bundle = extractSourcesFromMessageBlocks([rag, web])!;
  const blocks = inherited ? [content] : [rag, web, content];
  const state = {
    blocks: new Map(blocks.map(b => [b.id, b])),
    messageMap: new Map([[messageId, {
      id: messageId, role: 'assistant', blockIds: blocks.map(b => b.id),
      _meta: inherited ? { inheritedSourceBundle: bundle } : undefined,
    }]]),
  };
  const store = { getState: () => state, subscribe: () => () => {} } as never;
  return (
    <div data-window-id={messageId}>
      <ContentBlock store={store} block={content} isStreaming={false} />
      <UnifiedSourcePanel messageId={messageId} data={bundle} />
    </div>
  );
}

describe('real answer Markdown → citation → message-specific source panel', () => {
  it('uses typeIndex and identity across same-title live and inherited evidence', () => {
    const preview = watch(window, 'CHAT_OPEN_ATTACHMENT_PREVIEW');
    const media = watch(document, 'media-ref:open');
    const pdf = watch(document, 'pdf-ref:open');
    const view = render(<>{answer('first', 'file_a')}{answer('second', 'file_b', true)}</>);
    const buttons = view.container.querySelectorAll<HTMLButtonElement>('[data-citation-anchor] button');
    expect(buttons).toHaveLength(8);
    fireEvent.click(buttons[4]);
    expect(pdf).toHaveBeenCalledOnce();
    expect(pdf).toHaveBeenCalledWith({
      sourceId: 'file_b', pageNumber: 6, quote: '原文摘录', sourceWindowId: 'second',
    });
    fireEvent.click(buttons[1]);
    expect(preview).toHaveBeenCalledOnce();
    expect(preview).toHaveBeenCalledWith({ id: 'note_first', type: 'note', title: 'Lecture' });
    expect(consumeNotesQuoteTarget('note_first')).toBe('引文段落');
    expect(consumeNotesQuoteTarget('note_second')).toBeNull();
    fireEvent.click(buttons[6]);
    expect(media).toHaveBeenCalledWith({ resourceId: 'file_audio', seconds: 90, sourceWindowId: 'second' });
    fireEvent.click(buttons[3]);
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.keyDown(buttons[3], { key: 'ArrowDown' });
    const pop = document.querySelector<HTMLElement>('[data-citation-popover]')!;
    fireEvent.click(within(pop).getByRole('button', { name: '打开来源' }));
    expect(openUrl).toHaveBeenCalledWith('https://example.org/source');
  });

  it('routes explicit PDF pages and note links using the encoded identity', () => {
    const pdf = watch(document, 'pdf-ref:open');
    const preview = watch(window, 'CHAT_OPEN_ATTACHMENT_PREVIEW');
    const { container } = render(<div data-window-id="chat">
      <MarkdownRenderer content="见 [PDF@tb_x:3-5] 和 [同名资料](note:note_two)" enableCitations />
    </div>);
    fireEvent.click(container.querySelector('[data-pdf-ref]')!);
    expect(pdf).toHaveBeenCalledWith({ sourceId: 'tb_x', pageNumber: 3, sourceWindowId: 'chat' });
    fireEvent.click(screen.getByText('同名资料'));
    expect(preview).toHaveBeenCalledWith({ type: 'note', id: 'note_two', title: '同名资料' });
  });

  it('keeps the legacy retrieval block navigable with mixed field naming and no panel', () => {
    const preview = watch(window, 'CHAT_OPEN_ATTACHMENT_PREVIEW');
    const media = watch(document, 'media-ref:open');
    const pdf = watch(document, 'pdf-ref:open');
    const block: Block = {
      id: 'old', messageId: 'm', type: 'rag', status: 'success', content: '', createdAt: 1,
      toolOutput: { sources: [
        { title: '同名', sourceId: 'file_a', pageIndex: 0, snippet: '摘要' },
        { title: '同名', source_id: 'file_b', page_index: 3, snippet: '第二段' },
        { title: '同名', metadata: { source_id: 'note_x' }, snippet: '旧笔记' },
        { title: '同名', mediaCitation: '[媒体@file_audio:01:32]' },
        { title: '同名', snippet: '无法定位' },
      ] },
    };
    const { container } = render(<div data-window-id="legacy"><RagBlock block={block} /></div>);
    const cards = container.querySelectorAll<HTMLElement>('[role="button"]');
    expect(cards).toHaveLength(4);
    fireEvent.click(cards[0]);
    fireEvent.keyDown(cards[1], { key: ' ' });
    expect(pdf.mock.calls.map(([detail]) => detail)).toEqual([
      { sourceId: 'file_a', pageNumber: 1, quote: '摘要', sourceWindowId: 'legacy' },
      { sourceId: 'file_b', pageNumber: 4, quote: '第二段', sourceWindowId: 'legacy' },
    ]);
    fireEvent.click(cards[2]);
    expect(preview).toHaveBeenCalledWith({ id: 'note_x', type: 'note', title: '同名' });
    expect(consumeNotesQuoteTarget('note_x')).toBe('旧笔记');
    fireEvent.click(container.querySelector('button[aria-expanded="false"]')!);
    fireEvent.click(cards[3]);
    expect(media).toHaveBeenCalledWith({ resourceId: 'file_audio', seconds: 92, sourceWindowId: 'legacy' });
  });

  it('preserves real exam and media targets after a partial stream settles', async () => {
    const preview = watch(window, 'CHAT_OPEN_ATTACHMENT_PREVIEW');
    const media = watch(document, 'media-ref:open');
    const focus = watch(window, 'qbank:focus-question');
    const view = render(<MarkdownRenderer content="[题目集:exam_1#q_x" enableCitations isStreaming />);
    expect(view.container.querySelector('button')).toBeNull();
    view.rerender(<MarkdownRenderer enableCitations
      content="[题目集:exam_1#q_x:阅读 100%] [Media@file_audio:1:01:02]" />);
    fireEvent.click(screen.getByRole('button', { name: /阅读 100%/ }));
    expect(preview).toHaveBeenCalledWith({ id: 'exam_1', type: 'exam', title: '阅读 100%' });
    await waitFor(() => expect(focus).toHaveBeenCalledWith(expect.objectContaining({
      targetResourceId: 'exam_1', questionId: 'q_x',
    })));
    focus.mock.calls[0][0].acknowledge({ handled: true });
    fireEvent.click(view.container.querySelector('[data-media-ref-badge]')!);
    expect(media).toHaveBeenCalledWith({ resourceId: 'file_audio', seconds: 3662 });
  });

  it('keeps the version and node distinguishable when a historical mind map is unavailable', async () => {
    const preview = watch(window, 'CHAT_OPEN_ATTACHMENT_PREVIEW');
    render(<MarkdownRenderer enableCitations content="[思维导图:mv_absent#方法 3:章节 🧭 50%]" />);
    const card = screen.getByRole('group', { name: /章节 🧭 50%.*方法 3/ });
    expect(await within(card).findByRole('alert')).toBeTruthy();
    expect(preview).not.toHaveBeenCalled();
  });

  it('never inserts interactive badges inside an existing Markdown link or code', () => {
    const { container } = render(<MarkdownRenderer enableCitations
      content={'[[知识库-1]](note:note_a) 和 `[知识库-1]`'} />);
    expect(container.querySelector('a')?.textContent).toBe('[知识库-1]');
    expect(container.querySelector('button')).toBeNull();
  });

  it('keeps incomplete labels from absorbing a later valid source', () => {
    const { container } = render(<MarkdownRenderer enableCitations
      content={'前文 [题目集:exam_x:未完成\n详见 [PDF@file_2:9]'} />);
    expect(container.querySelector('[data-pdf-source="file_2"]')).not.toBeNull();
    expect(container.textContent).toContain('未完成');
  });

  it('preserves invalid numbers as literal text instead of turning zero or overflow into another target', () => {
    const content = '[知识库-0] [知识库-9007199254740993] [PDF@file_a:9007199254740993] [01]';
    const { container } = render(<MarkdownRenderer enableCitations content={content} />);
    expect(container.textContent).toContain(content);
    expect(hasCitations(content)).toBe(false);
    expect(parseCitations(content)).toEqual([]);
    expect(parseCitationId('citation-rag-0')).toBeNull();
    expect(parseCitationId('citation-insight-2')).toEqual({ type: 'insight', index: 2 });
    expect(container.querySelector('button')).toBeNull();
  });

  it('handles adjacent numeric markers and bracketed titles without consuming a later reference', () => {
    const tree = { type: 'root', children: [{ type: 'text', value: '[1][2] [3](url) arr[4]' }] };
    makeCitationRemarkPlugin()()(tree);
    expect(tree.children.filter(node => node.type === 'html')).toHaveLength(2);
    const label = generateMindmapCitation('mm_a', 'Plan [final]\n2026', '节点');
    expect(parseMindmapCitations(label)[0]).toMatchObject({ title: 'Plan ［final］ 2026', nodeHint: '节点' });
    expect(parseMindmapCitations('[导图:mm_a:unclosed [导图:mv_ok#node]')).toHaveLength(1);
    expect(parseMindmapCitations('[导图:mm_a:unclosed [导图:mv_ok#node]')[0].mindmapId).toBe('mv_ok');
  });

  it('leaves the next valid marker reachable while a streamed citation title contains an unpaired surrogate', () => {
    const tree = { type: 'root', children: [{ type: 'text', value: '[题库:exam_x:Title\ud800] [搜索-2]' }] };
    makeCitationRemarkPlugin()()(tree);
    expect(tree.children.at(-1)?.value).toContain('data-citation-index="2"');
  });
});
