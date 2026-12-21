import type { Node } from '@xyflow/react';
import { computeLayoutNodesBounds, LARGE_GRAPH_PROGRESSIVE_THRESHOLD } from '../../../hooks/useProgressiveLargeGraph';
import type { ContainerSize, FollowViewport } from '../../../hooks/useViewportFollowContainerResize';

// 常规节点高 36，压到 10% 后只剩 3.6 CSS px。主动查看全图不受此下限限制。
export const TOUCH_READING_MIN_ZOOM = 0.8;

/** 优先显示整图。大图从能完整读到一组兄弟节点的分支起读，显式定位仍以指定节点为准。
 * 仅计算首屏视口，不折叠或选中节点。 */
export function touchReadingViewport(
  nodes: Node[],
  rootId: string,
  focusId: string | null,
  parents: ReadonlyMap<string, string>,
  size: ContainerSize,
  formatBarHeight = 0,
): FollowViewport | null {
  const all = computeLayoutNodesBounds(nodes);
  if (!all || size.width <= 1 || size.height <= 1) return null;
  // 320px 的窄屏保留 4px 边距，避免仅差十余像素时退回孤立的根节点。
  const width = Math.max(1, size.width - (size.width < 340 ? 8 : 24));
  const large = nodes.length > LARGE_GRAPH_PROGRESSIVE_THRESHOLD;
  const inset = large ? formatBarHeight : 0;
  const height = Math.max(1, size.height - 96 - inset);
  const zoomFor = (bounds: typeof all) => Math.min(1, width / bounds.width, height / bounds.height);
  const frame = (bounds: typeof all, shown: Node[]) => {
    // 折叠按钮在节点外侧。只给超出内容包围盒的部分留白，极窄屏先保证正文和阅读比例。
    let left = 0, right = 0, top = 0, bottom = 0;
    for (const n of shown) {
      if (n.id === rootId || !n.data.hasChildren) continue;
      const { x, y } = n.position;
      switch (n.data.sourcePosition) {
        case 'left': left = Math.max(left, bounds.x - x + 40); break;
        case 'top': top = Math.max(top, bounds.y - y + 32); break;
        case 'bottom': bottom = Math.max(bottom, y + (n.measured?.height ?? n.height ?? 36) + 32 - bounds.y - bounds.height); break;
        default: right = Math.max(right, x + (n.measured?.width ?? n.width ?? 140) + 40 - bounds.x - bounds.width);
      }
    }
    const zoom = Math.max(TOUCH_READING_MIN_ZOOM, zoomFor({
      ...bounds, width: bounds.width + left + right, height: bounds.height + top + bottom,
    }));
    const offset = (paddingDifference: number, spare: number) => {
      const room = Math.max(0, spare);
      return Math.max(-room, Math.min(room, paddingDifference * zoom)) / 2;
    };
    return {
      x: size.width / 2 - (bounds.x + bounds.width / 2) * zoom + offset(left - right, width - bounds.width * zoom),
      y: (size.height - 56 + inset) / 2 - (bounds.y + bounds.height / 2) * zoom + offset(top - bottom, height - bounds.height * zoom),
      zoom,
    };
  };
  const whole = zoomFor(all);
  if (whole >= TOUCH_READING_MIN_ZOOM) return frame(all, nodes);

  const root = nodes.find(n => n.id === rootId) ?? nodes[0];
  const anchor = nodes.find(n => n.id === focusId) ?? root;
  const branch = (candidates: Map<string, Node>) => {
    let best: { distance: number; zoom: number; bounds: typeof all; pair: Node[] } | null = null;
    for (const child of nodes) {
      const parentId = parents.get(child.id);
      const parent = parentId && candidates.get(parentId);
      if (!parent) continue;
      const pair = [parent, child];
      const bounds = computeLayoutNodesBounds(pair);
      if (!bounds) continue;
      const zoom = zoomFor(bounds);
      if (zoom < TOUCH_READING_MIN_ZOOM) continue;
      const distance = Math.hypot(parent.position.x - root.position.x, parent.position.y - root.position.y);
      if (!best || distance < best.distance || (distance === best.distance &&
        (zoom > best.zoom || (zoom === best.zoom && bounds.height < best.bounds.height)))) {
        best = { distance, zoom, bounds, pair };
      }
    }
    return best && frame(best.bounds, best.pair);
  };
  const pair = branch(new Map([[anchor.id, anchor]]));
  if (large && anchor === root) {
    // 根旁已经有完整的同级主题时保留入口（尤其是星形图）。否则只按父 ID 分组一次，
    // 每个节点至多参与自身和父层的两次包围盒计算，避免逐个分支重新扫描全图。
    const groups = new Map<string, Node[]>();
    let visibleSiblings = 0;
    for (const n of nodes) {
      const id = parents.get(n.id);
      if (!id) continue;
      if (id === root.id) {
        if (!pair) continue;
        const x = pair.x + n.position.x * pair.zoom;
        const y = pair.y + n.position.y * pair.zoom;
        if (x >= 0 && y >= inset &&
          x + (n.measured?.width ?? n.width ?? 140) * pair.zoom <= size.width &&
          y + (n.measured?.height ?? n.height ?? 36) * pair.zoom <= size.height - 56) {
          if (++visibleSiblings === 2) return pair;
        }
        continue;
      }
      const group = groups.get(id);
      if (group) group.push(n);
      else groups.set(id, [n]);
    }
    // 取最浅的完整分支，同一层保留文档顺序中的第一组。
    // 矮横屏在 80% 下能放下整组时，允许压缩上下留白至各 6px，仍预留 56px 底栏。
    const groupHeight = !inset && size.width > size.height ? size.height - 68 : height;
    let first: { level: number; shown: Node[]; bounds: typeof all } | undefined;
    for (const parent of nodes) {
      const children = groups.get(parent.id);
      if (!children || children.length < 2) continue;
      const level = typeof parent.data.level === 'number' ? parent.data.level : 1;
      if (first && first.level <= level) continue;
      const shown = [parent, ...children];
      const bounds = computeLayoutNodesBounds(shown);
      if (bounds && bounds.width * TOUCH_READING_MIN_ZOOM <= width && bounds.height * TOUCH_READING_MIN_ZOOM <= groupHeight) {
        first = { level, shown, bounds };
      }
    }
    if (first) {
      let shown = first.shown;
      let view = frame(first.bounds, shown);
      const includeIfFits = (extra: Node[]) => {
        const extended = [...shown, ...extra];
        const bounds = computeLayoutNodesBounds(extended);
        if (!bounds || zoomFor(bounds) < view.zoom) return;
        const expanded = frame(bounds, extended);
        if (expanded.zoom < view.zoom) return;
        shown = extended;
        view = expanded;
      };
      const parentId = parents.get(shown[0].id);
      if (!parentId) return view;
      const siblings = groups.get(parentId);
      // 屏幕还有余量时，让下一组紧邻的同级主题也完整出现，不为此缩小文字。
      if (siblings) {
        const next = siblings[siblings.indexOf(shown[0]) + 1];
        const children = next && groups.get(next.id);
        if (children) includeIfFits([next, ...children]);
      }
      // 横向空间足够时带上上级，避免用户需要先平移才能辨认分支来源。
      const ancestor = nodes.find(n => n.id === parentId);
      if (ancestor) includeIfFits([ancestor]);
      return view;
    }
  }
  if (pair) return pair;
  if (anchor === root) {
    // 大图在矮横屏里可能连一整组兄弟节点都放不下。沿用父子对的可读性判断，
    // 允许从更深一层起读，路径栏仍可返回上级。小图保持原来的一级分支范围。
    const candidates = new Map<string, Node>();
    for (const n of nodes) {
      if (large || parents.get(n.id) === root.id) candidates.set(n.id, n);
    }
    const nearby = branch(candidates);
    if (nearby) return nearby;
  }
  const single = computeLayoutNodesBounds([anchor]);
  return single ? frame(single, [anchor]) : null;
}
