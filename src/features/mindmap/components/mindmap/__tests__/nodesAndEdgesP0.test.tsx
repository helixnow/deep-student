import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@xyflow/react', () => ({
  Position: {
    Left: 'left',
    Right: 'right',
    Top: 'top',
    Bottom: 'bottom',
  },
  Handle: ({
    type,
    position,
    style,
    className,
  }: {
    type: string;
    position: string;
    style?: React.CSSProperties;
    className?: string;
  }) => (
    <div
      data-testid={`rf-handle-${type}`}
      data-position={position}
      className={className}
      style={style}
    />
  ),
  BaseEdge: ({
    id,
    path,
    style,
    className,
    interactionWidth,
  }: Record<string, unknown>) => (
    <path
      data-testid="rf-base-edge"
      id={id as string}
      d={path as string}
      data-interaction-width={
        interactionWidth !== undefined ? String(interactionWidth) : 'default-20'
      }
      className={className as string}
      style={style as React.CSSProperties}
    />
  ),
  EdgeLabelRenderer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  getBezierPath: () => ['M0,0 C10,0 20,10 30,10', 15, 5],
  getStraightPath: () => ['M0,0 L30,10', 15, 5],
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const t = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
  return {
    ...actual,
    useTranslation: () => ({ t }),
  };
});

import { createMindMapStore, MindMapStoreContext } from '../../../store';
import { StyleRegistry } from '../../../registry/StyleRegistry';
import { builtinThemes } from '../../../styles/themes';
import { getBranchColor } from '../../../constants/colors';
import { BranchNode, type BranchNodeData } from '../nodes/BranchNode';
import { RootNode, type RootNodeData } from '../nodes/RootNode';
import { ConnectorNode } from '../nodes/ConnectorNode';
import { NodeContent } from '../nodes/NodeContent';
import { CurvedEdge } from '../edges/CurvedEdge';
import { OrthogonalEdge } from '../edges/OrthogonalEdge';
import { StepEdge } from '../edges/StepEdge';
import { StraightEdge } from '../edges/StraightEdge';
import { OrgChartEdge, OrgChartHorizontalEdge } from '../edges/OrgChartEdge';
import { AssociationEdge } from '../edges/AssociationEdge';
import { emphasizedEdgeStyle } from '../edges/edgeEmphasis';
import { SummaryBraceOverlay } from '../SummaryBraceOverlay';
import { BlankedText } from '../../shared/BlankedText';
import {
  CompletedCheckbox,
  NodeLinkButton,
  PriorityBadge,
  ProgressRing,
} from '../../shared/NodeDecorationBadges';
import { NodeRefCard, NodeRefList } from '../../shared/NodeRefCard';
import { NodeSourcePills } from '../../shared/NodeSourcePills';
import { MindMapThemeContext } from '../../../hooks/useMindMapTheme';
import { defaultTheme } from '../../../styles/themes/default';

function makeBranchProps(overrides: Partial<BranchNodeData> = {}) {
  const data: BranchNodeData = {
    label: 'Branch A',
    nodeId: 'node-a',
    level: 1,
    collapsed: false,
    completed: false,
    hasChildren: false,
    childCount: 0,
    sourcePosition: 'right',
    targetPosition: 'left',
    ...overrides,
  };
  return {
    id: data.nodeId,
    type: 'branchNode',
    data,
    selected: false,
    dragging: false,
    zIndex: 0,
    isConnectable: false,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
  } as React.ComponentProps<typeof BranchNode>;
}

function makeRootProps(overrides: Partial<RootNodeData> = {}) {
  const data: RootNodeData = {
    label: 'Root Topic',
    nodeId: 'root',
    completed: false,
    hasChildren: true,
    childCount: 2,
    sourcePosition: 'right',
    ...overrides,
  };
  return {
    id: data.nodeId,
    type: 'rootNode',
    data,
    selected: false,
    dragging: false,
    zIndex: 0,
    isConnectable: false,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
  } as React.ComponentProps<typeof RootNode>;
}

describe('Nodes & Edges P0 fixes', () => {
  beforeEach(() => {
    StyleRegistry.clear();
    builtinThemes.forEach((theme) => StyleRegistry.register(theme));
    document.documentElement.classList.remove('dark');
  });

  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
    vi.restoreAllMocks();
  });

  it('wraps all custom nodes, custom edges, and rich sub-components in React.memo and reuses frozen edge emphasis styles', () => {
    const memoSymbol = Symbol.for('react.memo');
    for (const comp of [
      BranchNode,
      RootNode,
      ConnectorNode,
      NodeContent,
      CurvedEdge,
      OrthogonalEdge,
      StepEdge,
      StraightEdge,
      OrgChartEdge,
      OrgChartHorizontalEdge,
      AssociationEdge,
      BlankedText,
      PriorityBadge,
      ProgressRing,
      NodeLinkButton,
      CompletedCheckbox,
      NodeRefCard,
      NodeRefList,
      NodeSourcePills,
    ]) {
      expect((comp as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    }
    expect(emphasizedEdgeStyle(false)).toBe(emphasizedEdgeStyle(false));
    expect(emphasizedEdgeStyle(true)).toBe(emphasizedEdgeStyle(true));
  });

  it('sets interactionWidth={0} on all 5 tree edge types while keeping AssociationEdge interactive', () => {
    const baseEdgeProps = {
      id: 'e1',
      source: 'a',
      target: 'b',
      sourceX: 0,
      sourceY: 0,
      targetX: 100,
      targetY: 40,
      sourcePosition: 'right' as never,
      targetPosition: 'left' as never,
    };

    for (const TreeEdgeComp of [
      CurvedEdge,
      OrthogonalEdge,
      StepEdge,
      StraightEdge,
      OrgChartEdge,
      OrgChartHorizontalEdge,
    ]) {
      const { unmount } = render(<TreeEdgeComp {...baseEdgeProps} />);
      expect(screen.getByTestId('rf-base-edge')).toHaveAttribute('data-interaction-width', '0');
      unmount();
    }

    const { unmount: unmountAssoc } = render(
      <AssociationEdge
        {...baseEdgeProps}
        data={{ kind: 'association', associationId: 'assoc-w' }}
      />,
    );
    expect(screen.getByTestId('rf-base-edge')).toHaveAttribute('data-interaction-width', '20');
    unmountAssoc();
  });

  it('converges BranchNode store subscriptions to a single listener and applies zoom < 0.45 semantic LOD', () => {
    const store = createMindMapStore();
    const rootId = store.getState().document.root.id;
    const nodeId = store.getState().addNode(rootId)!;
    store.getState().updateNode(nodeId, {
      text: 'Rich Node',
      excerptQuote: 'Quoted content',
    });

    const subscribeSpy = vi.spyOn(store, 'subscribe');
    const onBlanksPresented = vi.fn();
    let ioCreated = 0;
    const OriginalIO = globalThis.IntersectionObserver;
    class CountingIO {
      observe() {
        ioCreated += 1;
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', CountingIO);

    try {
      const props = makeBranchProps({
        nodeId,
        label: 'Rich Node',
        hasChildren: true,
        collapsed: false,
        childCount: 3,
        refs: [{ sourceId: 'pdf_1', name: 'Paper.pdf', type: 'pdf' }],
        blankedRanges: [{ start: 0, end: 4 }],
      });
      store.setState({ reciteMode: false });

      const { container, rerender } = render(
        <MindMapStoreContext.Provider value={store}>
          <MindMapThemeContext.Provider
            value={{
              styleId: 'default',
              theme: defaultTheme,
              isDark: false,
              usesCanvasCssVars: true,
              isLargeGraph: false,
              isFarZoom: true,
            }}
          >
            <BranchNode {...props} />
          </MindMapThemeContext.Provider>
        </MindMapStoreContext.Provider>,
      );

      // Single merged store subscription per mounted BranchNode (down from 12)
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      // Far LOD (< 0.45) suppresses hover + actions, uncollapsed dot, source pills, and ref cards
      expect(container.querySelector('.mm-node-actions')).toBeNull();
      expect(container.querySelector('.mm-collapse-wrap')).toBeNull();
      expect(container.querySelector('[data-testid="mm-node-source-pills"]')).toBeNull();
      expect(screen.queryByText('Paper.pdf')).toBeNull();

      // Far LOD in reciteMode skips IntersectionObserver registration on BlankedText
      act(() => {
        store.setState({ reciteMode: true });
      });
      expect(ioCreated).toBe(0);
      expect(onBlanksPresented).not.toHaveBeenCalled();

      // Zooming back in (isFarZoom: false) restores rich elements and recite observer
      act(() => {
        store.setState({ reciteMode: false });
      });
      rerender(
        <MindMapStoreContext.Provider value={store}>
          <MindMapThemeContext.Provider
            value={{
              styleId: 'default',
              theme: defaultTheme,
              isDark: false,
              usesCanvasCssVars: true,
              isLargeGraph: false,
              isFarZoom: false,
            }}
          >
            <BranchNode {...props} />
          </MindMapThemeContext.Provider>
        </MindMapStoreContext.Provider>,
      );
      expect(container.querySelector('.mm-node-actions')).not.toBeNull();
      expect(container.querySelector('.mm-collapse-wrap')).not.toBeNull();
      expect(container.querySelector('[data-testid="mm-node-source-pills"]')).not.toBeNull();
      expect(screen.getByText('Paper.pdf')).toBeInTheDocument();
    } finally {
      vi.stubGlobal('IntersectionObserver', OriginalIO);
    }
  });

  it('isolates BranchNode re-renders via atomic per-nodeId selectors', () => {
    const store = createMindMapStore();
    const rootId = store.getState().document.root.id;
    const nodeA = store.getState().addNode(rootId)!;
    const nodeB = store.getState().addNode(rootId)!;
    store.getState().updateNode(nodeA, { text: 'Node A' });
    store.getState().updateNode(nodeB, { text: 'Node B' });

    const onRenderA = vi.fn();
    const propsA = makeBranchProps({ nodeId: nodeA, label: 'Node A' });

    render(
      <MindMapStoreContext.Provider value={store}>
        <React.Profiler id="node-a" onRender={onRenderA}>
          <BranchNode {...propsA} />
        </React.Profiler>
      </MindMapStoreContext.Provider>,
    );

    const initialRenders = onRenderA.mock.calls.length;
    expect(initialRenders).toBe(1);

    // Mutating volatile global store fields for nodeB must NOT re-render nodeA
    act(() => {
      store.getState().setEditingNodeId(nodeB);
      store.getState().setEditingNoteNodeId(nodeB);
      store.setState({ searchResults: [nodeB], currentSearchIndex: 0 });
      store.getState().revealBlank(nodeB, 0);
    });
    expect(onRenderA.mock.calls.length).toBe(initialRenders);

    // Mutating editingNodeId for nodeA DOES re-render nodeA and sets data-node-editing="true"
    act(() => {
      store.getState().setEditingNodeId(nodeA);
    });
    expect(onRenderA.mock.calls.length).toBeGreaterThan(initialRenders);
    expect(document.querySelector('[data-node-editing="true"]')).toBeTruthy();
  });

  it('aligns vertical orgchart L2+ handles to true top/bottom center without piercing text', () => {
    const store = createMindMapStore();
    const props = makeBranchProps({
      nodeId: 'org-leaf',
      level: 2,
      targetPosition: 'top',
      sourcePosition: 'bottom',
    });

    render(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode {...props} />
      </MindMapStoreContext.Provider>,
    );

    const targetHandle = screen.getByTestId('rf-handle-target');
    const sourceHandle = screen.getByTestId('rf-handle-source');

    expect(targetHandle.getAttribute('data-position')).toBe('top');
    expect(targetHandle.style.top).toBe('-3px');
    expect(targetHandle.style.left).toBe('50%');
    expect(targetHandle.style.bottom).toBe('auto');
    expect(targetHandle.style.transform).toBe('translateX(-50%)');

    expect(sourceHandle.getAttribute('data-position')).toBe('bottom');
    expect(sourceHandle.style.bottom).toBe('-4px');
    expect(sourceHandle.style.left).toBe('50%');
    expect(sourceHandle.style.transform).toBe('translateX(-50%)');
  });

  it('inserts the next sibling after a single selected branch and opens the new title editor', () => {
    const store = createMindMapStore();
    const rootId = store.getState().document.root.id;
    const first = store.getState().addNode(rootId);
    const last = store.getState().addNode(rootId);
    store.setState({ focusedNodeId: first, selection: [first] });
    const branch = (selected: boolean, embed = false) => (
      <MindMapStoreContext.Provider value={store}>
        <BranchNode {...makeBranchProps({ nodeId: first, isEmbed: embed })} selected={selected} />
      </MindMapStoreContext.Provider>
    );
    const { container, rerender } = render(branch(false));
    const siblingButton = () => container.querySelector<HTMLButtonElement>('.mm-action-btn--sibling');
    expect(siblingButton()).toBeNull();
    rerender(branch(true, true));
    expect(siblingButton()).toBeNull();
    rerender(branch(true));
    act(() => store.setState({ selection: [first, last] }));
    expect(siblingButton()).toBeNull();
    act(() => store.setState({ selection: [first], viewRootId: first }));
    expect(siblingButton()).toBeNull();
    act(() => store.setState({ viewRootId: null, reciteMode: true }));
    expect(siblingButton()).toBeNull();
    act(() => store.setState({ reciteMode: false, editingNoteNodeId: first }));
    expect(siblingButton()).toBeNull();
    act(() => store.setState({ editingNoteNodeId: null }));
    expect(container.querySelector('.mm-action-btn--add')).not.toBeNull();
    expect(siblingButton()).toHaveAccessibleName('contextMenu.addSibling');
    fireEvent.click(siblingButton()!);
    const next = store.getState();
    expect(next.document.root.children.map((node) => node.id)).toEqual([first, next.editingNodeId, last]);
    expect(next.selection).toEqual([next.editingNodeId]);
    expect(next.focusedNodeId).toBe(next.editingNodeId);
  });

  it('distinguishes a touch adjusted onto the collapse button from a direct button tap', () => {
    const store = createMindMapStore();
    const nodeId = store.getState().addNode(store.getState().document.root.id)!;
    const toggleCollapse = vi.fn();
    store.setState({ toggleCollapse });
    const onNodeClick = vi.fn();
    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <div onClick={onNodeClick}>
          <BranchNode {...makeBranchProps({ nodeId, hasChildren: true, childCount: 1 })} />
        </div>
      </MindMapStoreContext.Provider>,
    );
    const button = container.querySelector('.mm-collapse-btn')!;
    const body = container.querySelector('.mm-branch-node')!;
    const original = document.elementFromPoint;
    const tap = (actualHit: Element) => {
      document.elementFromPoint = () => actualHit;
      fireEvent(button, Object.assign(new Event('pointerdown', { bubbles: true }), { pointerType: 'touch' }));
      fireEvent.click(button, { detail: 1 });
    };
    try {
      tap(body);
      expect(toggleCollapse).not.toHaveBeenCalled();
      expect(onNodeClick).toHaveBeenCalledOnce();
      tap(button);
      expect(toggleCollapse).toHaveBeenCalledWith(nodeId);
      expect(onNodeClick).toHaveBeenCalledOnce();
    } finally {
      document.elementFromPoint = original;
    }
  });

  it('anchors BranchNode + button on outer growth offset (never occluding vertical siblings), keeps RootNode both-mode add button clear of children, and renders >=100 capsule pill', () => {
    const store = createMindMapStore();

    // Case 1: right-side node with >=100 collapsed children -> + anchored on outer right past 3-digit pill
    const { container, rerender } = render(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode
          {...makeBranchProps({
            nodeId: 'right-heavy',
            hasChildren: true,
            collapsed: true,
            childCount: 128,
            sourcePosition: 'right',
            targetPosition: 'left',
          })}
        />
      </MindMapStoreContext.Provider>,
    );

    const collapseBtn = container.querySelector('.mm-collapse-btn') as HTMLElement;
    expect(collapseBtn.className).toContain('min-w-5');
    expect(collapseBtn.className).toContain('px-1');
    expect(collapseBtn.className).toContain('rounded-full');
    expect(collapseBtn.textContent).toBe('128');

    const actionsRight = container.querySelector('.mm-node-actions') as HTMLElement;
    expect(actionsRight.style.left).toBe('100%');
    expect(actionsRight.style.marginLeft).toBe('36px');
    expect(actionsRight.style.top).toBe('50%');
    expect(actionsRight.style.transform).toBe('translateY(-50%)');
    expect(actionsRight.style.zIndex).toBe('20');

    // Case 2: left-growing node -> anchored on outer left past collapse dot, zero vertical sibling overlap
    rerender(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode
          {...makeBranchProps({
            nodeId: 'left-branch',
            hasChildren: true,
            collapsed: false,
            childCount: 5,
            sourcePosition: 'left',
            targetPosition: 'right',
          })}
        />
      </MindMapStoreContext.Provider>,
    );
    const actionsLeft = container.querySelector('.mm-node-actions') as HTMLElement;
    expect(actionsLeft.style.right).toBe('100%');
    expect(actionsLeft.style.marginRight).toBe('26px');
    expect(actionsLeft.style.top).toBe('50%');
    expect(actionsLeft.style.transform).toBe('translateY(-50%)');

    // Case 3: upward-growing node (sourcePosition === 'top') -> anchored on outer top past collapse dot
    rerender(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode
          {...makeBranchProps({
            nodeId: 'top-branch',
            hasChildren: true,
            collapsed: false,
            childCount: 3,
            sourcePosition: 'top',
            targetPosition: 'bottom',
          })}
        />
      </MindMapStoreContext.Provider>,
    );
    const actionsTop = container.querySelector('.mm-node-actions') as HTMLElement;
    expect(actionsTop.style.bottom).toBe('100%');
    expect(actionsTop.style.left).toBe('50%');
    expect(actionsTop.style.marginBottom).toBe('26px');
    expect(actionsTop.style.transform).toBe('translateX(-50%)');

    // Case 4: RootNode '+' button in both-mode stays above-right clear of left & right children
    rerender(
      <MindMapStoreContext.Provider value={store}>
        <RootNode
          {...makeRootProps({
            nodeId: 'root',
            sourcePosition: 'both',
          })}
        />
      </MindMapStoreContext.Provider>,
    );
    const rootAddBtn = screen.getByLabelText('actions.addChild');
    const rootActionsWrap = rootAddBtn.parentElement as HTMLElement;
    expect(rootActionsWrap.style.bottom).toBe('100%');
    expect(rootActionsWrap.style.right).toBe('0px');
    expect(rootActionsWrap.style.marginBottom).toBe('6px');
  });

  it('renders FSRS mastery micro-dot and data-mastery-status on BranchNode and RootNode when overlay is enabled', () => {
    const store = createMindMapStore();

    const { container, rerender } = render(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode
          {...makeBranchProps({
            nodeId: 'fsrs-node',
            masteryStatus: 'struggling',
            showMasteryOverlay: true,
          })}
        />
      </MindMapStoreContext.Provider>,
    );

    expect(container.querySelector('[data-mastery-status="struggling"]')).toBeTruthy();
    expect(screen.getByTestId('mm-mastery-dot')).toHaveAttribute('data-mastery-status', 'struggling');

    // Disabled overlay hides dot and attribute
    rerender(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode
          {...makeBranchProps({
            nodeId: 'fsrs-node',
            masteryStatus: 'struggling',
            showMasteryOverlay: false,
          })}
        />
      </MindMapStoreContext.Provider>,
    );
    expect(container.querySelector('[data-mastery-status]')).toBeNull();

    // RootNode supports data-node-editing and mastery overlay
    act(() => {
      store.getState().setEditingNodeId('root');
    });
    rerender(
      <MindMapStoreContext.Provider value={store}>
        <RootNode
          {...makeRootProps({
            nodeId: 'root',
            masteryStatus: 'mastered',
            showMasteryOverlay: true,
          })}
        />
      </MindMapStoreContext.Provider>,
    );
    expect(container.querySelector('[data-node-editing="true"]')).toBeTruthy();
    expect(screen.getByTestId('mm-mastery-dot')).toHaveAttribute('data-mastery-status', 'mastered');
  });

  it('activates low-saturation mineral rainbow branch colors when colorful theme is selected', () => {
    const store = createMindMapStore();
    store.setState({ styleId: 'colorful' });

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <BranchNode
          {...makeBranchProps({
            nodeId: 'rainbow-branch',
            level: 1,
            branchIndex: 2,
          })}
        />
      </MindMapStoreContext.Provider>,
    );

    const nodeEl = container.querySelector('.mm-branch-node') as HTMLElement;
    const probe = document.createElement('div');
    probe.style.borderColor = getBranchColor(2, 0, false);
    expect(nodeEl.style.borderColor).toBe(probe.style.borderColor);
  });

  it('unblocks normal canvas drag in BlankedText when not reciting and not editing', () => {
    const onParentPointerDown = vi.fn();
    const onParentMouseDown = vi.fn();

    const { container } = render(
      <div onPointerDown={onParentPointerDown} onMouseDown={onParentMouseDown}>
        <NodeContent
          text="Draggable Topic"
          reciteMode={false}
          isEditing={false}
          onAddBlank={vi.fn()}
        />
      </div>,
    );

    const textEl = container.querySelector('.mm-node-text') as HTMLElement;
    expect(textEl).toBeTruthy();
    expect(textEl.className).not.toContain('nodrag');
    expect(textEl.className).not.toContain('nopan');
    expect(textEl.style.cursor).not.toBe('text');
    expect(textEl.style.userSelect).toBe('none');

    fireEvent.pointerDown(textEl);
    fireEvent.mouseDown(textEl);
    expect(onParentPointerDown).toHaveBeenCalledTimes(1);
    expect(onParentMouseDown).toHaveBeenCalledTimes(1);
  });

  it('uses semantic contrast styling and motion-reduce on BlankedText in recite mode', () => {
    const { container } = render(
      <BlankedText
        text="Alpha Beta Gamma"
        blankedRanges={[
          { start: 0, end: 5 },
          { start: 6, end: 10 },
        ]}
        revealedIndices={{ 0: true }}
        reciteMode
        onRevealBlank={vi.fn()}
      />,
    );

    const revealed = container.querySelector('[data-blank-state="revealed"]') as HTMLElement;
    const covered = container.querySelector('[data-blank-state="covered"]') as HTMLElement;

    expect(revealed.className).not.toContain('bg-emerald-100');
    expect(revealed.className).toContain('motion-reduce:transition-none');
    expect(revealed.style.backgroundColor).toContain('var(--success');

    expect(covered.style.color).not.toBe('var(--mm-text)');
    expect(covered.className).toContain('motion-reduce:transition-none');
  });

  it('unifies note textarea shortcuts: Escape cancels/restores, Cmd/Ctrl+Enter saves, plain Enter keeps newline', () => {
    const onNoteChange = vi.fn();
    const onEndEditNote = vi.fn();

    const { rerender } = render(
      <NodeContent
        text="Title"
        note="Original note"
        isEditingNote
        onNoteChange={onNoteChange}
        onEndEditNote={onEndEditNote}
      />,
    );

    const textarea = screen.getByDisplayValue('Original note');
    fireEvent.change(textarea, { target: { value: 'Unsaved edit' } });

    // Plain Enter does NOT save
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onNoteChange).not.toHaveBeenCalled();
    expect(onEndEditNote).not.toHaveBeenCalled();

    // Escape cancels and restores without calling onNoteChange
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onNoteChange).not.toHaveBeenCalled();
    expect(onEndEditNote).toHaveBeenCalledTimes(1);

    // Re-open note editor and commit with Cmd+Enter
    onEndEditNote.mockClear();
    rerender(
      <NodeContent
        text="Title"
        note="Original note"
        isEditingNote
        onNoteChange={onNoteChange}
        onEndEditNote={onEndEditNote}
      />,
    );
    const textarea2 = screen.getByDisplayValue('Original note');
    fireEvent.change(textarea2, { target: { value: 'Saved note' } });
    fireEvent.keyDown(textarea2, { key: 'Enter', metaKey: true });
    expect(onNoteChange).toHaveBeenCalledWith('Saved note');
    expect(onEndEditNote).toHaveBeenCalledTimes(1);
  });

  it('opens and closes full-screen image lightbox on thumbnail click, Escape, and close button', () => {
    render(
      <NodeContent
        text="With Image"
        images={[{ src: 'data:image/png;base64,AAA', name: 'Diagram A' }]}
      />,
    );

    const thumbImg = screen.getByAltText('Diagram A');
    fireEvent.click(thumbImg);

    expect(screen.getByTestId('mm-image-lightbox')).toBeInTheDocument();

    // Close via Escape
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('mm-image-lightbox')).toBeNull();

    // Reopen and close via close button
    fireEvent.click(thumbImg);
    expect(screen.getByTestId('mm-image-lightbox')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mm-image-lightbox-close'));
    expect(screen.queryByTestId('mm-image-lightbox')).toBeNull();
  });

  it('uses hsl(var(--destructive-foreground)) on Priority 1 badge for dark/light contrast', () => {
    const { container } = render(<PriorityBadge priority={1} />);
    const badge = container.querySelector('.mm-deco-priority') as HTMLElement;
    expect(badge.style.backgroundColor).toBe('hsl(var(--destructive))');
    expect(badge.style.color).toBe('hsl(var(--destructive-foreground))');
  });

  it('guards WKWebView IME post-compositionend Enter in NodeContent, AssociationEdge, SummaryBraceOverlay, and NodeSourcePills', () => {
    let now = 2000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(now);
      return 1;
    });

    // 1. NodeContent title
    const onTextChange = vi.fn();
    const onEndEdit = vi.fn();
    render(
      <NodeContent
        text="Old"
        isEditing
        onTextChange={onTextChange}
        onEndEdit={onEndEdit}
      />,
    );
    const titleInput = screen.getByDisplayValue('Old');
    fireEvent.compositionStart(titleInput);
    fireEvent.change(titleInput, { target: { value: '中文' } });
    fireEvent.compositionEnd(titleInput);
    now = 2020; // within 100ms WKWebView window
    fireEvent.keyDown(titleInput, { key: 'Enter' });
    expect(onTextChange).not.toHaveBeenCalled();
    expect(onEndEdit).not.toHaveBeenCalled();
    cleanup();

    // 2. AssociationEdge
    const onAssocChange = vi.fn();
    render(
      <AssociationEdge
        id="assoc-1"
        source="a"
        target="b"
        sourceX={0}
        sourceY={0}
        targetX={100}
        targetY={50}
        sourcePosition={'right' as never}
        targetPosition={'left' as never}
        data={{
          kind: 'association',
          associationId: 'assoc-1',
          label: 'rel',
          editing: true,
          onLabelChange: onAssocChange,
        }}
      />,
    );
    const assocInput = screen.getByDisplayValue('rel');
    fireEvent.compositionStart(assocInput);
    fireEvent.compositionEnd(assocInput);
    now = 2030;
    fireEvent.keyDown(assocInput, { key: 'Enter' });
    expect(onAssocChange).not.toHaveBeenCalled();
    cleanup();

    // 3. SummaryBraceOverlay (IME + coarse touch delete button + motion-reduce)
    const onSummaryUpdate = vi.fn();
    const root = {
      id: 'root',
      text: 'Root',
      children: [
        { id: 'c1', text: 'C1', children: [] },
        { id: 'c2', text: 'C2', children: [] },
      ],
    };
    const layoutMap = new Map([
      ['root', { position: { x: 0, y: 0 }, width: 100, height: 36 }],
      ['c1', { position: { x: 160, y: 0 }, width: 100, height: 36 }],
      ['c2', { position: { x: 160, y: 60 }, width: 100, height: 36 }],
    ]);
    render(
      <SummaryBraceOverlay
        summaries={[{
          id: 'sum-1',
          parentId: 'root',
          startChildId: 'c1',
          endChildId: 'c2',
          label: '归纳',
        }]}
        root={root}
        layoutNodeById={layoutMap}
        direction="right"
        onUpdateLabel={onSummaryUpdate}
        onRemove={vi.fn()}
      />,
    );
    const removeBtn = screen.getByTestId('mm-summary-brace-remove');
    expect(removeBtn.className).toContain('motion-reduce:transition-none');
    expect(removeBtn.className).toContain('[@media(pointer:coarse)]:opacity-80');
    expect(removeBtn.className).toContain('[@media(pointer:coarse)]:after:-inset-[14px]');

    fireEvent.click(screen.getByText('归纳'));
    const summaryInput = screen.getByTestId('mm-summary-brace-input');
    fireEvent.compositionStart(summaryInput);
    fireEvent.compositionEnd(summaryInput);
    now = 2040;
    fireEvent.keyDown(summaryInput, { key: 'Enter' });
    expect(onSummaryUpdate).not.toHaveBeenCalled();
    cleanup();

    // 4. NodeSourcePills cardNote textarea
    const onCardNoteChange = vi.fn();
    render(
      <NodeSourcePills
        anchors={[]}
        cardNote="批注"
        onCardNoteChange={onCardNoteChange}
      />,
    );
    fireEvent.click(screen.getByText('批注'));
    const cardInput = screen.getByTestId('mm-node-card-note-input');
    fireEvent.compositionStart(cardInput);
    fireEvent.compositionEnd(cardInput);
    now = 2050;
    fireEvent.keyDown(cardInput, { key: 'Enter', metaKey: true });
    expect(onCardNoteChange).not.toHaveBeenCalled();
  });
});
