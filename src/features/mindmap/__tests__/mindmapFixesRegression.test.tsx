import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMindMapStore, MindMapStoreContext } from '../store';
import { MindMapActiveContext } from '../MindMapActiveContext';
import { SummaryBraceOverlay } from '../components/mindmap/SummaryBraceOverlay';
import {
  computeSummaryBraceGeometry,
  sanitizeDocumentSummaries,
} from '../utils/summaryBraces';
import { BlankedText } from '../components/shared/BlankedText';
import { NodeContent } from '../components/mindmap/nodes/NodeContent';
import { SortableOutlineNode } from '../views/outline/SortableOutlineNode';
import type { MindMapDocument, MindMapNode, MindMapSummaryBrace } from '../types';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) => {
      if (typeof fallback === 'string') return fallback;
      if (fallback && typeof fallback === 'object' && typeof fallback.defaultValue === 'string') {
        return fallback.defaultValue;
      }
      return key;
    },
  }),
}));

vi.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: undefined,
    isDragging: false,
  }),
}));

vi.mock('@xyflow/react', () => ({
  ViewportPortal: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mock-viewport-portal">{children}</div>
  ),
  useViewportStore: () => ({ transform: [0, 0, 1], width: 1280, height: 800 }),
}));

vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  BACK_PRIORITY: { overlay: 10 },
  registerBackHandler: () => () => {},
}));

function makeTestDoc(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: '高等数学复习',
      children: [
        {
          id: 'b1',
          text: '积分恒等式',
          children: [
            { id: 'c1', text: '牛顿-莱布尼茨公式', children: [] },
            { id: 'c2', text: '分部积分法', children: [] },
          ],
        },
        {
          id: 'b2',
          text: '单节点待办',
          style: { showCheckbox: true },
          children: [
            { id: 'c3', text: '高斯公式', children: [] },
          ],
        },
      ],
    },
    summaries: [
      {
        id: 'sum_multi',
        parentId: 'b1',
        startChildId: 'c1',
        endChildId: 'c2',
        label: '计算高频恒等式',
      },
      {
        id: 'sum_single',
        parentId: 'b2',
        startChildId: 'c3',
        endChildId: 'c3',
        label: '核心向量恒等式',
      },
    ],
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
  };
}

describe('MindMap regression fixes', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('SummaryBrace geometry & SVG overlay', () => {
    it('retains both multi-child and single-child valid summaries and computes measured bounds', () => {
      const doc = makeTestDoc();
      const sanitized = sanitizeDocumentSummaries(doc.summaries, doc.root);
      expect(sanitized.map((s) => s.id)).toEqual(['sum_multi', 'sum_single']);

      const boxById = new Map([
        ['c1', { x: 240, y: 80, width: 160, height: 42 }],
        ['c2', { x: 240, y: 150, width: 140, height: 42 }],
        ['c3', { x: 240, y: 260, width: 120, height: 42 }],
      ]);

      const multiGeom = computeSummaryBraceGeometry(sanitized[0], doc.root, boxById, 'right');
      expect(multiGeom).not.toBeNull();
      expect(multiGeom!.bounds.maxX).toBeGreaterThan(multiGeom!.bounds.minX);
      expect(multiGeom!.bounds.maxY).toBeGreaterThan(multiGeom!.bounds.minY);

      const singleGeom = computeSummaryBraceGeometry(sanitized[1], doc.root, boxById, 'right');
      expect(singleGeom).not.toBeNull();
      expect(singleGeom!.label).toBe('核心向量恒等式');
      expect(singleGeom!.bounds.maxY).toBeGreaterThan(singleGeom!.bounds.minY);
    });

    it('renders SummaryBraceOverlay with non-degenerate SVG viewBox using measured dimensions', () => {
      const doc = makeTestDoc();
      const layoutNodeById = new Map([
        ['c1', { position: { x: 240, y: 80 }, measured: { width: 170, height: 44 } }],
        ['c2', { position: { x: 240, y: 150 }, measured: { width: 150, height: 44 } }],
        ['c3', { position: { x: 240, y: 260 }, measured: { width: 130, height: 44 } }],
      ]);

      const { container } = render(
        <SummaryBraceOverlay
          summaries={doc.summaries as MindMapSummaryBrace[]}
          root={doc.root}
          layoutNodeById={layoutNodeById}
          direction="right"
        />,
      );

      expect(screen.getByText('计算高频恒等式')).toBeTruthy();
      expect(screen.getByText('核心向量恒等式')).toBeTruthy();

      const svg = container.querySelector('[data-testid="mm-summary-brace-overlay"] svg');
      expect(svg).toBeTruthy();
      const width = Number(svg?.getAttribute('width'));
      const height = Number(svg?.getAttribute('height'));
      expect(width).toBeGreaterThan(20);
      expect(height).toBeGreaterThan(20);
      expect(svg?.getAttribute('viewBox')).toBeTruthy();
      expect(container.querySelectorAll('path.mm-mn5-summary-brace-path')).toHaveLength(2);
    });
  });

  describe('Outline view showCheckbox support', () => {
    it('renders and toggles checkbox in SortableOutlineNode when node.style.showCheckbox is true', () => {
      const store = createMindMapStore();
      const doc = makeTestDoc();
      store.setState({
        document: doc,
        focusedNodeId: 'b2',
        selection: ['b2'],
      });
      const taskNode = doc.root.children[1] as MindMapNode;
      expect(taskNode.completed).toBeUndefined();
      expect(taskNode.style?.showCheckbox).toBe(true);

      const { container } = render(
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <SortableOutlineNode
              flatNode={{
                node: taskNode,
                level: 1,
                parentId: 'root',
                indexInParent: 1,
                hasChildren: true,
                isCollapsed: false,
                ancestors: ['root'],
              }}
              isRoot={false}
              isDropTarget={false}
              dropPosition={null}
              isBeingDragged={false}
              projectedLevel={null}
              isEntering={false}
              isSelected={false}
              isMultiSelectActive={false}
              isSearchMatch={false}
              isCurrentSearchMatch={false}
              searchQuery=""
              nextVisibleNodeId="c3"
              prevVisibleNodeId="b1"
              focusGuideIndex={null}
              keymap="deep-student"
              descriptionPreview="always"
              onRowSelect={vi.fn()}
              onNavigate={vi.fn()}
              onZoomIn={vi.fn()}
              onZoomOut={vi.fn()}
              onOpenResourcePicker={vi.fn()}
              onBatchIndent={vi.fn()}
              onBatchOutdent={vi.fn()}
              onBatchDelete={vi.fn()}
            />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>,
      );

      const checkbox = container.querySelector<HTMLInputElement>('input.outline-task-checkbox');
      expect(checkbox).toBeTruthy();
      expect(checkbox?.checked).toBe(false);

      fireEvent.click(checkbox!);
      expect(store.getState().document.root.children[1].completed).toBe(true);
    });
  });

  describe('BlankedText double-click & NodeContent commit', () => {
    it('does not swallow double-click on a blanked node in non-recite mode and commits edited text', () => {
      const store = createMindMapStore();
      const doc: MindMapDocument = {
        version: '1.0',
        root: {
          id: 'root',
          text: 'Root',
          children: [
            {
              id: 'b_blank',
              text: '柯西中值定理',
              blankedRanges: [{ start: 0, end: 2 }],
              children: [],
            },
          ],
        },
        meta: { createdAt: '2026-01-01T00:00:00.000Z' },
      };
      store.setState({
        document: doc,
        focusedNodeId: 'b_blank',
        editingNodeId: null,
        selection: ['b_blank'],
        reciteMode: false,
      });

      const Wrapper: React.FC = () => {
        const [editing, setEditing] = React.useState(false);
        const [text, setText] = React.useState(doc.root.children[0].text);
        return (
          <NodeContent
            nodeId="b_blank"
            text={text}
            blankedRanges={doc.root.children[0].blankedRanges}
            isEditing={editing}
            isEditingNote={false}
            onStartEdit={() => setEditing(true)}
            onAddBlank={vi.fn()}
            onRemoveBlank={vi.fn()}
            onTextChange={(nextText) => {
              setText(nextText);
              store.getState().updateNode('b_blank', { text: nextText });
            }}
            onEndEdit={() => setEditing(false)}
            onEndEditNote={vi.fn()}
          />
        );
      };

      const { container } = render(
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <Wrapper />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>,
      );

      const blankSpan = screen.getByTitle('柯西');
      expect(blankSpan).toBeTruthy();

      // 双击挖空高亮区应冒泡触发节点进入编辑态
      fireEvent.doubleClick(blankSpan);

      const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
      expect(textarea).toBeTruthy();
      expect(textarea.value).toBe('柯西中值定理');

      fireEvent.change(textarea, { target: { value: '柯西与拉格朗日中值定理' } });
      fireEvent.keyDown(textarea, { key: 'Enter' });

      expect(store.getState().document.root.children[0].text).toBe('柯西与拉格朗日中值定理');
    });

    it('lets BlankedText double-click bubble to parent when reciteMode is false', () => {
      const onParentDoubleClick = vi.fn();
      render(
        <div onDoubleClick={onParentDoubleClick}>
          <BlankedText
            text="拉格朗日乘数法"
            blankedRanges={[{ start: 0, end: 4 }]}
            reciteMode={false}
            revealedIndices={{}}
            onRemoveBlank={vi.fn()}
          />
        </div>,
      );

      const blankSpan = screen.getByTitle('拉格朗日');
      expect(blankSpan).toBeTruthy();
      fireEvent.doubleClick(blankSpan);
      expect(onParentDoubleClick).toHaveBeenCalledTimes(1);
    });
  });
});
