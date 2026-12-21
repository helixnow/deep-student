import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FitViewOptions } from '@xyflow/react';

const createFromLink = vi.hoisted(() => vi.fn());
vi.mock('@/features/notes/createFromWikilink', () => ({ createNoteFromWikilinkTitle: createFromLink }));

const rfSpy = vi.hoisted(() => ({
  lastProps: null as null | {
    minZoom?: number;
    fitViewOptions?: FitViewOptions;
    nodes: Array<{ id: string; position: { x: number; y: number } }>;
  },
}));

vi.mock('@xyflow/react', () => ({
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Handle: () => null,
  MarkerType: { ArrowClosed: 'arrowclosed' },
  Position: { Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right' },
  ReactFlow: ({
    nodes,
    edges,
    nodeTypes,
    onNodeClick,
    minZoom,
    fitViewOptions,
  }: {
    nodes: Array<{ id: string; type: string; position: { x: number; y: number }; data: unknown }>;
    edges: Array<{ id: string; label?: string; ariaLabel?: string }>;
    nodeTypes: Record<string, React.FC<{ data: unknown }>>;
    onNodeClick: (event: unknown, node: { id: string; data: unknown }) => void;
    minZoom?: number;
    fitViewOptions?: FitViewOptions;
  }) => {
    rfSpy.lastProps = { minZoom, fitViewOptions, nodes };
    const NodeComp = nodeTypes.localGraphNode;
    return (
      <div data-testid="rf-canvas">
        {nodes.map((node) => (
          <div key={node.id} onClick={(e) => onNodeClick(e, node)}>
            <NodeComp data={node.data} />
          </div>
        ))}
        {edges.map((edge) => (
          <span key={edge.id} data-testid="rf-edge-label" aria-label={edge.ariaLabel}>{edge.label}</span>
        ))}
      </div>
    );
  },
}));

import { NotesLocalGraphView } from '../graph/NotesLocalGraphView';

describe('NotesLocalGraphView', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders interactive button nodes, active badge, edge labels, and opens neighbor nodes on click', () => {
    const onOpenNode = vi.fn();
    render(
      <NotesLocalGraphView
        ariaLabel="局部图谱"
        layoutMode="wide"
        onOpenNode={onOpenNode}
        data={{
          nodes: [
            { id: 'note_center', title: '中心笔记', degree: 0, exists: true },
            { id: 'note_neighbor', title: '邻接笔记', degree: 1, exists: true },
          ],
          edges: [
            { id: 'e-0', source: 'note_center', target: 'note_neighbor', kind: 'wikilink' },
          ],
          truncated: false,
        }}
      />,
    );

    const activeBtn = screen.getByRole('button', { name: /中心笔记/ });
    expect(activeBtn).toHaveAttribute('aria-current', 'page');
    expect(activeBtn).toHaveAttribute('data-active', 'true');
    expect(activeBtn).toHaveTextContent(/当前|Current/);

    const neighborBtn = screen.getByRole('button', { name: '邻接笔记' });
    fireEvent.click(neighborBtn);
    expect(onOpenNode).toHaveBeenCalledWith({
      id: 'note_neighbor',
      title: '邻接笔记',
      degree: 1,
      exists: true,
    });

    expect(screen.getByTestId('rf-edge-label')).toHaveTextContent(/双链|Wikilink/);
    expect(rfSpy.lastProps?.minZoom).toBeGreaterThanOrEqual(0.5);
    expect(rfSpy.lastProps?.fitViewOptions?.minZoom).toBeGreaterThanOrEqual(0.5);
    expect(rfSpy.lastProps?.fitViewOptions?.padding).toBe('7.62712%');
  });

  it('creates plain missing titles but never treats a missing ID or note URI as a new title', () => {
    const onOpen = vi.fn();
    render(<NotesLocalGraphView ariaLabel="局部图谱" onOpenNode={onOpen} data={{
      nodes: [
        { id: 'center', title: '论文', degree: 0, exists: true },
        { id: 'ghost:lost', title: 'note_CaSe123456', degree: 1, exists: false },
        { id: 'ghost:legacy', title: 'legacy', degree: 1, exists: false },
        { id: 'ghost:new', title: '未创建', degree: 1, exists: false },
      ],
      edges: [
        { id: 'e0', source: 'center', target: 'ghost:lost', kind: 'wikilink' },
        { id: 'e1', source: 'center', target: 'ghost:legacy', kind: 'noteref' },
        { id: 'e2', source: 'center', target: 'ghost:new', kind: 'wikilink' },
      ],
      truncated: false,
    }} />);
    for (const title of ['note_CaSe123456', 'legacy']) {
      const ghost = screen.getByRole('button', { name: title });
      fireEvent.click(ghost);
      expect(ghost).toBeDisabled();
    }
    expect(createFromLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '未创建' }));
    expect(createFromLink).toHaveBeenCalledExactlyOnceWith('未创建');
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('uses compact vertical-staggered node positions for narrow/portrait containers', () => {
    const { container } = render(
      <NotesLocalGraphView
        ariaLabel="窄栏图谱"
        layoutMode="compact"
        onOpenNode={vi.fn()}
        data={{
          nodes: [
            { id: 'c', title: '中心', degree: 0, exists: true },
            { id: 'n1', title: '邻居一', degree: 1, exists: true },
            { id: 'n2', title: '邻居二', degree: 1, exists: true },
          ],
          edges: [
            { id: 'e-0', source: 'n1', target: 'c', kind: 'wikilink' },
            { id: 'e-1', source: 'c', target: 'n2', kind: 'wikilink' },
          ],
          truncated: false,
        }}
      />,
    );

    expect(container.querySelector('.notes-graph-canvas')).toHaveAttribute('data-layout-mode', 'compact');
    expect(rfSpy.lastProps?.fitViewOptions?.padding).toBe('5.35715%');
    const positions = new Map(rfSpy.lastProps!.nodes.map((n) => [n.id, n.position]));
    expect(positions.get('n1')!.y).not.toBe(0);
    expect(positions.get('n2')!.y).not.toBe(0);
  });

  it('assigns localized accessible names to every edge including unlabeled reciprocal cycle edges', () => {
    render(
      <NotesLocalGraphView
        ariaLabel="环路图谱"
        onOpenNode={vi.fn()}
        data={{
          nodes: [
            { id: 'a', title: '条件概率', degree: 0, exists: true },
            { id: 'b', title: '贝叶斯定理', degree: 1, exists: true },
          ],
          edges: [
            { id: 'e-ab', source: 'a', target: 'b', kind: 'wikilink' },
            { id: 'e-ba', source: 'b', target: 'a', kind: 'noteref' },
          ],
          hasCycle: true,
          cycleNodeIds: ['a', 'b'],
          cycleEdgeIds: ['e-ab', 'e-ba'],
          truncated: false,
        }}
      />,
    );

    const edgeEls = screen.getAllByTestId('rf-edge-label');
    expect(edgeEls).toHaveLength(2);
    expect(edgeEls[0]).toHaveAttribute('aria-label', expect.stringContaining('条件概率 → 贝叶斯定理'));
    expect(edgeEls[1]).toHaveAttribute('aria-label', expect.stringContaining('贝叶斯定理 → 条件概率'));
    expect(edgeEls[1].getAttribute('aria-label')).toMatch(/引用|Reference/);
    expect(edgeEls[1].getAttribute('aria-label')).toMatch(/环路|Cycle/);
  });
});
