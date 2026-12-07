import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_GRAPH_LABEL_LOD_ZOOM,
  NotesGlobalGraphCanvas,
  createForceGraphSimulation,
  resolveCanvasThemePalette,
  shouldRenderNodeLabel,
  type GlobalGraphEdgeInput,
  type GlobalGraphNodeInput,
} from '../NotesGlobalGraphCanvas';

function selectCourseFilter(optionLabel: string): void {
  fireEvent.click(screen.getByLabelText('按课程筛选图谱'));
  const menu = screen.getByRole('menu');
  const item =
    within(menu).queryByRole('menuitemradio', { name: optionLabel }) ??
    within(menu).getByRole('menuitem', { name: optionLabel });
  fireEvent.click(item);
}

describe('NotesGlobalGraphCanvas & 5,000-node spatial force engine', () => {
  let fillTextSpy: ReturnType<typeof vi.fn>;
  let arcSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    if (typeof globalThis.PointerEvent === 'undefined') {
      globalThis.PointerEvent = MouseEvent as unknown as typeof PointerEvent;
    }
    fillTextSpy = vi.fn();
    arcSpy = vi.fn();

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      const mockCtx = {
        save: vi.fn(),
        restore: vi.fn(),
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        translate: vi.fn(),
        scale: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        arc: arcSpy,
        fill: vi.fn(),
        fillText: fillTextSpy,
        lineWidth: 1,
        globalAlpha: 1,
        strokeStyle: '',
        fillStyle: '',
        font: '',
        textAlign: 'center',
        textBaseline: 'top',
      };
      return mockCtx as unknown as CanvasRenderingContext2D;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('converges 5,000 nodes cleanly and enters 0-CPU auto-sleep state', () => {
    const nodes: GlobalGraphNodeInput[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `n-${i}`,
      title: `节点 ${i}`,
      courseId: `course-${i % 6}`,
      masteryScore: (i % 10) / 10,
    }));
    const edges: GlobalGraphEdgeInput[] = Array.from({ length: 4500 }, (_, i) => ({
      source: `n-${i}`,
      target: `n-${(i * 7 + 3) % 5000}`,
    }));

    const sim = createForceGraphSimulation(nodes, edges);
    expect(sim.nodeCount).toBe(5000);
    expect(sim.isSleeping()).toBe(false);

    sim.runTicks(120);
    expect(sim.isSleeping()).toBe(true);
    expect(sim.getAlpha()).toBe(0);
    expect(sim.step()).toBe(false);

    for (let i = 0; i < 50; i += 1) {
      expect(Number.isFinite(sim.x[i])).toBe(true);
      expect(Number.isFinite(sim.y[i])).toBe(true);
    }
  });

  it('enforces < 0.55 zoom LOD label suppression for secondary nodes while keeping hubs/matches visible', () => {
    expect(
      shouldRenderNodeLabel({
        zoom: GLOBAL_GRAPH_LABEL_LOD_ZOOM - 0.15,
        isHovered: false,
        isNeighborOfHovered: false,
        isActive: false,
        isSearchMatch: false,
        degree: 2,
      }),
    ).toBe(false);

    expect(
      shouldRenderNodeLabel({
        zoom: GLOBAL_GRAPH_LABEL_LOD_ZOOM - 0.15,
        isHovered: false,
        isNeighborOfHovered: false,
        isActive: false,
        isSearchMatch: true,
        degree: 1,
      }),
    ).toBe(true);

    expect(
      shouldRenderNodeLabel({
        zoom: 0.75,
        isHovered: false,
        isNeighborOfHovered: false,
        isActive: false,
        isSearchMatch: false,
        degree: 1,
      }),
    ).toBe(true);
  });

  it('supports mastery/course color switching, orphans filter, keyword search, hover neighborhood, and click-to-open', () => {
    const onOpenNode = vi.fn();
    const nodes: GlobalGraphNodeInput[] = [
      {
        id: 'n-linear',
        title: '矩阵特征值',
        courseId: 'math',
        courseName: '线性代数',
        masteryBand: 'mastered',
      },
      {
        id: 'n-svd',
        title: '奇异值分解',
        courseId: 'math',
        courseName: '线性代数',
        masteryBand: 'learning',
      },
      {
        id: 'n-orphan',
        title: '未整理随手记',
        courseId: 'misc',
        courseName: '通识选修',
        masteryBand: 'unlearned',
      },
    ];
    const edges: GlobalGraphEdgeInput[] = [
      { id: 'e1', source: 'n-linear', target: 'n-svd', kind: 'wikilink' },
    ];

    render(
      <NotesGlobalGraphCanvas
        nodes={nodes}
        edges={edges}
        activeNoteId="n-linear"
        onOpenNode={onOpenNode}
      />,
    );

    const canvas = screen.getByTestId('notes-global-graph-canvas');
    expect(canvas.getAttribute('data-color-mode')).toBe('mastery');
    expect(arcSpy).toHaveBeenCalled();
    expect(screen.getByTestId('notes-global-graph-summary').textContent).toContain('共 3 篇笔记');

    // Switch color mode to course grouping
    fireEvent.click(screen.getByRole('button', { name: '按课程分组着色' }));
    expect(canvas.getAttribute('data-color-mode')).toBe('course');

    // Filter keyword
    const searchInput = screen.getByRole('searchbox');
    fireEvent.change(searchInput, { target: { value: '奇异值' } });
    expect(screen.getByTestId('notes-global-graph-summary').textContent).toBe('命中 1 / 3 篇笔记');
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(screen.getByTestId('notes-global-graph-summary').textContent).toContain('共 3 篇笔记');

    // Toggle Orphans-only mode -> isolates single unlinked note `n-orphan`
    fireEvent.click(screen.getByRole('button', { name: '仅看孤立笔记 (1)' }));
    expect(canvas.getAttribute('data-orphans-only')).toBe('true');
    expect(screen.getByTestId('notes-global-graph-summary').textContent).toContain('共 1 篇笔记 · 0 条关联');

    // Fit view centers the single orphan node at (width/2, height/2) = (320, 210) in default viewport
    fireEvent.click(screen.getByRole('button', { name: '适配全部节点' }));
    fireEvent.pointerMove(canvas, { clientX: 320, clientY: 210 });
    expect(screen.getByTestId('notes-global-graph-hover-title').textContent).toBe('未整理随手记');

    // Click opens `n-orphan`
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 320, clientY: 210 });
    fireEvent.pointerUp(canvas, { button: 0, pointerId: 1, clientX: 320, clientY: 210 });
    expect(onOpenNode).toHaveBeenCalledWith(expect.objectContaining({ id: 'n-orphan' }));
  });

  it('restarts rAF loop on Reheat after sleep, cancels rAF when filtered to 0 visible nodes, and handles non-passive wheel zoom + pinned preservation', () => {
    let pendingRafCallback: FrameRequestCallback | null = null;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      pendingRafCallback = cb;
      return 42;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      pendingRafCallback = null;
    });
    const drainRafUntilSleep = () => {
      let guard = 0;
      while (pendingRafCallback && guard < 400) {
        const cb = pendingRafCallback;
        pendingRafCallback = null;
        cb(guard * 16);
        guard += 1;
      }
    };

    const initialNodes: GlobalGraphNodeInput[] = [
      { id: 'n-a', title: '微积分基础', courseId: 'focus', courseName: '高等数学', masteryBand: 'learning' },
      { id: 'n-b', title: '泰勒展开', courseId: 'other', courseName: '数学分析', masteryBand: 'reviewing' },
      { id: 'n-c', title: '拉格朗日余项', courseId: 'other', courseName: '数学分析', masteryBand: 'unlearned' },
    ];
    const edges: GlobalGraphEdgeInput[] = [
      { source: 'n-a', target: 'n-b' },
      { source: 'n-b', target: 'n-c' },
    ];

    const { rerender } = render(
      <NotesGlobalGraphCanvas
        nodes={initialNodes}
        edges={edges}
        warmupTicks={200}
        onOpenNode={vi.fn()}
      />,
    );
    drainRafUntilSleep();

    // Isolate single node n-a via course filter -> auto-fits n-a deterministically at viewport center (320, 210)
    selectCourseFilter('高等数学');

    const canvas = screen.getByTestId('notes-global-graph-canvas');
    rafSpy.mockClear();

    // Drag n-a from (320, 210) to (560, 360) -> pins n-a under spring tension and wakes rAF loop from sleep
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 320, clientY: 210 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 560, clientY: 360 });
    fireEvent.pointerUp(canvas, { button: 0, pointerId: 1, clientX: 560, clientY: 360 });
    expect(rafSpy).toHaveBeenCalled();

    // Let simulation settle back to true 0-CPU sleep, then verify Reheat button wakes rAF loop
    selectCourseFilter('全部课程');
    drainRafUntilSleep();
    expect(pendingRafCallback).toBeNull();

    rafSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '重新排布节点' }));
    expect(rafSpy).toHaveBeenCalledTimes(1);

    // Filtering to Orphans-only when all nodes have degree >= 1 -> 0 visible nodes -> cancels active rAF
    cancelRafSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '仅看孤立笔记 (0)' }));
    expect(cancelRafSpy).toHaveBeenCalledWith(42);
    fireEvent.click(screen.getByRole('button', { name: '仅看孤立笔记 (0)' }));

    // Native non-passive wheel event calls preventDefault cleanly
    const remountedCanvas = screen.getByTestId('notes-global-graph-canvas');
    const wheelEv = new WheelEvent('wheel', { deltaY: -100, clientX: 320, clientY: 210, cancelable: true });
    remountedCanvas.dispatchEvent(wheelEv);
    expect(wheelEv.defaultPrevented).toBe(true);

    // Metadata rerender preserves node count & layout smoothly
    const updatedNodes: GlobalGraphNodeInput[] = [
      { id: 'n-a', title: '微积分基础', masteryBand: 'mastered' },
      { id: 'n-b', title: '泰勒展开', masteryBand: 'reviewing' },
      { id: 'n-c', title: '拉格朗日余项', masteryBand: 'learning' },
    ];
    rerender(
      <NotesGlobalGraphCanvas
        nodes={updatedNodes}
        edges={edges}
        warmupTicks={200}
        onOpenNode={vi.fn()}
      />,
    );
    expect(screen.getByTestId('notes-global-graph-summary').textContent).toContain('共 3 篇笔记');
  });

  it('resolves Canvas theme palette dynamically from CSS custom properties and guards 80ms post-IME Escape', () => {
    const hostEl = document.createElement('div');
    hostEl.style.setProperty('--primary', '210 90% 50%');
    hostEl.style.setProperty('--foreground', '220 40% 12%');
    document.body.appendChild(hostEl);
    try {
      const palette = resolveCanvasThemePalette(hostEl);
      expect(palette.primary).toBe('hsl(210 90% 50%)');
      expect(palette.foreground).toBe('hsl(220 40% 12%)');
      // Unset variables fall back to CSS system color keywords, never hardcoded hsl literals
      expect(palette.border).toBe('GrayText');
    } finally {
      hostEl.remove();
    }

    let now = 2_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    render(
      <NotesGlobalGraphCanvas
        nodes={[{ id: 'n-1', title: '图论导论', courseId: 'cs', courseName: '离散数学' }]}
        edges={[]}
        onOpenNode={vi.fn()}
      />,
    );
    const searchInput = screen.getByRole('searchbox');
    fireEvent.compositionStart(searchInput);
    fireEvent.change(searchInput, { target: { value: '图论' } });
    fireEvent.compositionEnd(searchInput);

    now = 2_035; // < 80ms post-compositionend window -> Escape does NOT clear query
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput).toHaveValue('图论');

    now = 2_120; // >= 80ms -> Escape clears query
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput).toHaveValue('');
  });
});
