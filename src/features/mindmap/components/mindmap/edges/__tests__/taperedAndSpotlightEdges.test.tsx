import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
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

import type { EdgeProps, Position } from '@xyflow/react';
import { createMindMapStore, MindMapStoreContext } from '../../../../store';
import { StyleRegistry } from '../../../../registry/StyleRegistry';
import { builtinThemes } from '../../../../styles/themes';
import { defaultTheme } from '../../../../styles/themes/default';
import { MindMapThemeContext } from '../../../../hooks/useMindMapTheme';
import type { MindMapNode, SubtreeStructureClass } from '../../../../types';
import { resolveTaperedStrokeWidth } from '../edgeEmphasis';
import { CurvedEdge } from '../CurvedEdge';
import { OrthogonalEdge } from '../OrthogonalEdge';
import { StepEdge } from '../StepEdge';
import { StraightEdge } from '../StraightEdge';
import { OrgChartEdge, OrgChartHorizontalEdge } from '../OrgChartEdge';
import { BranchNode, type BranchNodeData } from '../../nodes/BranchNode';
import { RootNode, type RootNodeData } from '../../nodes/RootNode';

function makeEdgeProps(overrides: Partial<EdgeProps> = {}): EdgeProps {
  return {
    id: 'edge-1',
    source: 'n-parent',
    target: 'n-child',
    sourceX: 0,
    sourceY: 0,
    targetX: 120,
    targetY: 40,
    sourcePosition: 'right' as Position,
    targetPosition: 'left' as Position,
    ...overrides,
  } as EdgeProps;
}

function makeBranchProps(overrides: Partial<BranchNodeData> = {}) {
  const data: BranchNodeData = {
    label: 'Branch Topic',
    nodeId: 'branch-1',
    level: 1,
    collapsed: false,
    completed: false,
    hasChildren: true,
    childCount: 2,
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
    label: 'Central Topic',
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

const TREE_EDGE_COMPONENTS = [
  ['CurvedEdge', CurvedEdge],
  ['OrthogonalEdge', OrthogonalEdge],
  ['StepEdge', StepEdge],
  ['StraightEdge', StraightEdge],
  ['OrgChartEdge', OrgChartEdge],
  ['OrgChartHorizontalEdge', OrgChartHorizontalEdge],
] as const;

describe('Wave 2 Track 3: tapered edges, spotlight dimming & heterogeneous structure micro-badge', () => {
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

  describe('resolveTaperedStrokeWidth pure formula', () => {
    it('computes natural tapered widths across depth tiers and adds +0.6px when emphasized', () => {
      expect(resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 1 })).toBe(3);
      expect(resolveTaperedStrokeWidth({ baseWidth: 3.4, targetDepth: 1 })).toBe(3.4);
      expect(resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 0 })).toBe(3);

      expect(resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 2 })).toBe(2.25);
      expect(resolveTaperedStrokeWidth({ baseWidth: 3.0, targetDepth: 2 })).toBe(2.85);

      expect(resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 3 })).toBe(1.75);
      expect(resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 4 })).toBe(1.35);
      expect(resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 7 })).toBe(1.35);

      expect(
        resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 1, emphasized: true }),
      ).toBe(3.6);
      expect(
        resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 2, emphasized: true }),
      ).toBe(2.85);
      expect(
        resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 3, emphasized: true }),
      ).toBe(2.35);
      expect(
        resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 4, emphasized: true }),
      ).toBe(1.95);
    });

    it('preserves base stroke width when tapered === false or targetDepth is omitted', () => {
      expect(
        resolveTaperedStrokeWidth({ baseWidth: 1.5, targetDepth: 1, tapered: false }),
      ).toBe(1.5);
      expect(
        resolveTaperedStrokeWidth({ baseWidth: 2.0, targetDepth: 3, tapered: false }),
      ).toBe(2);
      expect(
        resolveTaperedStrokeWidth({
          baseWidth: 1.5,
          targetDepth: 1,
          tapered: false,
          emphasized: true,
        }),
      ).toBe(2.25);
      expect(resolveTaperedStrokeWidth({})).toBe(1.5);
      expect(resolveTaperedStrokeWidth({ emphasized: true })).toBe(2.25);
    });
  });

  describe('Five tree edge components integration', () => {
    it.each(TREE_EDGE_COMPONENTS)(
      '%s applies tapered stroke widths by targetDepth, honors tapered=false, and boosts +0.6px on emphasized',
      (_name, EdgeComp) => {
        const { unmount: u1 } = render(
          <svg>
            <EdgeComp {...makeEdgeProps({ data: { targetDepth: 1, tapered: true } })} />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').style.strokeWidth).toBe('3');
        u1();

        const { unmount: u2 } = render(
          <svg>
            <EdgeComp {...makeEdgeProps({ data: { targetDepth: 2, tapered: true } })} />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').style.strokeWidth).toBe('2.25');
        u2();

        const { unmount: u3 } = render(
          <svg>
            <EdgeComp {...makeEdgeProps({ data: { targetDepth: 3, tapered: true } })} />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').style.strokeWidth).toBe('1.75');
        u3();

        const { unmount: u4 } = render(
          <svg>
            <EdgeComp {...makeEdgeProps({ data: { targetDepth: 5, tapered: true } })} />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').style.strokeWidth).toBe('1.35');
        u4();

        const { unmount: u5 } = render(
          <svg>
            <EdgeComp
              {...makeEdgeProps({
                data: { targetDepth: 1, tapered: true, emphasized: true },
              })}
            />
          </svg>,
        );
        const emphasizedEl = screen.getByTestId('rf-base-edge');
        expect(emphasizedEl.style.strokeWidth).toBe('3.6');
        expect(emphasizedEl.getAttribute('class')).toContain('mm-edge-emphasized');
        u5();

        const { unmount: u6 } = render(
          <svg>
            <EdgeComp {...makeEdgeProps({ data: { targetDepth: 1, tapered: false } })} />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').style.strokeWidth).toBe('1.5');
        u6();

        const { unmount: u7 } = render(
          <svg>
            <EdgeComp
              {...makeEdgeProps({
                data: { targetDepth: 1, tapered: true },
                style: { strokeWidth: 'var(--mm-hover-stroke-width, 1.8px)' },
              })}
            />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').style.strokeWidth).toBe(
          'var(--mm-hover-stroke-width, 3px)',
        );
        u7();
      },
    );

    it.each(TREE_EDGE_COMPONENTS)(
      '%s mounts mm-edge-spotlight-dimmed and lowers opacity to 0.16 when dimmedBySpotlight is true',
      (_name, EdgeComp) => {
        const { rerender } = render(
          <svg>
            <EdgeComp
              {...makeEdgeProps({
                data: { targetDepth: 2, dimmedBySpotlight: true },
                style: { opacity: 0.92 },
              })}
            />
          </svg>,
        );
        const dimmedPath = screen.getByTestId('rf-base-edge');
        expect(dimmedPath.getAttribute('class')).toContain('mm-edge-spotlight-dimmed');
        expect(dimmedPath.style.opacity).toBe('0.16');

        rerender(
          <svg>
            <EdgeComp
              {...makeEdgeProps({
                data: { targetDepth: 2, dimmedBySpotlight: false },
              })}
            />
          </svg>,
        );
        expect(screen.getByTestId('rf-base-edge').getAttribute('class')).not.toContain(
          'mm-edge-spotlight-dimmed',
        );
      },
    );
  });

  describe('Focus spotlight dimming on nodes & compositor-safe CSS contracts', () => {
    it('attaches mm-spotlight-dimmed on BranchNode and RootNode root containers when data.dimmedBySpotlight is true', () => {
      const store = createMindMapStore();
      const { container, rerender } = render(
        <MindMapStoreContext.Provider value={store}>
          <BranchNode {...makeBranchProps({ dimmedBySpotlight: true })} />
        </MindMapStoreContext.Provider>,
      );

      const branchRoot = container.firstElementChild as HTMLElement;
      expect(branchRoot.classList.contains('mm-spotlight-dimmed')).toBe(true);

      rerender(
        <MindMapStoreContext.Provider value={store}>
          <BranchNode {...makeBranchProps({ dimmedBySpotlight: false })} />
        </MindMapStoreContext.Provider>,
      );
      expect(
        (container.firstElementChild as HTMLElement).classList.contains('mm-spotlight-dimmed'),
      ).toBe(false);

      const { container: rootContainer } = render(
        <MindMapStoreContext.Provider value={store}>
          <RootNode {...makeRootProps({ dimmedBySpotlight: true })} />
        </MindMapStoreContext.Provider>,
      );
      expect(
        (rootContainer.firstElementChild as HTMLElement).classList.contains(
          'mm-spotlight-dimmed',
        ),
      ).toBe(true);
    });

    it('defines smooth opacity-only spotlight rules without blur, backdrop-filter, or will-change', () => {
      const nodesEdgesCss = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/styles/modules/mm-nodes-edges.css'),
        'utf8',
      );
      const enhancementsCss = readFileSync(
        resolve(process.cwd(), 'src/features/mindmap/styles/node-edge-enhancements.css'),
        'utf8',
      );

      expect(nodesEdgesCss).toMatch(
        /\.mm-spotlight-dimmed\s*\{\s*opacity:\s*0\.22;\s*transition:\s*opacity\s+160ms\s+ease-out;\s*\}/,
      );
      expect(nodesEdgesCss).toMatch(/\.mm-spotlight-dimmed:hover\s*\{\s*opacity:\s*0\.62;\s*\}/);
      expect(nodesEdgesCss).toContain('.mm-edge-spotlight-dimmed');
      expect(nodesEdgesCss).toContain('opacity: 0.16;');
      expect(nodesEdgesCss).toContain('transition: opacity 160ms ease-out;');

      for (const css of [nodesEdgesCss, enhancementsCss]) {
        expect(css).not.toMatch(/filter:\s*blur\(/i);
        expect(css).not.toMatch(/backdrop-filter/i);
        expect(css).not.toMatch(/will-change/i);
      }
    });
  });

  describe('Heterogeneous subtree structureClass micro-badge', () => {
    it('renders a textless Phosphor icon badge when non-root node has structureClass and hides it in low-detail LOD or when unset', () => {
      const store = createMindMapStore();
      const rawNode: MindMapNode = {
        id: 'branch-1',
        text: 'Fishbone Subtree',
        children: [],
        structureClass: 'fishbone',
      };

      const { rerender } = render(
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
            <BranchNode {...makeBranchProps({ node: rawNode })} />
          </MindMapThemeContext.Provider>
        </MindMapStoreContext.Provider>,
      );

      const badge = screen.getByTestId('mm-structure-badge');
      expect(badge.getAttribute('data-structure-class')).toBe('fishbone');
      expect(badge.textContent).toBe('');
      const svg = badge.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute('width')).toBe('11');

      // Hides in far-zoom LOD (isFarZoom: true)
      rerender(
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
            <BranchNode {...makeBranchProps({ node: rawNode })} />
          </MindMapThemeContext.Provider>
        </MindMapStoreContext.Provider>,
      );
      expect(screen.queryByTestId('mm-structure-badge')).toBeNull();

      // Hides when explicit lodTier is compact or overview
      for (const lodTier of ['compact', 'overview']) {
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
              <BranchNode {...makeBranchProps({ node: rawNode, lodTier })} />
            </MindMapThemeContext.Provider>
          </MindMapStoreContext.Provider>,
        );
        expect(screen.queryByTestId('mm-structure-badge')).toBeNull();
      }

      // Absent when structureClass is not set
      rerender(
        <MindMapStoreContext.Provider value={store}>
          <BranchNode {...makeBranchProps()} />
        </MindMapStoreContext.Provider>,
      );
      expect(screen.queryByTestId('mm-structure-badge')).toBeNull();
    });

    it('reactively reflects store node structureClass updates via single unified tree doc meta slice', () => {
      const store = createMindMapStore();
      const rootId = store.getState().document.root.id;
      const childId = store.getState().addNode(rootId, undefined, 'Timeline Branch')!;
      expect(childId).toBeTruthy();

      render(
        <MindMapStoreContext.Provider value={store}>
          <BranchNode {...makeBranchProps({ nodeId: childId, label: 'Timeline Branch' })} />
        </MindMapStoreContext.Provider>,
      );

      expect(screen.queryByTestId('mm-structure-badge')).toBeNull();

      const classes: SubtreeStructureClass[] = [
        'timeline',
        'orgchart-vertical',
        'logic-tree',
      ];
      for (const sc of classes) {
        act(() => {
          store.getState().updateNode(childId, { structureClass: sc });
        });
        expect(screen.getByTestId('mm-structure-badge').getAttribute('data-structure-class')).toBe(
          sc,
        );
      }

      act(() => {
        store.getState().updateNode(childId, { structureClass: null });
      });
      expect(screen.queryByTestId('mm-structure-badge')).toBeNull();
    });
  });
});
