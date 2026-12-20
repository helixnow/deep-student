import type { MindMapNode } from '../types';
import { countSubtreeLeaves } from '../utils/layout/countDescendants';

/**
 * 先预留手动指定的方向，再按文档顺序补到较短的一侧。用完整子树的叶数估算占用，
 * 避免临时展开、折叠、测量文字或末尾追加自由分支时，已有分支突然翻到另一边。
 */
export function distributeBranches(children: MindMapNode[]) {
  const left: MindMapNode[] = [];
  const right: MindMapNode[] = [];
  const load = { left: 0, right: 0 };
  for (const node of children) {
    if (node.preferredSide === 'left' || node.preferredSide === 'right') {
      load[node.preferredSide] += countSubtreeLeaves(node);
    }
  }
  for (const node of children) {
    let side = node.preferredSide;
    if (side !== 'left' && side !== 'right') {
      side = load.right <= load.left ? 'right' : 'left';
      load[side] += countSubtreeLeaves(node);
    }
    (side === 'left' ? left : right).push(node);
  }
  return { left, right };
}
