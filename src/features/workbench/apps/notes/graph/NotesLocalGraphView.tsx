/**
 * 局部图谱的 ReactFlow 渲染层。@xyflow/react 体积大，本文件只经
 * NotesGraphTab 的 React.lazy 引入 —— 不展示图谱页时不进启动 chunk
 *（与 NotesWorkspaceApp 里导图视图的懒加载策略一致）。
 */

import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeMouseHandler,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  detectDirectedCycles,
  layoutLocalGraph,
  resolveLocalGraphLayoutMode,
  type LocalGraphData,
  type LocalGraphLayoutMode,
  type LocalGraphNodeDatum,
} from './localGraph';
import './NotesLocalGraph.css';

interface GraphNodeData extends Record<string, unknown> {
  title: string;
  degree: 0 | 1 | 2;
  exists: boolean;
  currentBadge: string;
  degreeLabel?: string;
  inCycle?: boolean;
}

type GraphFlowNode = Node<GraphNodeData, 'localGraphNode'>;

const HANDLE_POSITIONS = [
  { id: 'top', position: Position.Top },
  { id: 'right', position: Position.Right ?? ('right' as Position) },
  { id: 'bottom', position: Position.Bottom },
  { id: 'left', position: Position.Left ?? ('left' as Position) },
] as const;

function resolveDirectionalHandles(
  sourcePos: { x: number; y: number } | undefined,
  targetPos: { x: number; y: number } | undefined,
): { sourceHandle: string; targetHandle: string } {
  if (!sourcePos || !targetPos) {
    return { sourceHandle: 's-right', targetHandle: 't-left' };
  }
  const dx = targetPos.x - sourcePos.x;
  const dy = targetPos.y - sourcePos.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceHandle: 's-right', targetHandle: 't-left' }
      : { sourceHandle: 's-left', targetHandle: 't-right' };
  }
  return dy >= 0
    ? { sourceHandle: 's-bottom', targetHandle: 't-top' }
    : { sourceHandle: 's-top', targetHandle: 't-bottom' };
}

const GraphNodeView: React.FC<NodeProps<GraphFlowNode>> = ({ data }) => {
  const isActive = data.degree === 0;
  return (
    <button
      type="button"
      className="notes-graph-node"
      data-degree={data.degree}
      data-active={isActive ? 'true' : undefined}
      data-ghost={data.exists ? undefined : 'true'}
      data-cycle={data.inCycle ? 'true' : undefined}
      aria-current={isActive ? 'page' : undefined}
      aria-label={isActive ? `${data.title} (${data.currentBadge})` : data.title}
      title={data.title}
    >
      {/* 隐形四向连接柄：让水平/垂直连线走最短边，避免绕行遮挡节点标签 */}
      {HANDLE_POSITIONS.map(({ id, position }) => (
        <React.Fragment key={id}>
          <Handle id={`t-${id}`} type="target" position={position} className="notes-graph-handle" isConnectable={false} />
          <Handle id={`s-${id}`} type="source" position={position} className="notes-graph-handle" isConnectable={false} />
        </React.Fragment>
      ))}
      <span className="notes-graph-node-dot" aria-hidden="true" />
      <span className="notes-graph-node-label">{data.title}</span>
      {isActive && <span className="notes-graph-node-badge">{data.currentBadge}</span>}
      {!isActive && data.degreeLabel && (
        <span className="notes-graph-node-degree" data-degree={data.degree}>{data.degreeLabel}</span>
      )}
    </button>
  );
};

const nodeTypes = { localGraphNode: GraphNodeView };

export interface NotesLocalGraphViewProps {
  data: LocalGraphData;
  /** 点击可打开的真实笔记节点（幽灵节点不回调） */
  onOpenNode: (node: LocalGraphNodeDatum) => void;
  ariaLabel: string;
  /** 可选强制布局模式；缺省根据画布容器宽高自适应 */
  layoutMode?: LocalGraphLayoutMode;
}

export const NotesLocalGraphView: React.FC<NotesLocalGraphViewProps> = ({
  data,
  onOpenNode,
  ariaLabel,
  layoutMode: forcedLayoutMode,
}) => {
  const { t } = useTranslation('notes');
  const containerRef = useRef<HTMLDivElement>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width || el.clientWidth || 0);
      const height = Math.round(rect.height || el.clientHeight || 0);
      setCanvasSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const layoutMode: LocalGraphLayoutMode = useMemo(() => {
    if (forcedLayoutMode) return forcedLayoutMode;
    if (canvasSize.width > 0) {
      return resolveLocalGraphLayoutMode(canvasSize);
    }
    // 统一右侧栏/抽屉初始挂载前尚未测得非零尺寸时默认采用紧凑纵向布局，避免首帧横向挤压闪缩
    return 'compact';
  }, [canvasSize, forcedLayoutMode]);

  const currentBadge = t('workspace.graphCurrentNode', { defaultValue: '当前' });
  const degree1Label = t('workspace.graphDegree1', { defaultValue: '1 度' });
  const degree2Label = t('workspace.graphDegree2', { defaultValue: '2 度' });
  const wikilinkLabel = t('workspace.graphEdgeWikilink', { defaultValue: '双链' });
  const noterefLabel = t('workspace.graphEdgeNoteref', { defaultValue: '引用' });
  const cycleLabel = t('workspace.graphEdgeCycle', { defaultValue: '环路' });

  const { nodes, edges } = useMemo(() => {
    const cycles =
      data.cycleNodeIds && data.cycleEdgeIds
        ? { cycleNodeIds: data.cycleNodeIds, cycleEdgeIds: data.cycleEdgeIds }
        : detectDirectedCycles(data.edges);
    const cycleNodeSet = new Set(cycles.cycleNodeIds);
    const cycleEdgeSet = new Set(cycles.cycleEdgeIds);
    const titleById = new Map(data.nodes.map((node) => [node.id, node.title]));
    const positioned = layoutLocalGraph(data, { mode: layoutMode });
    const positionById = new Map(positioned.map((node) => [node.id, { x: node.x, y: node.y }]));
    const flowNodes: GraphFlowNode[] = positioned.map((node) => ({
      id: node.id,
      type: 'localGraphNode',
      position: { x: node.x, y: node.y },
      data: {
        title: node.title,
        degree: node.degree,
        exists: node.exists,
        currentBadge,
        degreeLabel: node.degree === 1 ? degree1Label : node.degree === 2 ? degree2Label : undefined,
        inCycle: cycleNodeSet.has(node.id),
      },
      // 节点以中心点定位（同心圆坐标即节点中心）
      origin: [0.5, 0.5] as [number, number],
      draggable: true,
      connectable: false,
      focusable: true,
      ariaLabel: node.title,
    }));
    // 双向边避让：同一对节点存在互指边时，仅在主边展示标签，另一条用平滑弧线避开重影
    const directedPairSet = new Set(data.edges.map((edge) => `${edge.source}->${edge.target}`));
    const labeledUndirectedPairs = new Set<string>();
    const flowEdges: Edge[] = data.edges.map((edge) => {
      const isCycle = cycleEdgeSet.has(edge.id);
      const hasReverse = directedPairSet.has(`${edge.target}->${edge.source}`);
      const undirectedKey = edge.source < edge.target
        ? `${edge.source}<->${edge.target}`
        : `${edge.target}<->${edge.source}`;
      const showLabel = !hasReverse || !labeledUndirectedPairs.has(undirectedKey);
      if (showLabel) labeledUndirectedPairs.add(undirectedKey);
      const sourceTitle = titleById.get(edge.source) ?? edge.source;
      const targetTitle = titleById.get(edge.target) ?? edge.target;
      const kindLabel = edge.kind === 'noteref' ? noterefLabel : wikilinkLabel;
      const edgeAriaLabel = isCycle
        ? `${sourceTitle} → ${targetTitle} (${kindLabel} · ${cycleLabel})`
        : `${sourceTitle} → ${targetTitle} (${kindLabel})`;
      const { sourceHandle, targetHandle } = resolveDirectionalHandles(
        positionById.get(edge.source),
        positionById.get(edge.target),
      );
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle,
        targetHandle,
        type: hasReverse ? 'default' : 'straight',
        focusable: false,
        ariaLabel: edgeAriaLabel,
        markerEnd: {
          type: MarkerType?.ArrowClosed ?? ('arrowclosed' as MarkerType),
          width: 14,
          height: 14,
          color: isCycle
            ? 'hsl(var(--warning))'
            : edge.kind === 'noteref'
              ? 'hsl(var(--info))'
              : 'hsl(var(--muted-foreground))',
        },
        label: showLabel ? kindLabel : undefined,
        labelStyle: { fontSize: 11, fill: isCycle ? 'hsl(var(--warning))' : 'hsl(var(--muted-foreground))' },
        labelBgStyle: { fill: 'hsl(var(--background) / 92%)' },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 4,
        // 按链接类型分色（RemNote 图谱心智）：unknown 与 wikilink 共用中性样式；环路边叠加强调
        className: `notes-graph-edge notes-graph-edge-${edge.kind}${isCycle ? ' notes-graph-edge-cycle' : ''}`,
      };
    });
    return { nodes: flowNodes, edges: flowEdges };
  }, [currentBadge, cycleLabel, data, degree1Label, degree2Label, layoutMode, noterefLabel, wikilinkLabel]);

  const onNodeClick: NodeMouseHandler<GraphFlowNode> = (_event, node) => {
    if (!node.data.exists) return;
    onOpenNode({
      id: node.id,
      title: node.data.title,
      degree: node.data.degree,
      exists: node.data.exists,
    });
  };

  return (
    <div
      ref={containerRef}
      className="notes-graph-canvas"
      data-layout-mode={layoutMode}
      role="application"
      aria-label={ariaLabel}
    >
      <ReactFlow<GraphFlowNode>
        key={layoutMode}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={onNodeClick}
        fitView
        fitViewOptions={{
          padding: layoutMode === 'compact' ? 0.12 : 0.18,
          minZoom: 0.6,
          maxZoom: 1,
        }}
        minZoom={0.55}
        maxZoom={2}
        nodesConnectable={false}
        edgesFocusable={false}
        panOnScroll={false}
        zoomOnScroll
        zoomOnPinch
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} />
      </ReactFlow>
    </div>
  );
};

export default NotesLocalGraphView;
