import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';

const {
  getContent, search, watch, get, update, fetchBacklinksFromBackend, fetchOutgoingLinksFromBackend,
  publishNotesFindQuery, publishNotesHeadingTarget,
} = vi.hoisted(() => ({
  getContent: vi.fn(),
  search: vi.fn(),
  watch: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  fetchBacklinksFromBackend: vi.fn(),
  fetchOutgoingLinksFromBackend: vi.fn(),
  publishNotesFindQuery: vi.fn(),
  publishNotesHeadingTarget: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  dstu: { getContent, search, watch, get, update },
}));

// 定位桥：断言点击行后发布 find/heading 目标（真实实现是发布并保留的全局 map）
vi.mock('@/events/notesFindQuery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/events/notesFindQuery')>();
  return { ...actual, publishNotesFindQuery };
});
vi.mock('@/features/notes/headingTargetBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/notes/headingTargetBridge')>();
  return { ...actual, publishNotesHeadingTarget };
});

// 后端链接图命令默认不可用 → 面板走客户端扫描降级路径（原有断言不变）。
// 单独的用例把它 mock 成成功返回，验证后端优先路径。
vi.mock('../backlinksBackend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backlinksBackend')>();
  return { ...actual, fetchBacklinksFromBackend, fetchOutgoingLinksFromBackend };
});

import {
  BACKLINK_CANDIDATE_LIMIT,
  buildMentionWikiLink,
  extractContextSnippet,
  NotesBacklinksPanel,
  UNLINKED_MENTION_CANDIDATE_LIMIT,
  useRequestedPanelTab,
} from '../NotesBacklinksPanel';
import {
  __resetContentDirtyRegistry,
  registerContentDirtyChecker,
} from '../../content/contentDirtyRegistry';

/** 每次完整加载的 search 次数：2 目标 × 9 变体 + 2 路径 + 扩展名 + 笔记 ID + 未链接提及标题查询 */
const SEARCHES_PER_LOAD = 23;

const notes: DstuNode[] = [
  {
    id: 'note_alpha', sourceId: 'note_alpha', path: '/math/note_alpha', name: 'Alpha', type: 'note', createdAt: 1, updatedAt: 1,
  },
  {
    id: 'note_beta', sourceId: 'note_beta', path: '/math/note_beta', name: 'Beta', type: 'note', createdAt: 2, updatedAt: 2,
  },
  {
    id: 'note_gamma', sourceId: 'note_gamma', path: '/math/note_gamma', name: 'Gamma', type: 'note', createdAt: 3, updatedAt: 3,
  },
  {
    id: 'note_delta', sourceId: 'note_delta', path: '/math/note_delta', name: 'Delta', type: 'note', createdAt: 4, updatedAt: 4,
  },
];

const contentByPath: Record<string, string> = {
  '/math/note_alpha': '[[Beta]] [[note_gamma|Gamma alias]] [[missing]]',
  '/math/note_beta': 'Points back to [[Alpha|Alpha alias]].',
  '/math/note_gamma': 'Points back to [[note_alpha]].',
  '/math/note_delta': 'No links here.',
};

function renderPanel(overrides: Partial<React.ComponentProps<typeof NotesBacklinksPanel>> = {}) {
  const onOpenResource = vi.fn();
  const onClose = vi.fn();
  return {
    onOpenResource,
    onClose,
    ...render(
      <NotesBacklinksPanel
        open
        activeResource={notes[0]}
        notes={notes}
        onOpenResource={onOpenResource}
        onClose={onClose}
        {...overrides}
      />,
    ),
  };
}

describe('extractContextSnippet', () => {
  it('keeps ~radius characters around the match and marks truncation', () => {
    const content = `${'a'.repeat(100)}[[Target]]${'b'.repeat(100)}`;
    const start = 100;
    const end = start + '[[Target]]'.length;
    const snippet = extractContextSnippet(content, start, end, 80);
    expect(snippet).not.toBeNull();
    expect(snippet!.before).toHaveLength(80);
    expect(snippet!.match).toBe('[[Target]]');
    expect(snippet!.after).toHaveLength(80);
    expect(snippet!.truncatedStart).toBe(true);
    expect(snippet!.truncatedEnd).toBe(true);
  });

  it('strips <br /> HTML tags and normalizes resolved wikilink/noteref tokens in surrounding context (S1-06)', () => {
    const content = '前置说明<br />参见 [[note_gamma]] 和 [[Target]] 以及 [参考](note://note_ref)<br>后续内容';
    const start = content.indexOf('[[Target]]');
    const end = start + '[[Target]]'.length;
    const resolve = (key: string) => (key === 'note_gamma' ? 'Gamma 笔记' : key === 'note_ref' ? 'Ref 笔记' : undefined);
    const snippet = extractContextSnippet(content, start, end, 100, resolve);
    expect(snippet).not.toBeNull();
    expect(snippet!.before).not.toContain('<br');
    expect(snippet!.after).not.toContain('<br');
    expect(snippet!.before).toContain('Gamma 笔记');
    expect(snippet!.before).not.toContain('[[note_gamma]]');
    expect(snippet!.after).toContain('参考');
    expect(snippet!.after).not.toContain('note://');
  });

  it('shows readable mathematical context and keeps raw match offsets intact', () => {
    const content = '- [x] **向量** $A\\boldsymbol{x} = \\lambda x$ [[Target]] [课件](https://example.com/notes) $$\\frac{a}{b}$$';
    const start = content.indexOf('[[Target]]');
    const snippet = extractContextSnippet(content, start, start + 10, 80)!;
    expect(snippet.before.trim()).toBe('向量 Ax = λ x');
    expect(snippet.match).toBe('[[Target]]');
    expect(snippet.after.trim()).toBe('课件 …');
  });

  it('bounds excerpts around the match without splitting emoji or leaking a clipped URL', () => {
    const content = '[课件](https://example.com/' + 'a'.repeat(60) + ')📚[[Target]]$5 per item, $10 total';
    const start = content.indexOf('[[Target]]');
    const snippet = extractContextSnippet(content, start, start + 10, 32, undefined, 3)!;
    expect(snippet.before).toBe('课件📚');
    expect(snippet.after).toBe('$5 per item, $10 total');
  });

  it('gently cleans Markdown table pipe separators and heading hashes in context snippets', () => {
    const content = '### 核心结论\n| 概念 | 说明 |\n| --- | :---: |\n| [[Target]] | 关键性质 |';
    const start = content.indexOf('[[Target]]');
    const end = start + '[[Target]]'.length;
    const snippet = extractContextSnippet(content, start, end, 100);
    expect(snippet).not.toBeNull();
    expect(snippet!.before).not.toContain('###');
    expect(snippet!.before).not.toContain('---');
    expect(snippet!.before).toContain('核心结论');
    expect(snippet!.after).toContain('关键性质');
    expect(snippet!.after).not.toContain('|');
  });
});

describe('NotesBacklinksPanel', () => {
  beforeEach(() => {
    getContent.mockReset();
    search.mockReset();
    watch.mockReset();
    get.mockReset();
    update.mockReset();
    publishNotesFindQuery.mockReset();
    publishNotesHeadingTarget.mockReset();
    fetchBacklinksFromBackend.mockReset();
    fetchOutgoingLinksFromBackend.mockReset().mockRejectedValue(new Error('command unavailable'));
    fetchBacklinksFromBackend.mockRejectedValue(new Error('command unavailable'));
    __resetContentDirtyRegistry();
    localStorage.clear();
    getContent.mockImplementation(async (path: string) => ({ ok: true, value: contentByPath[path] }));
    search.mockImplementation(async (query: string) => ({
      ok: true,
      value: query === '[[note_alpha]]'
        ? [notes[2]]
        : query === '[[Alpha|'
          ? [notes[1]]
          : [],
    }));
    watch.mockImplementation(() => () => {});
    get.mockImplementation(async (path: string) => {
      const node = notes.find((candidate) => candidate.path === path || path === `/${candidate.id}`);
      return node ? { ok: true, value: node } : { ok: false, error: new Error('not found') };
    });
    update.mockResolvedValue({ ok: true, value: notes[0] });
  });

  afterEach(() => {
    vi.clearAllMocks();
    __resetContentDirtyRegistry();
  });

  it('re-applies the same requested tab when its requestId changes', async () => {
    const Harness: React.FC<{ requestId: number }> = ({ requestId }) => {
      const [tab, switchTab] = useRequestedPanelTab(true, { tab: 'properties', requestId });
      return (
        <div>
          <output aria-label="active tab">{tab}</output>
          <button type="button" onClick={() => switchTab('links')}>Links</button>
        </div>
      );
    };
    const { rerender } = render(
      <Harness requestId={1} />,
    );

    expect(screen.getByLabelText('active tab')).toHaveTextContent('properties');

    fireEvent.click(screen.getByRole('button', { name: 'Links' }));
    expect(screen.getByLabelText('active tab')).toHaveTextContent('links');

    rerender(<Harness requestId={2} />);
    await waitFor(() => expect(screen.getByLabelText('active tab')).toHaveTextContent('properties'));
  });

  it('renders a graph tab only when graphContent is provided and switches into it', async () => {
    const { rerender } = renderPanel({
      propertiesContent: <div>props body</div>,
      graphContent: <div data-testid="graph-body">graph body</div>,
    });

    const graphTab = screen.getByRole('tab', { name: '图谱' });
    expect(graphTab).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(graphTab);
    expect(screen.getByRole('tab', { name: '图谱' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('graph-body')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('tab', { name: '链接' })).toBeInTheDocument());

    // 不提供 graphContent 时页签消失，且已选中的 graph 回退到链接页
    rerender(
      <NotesBacklinksPanel
        open
        activeResource={notes[0]}
        notes={notes}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
        propertiesContent={<div>props body</div>}
      />,
    );
    expect(screen.queryByRole('tab', { name: '图谱' })).toBeNull();
    await waitFor(() => (
      expect(screen.getByRole('tab', { name: '链接' })).toHaveAttribute('aria-selected', 'true')
    ));
  });

  it('renders a 4-tab strip (大纲 / 属性 / 链接 / 图谱) when outlineContent is provided and falls back cleanly when removed', async () => {
    const { rerender } = renderPanel({
      outlineContent: <div data-testid="outline-body">outline body</div>,
      propertiesContent: <div data-testid="props-body">props body</div>,
      graphContent: <div data-testid="graph-body">graph body</div>,
      requestedTab: { tab: 'outline', requestId: 1 },
    });

    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['大纲', '属性', '链接', '图谱']);

    await waitFor(() => (
      expect(screen.getByRole('tab', { name: '大纲' })).toHaveAttribute('aria-selected', 'true')
    ));
    const outlinePanel = screen.getByRole('tabpanel', { name: '大纲' });
    expect(outlinePanel).toHaveClass('notes-backlinks-panel-outline');
    expect(within(outlinePanel).getByTestId('outline-body')).toBeVisible();

    // Keyboard ArrowRight moves from 大纲 -> 属性
    fireEvent.keyDown(screen.getByRole('tab', { name: '大纲' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: '属性' })).toHaveAttribute('aria-selected', 'true');

    // Click back to 大纲, then remove outlineContent → falls back to 链接 with 3 tabs
    fireEvent.click(screen.getByRole('tab', { name: '大纲' }));
    expect(screen.getByRole('tab', { name: '大纲' })).toHaveAttribute('aria-selected', 'true');

    rerender(
      <NotesBacklinksPanel
        open
        activeResource={notes[0]}
        notes={notes}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
        propertiesContent={<div data-testid="props-body">props body</div>}
        graphContent={<div data-testid="graph-body">graph body</div>}
      />,
    );
    expect(screen.queryByRole('tab', { name: '大纲' })).toBeNull();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['属性', '链接', '图谱']);
    await waitFor(() => (
      expect(screen.getByRole('tab', { name: '链接' })).toHaveAttribute('aria-selected', 'true')
    ));
  });

  it('loads only the active note and narrow backlink candidates', async () => {
    const { rerender } = renderPanel({ open: false });
    expect(getContent).not.toHaveBeenCalled();

    rerender(
      <NotesBacklinksPanel
        open
        activeResource={notes[0]}
        notes={notes}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText('出链')).toBeInTheDocument();
    expect(getContent).toHaveBeenCalledTimes(3);
    expect(getContent).toHaveBeenCalledWith('/math/note_alpha');
    expect(getContent).toHaveBeenCalledWith('/math/note_beta');
    expect(getContent).toHaveBeenCalledWith('/math/note_gamma');
    expect(getContent).not.toHaveBeenCalledWith('/math/note_delta');
    expect(search).toHaveBeenCalledWith('[[note_alpha]]', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[note_alpha|', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[Alpha]]', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[Alpha|', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[Alpha#', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[note_alpha#', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[Alpha ', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[ Alpha ', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    await waitFor(() => expect(search).toHaveBeenCalledWith('Alpha', {
      typeFilter: 'note',
      limit: UNLINKED_MENTION_CANDIDATE_LIMIT + 1,
    }));
    expect(screen.getByText('Gamma alias')).toBeInTheDocument();
    expect(screen.getByText('[[missing]]')).toBeInTheDocument();
    expect(screen.getByText('反向链接')).toBeInTheDocument();
    const outgoing = screen.getByRole('region', { name: /出链/ });
    expect(within(outgoing).getByRole('button', { name: '打开 Beta' })).toHaveTextContent('Beta');
    // 'Alpha alias' 是 Beta→Alpha 入链使用的别名：入链区域的上下文片段会渲染它
    // （见下方 shows inbound context snippets 用例），但不应泄漏进出链区域。
    expect(within(outgoing).queryByText('Alpha alias')).toBeNull();
    // 反链行标题永远是来源笔记名；来源里写的别名只出现在上下文摘录的高亮里
    const incoming = screen.getByRole('region', { name: /反向链接/ });
    expect(within(incoming).getByRole('button', { name: '打开 Beta' })).toHaveTextContent('Beta');
    expect(within(incoming).queryByRole('button', { name: /Alpha alias/ })).toBeNull();
  });

  it('prefers the backend note_links graph and skips the candidate search scan', async () => {
    fetchBacklinksFromBackend.mockResolvedValue([
      {
        sourceId: 'note_beta',
        sourceTitle: 'Beta',
        heading: null,
        alias: 'Alpha alias',
        // 'Points back to ' 为 15 个 ASCII 字符 → 链接的 UTF-8 字节偏移是 15
        position: 15,
        sourceUpdatedAt: '2026-07-01T00:00:00Z',
      },
    ]);

    renderPanel();

    const incoming = await screen.findByRole('region', { name: /反向链接/ });
    expect(fetchBacklinksFromBackend).toHaveBeenCalledWith('note_alpha');
    expect(within(incoming).getByRole('button', { name: '打开 Beta' })).toBeInTheDocument();
    // 后端命中上下文：按字节偏移还原 [[Alpha|Alpha alias]] 并以别名高亮
    expect(within(incoming).getByText('Alpha alias')).toBeInTheDocument();
    // 后端为权威结果：不再出现“已扫描/加载更多”降级提示
    expect(screen.queryByRole('button', { name: '加载更多来源' })).toBeNull();

    // 出链 / 未解析仍由本地解析当前笔记正文（编辑中的链接即时可见）
    const outgoing = screen.getByRole('region', { name: /出链/ });
    expect(within(outgoing).getByRole('button', { name: '打开 Beta' })).toBeInTheDocument();
    expect(screen.getByText('[[missing]]')).toBeInTheDocument();

    // 反链候选搜索被完全跳过；只有正文按需拉取（active + 命中来源）
    expect(search).not.toHaveBeenCalledWith('[[note_alpha]]', expect.anything());
    expect(getContent).toHaveBeenCalledWith('/math/note_alpha');
    expect(getContent).toHaveBeenCalledWith('/math/note_beta');
    expect(getContent).not.toHaveBeenCalledWith('/math/note_gamma');
  });

  it('shows inbound context snippets and a more-context toggle', async () => {
    renderPanel();
    await screen.findByText('反向链接');

    const incoming = screen.getByRole('region', { name: /反向链接/ });
    expect(within(incoming).getAllByText(/Points back to/).length).toBeGreaterThanOrEqual(1);
    // 上下文片段中的链接以可读文本（别名或目标）而非原始 [[...]] 高亮
    expect(within(incoming).getByText('Alpha alias')).toBeInTheDocument();
    expect(within(incoming).getByText('note_alpha')).toBeInTheDocument();

    fireEvent.click(within(incoming).getByRole('button', { name: '显示更多上下文' }));
    expect(within(incoming).getByRole('button', { name: '显示更少上下文' })).toBeInTheDocument();
    expect(localStorage.getItem('notes-backlinks-panel:more-context')).toBe('1');
  });

  it('opens a resolved linked note without a manual refresh control', async () => {
    const { onOpenResource } = renderPanel();
    await screen.findByText('出链');

    fireEvent.click(within(screen.getByRole('region', { name: /出链/ }))
      .getByRole('button', { name: '打开 Gamma' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(notes[2]));

    expect(screen.queryByRole('button', { name: '刷新链接' })).toBeNull();
  });

  it('limits note-content fetches to the bounded concurrency pool', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const manyNotes = Array.from({ length: 12 }, (_, index): DstuNode => ({
      id: `note_${index}`,
      sourceId: `note_${index}`,
      path: `/math/note_${index}`,
      name: `Note ${index}`,
      type: 'note',
      createdAt: index,
      updatedAt: index,
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    search.mockImplementation(async (query: string) => ({
      ok: true,
      value: query === '[[note_0]]' ? manyNotes.slice(1) : [],
    }));
    getContent.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gate;
      inFlight -= 1;
      return { ok: true, value: '' };
    });

    renderPanel({ activeResource: manyNotes[0], notes: manyNotes });

    await waitFor(() => expect(getContent).toHaveBeenCalledTimes(8));
    expect(maxInFlight).toBe(8);
    releaseGate();

    await screen.findByText('出链');
    expect(getContent).toHaveBeenCalledTimes(12);
  });

  it('bounds popular backlink loads at 256 and reports scanned candidate count', async () => {
    expect(BACKLINK_CANDIDATE_LIMIT).toBe(256);
    const activeNote: DstuNode = {
      id: 'note_active', sourceId: 'note_active', path: '/math/note_active', name: 'Active', type: 'note', createdAt: 0, updatedAt: 0,
    };
    const candidateNotes = Array.from({ length: BACKLINK_CANDIDATE_LIMIT + 1 }, (_, index): DstuNode => ({
      id: `note_candidate_${index}`,
      sourceId: `note_candidate_${index}`,
      path: `/math/note_candidate_${index}`,
      name: `Candidate ${index}`,
      type: 'note',
      createdAt: index + 1,
      updatedAt: index + 1,
    }));
    search.mockImplementation(async (query: string) => ({
      ok: true,
      value: query === '[[note_active]]' ? candidateNotes : [],
    }));
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === activeNote.path ? '' : '[[note_active]]',
    }));

    renderPanel({ activeResource: activeNote, notes: [activeNote, ...candidateNotes] });

    expect(await screen.findByText('出链')).toBeInTheDocument();
    expect(getContent).toHaveBeenCalledTimes(BACKLINK_CANDIDATE_LIMIT + 1);
    expect(getContent).not.toHaveBeenCalledWith(candidateNotes[0].path);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(String(BACKLINK_CANDIDATE_LIMIT));
    expect(status).toHaveTextContent('已扫描');

    // 增量加载：提升候选预算一页并重新扫描，补齐被截断的来源
    fireEvent.click(screen.getByRole('button', { name: '加载更多来源' }));
    await waitFor(() => expect(search).toHaveBeenCalledWith('[[note_active]]', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT * 2 + 1,
    }));
    await waitFor(() => expect(getContent).toHaveBeenCalledWith(candidateNotes[0].path));
    await waitFor(() => expect(screen.queryByRole('button', { name: '加载更多来源' })).toBeNull());
  });

  it('invalidates cached markdown from an updated-note event while the panel is open', async () => {
    let watchCallback: ((event: { type: string; node?: DstuNode }) => void) | null = null;
    watch.mockImplementation((_path: string, callback: (event: { type: string; node?: DstuNode }) => void) => {
      watchCallback = callback;
      return () => {};
    });
    const { rerender } = renderPanel();
    await screen.findByText('出链');
    expect(getContent).toHaveBeenCalledTimes(3);

    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[0].path
        ? '[[Beta]] [[note_gamma|Gamma alias]] [[missing]]\nUpdated'
        : contentByPath[path],
    }));
    watchCallback?.({ type: 'updated', node: { ...notes[0], updatedAt: 2 } });

    await waitFor(() => expect(search).toHaveBeenCalledTimes(SEARCHES_PER_LOAD * 2));
    expect(getContent).toHaveBeenCalledTimes(4);

    rerender(
      <NotesBacklinksPanel
        open={false}
        activeResource={notes[0]}
        notes={notes}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );
  });

  it('shows a retryable error when content loading fails and closes through the close control', async () => {
    getContent.mockResolvedValueOnce({ ok: false, error: new Error('offline') });
    const { onClose } = renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('出链');

    fireEvent.click(screen.getByRole('button', { name: '关闭链接' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('counts inbound links with padded targets and aliases', async () => {
    search.mockImplementation(async (query: string) => ({
      ok: true,
      value: query === '[[ Alpha '
        ? [notes[1], notes[3]]
        : query === '[[Alpha '
          ? [notes[2]]
          : [],
    }));
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[1].path
        ? '[[ Alpha | both padded]]'
        : path === notes[2].path
          ? '[[Alpha | spaced alias]]'
          : path === notes[3].path
            ? '[[ Alpha ]]'
        : contentByPath[path],
    }));

    renderPanel();

    const incoming = await screen.findByRole('region', { name: /反向链接/ });
    expect(search).toHaveBeenCalledWith('[[ Alpha ', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(search).toHaveBeenCalledWith('[[Alpha ', {
      typeFilter: 'note',
      limit: BACKLINK_CANDIDATE_LIMIT + 1,
    });
    expect(getContent).toHaveBeenCalledWith(notes[1].path);
    expect(getContent).toHaveBeenCalledWith(notes[2].path);
    expect(getContent).toHaveBeenCalledWith(notes[3].path);
    expect(within(incoming).getByRole('button', { name: '打开 Beta' })).toBeInTheDocument();
    expect(within(incoming).getByRole('button', { name: '打开 Gamma' })).toBeInTheDocument();
    expect(within(incoming).getByRole('button', { name: '打开 Delta' })).toBeInTheDocument();
  });

  it('calls onCreateFromUnresolved and hides the unresolved section when empty', async () => {
    const onCreateFromUnresolved = vi.fn().mockResolvedValue(undefined);
    const onRefresh = vi.fn();
    renderPanel({ onCreateFromUnresolved, onRefresh });
    await screen.findByText('[[missing]]');
    expect(screen.getByRole('region', { name: /未解析链接/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '创建笔记「missing」' }));
    await waitFor(() => expect(onCreateFromUnresolved).toHaveBeenCalledWith('missing'));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('[[missing]]')).toBeNull();
    expect(screen.queryByRole('region', { name: /未解析链接/ })).toBeNull();
  });

  it('does not render create buttons when onCreateFromUnresolved is omitted', async () => {
    renderPanel();
    await screen.findByText('[[missing]]');
    expect(screen.queryByRole('button', { name: /创建笔记/ })).toBeNull();
  });

  it('shows partitioned empty copy for outgoing and incoming, and hides empty unresolved', async () => {
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[3].path ? 'No links here.' : '',
    }));
    search.mockResolvedValue({ ok: true, value: [] });

    renderPanel({ activeResource: notes[3], notes });

    const outgoing = await screen.findByRole('region', { name: /出链/ });
    const incoming = screen.getByRole('region', { name: /反向链接/ });
    expect(within(outgoing).getByText('本篇还没有链接其他笔记，输入 [[ 即可创建双链')).toBeInTheDocument();
    expect(within(incoming).getByText('还没有其他笔记链接到这里')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /未解析链接/ })).toBeNull();
    expect(screen.queryByText('没有未解析的链接。')).toBeNull();
  });

  it('persists section collapse state in localStorage', async () => {
    renderPanel();
    await screen.findByText('出链');

    fireEvent.click(screen.getByRole('button', { name: /出链/ }));
    expect(localStorage.getItem('notes-backlinks-panel:section-collapse')).toContain('"outgoing":true');
  });

  function mockDeltaMentionLibrary(deltaContent = 'Talks about Alpha in plain text.'): void {
    search.mockImplementation(async (query: string) => ({
      ok: true,
      value: query === 'Alpha'
        ? [notes[1], notes[3]]
        : query === '[[Alpha|'
          ? [notes[1]]
          : [],
    }));
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[3].path ? deltaContent : contentByPath[path],
    }));
  }

  it('lists unlinked mentions, filters linked sources, and positions the opened source note', async () => {
    mockDeltaMentionLibrary();
    const { onOpenResource } = renderPanel();

    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    await waitFor(() => expect(search).toHaveBeenCalledWith('Alpha', {
      typeFilter: 'note',
      limit: UNLINKED_MENTION_CANDIDATE_LIMIT + 1,
    }));

    expect(await within(mentions).findByRole('button', { name: '打开 Delta' })).toBeInTheDocument();
    // Beta 已经链接到当前笔记，属于已链接来源，不出现在未链接提及中
    expect(within(mentions).queryByRole('button', { name: '打开 Beta' })).toBeNull();
    expect(within(mentions).getByText('Alpha')).toHaveClass('notes-backlinks-panel-context-mark');

    fireEvent.click(within(mentions).getByRole('button', { name: '打开 Delta' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(notes[3]));
    // 打开来源后通过查找桥定位到提及文本
    expect(publishNotesFindQuery).toHaveBeenCalledWith({ noteId: 'note_delta', query: 'Alpha' });
  });

  it('converts an unlinked mention into a real wiki link with an OCC write-back', async () => {
    mockDeltaMentionLibrary();
    const { onOpenResource } = renderPanel();

    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    fireEvent.click(await within(mentions).findByRole('button', { name: '在「Delta」中转为链接' }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    // 提及被替换为 [[..]]，写回携带来源节点的乐观锁基线
    expect(update).toHaveBeenCalledWith(
      notes[3].path,
      'Talks about [[Alpha]] in plain text.',
      'note',
      { expectedUpdatedAtMs: notes[3].updatedAt },
    );
    // 转换是就地写回，不打开来源笔记
    expect(onOpenResource).not.toHaveBeenCalled();
  });

  it('refuses to convert a mention while the source note has unsaved changes', async () => {
    mockDeltaMentionLibrary();
    const unregister = registerContentDirtyChecker('note', 'note_delta', () => true);
    renderPanel();

    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    fireEvent.click(await within(mentions).findByRole('button', { name: '在「Delta」中转为链接' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('未保存');
    expect(update).not.toHaveBeenCalled();
    unregister();
  });

  it('surfaces an OCC conflict instead of silently overwriting concurrent edits', async () => {
    mockDeltaMentionLibrary();
    update.mockResolvedValue({
      ok: false,
      error: { toUserMessage: () => '检测到内容冲突' },
    });
    renderPanel();

    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    fireEvent.click(await within(mentions).findByRole('button', { name: '在「Delta」中转为链接' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('检测到内容冲突');
  });

  it('re-locates the mention in fresh content before converting', async () => {
    mockDeltaMentionLibrary();
    renderPanel();
    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    await within(mentions).findByRole('button', { name: '在「Delta」中转为链接' });

    // 面板快照之后内容被外部编辑：提及位置整体前移
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[3].path ? 'About Alpha now.' : contentByPath[path],
    }));
    fireEvent.click(within(mentions).getByRole('button', { name: '在「Delta」中转为链接' }));

    await waitFor(() => expect(update).toHaveBeenCalledWith(
      notes[3].path,
      'About [[Alpha]] now.',
      'note',
      { expectedUpdatedAtMs: notes[3].updatedAt },
    ));
  });

  it('positions an opened backlink source via the find-query bridge', async () => {
    renderPanel();
    const incoming = await screen.findByRole('region', { name: /反向链接/ });

    fireEvent.click(within(incoming).getByRole('button', { name: '打开 Beta' }));
    // Beta 中的链接写作 [[Alpha|Alpha alias]]，编辑器里渲染为别名
    await waitFor(() => expect(publishNotesFindQuery).toHaveBeenCalledWith({
      noteId: 'note_beta',
      query: 'Alpha alias',
    }));
  });

  it('uses a single ID lookup for block and mention backlinks, and sends the block anchor on open', async () => {
    search.mockImplementation(async (query: string) => ({
      ok: true, value: query === 'note_alpha' ? [notes[1], notes[2]] : [],
    }));
    const content: Record<string, string> = {
      [notes[0].path]: '[来源](ds-block://note/note_beta#blk_other)',
      [notes[1].path]: '参考 [数据](ds-block://note/note_alpha#blk_here)',
      [notes[2].path]: '[提及](note://note_alpha)',
    };
    getContent.mockImplementation(async (path: string) => ({ ok: true, value: content[path] }));
    const { onOpenResource } = renderPanel();
    const incoming = await screen.findByRole('region', { name: /反向链接/ });
    expect(within(incoming).getByText('数据', { selector: 'mark' })).toBeVisible();
    expect(within(incoming).getByText('提及', { selector: 'mark' })).toBeVisible();
    fireEvent.click(within(incoming).getByText('数据', { selector: 'mark' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(notes[1]));
    onOpenResource.mockClear();
    const outgoing = screen.getByRole('region', { name: /出链/ });
    expect(outgoing.textContent).not.toContain('blk_other');
    fireEvent.click(within(outgoing).getByRole('button', { name: '打开 Beta' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(notes[1]));
    expect(publishNotesHeadingTarget).toHaveBeenCalledWith({ noteId: 'note_beta', heading: '^blk_other' });
  });

  it('lets the live editor resolve a moved outbound block before opening its former note', async () => {
    getContent.mockImplementation(async (path: string) => ({
      ok: true, value: path === notes[0].path ? '[来源](ds-block://note/note_beta#blk_other)' : '',
    }));
    const { installBlockLinkBridge } = await import('@/components/crepe/plugins/blockIdentity/links');
    const focusBlock = vi.fn(() => true);
    const openNote = vi.fn(async () => ({ focusBlock }));
    const dispose = installBlockLinkBridge({
      resolveTarget: async target => ({ ...target, noteId: 'note_moved' }),
      openNote, onMissing: vi.fn(), onError: vi.fn(),
    });
    try {
      const { onOpenResource } = renderPanel();
      const outgoing = await screen.findByRole('region', { name: /出链/ });
      fireEvent.click(await within(outgoing).findByRole('button', { name: '打开 Beta' }));
      await waitFor(() => expect(focusBlock).toHaveBeenCalledWith('blk_other'));
      expect(openNote).toHaveBeenCalledWith('note_moved');
      expect(onOpenResource).not.toHaveBeenCalled();
      expect(publishNotesHeadingTarget).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('scrolls to the heading when opening an outgoing [[Note#Heading]] link', async () => {
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[0].path ? 'See [[Beta#Intro]] for details.' : contentByPath[path],
    }));
    const { onOpenResource } = renderPanel();
    const outgoing = await screen.findByRole('region', { name: /出链/ });

    fireEvent.click(within(outgoing).getByRole('button', { name: '打开 Beta' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(notes[1]));
    expect(publishNotesHeadingTarget).toHaveBeenCalledWith({ noteId: 'note_beta', heading: 'Intro' });
    expect(publishNotesFindQuery).not.toHaveBeenCalled();
  });

  it('builds mention replacements that keep the original casing readable', () => {
    expect(buildMentionWikiLink('Alpha', 'Alpha')).toBe('[[Alpha]]');
    // 大小写不敏感命中：解析同样不区分大小写，原文显示保持不变
    expect(buildMentionWikiLink('alpha', 'Alpha')).toBe('[[alpha]]');
    // 防御分支：文本与标题实质不同时退化为别名形式
    expect(buildMentionWikiLink('阿尔法', 'Alpha')).toBe('[[Alpha|阿尔法]]');
  });

  it('shows the empty mentions state when nothing mentions the active title', async () => {
    renderPanel();
    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    expect(await within(mentions).findByText('没有找到未链接的提及')).toBeInTheDocument();
  });

  it('notifies host via onActiveTabChange, truncates tab labels with title tooltip, and labels close button generically in multi-tab mode', async () => {
    const onActiveTabChange = vi.fn();
    renderPanel({
      outlineContent: <div>outline</div>,
      propertiesContent: <div>props</div>,
      graphContent: <div>graph</div>,
      requestedTab: { tab: 'outline', requestId: 1 },
      onActiveTabChange,
    });

    await waitFor(() => expect(onActiveTabChange).toHaveBeenLastCalledWith('outline'));
    const tabs = screen.getAllByRole('tab');
    for (const tab of tabs) {
      expect(tab).toHaveAttribute('title', tab.textContent ?? '');
      const labelSpan = tab.querySelector('span');
      expect(labelSpan).toHaveClass('min-w-0', 'truncate');
    }

    expect(screen.getByRole('button', { name: '关闭面板' })).toHaveAttribute('title', '关闭面板');

    fireEvent.click(screen.getByRole('tab', { name: '属性' }));
    await waitFor(() => expect(onActiveTabChange).toHaveBeenLastCalledWith('properties'));

    fireEvent.click(screen.getByRole('tab', { name: '图谱' }));
    await waitFor(() => expect(onActiveTabChange).toHaveBeenLastCalledWith('graph'));
  });

  it('renders every unresolved wikilink entry itself as an interactive button (S1-06c)', async () => {
    const onCreateFromUnresolved = vi.fn(async () => {});
    renderPanel({ onCreateFromUnresolved });
    const unresolvedSection = await screen.findByRole('region', { name: /未解析链接/ });
    const code = within(unresolvedSection).getByText('[[missing]]');
    const button = code.closest('button');
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    await waitFor(() => expect(onCreateFromUnresolved).toHaveBeenCalledWith('missing'));
  });

  it('safely renders 80-char CJK/Latin/Emoji/<>[]/#?& titles with full title tooltips across backlinks and unresolved links', async () => {
    const longTitle = '学习笔记🚀Quantum Mechanics & Linear Algebra <α+β>(2026)/#?&最终修订版测试标题超长边界校验XYZ123';
    const longNode: DstuNode = {
      id: 'note_long_target',
      sourceId: 'note_long_target',
      path: '/math/note_long_target',
      name: longTitle,
      type: 'note',
      createdAt: 10,
      updatedAt: 10,
    };
    const active: DstuNode = {
      id: 'note_long_active',
      sourceId: 'note_long_active',
      path: '/math/note_long_active',
      name: longTitle,
      type: 'note',
      createdAt: 11,
      updatedAt: 11,
    };
    const unresolvedRaw = '[[Missing<Tag>/#?&🚀超长未创建目标]]';

    getContent.mockImplementation(async (path: string) => {
      if (path === active.path) return { ok: true, value: `[[note_long_target]] ${unresolvedRaw}` };
      if (path === longNode.path) return { ok: true, value: 'Backlink body' };
      return { ok: true, value: '' };
    });

    renderPanel({
      activeResource: active,
      notes: [active, longNode],
    });

    const outgoingSection = await screen.findByRole('region', { name: /出链/ });
    const linkBtn = within(outgoingSection).getByRole('button', { name: new RegExp(longTitle.slice(0, 12)) });
    expect(linkBtn).toHaveAttribute('title', longTitle);

    const unresolvedSection = await screen.findByRole('region', { name: /未解析链接/ });
    const staticUnresolved = within(unresolvedSection).getByText(unresolvedRaw).closest('.notes-backlinks-panel-unresolved-static');
    expect(staticUnresolved).toHaveAttribute('title', unresolvedRaw);
  });

  it('retains plain-text unlinked mentions inside a source note that already links the active note and batch-converts all mentions', async () => {
    const betaMixed = 'First paragraph links [[Alpha|Alpha alias]]. Second paragraph mentions Alpha in plain text.';
    const deltaPlain = 'Delta also talks about Alpha and repeats Alpha twice.';
    search.mockImplementation(async (query: string) => ({
      ok: true,
      value: query === 'Alpha'
        ? [notes[1], notes[3]]
        : query === '[[Alpha|'
          ? [notes[1]]
          : [],
    }));
    getContent.mockImplementation(async (path: string) => ({
      ok: true,
      value: path === notes[1].path
        ? betaMixed
        : path === notes[3].path
          ? deltaPlain
          : contentByPath[path],
    }));

    renderPanel();

    const mentions = await screen.findByRole('region', { name: /未链接提及/ });
    // Beta 即使已有 1 处反向链接，其后续段落的裸词 Alpha 仍须检出展示
    expect(await within(mentions).findByRole('button', { name: '打开 Beta' })).toBeInTheDocument();
    expect(within(mentions).getAllByRole('button', { name: '打开 Delta' })).toHaveLength(2);

    const convertAllBtn = within(mentions).getByTestId('notes-backlinks-convert-all');
    fireEvent.click(convertAllBtn);

    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update).toHaveBeenCalledWith(
      notes[1].path,
      'First paragraph links [[Alpha|Alpha alias]]. Second paragraph mentions [[Alpha]] in plain text.',
      'note',
      { expectedUpdatedAtMs: notes[1].updatedAt },
    );
    expect(update).toHaveBeenCalledWith(
      notes[3].path,
      'Delta also talks about [[Alpha]] and repeats [[Alpha]] twice.',
      'note',
      { expectedUpdatedAtMs: notes[3].updatedAt },
    );
  });

  it('uses stored link owners beyond the visible list, and keeps missing IDs out of the creation flow', async () => {
    const heading = '第一节';
    const token = '[[代数#第一节|第一章]]';
    const missing = '[[note_CaSe123456|已删除]]';
    const body = token + ' ' + missing;
    getContent.mockResolvedValue({ ok: true, value: body });
    fetchBacklinksFromBackend.mockResolvedValue([]);
    fetchOutgoingLinksFromBackend.mockResolvedValue([
      { targetId: 'note_hidden', targetTitle: '教材', alias: '第一章', heading, position: 0, resolved: true, linkType: 'wikilink' },
      { targetId: null, targetTitle: 'note_CaSe123456', alias: '已删除', heading: null,
        position: new TextEncoder().encode(token + ' ').length, resolved: false, linkType: 'wikilink' },
    ]);
    const { onOpenResource } = renderPanel({ onCreateFromUnresolved: vi.fn() });
    const out = await screen.findByRole('region', { name: /出链/ });
    fireEvent.click(within(out).getByText('第一章'));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ id: 'note_hidden' })));
    expect(publishNotesHeadingTarget).toHaveBeenCalledWith({ noteId: 'note_hidden', heading });
    expect(screen.getByText(missing).closest('button')).toBeNull();
  });

  it('keeps the outgoing owner over a visible homonym when only the incoming command fails', async () => {
    fetchOutgoingLinksFromBackend.mockResolvedValue([
      { targetId: 'hidden', targetTitle: 'Beta', alias: null, heading: null, position: 0, resolved: true, linkType: 'wikilink' },
    ]);
    const { onOpenResource } = renderPanel();
    const out = await screen.findByRole('region', { name: /出链/ });
    fireEvent.click(within(out).getByRole('button', { name: '打开 Beta' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ id: 'hidden' })));
    expect(search).toHaveBeenCalledWith('[[note_alpha]]', { typeFilter: 'note', limit: BACKLINK_CANDIDATE_LIMIT + 1 });
    const incoming = screen.getByRole('region', { name: /反向链接/ });
    expect(within(incoming).getByRole('button', { name: '打开 Gamma' })).toBeInTheDocument();
  });

  it('discovers alias and qualified path sources on the fallback search route without stealing a homonym', async () => {
    const active = { ...notes[0], metadata: { props: { alias: 'LA' } } };
    const other = { ...active, id: 'other', path: '/science/other', metadata: {} };
    const queries = new Map([['[[LA', notes[1]], ['/Alpha', notes[2]], ['【【Alpha', notes[3]]]);
    search.mockImplementation(async (query: string) => ({
      ok: true, value: queries.has(query) ? [queries.get(query)] : [],
    }));
    const sources = new Map([
      [notes[1].path, '[[LA|Intro]]'],
      [notes[2].path, '[[math/Alpha.md]] [[science/Alpha]]'],
      [notes[3].path, '【【Alpha＃章】】'],
    ]);
    getContent.mockImplementation(async (path) => ({ ok: true, value: sources.get(path) ?? '' }));
    renderPanel({ activeResource: active, notes: [...notes, other] });
    const incoming = await screen.findByRole('region', { name: /反向链接/ });
    expect(within(incoming).getAllByRole('button', { name: /打开 / })).toHaveLength(3);
    expect(within(incoming).getAllByRole('button', { name: '打开 Gamma' })).toHaveLength(1);
    expect(within(incoming).getByRole('button', { name: '打开 Beta' })).toBeInTheDocument();
    expect(within(incoming).getByRole('button', { name: '打开 Delta' })).toBeInTheDocument();
  });

  it('discards reads overtaken by a watch change and never reuses the old body on reopen', async () => {
    fetchBacklinksFromBackend.mockResolvedValue([]);
    let finish!: () => void;
    getContent.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: true, value: '[[Beta]]' });
    }));
    const { rerender } = renderPanel();
    await waitFor(() => expect(getContent).toHaveBeenCalledTimes(1));
    getContent.mockResolvedValue({ ok: true, value: '[[Gamma]]' });
    act(() => {
      watch.mock.calls[0][1]({ type: 'updated', node: { ...notes[0], updatedAt: 3 }, path: notes[0].path });
      finish();
    });
    await waitFor(() => expect(getContent).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: '打开 Gamma' })).toBeInTheDocument();
    const props = { notes, activeResource: notes[0], onOpenResource: vi.fn(), onClose: vi.fn() };
    rerender(<NotesBacklinksPanel {...props} open={false} />);
    getContent.mockResolvedValue({ ok: true, value: '[[Delta]]' });
    rerender(<NotesBacklinksPanel {...props} open />);
    expect(await screen.findByRole('button', { name: '打开 Delta' })).toBeInTheDocument();
  });

  it('avoids linking duplicate mentions to the first title and keeps conflicts visible after refreshing', async () => {
    mockDeltaMentionLibrary();
    const earlier = { ...notes[0], id: 'a', sourceId: 'a', path: '/elsewhere/a' };
    update.mockResolvedValue({ ok: false, error: { toUserMessage: () => '另一窗口已编辑' } });
    renderPanel({ notes: [...notes, earlier] });
    fireEvent.click(await screen.findByRole('button', { name: '在「Delta」中转为链接' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(notes[3].path,
      'Talks about [[note_alpha|Alpha]] in plain text.', 'note', { expectedUpdatedAtMs: notes[3].updatedAt }));
    await waitFor(() => expect(search).toHaveBeenCalledTimes(SEARCHES_PER_LOAD * 2));
    expect(screen.getByRole('alert')).toHaveTextContent('另一窗口已编辑');
  });

  it('does not convert an unrelated remaining mention after another window removed the selected one', async () => {
    mockDeltaMentionLibrary('First Alpha. Second Alpha.');
    renderPanel();
    const buttons = await screen.findAllByRole('button', { name: '在「Delta」中转为链接' });
    getContent.mockResolvedValue({ ok: true, value: 'First Alpha.' });
    fireEvent.click(buttons[1]);
    expect(await screen.findByRole('alert')).toHaveTextContent('未找到');
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a persisted backlink usable without its optional snippet if that source became unreadable', async () => {
    fetchBacklinksFromBackend.mockResolvedValue([{
      sourceId: notes[1].id, sourceTitle: 'Beta', sourceUpdatedAt: '2026-12-19', alias: '关键项',
      heading: null, position: 0,
    }]);
    getContent.mockImplementation(async (path) => path === notes[1].path
      ? { ok: false, error: new Error('offline') }
      : { ok: true, value: '[[Gamma]]' });
    const { onOpenResource } = renderPanel();
    const region = await screen.findByRole('region', { name: /反向链接/ });
    const source = within(region).getByRole('button', { name: '打开 Beta' });
    expect(screen.getByRole('button', { name: '打开 Gamma' })).toBeInTheDocument();
    fireEvent.click(source);
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(notes[1]));
    expect(publishNotesFindQuery).toHaveBeenCalledWith({ noteId: notes[1].id, query: '关键项' });
  });

  it('distinguishes same-name destinations by path and heading and makes a closing group inert', async () => {
    fetchBacklinksFromBackend.mockResolvedValue([]);
    const other = { ...notes[1], id: 'note_2', path: 'English/note_2' };
    getContent.mockResolvedValue({ ok: true, value: '[[math/Beta#One]] [[English/Beta#Two]]' });
    renderPanel({ notes: [...notes, other] });
    const region = await screen.findByRole('region', { name: /出链/ });
    const buttons = within(region).getAllByRole('button', { name: '打开 Beta' });
    expect(buttons[0]).toHaveAccessibleDescription(/math.*One/);
    expect(buttons[1]).toHaveAccessibleDescription(/English.*Two/);
    const toggle = within(region).getByRole('button', { expanded: true });
    fireEvent.click(toggle);
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toHaveAttribute('inert');
    expect(within(region).queryByRole('button', { name: '打开 Beta' })).toBeNull();
    fireEvent.click(toggle);
    expect(within(region).getAllByRole('button', { name: '打开 Beta' })).toHaveLength(2);
  });

  it.each(['one', 'all'])('never converts a mention after the same path returns another ID (%s)', async (mode) => {
    mockDeltaMentionLibrary('First Alpha. Second Alpha.');
    renderPanel();
    const buttons = await screen.findAllByRole('button', { name: '在「Delta」中转为链接' });
    get.mockResolvedValue({ ok: true, value: { ...notes[3], id: 'different' } });
    fireEvent.click(mode === 'one' ? buttons[0] : screen.getByTestId('notes-backlinks-convert-all'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it('cancels a pending mention conversion when its panel has switched to another note', async () => {
    mockDeltaMentionLibrary();
    const { rerender } = renderPanel();
    const convert = await screen.findByRole('button', { name: '在「Delta」中转为链接' });
    let finish!: () => void;
    get.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: true, value: notes[3] });
    }));
    fireEvent.click(convert);
    rerender(<NotesBacklinksPanel open notes={notes} activeResource={notes[1]} onOpenResource={vi.fn()} onClose={vi.fn()} />);
    await act(async () => finish());
    await screen.findByRole('region', { name: /出链/ });
    expect(update).not.toHaveBeenCalled();
  });

  it('injects hideHeader into custom outlineContent elements to prevent duplicate outline headings', async () => {
    const CustomOutline: React.FC<{ hideHeader?: boolean }> = ({ hideHeader }) => (
      <div data-testid="custom-outline">
        {!hideHeader && <h3>大纲</h3>}
        <p>章节一</p>
      </div>
    );

    renderPanel({
      outlineContent: <CustomOutline />,
      requestedTab: { tab: 'outline', requestId: 1 },
    });

    const outlinePanel = await screen.findByRole('tabpanel', { name: '大纲' });
    expect(within(outlinePanel).getByTestId('custom-outline')).toBeInTheDocument();
    expect(within(outlinePanel).queryByRole('heading', { name: '大纲' })).toBeNull();
  });
});
