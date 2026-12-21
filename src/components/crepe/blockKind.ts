import type { Node as ProseNode } from '@milkdown/prose/model';

export const isListItem = (node: ProseNode): boolean =>
  node.type.name === 'list_item' || node.type.name === 'listItem';
