import React from 'react';
import {
  ConnectionMode, useEqualSelector, useInternalNode, useNodesStore, useViewportStore, ViewportPortal,
  type Edge, type InternalNode, type NodesStore, type ViewportStore,
} from '@xyflow/react';
import { getEdgePosition, isEdgeVisible } from '@xyflow/system';
import { CurvedEdge, getMindMapControlPoints } from './CurvedEdge';

// 根在视口内时，所有直连边的包围盒都会命中。上千个独立 SVG 的平移开销
// 远大于同一个 SVG 中的等量路径。关联线、特殊边和导出始终由 React Flow 处理。
const DENSE_ROOT_THRESHOLD = 1000;

function isRootCurve(edge: Edge, rootId: string) {
  return edge.source === rootId && edge.type === 'curved' && edge.data?.kind === 'tree' &&
    edge.selectable === false && !edge.hidden && !edge.animated &&
    !edge.markerStart && !edge.markerEnd && !edge.label;
}

export function splitDenseRootEdges(edges: Edge[], rootId: string | null) {
  const unchanged = { nativeEdges: edges, rootEdges: null };
  if (!rootId || edges.length < DENSE_ROOT_THRESHOLD) return unchanged;
  let count = 0;
  for (const edge of edges) {
    if (isRootCurve(edge, rootId) && ++count === DENSE_ROOT_THRESHOLD) break;
  }
  if (count < DENSE_ROOT_THRESHOLD) return unchanged;

  const nativeEdges: Edge[] = [];
  const rootEdges: Edge[] = [];
  for (const edge of edges) {
    (isRootCurve(edge, rootId) ? rootEdges : nativeEdges).push(edge);
  }
  return { nativeEdges, rootEdges };
}

function curvePosition(edge: Edge, source: InternalNode, target: InternalNode) {
  return getEdgePosition({
    id: edge.id,
    sourceNode: source,
    targetNode: target,
    sourceHandle: edge.sourceHandle ?? null,
    targetHandle: edge.targetHandle ?? null,
    connectionMode: ConnectionMode.Strict,
  });
}

const RootCurve = React.memo(function RootCurve({ edge, source }: { edge: Edge; source: InternalNode }) {
  const target = useInternalNode(edge.target);
  if (!target || target.hidden) return null;
  const position = curvePosition(edge, source, target);
  if (!position) return null;
  return (
    <g className={`react-flow__edge react-flow__edge-curved ${edge.className ?? ''}`} data-id={edge.id}>
      <CurvedEdge
        id={edge.id} source={edge.source} target={edge.target}
        type="curved" style={edge.style} data={edge.data} {...position}
      />
    </g>
  );
});

type DenseView = Pick<NodesStore, 'nodeLookup'> & Pick<ViewportStore, 'transform' | 'width' | 'height'>;
type RootCurves = { foreground: Edge[]; background: Edge[] };

/** 近端和交互路径始终独立绘制。远端曲线在预绘制区边界每半个 CSS 像素
 * 保留一条，根移出屏幕时也不会突然挂载数千条穿屏边。 */
export function visibleRootCurves(edges: Edge[], rootId: string, view: DenseView, touch = false): RootCurves {
  const { width, height, transform, nodeLookup } = view;
  const sourceNode = nodeLookup.get(rootId);
  const foreground: Edge[] = [];
  const background: Edge[] = [];
  if (!sourceNode || !width || !height) return { foreground, background };
  const [x, y, zoom] = transform;
  const margin = Math.min(width, height) / 3;
  const left = (-x - margin) / zoom;
  const right = (width - x + margin) / zoom;
  const top = (-y - margin) / zoom;
  const bottom = (height - y + margin) / zoom;
  const nearby = (node: InternalNode) => {
    const p = node.internals.positionAbsolute;
    return p.x <= right && p.y <= bottom &&
      p.x + (node.measured.width ?? node.width ?? 0) >= left &&
      p.y + (node.measured.height ?? node.height ?? 0) >= top;
  };
  const rootNearby = nearby(sourceNode);
  const crossings = new Set<number>();
  for (const edge of edges) {
    const targetNode = nodeLookup.get(edge.target);
    if (!targetNode || targetNode.hidden) continue;
    if (targetNode.selected || targetNode.dragging || edge.className?.includes('mm-edge-ancestor-path') || nearby(targetNode)) {
      foreground.push(edge);
      continue;
    }
    // 触屏首屏只保留近处及交互中的分支。根移出预绘制区后再补穿屏连线，
    // 避免每次手指点选都重新计算数千条远端曲线的交点。
    if (rootNearby ? touch : !isEdgeVisible({ sourceNode, targetNode, width, height, transform })) continue;
    const pos = curvePosition(edge, sourceNode, targetNode);
    if (!pos) {
      // 锚点尚未测量时维持原有的穿屏候选，待节点就绪后再投影。
      if (!rootNearby) background.push(edge);
      continue;
    }
    const horizontal = pos.sourcePosition === 'left' || pos.sourcePosition === 'right';
    const start = horizontal ? pos.sourceY : pos.sourceX;
    const end = horizontal ? pos.targetY : pos.targetX;
    const boundary = horizontal ? (start < end ? bottom : top) : (start < end ? right : left);
    const fraction = (boundary - start) / (end - start);
    if (start === end || fraction >= 1 || horizontal !== (pos.targetPosition === 'left' || pos.targetPosition === 'right')) {
      background.push(edge);
      continue;
    }
    if (fraction <= 0) continue;

    // 水平出入时两控制点的 y 分别等于起终点 y，垂直时 x 同理。
    // 反解 fraction = 3t² - 2t³ 后在另一轴求交点，避免用直线斜率误合并弯曲分支。
    const t = 0.5 - Math.sin(Math.asin(1 - 2 * fraction) / 3);
    const u = 1 - t;
    const { controlX1, controlY1, controlX2, controlY2 } = getMindMapControlPoints(pos);
    const at = horizontal
      ? pos.sourceX * u ** 3 + 3 * t * u * (u * controlX1 + t * controlX2) + pos.targetX * t ** 3
      : pos.sourceY * u ** 3 + 3 * t * u * (u * controlY1 + t * controlY2) + pos.targetY * t ** 3;
    const key = Math.round(at * zoom * 2) * 2 + Number(end > start);
    if (crossings.has(key)) continue;
    crossings.add(key);
    background.push(edge);
  }
  return { foreground, background };
}

function sameCurves(a: Edge[], b: Edge[]) {
  return a === b || (a.length === b.length && a.every((edge, i) => edge === b[i]));
}

export const DenseRootEdges = React.memo(function DenseRootEdges({
  edges, rootId, touch,
}: { edges: Edge[]; rootId: string; touch: boolean }) {
  const viewport = useViewportStore();
  const visible = useNodesStore(useEqualSelector(
    ({ nodeLookup }: NodesStore) => visibleRootCurves(edges, rootId, { ...viewport, nodeLookup }, touch),
    (a, b) => sameCurves(a.foreground, b.foreground) && sameCurves(a.background, b.background),
  ));
  const source = useInternalNode(rootId);
  const curves = React.useMemo(
    () => source && <>
      {/* 整组淡化，避免数百条半透明远端路径叠加成不透明色块。 */}
      <g opacity={0.18}>
        {visible.background.map(edge => <RootCurve key={edge.id} edge={edge} source={source} />)}
      </g>
      {visible.foreground.map(edge => <RootCurve key={edge.id} edge={edge} source={source} />)}
    </>,
    [visible, source],
  );
  if (!source || source.hidden) return null;
  return (
    <ViewportPortal>
      <svg
        data-testid="mm-dense-root-edges"
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 -z-10 overflow-visible"
        width={1}
        height={1}
      >
        {curves}
      </svg>
    </ViewportPortal>
  );
});
