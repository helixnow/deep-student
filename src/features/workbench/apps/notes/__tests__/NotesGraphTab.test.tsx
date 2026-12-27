import { emitDstuFolderChange } from '@/dstu/folderEvents';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import type { NotesLocalGraphViewProps } from '../graph/NotesLocalGraphView';

type Watch = (event: { type: string; path: string; node?: DstuNode }) => void;

const { getContent, watch, fetchBacklinks, fetchOutgoing, viewProps } = vi.hoisted(() => ({
  getContent: vi.fn(),
  watch: vi.fn((_pattern: string, _receive: Watch) => () => {}),
  fetchBacklinks: vi.fn(),
  fetchOutgoing: vi.fn(),
  viewProps: { current: null as Pick<NotesLocalGraphViewProps, 'data' | 'onOpenNode'> | null },
}));

vi.mock('@/dstu', () => ({
  dstu: { getContent, watch },
}));

vi.mock('../backlinksBackend', () => ({
  fetchBacklinksFromBackend: fetchBacklinks,
  fetchOutgoingLinksFromBackend: fetchOutgoing,
}));

// 懒加载的 ReactFlow 画布替换为轻量探针：记录 data、把节点渲染成按钮
vi.mock('../graph/NotesLocalGraphView', () => ({
  default: (props: NonNullable<typeof viewProps.current>) => {
    viewProps.current = props;
    return (
      <div data-testid="graph-view">
        {props.data.nodes.map((node) => (
          <button key={node.id} type="button" onClick={() => props.onOpenNode(node)}>
            {node.title}
          </button>
        ))}
      </div>
    );
  },
}));

import { NotesGraphTab } from '../graph/NotesGraphTab';

function node(overrides: Partial<DstuNode> = {}): DstuNode {
  return {
    id: 'note_center',
    sourceId: 'note_center',
    path: '/note_center',
    name: '中心笔记',
    type: 'note',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function backlinkRow(sourceId: string, sourceTitle: string) {
  return { sourceId, sourceTitle, heading: null, alias: null, position: 0, sourceUpdatedAt: 'x' };
}

function outgoingRow(targetId: string | null, targetTitle: string) {
  return {
    targetId,
    targetTitle,
    heading: null,
    alias: null,
    position: 0,
    linkType: 'wikilink',
    resolved: targetId !== null,
  };
}

describe('NotesGraphTab', () => {
  beforeEach(() => {
    getContent.mockReset();
    fetchBacklinks.mockReset();
    fetchOutgoing.mockReset();
    watch.mockClear();
    viewProps.current = null;
    window.localStorage.clear();
  });

  it('builds the local graph from backend links and opens a note on node click', async () => {
    fetchBacklinks.mockImplementation(async (noteId: string) => (
      noteId === 'note_center' ? [backlinkRow('note_in', '入链笔记')] : []
    ));
    fetchOutgoing.mockImplementation(async (noteId: string) => (
      noteId === 'note_center' ? [outgoingRow('note_out', '出链笔记')] : []
    ));
    const onOpenResource = vi.fn();
    const outNote = node({ id: 'note_out', sourceId: 'note_out', path: '/note_out', name: '出链笔记' });

    render(
      <NotesGraphTab
        open
        activeResource={node()}
        notes={[node(), outNote]}
        onOpenResource={onOpenResource}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('graph-view')).toBeInTheDocument());
    const ids = viewProps.current!.data.nodes.map((graphNode) => graphNode.id).sort();
    expect(ids).toEqual(['note_center', 'note_in', 'note_out']);

    fireEvent.click(screen.getByRole('button', { name: '出链笔记' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(outNote));
    // 点中心节点不触发打开（已是当前笔记）
    fireEvent.click(screen.getByRole('button', { name: '中心笔记' }));
    expect(onOpenResource).toHaveBeenCalledTimes(1);
  });

  it('falls back to client-side outgoing links when the backend is unavailable', async () => {
    fetchBacklinks.mockRejectedValue(new Error('backend unavailable'));
    fetchOutgoing.mockRejectedValue(new Error('backend unavailable'));
    getContent.mockResolvedValue({ ok: true, value: '见 [[目标笔记]] 与 [[幽灵目标]]' });
    const target = node({ id: 'note_target', sourceId: 'note_target', path: '/note_target', name: '目标笔记' });

    render(
      <NotesGraphTab
        open
        activeResource={node()}
        notes={[node(), target]}
        onOpenResource={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('graph-view')).toBeInTheDocument());
    const titles = viewProps.current!.data.nodes.map((graphNode) => graphNode.title).sort();
    expect(titles).toEqual(['中心笔记', '幽灵目标', '目标笔记']);
    // 降级提示可见
    expect(screen.getByRole('status')).toHaveTextContent('图谱服务不可用');
  });

  it('shows a hint when no note is active and renders nothing while closed', () => {
    const { rerender } = render(
      <NotesGraphTab open activeResource={null} notes={[]} onOpenResource={vi.fn()} />,
    );
    expect(screen.getByText('选择一篇笔记以查看图谱。')).toBeInTheDocument();

    rerender(
      <NotesGraphTab open={false} activeResource={node()} notes={[node()]} onOpenResource={vi.fn()} />,
    );
    expect(screen.queryByText('选择一篇笔记以查看图谱。')).toBeNull();
    expect(fetchBacklinks).not.toHaveBeenCalled();
  });

  it('persists the depth toggle and refetches with the new depth', async () => {
    fetchBacklinks.mockResolvedValue([]);
    fetchOutgoing.mockImplementation(async (noteId: string) => (
      noteId === 'note_center' ? [outgoingRow('note_out', '出链笔记')] : []
    ));

    render(
      <NotesGraphTab
        open
        activeResource={node()}
        notes={[node()]}
        onOpenResource={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('graph-view')).toBeInTheDocument());
    // 默认 2 度：会展开 1 度节点（第二次取邻居）
    expect(fetchOutgoing).toHaveBeenCalledWith('note_out');

    fetchOutgoing.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '1 度' }));
    expect(window.localStorage.getItem('notes-local-graph:depth')).toBe('1');
    await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledWith('note_center'));
    expect(fetchOutgoing).not.toHaveBeenCalledWith('note_out');
  });

  it('filters 1-hop vs 2-hop neighbors in client fallback mode and renders edge labels summary', async () => {
    window.localStorage.setItem('notes-local-graph:depth', '2');
    fetchBacklinks.mockRejectedValue(new Error('offline'));
    fetchOutgoing.mockRejectedValue(new Error('offline'));

    const center = node({ id: 'note_center', path: '/note_center', name: 'Center' });
    const hop1 = node({ id: 'note_hop1', path: '/note_hop1', name: 'Hop1' });
    const hop2 = node({ id: 'note_hop2', path: '/note_hop2', name: 'Hop2' });

    getContent.mockImplementation(async (path: string) => {
      if (path === '/note_center') return { ok: true, value: 'Links to [[Hop1]]' };
      if (path === '/note_hop1') return { ok: true, value: 'Links to [[Hop2]]' };
      return { ok: true, value: '' };
    });

    render(
      <NotesGraphTab
        open
        activeResource={center}
        notes={[center, hop1, hop2]}
        onOpenResource={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('graph-view')).toBeInTheDocument());
    expect(viewProps.current!.data.nodes.map((n) => n.title).sort()).toEqual(['Center', 'Hop1', 'Hop2']);
    expect(viewProps.current!.data.edges).toHaveLength(2);
    expect(screen.queryByTestId('notes-graph-edges-summary')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '1 度' }));
    await waitFor(() =>
      expect(viewProps.current!.data.nodes.map((n) => n.title).sort()).toEqual(['Center', 'Hop1']),
    );
  });

  it('renders incoming edge direction accurately (source -> active) and shows cycle indicator when a cycle exists (S1-06)', async () => {
    fetchBacklinks.mockImplementation(async (noteId: string) => {
      if (noteId === 'note_cond') return [backlinkRow('note_bayes', 'S106_贝叶斯定理')];
      if (noteId === 'note_bayes') return [backlinkRow('note_cond', 'S106_条件概率')];
      return [];
    });
    fetchOutgoing.mockImplementation(async (noteId: string) => {
      if (noteId === 'note_cond') return [outgoingRow('note_bayes', 'S106_贝叶斯定理')];
      if (noteId === 'note_bayes') return [outgoingRow('note_cond', 'S106_条件概率')];
      return [];
    });

    render(
      <NotesGraphTab
        open
        activeResource={node({ id: 'note_cond', path: '/note_cond', name: 'S106_条件概率' })}
        notes={[
          node({ id: 'note_cond', path: '/note_cond', name: 'S106_条件概率' }),
          node({ id: 'note_bayes', path: '/note_bayes', name: 'S106_贝叶斯定理' }),
        ]}
        onOpenResource={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('notes-graph-cycle-badge')).toBeInTheDocument());
    expect(screen.getByTestId('notes-graph-cycle-badge')).toHaveTextContent('检测到引用环路');
    expect(viewProps.current!.data.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'note_bayes', target: 'note_cond' }),
        expect.objectContaining({ source: 'note_cond', target: 'note_bayes' }),
      ]),
    );
    expect(screen.queryByTestId('notes-graph-edges-summary')).toBeNull();
    expect(document.querySelector('.notes-graph-body')).toHaveAttribute('data-state', 'canvas');
    expect(document.querySelector('.notes-graph-body')).toHaveAttribute('data-density', 'compact');
  });

  it('does not refetch the local graph when the 5k notes array reference changes for unrelated edits', async () => {
    fetchBacklinks.mockResolvedValue([]);
    fetchOutgoing.mockImplementation(async (noteId: string) => (
      noteId === 'note_center' ? [outgoingRow('note_out', '出链笔记')] : []
    ));
    const onOpenResource = vi.fn();
    const active = node();
    const initialNotes = Array.from({ length: 5000 }, (_, index) => (
      node({ id: `note_${index}`, sourceId: `note_${index}`, path: `/note_${index}`, name: `笔记 ${index}` })
    ));

    const { rerender } = render(
      <NotesGraphTab
        open
        activeResource={active}
        notes={[active, ...initialNotes]}
        onOpenResource={onOpenResource}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('graph-view')).toBeInTheDocument());
    fetchBacklinks.mockClear();
    fetchOutgoing.mockClear();

    const outNote = node({ id: 'note_out', sourceId: 'note_out', path: '/folder/note_out', name: '出链笔记' });
    rerender(
      <NotesGraphTab
        open
        activeResource={active}
        notes={[active, outNote, ...initialNotes]}
        onOpenResource={onOpenResource}
      />,
    );

    // 无关的 notes 数组引用替换不得重拉局部图谱，同时点击节点仍能通过最新 notesRef 定位真实节点
    expect(fetchBacklinks).not.toHaveBeenCalled();
    expect(fetchOutgoing).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '出链笔记' }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(outNote));
  });

  it('incrementally refreshes only the modified note outgoing links in global scope instead of re-querying all notes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let watchHandler: ((ev: { type: string; path: string; node?: DstuNode }) => void) | null = null;
    watch.mockImplementation((_pattern: string, cb: typeof watchHandler) => {
      watchHandler = cb;
      return () => {
        watchHandler = null;
      };
    });
    fetchOutgoing.mockResolvedValue([]);

    const notesList = [
      node({ id: 'n_1', path: '/n_1', name: '笔记1' }),
      node({ id: 'n_2', path: '/n_2', name: '笔记2' }),
      node({ id: 'n_3', path: '/n_3', name: '笔记3' }),
    ];

    try {
      render(
        <NotesGraphTab
          open
          activeResource={null}
          notes={notesList}
          requestedScope={{ mode: 'global', requestId: 1 }}
          onOpenResource={vi.fn()}
        />,
      );

      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledTimes(3));
      fetchOutgoing.mockClear();

      // Single note save event in global scope -> after debounce, ONLY n_2 is re-queried (1 IPC, not 3)
      watchHandler?.({
        type: 'updated',
        path: '/n_2',
        node: { ...notesList[1]!, updatedAt: 999 },
      });
      await vi.advanceTimersByTimeAsync(1300);

      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledTimes(1));
      expect(fetchOutgoing).toHaveBeenCalledWith('n_2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows initial loading skeleton, surfaces partial backend failures with Retry banner, and shows full error state when both backend and client reads fail', async () => {
    const notesList = [
      node({ id: 'n_1', path: '/n_1', name: '笔记1' }),
      node({ id: 'n_2', path: '/n_2', name: '笔记2' }),
    ];

    let resolveFirst!: (rows: ReturnType<typeof outgoingRow>[]) => void;
    fetchOutgoing.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );
    fetchOutgoing.mockRejectedValueOnce(new Error('IPC 链接图查询超时'));
    getContent.mockResolvedValue({ ok: true, value: '关联 [[笔记2]]' });

    render(
      <NotesGraphTab
        open
        activeResource={null}
        notes={notesList}
        requestedScope={{ mode: 'global', requestId: 1 }}
        onOpenResource={vi.fn()}
      />,
    );

    // 1. Initial loading skeleton renders before backend promises settle
    expect(screen.getByTestId('notes-global-graph-loading')).toBeInTheDocument();

    // 2. Partial backend failure (note #2 fails) is NOT silently swallowed; non-blocking alert banner + Retry appears
    resolveFirst([]);
    const banner = await screen.findByTestId('notes-global-graph-error-banner');
    expect(banner).toHaveTextContent('IPC 链接图查询超时');

    // 3. Retry when BOTH backend and client fallback fail -> renders full error state instead of misleading 0-edge isolated canvas
    fetchOutgoing.mockRejectedValue(new Error('链接服务彻底离线'));
    getContent.mockResolvedValue({ ok: false, error: { toUserMessage: () => '读取失败' } });
    fireEvent.click(screen.getByRole('button', { name: /重试|Retry/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('链接服务彻底离线');
    });
    expect(document.querySelector('[data-testid="notes-global-graph-canvas"]')).toBeNull();

    // 4. Retry after backend recovers -> clears error and mounts global graph cleanly
    fetchOutgoing.mockResolvedValue([outgoingRow('n_2', '笔记2')]);
    fireEvent.click(screen.getByRole('button', { name: /重试|Retry/i }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});

describe('graph invalidation and disconnected fallback', () => {
  const center = node();
  const physics = node({ id: 'note_physics', name: '课堂', path: '/物理/note_physics' });
  const math = node({ id: 'note_math', name: '课堂', path: '/数学/note_math', metadata: { props: { alias: '线代' } } });
  const notes = [center, physics, math];
  let changed: Watch;

  beforeEach(() => {
    fetchBacklinks.mockReset().mockResolvedValue([]);
    fetchOutgoing.mockReset().mockResolvedValue([]);
    getContent.mockReset();
    window.localStorage.clear();
    window.localStorage.setItem('notes-local-graph:depth', '1');
    watch.mockImplementation((_pattern: string, receive: Watch) => {
      changed = receive;
      return () => {};
    });
  });

  it('follows folder moves, trash and restoration without reopening a local graph', async () => {
    fetchOutgoing.mockResolvedValue([outgoingRow(math.id, math.name)]);
    render(<NotesGraphTab open notes={notes} activeResource={center} onOpenResource={vi.fn()} />);
    expect(await screen.findByRole('button', { name: '课堂' })).toBeInTheDocument();
    fetchOutgoing.mockResolvedValue([outgoingRow(null, '数学/课堂')]);
    changed({ type: 'moved', path: '/其他/note_math', node: { ...math, path: '/其他/note_math' } });
    await waitFor(() => expect(viewProps.current?.data.nodes).toContainEqual(expect.objectContaining({
      title: '数学/课堂', exists: false,
    })));
    fetchOutgoing.mockResolvedValue([]);
    changed({ type: 'deleted', path: '/其他/note_math' });
    await waitFor(() => expect(screen.queryByTestId('graph-view')).not.toBeInTheDocument());
    fetchOutgoing.mockResolvedValue([outgoingRow(math.id, math.name)]);
    changed({ type: 'restored', path: math.path, node: math });
    await waitFor(() => expect(viewProps.current?.data.nodes).toContainEqual(expect.objectContaining({
      id: math.id, exists: true,
    })));
  });

  it('refreshes an open graph on folder-only moves with no resource watcher event', async () => {
    fetchOutgoing.mockResolvedValue([outgoingRow(math.id, math.name)]);
    render(<NotesGraphTab open notes={notes} activeResource={center} onOpenResource={vi.fn()} />);
    await screen.findByRole('button', { name: '课堂' });
    fetchOutgoing.mockResolvedValue([]);
    emitDstuFolderChange({ kind: 'item-moved', itemType: 'note', itemId: math.id });
    await waitFor(() => expect(screen.queryByTestId('graph-view')).not.toBeInTheDocument());
  });

  it('keeps alias, qualified path and URI destinations and edge types in local fallback', async () => {
    fetchBacklinks.mockRejectedValue(new Error('offline'));
    getContent.mockImplementation(async (path: string) => ({ ok: true, value: path === center.path
      ? '[[线代]] [[物理/课堂.md]] [教材](note://note_physics)' : '' }));
    const onOpen = vi.fn();
    render(<NotesGraphTab open notes={notes} activeResource={center} onOpenResource={onOpen} />);
    await screen.findByTestId('graph-view');
    expect(viewProps.current?.data.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: math.id, exists: true }),
      expect.objectContaining({ id: physics.id, exists: true }),
    ]));
    expect(viewProps.current?.data.nodes).toHaveLength(3);
    expect(document.querySelector('[data-notes-graph-legend]')).toBeInTheDocument();
  });

  it('keeps a pending global edge refresh when the active workspace tab changes', async () => {
    const props = { open: true, notes, onOpenResource: vi.fn(), requestedScope: { mode: 'global' as const, requestId: 1 } };
    const { rerender } = render(<NotesGraphTab {...props} activeResource={null} />);
    const summary = await screen.findByTestId('notes-global-graph-summary');
    expect(summary).toHaveTextContent('0 条关联');
    fetchOutgoing.mockClear().mockResolvedValue([outgoingRow(center.id, center.name)]);
    vi.useFakeTimers();
    try {
      changed({ type: 'updated', path: math.path, node: { ...math, updatedAt: 11 } });
      rerender(<NotesGraphTab {...props} activeResource={physics} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
      expect(fetchOutgoing.mock.calls).toEqual([[math.id]]);
      expect(summary).toHaveTextContent('1 条关联');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rebuilds all global links after reopening across a gap in workspace events', async () => {
    const props = { notes, activeResource: null, onOpenResource: vi.fn(), requestedScope: { mode: 'global' as const, requestId: 1 } };
    const { rerender } = render(<NotesGraphTab {...props} open />);
    await screen.findByTestId('notes-global-graph-summary');
    changed({ type: 'updated', path: math.path, node: { ...math, updatedAt: 11 } });
    rerender(<NotesGraphTab {...props} open={false} />);
    // The edit to physics happened while the graph had no subscription.
    fetchOutgoing.mockClear().mockImplementation(async (id: string) =>
      id === physics.id ? [outgoingRow(center.id, center.name)] : []);
    await act(async () => { rerender(<NotesGraphTab {...props} open />); });
    expect(fetchOutgoing).toHaveBeenCalledWith(physics.id);
    expect(screen.getByTestId('notes-global-graph-summary')).toHaveTextContent('1 条关联');
  });

  const many = Array.from({ length: 24 }, (_, i) => node({ id: String(i), path: '/' + i }));

  function startBlockedGlobalRead() {
    let fail!: () => void;
    const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error('offline')); });
    fetchOutgoing.mockReturnValue(pending);
    const { unmount } = render(<NotesGraphTab open notes={many} activeResource={null} onOpenResource={vi.fn()}
      requestedScope={{ mode: 'global', requestId: 1 }} />);
    const started = fetchOutgoing.mock.calls.length;
    expect(started).toBeGreaterThan(0);
    expect(started).toBeLessThan(many.length);
    return { started, fail, unmount };
  }

  it('stops queued reads and fallback scans when a global graph closes mid-load', async () => {
    const { started, fail, unmount } = startBlockedGlobalRead();
    unmount();
    await act(async () => { fail(); });
    expect(fetchOutgoing).toHaveBeenCalledTimes(started);
    expect(getContent).not.toHaveBeenCalled();
  });

  it('stops the backend queue when an offline graph has switched to the client scan', async () => {
    getContent.mockResolvedValue({ ok: true, value: '' });
    const { started, fail } = startBlockedGlobalRead();
    await act(async () => { fail(); });
    expect(getContent).toHaveBeenCalledTimes(many.length);
    expect(fetchOutgoing).toHaveBeenCalledTimes(started);
    expect(screen.getByRole('alert')).toHaveTextContent('offline');
  });

  it.each(['local', 'global'] as const)('stops the %s fallback scan when the graph closes', async (mode) => {
    fetchOutgoing.mockRejectedValue(new Error('offline'));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    getContent.mockImplementation(async () => {
      await pending;
      return { ok: true, value: '' };
    });
    const { unmount } = render(<NotesGraphTab open notes={many} activeResource={mode === 'local' ? center : null}
      onOpenResource={vi.fn()} requestedScope={{ mode, requestId: 1 }} />);
    await waitFor(() => expect(getContent).toHaveBeenCalled());
    const started = getContent.mock.calls.length;
    expect(started).toBeLessThan(many.length);
    unmount();
    await act(async () => { release(); });
    expect(getContent).toHaveBeenCalledTimes(started);
  });

  it('does not expand a stale local neighborhood after switching notes', async () => {
    window.localStorage.setItem('notes-local-graph:depth', '2');
    let resolveCenter!: (rows: ReturnType<typeof outgoingRow>[]) => void;
    fetchOutgoing.mockImplementationOnce(() => new Promise((resolve) => { resolveCenter = resolve; }));
    const { rerender } = render(<NotesGraphTab open notes={notes} activeResource={center} onOpenResource={vi.fn()} />);
    rerender(<NotesGraphTab open notes={notes} activeResource={math} onOpenResource={vi.fn()} />);
    await act(async () => { resolveCenter([outgoingRow(physics.id, physics.name)]); });
    expect(fetchOutgoing.mock.calls).toEqual([[center.id], [math.id]]);
    expect(fetchBacklinks).not.toHaveBeenCalledWith(physics.id);
  });

  it('keeps both dirty sources when a slower incremental request is superseded', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<NotesGraphTab open notes={notes} activeResource={null} onOpenResource={vi.fn()}
        requestedScope={{ mode: 'global', requestId: 1 }} />);
      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledTimes(3));
      let done!: () => void;
      fetchOutgoing.mockClear().mockImplementationOnce(() => new Promise((resolve) => { done = () => resolve([]); }));
      changed({ type: 'updated', path: math.path, node: { ...math, updatedAt: 11 } });
      await vi.advanceTimersByTimeAsync(1300);
      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledWith(math.id));
      fetchOutgoing.mockClear();
      changed({ type: 'updated', path: physics.path, node: { ...physics, updatedAt: 12 } });
      await vi.advanceTimersByTimeAsync(1300);
      done();
      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledWith(physics.id));
      expect(fetchOutgoing).toHaveBeenCalledWith(math.id);
      expect(fetchOutgoing).not.toHaveBeenCalledWith(center.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes other sources on an alias withdrawal even with a stable workspace array', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<NotesGraphTab open notes={notes} activeResource={null} onOpenResource={vi.fn()}
        requestedScope={{ mode: 'global', requestId: 1 }} />);
      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledTimes(3));
      fetchOutgoing.mockClear();
      changed({ type: 'updated', path: math.path, node: { ...math, metadata: { props: {} }, updatedAt: 13 } });
      await vi.advanceTimersByTimeAsync(1300);
      await waitFor(() => expect(fetchOutgoing).toHaveBeenCalledWith(math.id));
      expect(fetchOutgoing).toHaveBeenCalledWith(center.id);
    } finally {
      vi.useRealTimers();
    }
  });
});
