import { Schema } from '@milkdown/prose/model';
import { EditorState, TextSelection } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import {
  clearTransclusionCache,
  createTransclusionProsePlugin,
  extractTransclusionExcerpt,
  findTransclusionMatches,
  getTransclusionCacheSize,
  parseTransclusionTarget,
  transclusionPluginKey,
  type TransclusionQuery,
  type TransclusionResolvedEmbed,
} from '../index';
import { invalidateNoteContentCache } from '../../wikilink/noteContent';

const testSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'inline*',
      toDOM: () => ['p', 0],
    },
    text: { group: 'inline' },
    wikilink: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: {
        target: { default: '' },
        label: { default: '' },
      },
      toDOM: (node) => [
        'span',
        {
          'data-type': 'wikilink',
          'data-target': node.attrs.target,
          'data-label': node.attrs.label,
          class: 'crepe-wikilink',
        },
        (node.attrs.label as string) || (node.attrs.target as string),
      ],
    },
  },
  marks: {
    code: {
      toDOM: () => ['code', 0],
    },
  },
});

describe('transclusion Milkdown/ProseMirror plugin', () => {
  let hostEl: HTMLDivElement;
  let activeView: EditorView | null = null;

  beforeEach(() => {
    clearTransclusionCache();
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
  });

  afterEach(() => {
    activeView?.destroy();
    activeView = null;
    hostEl.remove();
  });

  it('parses full note, #Heading, and #^blockId syntax in both wikilink-atom and plain-text paragraph forms', () => {
    expect(parseTransclusionTarget('线性代数#特征值分解', '谱分解')).toEqual({
      rawTarget: '线性代数#特征值分解',
      target: '线性代数',
      heading: '特征值分解',
      label: '谱分解',
    });
    expect(parseTransclusionTarget('概率论#^blk_bayes_01')).toEqual({
      rawTarget: '概率论#^blk_bayes_01',
      target: '概率论',
      blockId: 'blk_bayes_01',
    });

    const doc = testSchema.node('doc', null, [
      // Form A: '!' + wikilink atom node
      testSchema.node('paragraph', null, [
        testSchema.text('!'),
        testSchema.node('wikilink', { target: '信号与系统#傅里叶变换', label: '' }),
      ]),
      // Form B: literal plain text `![[...]]`
      testSchema.node('paragraph', null, [
        testSchema.text('![[离散数学#^blk_graph_lemma]]'),
      ]),
      // Inline sentence with `![[...]]` + extra words should NOT trigger standalone block embed
      testSchema.node('paragraph', null, [
        testSchema.text('参考此处 ![[非独占行]] 继续叙述'),
      ]),
    ]);

    const matches = findTransclusionMatches(doc);
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      target: '信号与系统',
      heading: '傅里叶变换',
    });
    expect(matches[1]).toMatchObject({
      target: '离散数学',
      blockId: 'blk_graph_lemma',
    });
  });

  it('extracts #Heading sections and ^blockId blocks while flattening nested transclusions (max depth = 1)', () => {
    const sourceMd = [
      '---',
      'title: 矩阵论',
      '---',
      '# 第一章 线性空间',
      '基础定义段落。',
      '## 正交投影定理',
      '设子空间 $W$ 完备，则唯一存在正交分解。',
      '![[子引理笔记#引理一]]',
      '### 推论',
      '误差向量正交于子空间。',
      '## 奇异值分解',
      '<!-- ds:block-id=blk_svd_core -->',
      '任意矩阵均可分解为 $U\\Sigma V^T$。',
      '',
      '另一段独立说明 ^caret_id_9',
    ].join('\n');

    const section = extractTransclusionExcerpt(sourceMd, { heading: '正交投影定理' });
    expect(section).not.toBeNull();
    expect(section!.excerpt).toContain('设子空间 $W$ 完备');
    expect(section!.excerpt).toContain('误差向量正交于子空间');
    expect(section!.excerpt).toContain('[子引理笔记#引理一]');
    expect(section!.excerpt).not.toContain('![[');
    expect(section!.excerpt).not.toContain('任意矩阵均可分解');

    const dsBlock = extractTransclusionExcerpt(sourceMd, { blockId: 'blk_svd_core' });
    expect(dsBlock?.excerpt).toBe('任意矩阵均可分解为 $U\\Sigma V^T$。');

    const caretBlock = extractTransclusionExcerpt(sourceMd, { blockId: 'caret_id_9' });
    expect(caretBlock?.excerpt).toBe('另一段独立说明');
  });

  it('renders async transclusion widget with caching, supports Jump to Source, blocks self-cycles, and keeps paragraph editable', async () => {
    const resolveSpy = vi.fn(async (query: TransclusionQuery): Promise<TransclusionResolvedEmbed | null> => ({
      noteId: 'note-fourier',
      title: query.target,
      heading: query.heading,
      excerpt: '帕塞瓦尔定理表明信号在时域与频域的总能量守恒。',
    }));
    const onOpenSource = vi.fn();

    const doc = testSchema.node('doc', null, [
      testSchema.node('paragraph', null, [
        testSchema.text('!'),
        testSchema.node('wikilink', { target: '傅里叶分析#能量守恒', label: '' }),
      ]),
      testSchema.node('paragraph', null, [
        testSchema.text('![[当前笔记]]'),
      ]),
    ]);

    const plugin = createTransclusionProsePlugin({
      currentNoteId: 'note-self',
      currentNoteTitle: '当前笔记',
      resolveNoteEmbed: resolveSpy,
      onOpenSource,
    });

    const state = EditorState.create({ doc, plugins: [plugin] });
    activeView = new EditorView(hostEl, { state });

    await vi.waitFor(() => {
      const cards = hostEl.querySelectorAll('[data-testid="crepe-transclusion-card"]');
      expect(cards).toHaveLength(2);
      expect(cards[0]?.getAttribute('data-embed-state')).toBe('ready');
    });

    const cards = hostEl.querySelectorAll<HTMLElement>('[data-testid="crepe-transclusion-card"]');
    expect(cards[0]!.textContent).toContain('帕塞瓦尔定理表明信号在时域与频域的总能量守恒。');
    // Self-referential `![[当前笔记]]` is blocked without calling resolver
    expect(cards[1]!.getAttribute('data-embed-state')).toBe('cycle');
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Clicking "跳转源位置" triggers onOpenSource
    const jumpBtn = cards[0]!.querySelector<HTMLButtonElement>('[data-testid="crepe-transclusion-jump"]');
    expect(jumpBtn).not.toBeNull();
    jumpBtn!.click();
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({
        noteId: 'note-fourier',
        title: '傅里叶分析',
        heading: '能量守恒',
      }),
    );

    // Moving cursor into paragraph and editing keeps document lossless & reuses cache for unchanged embed
    const tr = activeView.state.tr.setSelection(TextSelection.create(activeView.state.doc, 1));
    activeView.dispatch(tr);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
  });

  it('jumps directly to a block with a non-cancelable window notification', async () => {
    const doc = testSchema.node('doc', null, [
      testSchema.node('paragraph', null, [testSchema.text('![[概率论#^bayes]]')]),
    ]);
    const plugin = createTransclusionProsePlugin({
      resolveNoteEmbed: async query => ({
        noteId: 'note-1', title: query.target, blockId: query.blockId, excerpt: '贝叶斯定理',
      }),
    });
    activeView = new EditorView(hostEl, { state: EditorState.create({ doc, plugins: [plugin] }) });
    const jump = await vi.waitFor(() => {
      const button = hostEl.querySelector<HTMLButtonElement>('[data-testid="crepe-transclusion-jump"]');
      expect(button).not.toBeNull();
      return button!;
    });
    const open = vi.fn((event: Event) => {
      event.preventDefault();
      return event.eventPhase;
    });
    const fallback = vi.fn();
    const dispose = registerEventEntries([
      { target: 'window', type: 'notes:block-link-open', listener: open },
      { target: 'window', type: 'DSTU_OPEN_NOTE', listener: fallback },
    ]);
    try {
      jump.click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveReturnedWith(Event.AT_TARGET);
      const event = open.mock.calls[0][0] as CustomEvent;
      expect(event).toMatchObject({ bubbles: false, cancelable: false, defaultPrevented: false });
      expect(event.detail).toStrictEqual({ noteId: 'note-1', blockId: 'bayes' });
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('keeps embed DOM widget identity stable without flicker when typing above, renders synchronously on cache hit, and enforces LRU + noteContent invalidation ([P1-5])', async () => {
    let version = 1;
    const resolveSpy = vi.fn(async (query: TransclusionQuery): Promise<TransclusionResolvedEmbed | null> => ({
      noteId: `id-${query.target}`,
      title: query.target,
      heading: query.heading,
      excerpt: `${query.target} 版本 v${version}`,
    }));

    const doc = testSchema.node('doc', null, [
      testSchema.node('paragraph', null, [testSchema.text('前置普通段落')]),
      testSchema.node('paragraph', null, [testSchema.text('![[拉普拉斯变换#收敛域]]')]),
    ]);

    const plugin = createTransclusionProsePlugin({
      currentNoteId: 'note-host',
      resolveNoteEmbed: resolveSpy,
      maxCacheEntries: 2,
    });

    activeView = new EditorView(hostEl, {
      state: EditorState.create({ doc, plugins: [plugin] }),
    });

    await vi.waitFor(() => {
      const card = hostEl.querySelector<HTMLElement>('[data-testid="crepe-transclusion-card"]');
      expect(card?.getAttribute('data-embed-state')).toBe('ready');
    });

    const initialCard = hostEl.querySelector<HTMLElement>('[data-testid="crepe-transclusion-card"]')!;
    expect(initialCard.textContent).toContain('拉普拉斯变换 版本 v1');
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // 1. Typing multiple characters in the paragraph ABOVE the embed maps DecorationSet in O(1)
    //    without destroying/recreating the DOM card or flashing `loading`
    activeView.dispatch(activeView.state.tr.insertText('（持续打字不闪烁）', 7));
    const cardAfterTypingAbove = hostEl.querySelector<HTMLElement>('[data-testid="crepe-transclusion-card"]')!;
    expect(cardAfterTypingAbove).toBe(initialCard);
    expect(cardAfterTypingAbove.getAttribute('data-embed-state')).toBe('ready');
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // 2. Inserting a second embed referencing the same cached target renders `ready` SYNCHRONOUSLY
    const endPos = activeView.state.doc.content.size;
    activeView.dispatch(
      activeView.state.tr.insert(
        endPos,
        testSchema.node('paragraph', null, [testSchema.text('![[拉普拉斯变换#收敛域]]')]),
      ),
    );
    const twoCards = hostEl.querySelectorAll<HTMLElement>('[data-testid="crepe-transclusion-card"]');
    expect(twoCards).toHaveLength(2);
    expect(twoCards[0]).toBe(initialCard);
    expect(twoCards[1]!.getAttribute('data-embed-state')).toBe('ready');
    expect(twoCards[1]!.textContent).toContain('拉普拉斯变换 版本 v1');
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // 3. noteContent invalidation (linked to dstu.watch) invalidates matching noteId in embedCache
    version = 2;
    invalidateNoteContentCache('id-拉普拉斯变换');
    activeView.dispatch(
      activeView.state.tr.setMeta(transclusionPluginKey, { forceRebuild: true }),
    );
    await vi.waitFor(() => {
      const refreshed = hostEl.querySelector<HTMLElement>('[data-testid="crepe-transclusion-card"]');
      expect(refreshed?.textContent).toContain('拉普拉斯变换 版本 v2');
    });
    expect(resolveSpy).toHaveBeenCalledTimes(2);

    // 4. LRU capacity cap (`maxCacheEntries: 2`) evicts oldest entries when resolving more embeds
    for (const extraTarget of ['笔记A', '笔记B', '笔记C']) {
      activeView.dispatch(
        activeView.state.tr.insert(
          activeView.state.doc.content.size,
          testSchema.node('paragraph', null, [testSchema.text(`![[${extraTarget}]]`)]),
        ),
      );
    }
    await vi.waitFor(() => {
      expect(
        hostEl.querySelectorAll('[data-testid="crepe-transclusion-card"][data-embed-state="ready"]').length,
      ).toBeGreaterThanOrEqual(4);
    });
    expect(getTransclusionCacheSize()).toBeLessThanOrEqual(2);
  });
});
