/**
 * 边「强调」通道（父节点选中 -> 出边高亮）。
 *
 * 树边 selectable: false（避免抢节点交互），因此不走 edge.selected，
 * 而是由 Canvas 在 styledEdges 中为选中节点的出边设置
 * `data.emphasized = true`；各边组件消费该字段做 stroke 加粗/主色（禁 filter）。
 *
 * 契约：edge.data.emphasized?: boolean —— Canvas 侧未接线前本通道静默不生效。
 */

import type React from 'react';

const EMPTY_EDGE_STYLE: React.CSSProperties = Object.freeze({});

const EMPHASIZED_EDGE_STYLE: React.CSSProperties = Object.freeze({
  stroke: 'var(--mm-edge-active, var(--mm-primary))',
  strokeWidth: 2.25,
  opacity: 1,
});

export function getEdgeEmphasis(data: unknown): boolean {
  return (data as { emphasized?: boolean } | undefined)?.emphasized === true;
}

/** 强调态内联样式：复用冻结常量引用，避免数千边渲染每次分配临时对象 */
export function emphasizedEdgeStyle(emphasized: boolean): React.CSSProperties {
  return emphasized ? EMPHASIZED_EDGE_STYLE : EMPTY_EDGE_STYLE;
}

export function withEmphasisClass(base: string, emphasized: boolean): string {
  return emphasized ? `${base} mm-edge-emphasized` : base;
}
