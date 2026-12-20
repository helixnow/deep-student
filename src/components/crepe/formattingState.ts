import type { EditorState } from '@milkdown/prose/state';

/** Shared by the fixed, overflow and mobile formatting controls. */
export type CrepeFormattingState = Partial<Record<
  'bold' | 'italic' | 'strikethrough' | 'code' | 'h1' | 'h2' | 'h3' |
  'h4' | 'h5' | 'h6' | 'bullet' | 'ordered' | 'task' | 'quote' | 'link' |
  'codeBlock' | 'callout' | 'toggle' | 'multiBlock', boolean
>>;

export function readFormattingState(state: EditorState): CrepeFormattingState {
  const { from, to, empty, $from } = state.selection;
  const marks = state.storedMarks ?? $from.marks();
  const hasMark = (...names: string[]) => names.some((name) => {
    const type = state.schema.marks[name];
    return type && (empty ? !!type.isInSet(marks) : state.doc.rangeHasMark(from, to, type));
  });
  const ancestors = Array.from({ length: $from.depth + 1 }, (_, depth) => $from.node($from.depth - depth));
  const hasNode = (name: string) => ancestors.some((node) => node.type.name === name);
  // 嵌套任务下的普通子项只继承最近一层列表的格式。
  const item = ancestors.find((node) =>
    ['task_item', 'list_item', 'listItem'].includes(node.type.name));
  const list = ancestors.find((node) =>
    ['task_list', 'bullet_list', 'bulletList', 'ordered_list', 'orderedList'].includes(node.type.name));
  const task = item?.type.name === 'task_item' || list?.type.name === 'task_list'
    || typeof item?.attrs.checked === 'boolean';
  const heading = $from.parent.type.name === 'heading' ? Number($from.parent.attrs.level) : 0;
  return {
    bold: hasMark('strong'), italic: hasMark('emphasis', 'em'),
    strikethrough: hasMark('strike_through', 'strikethrough'), code: hasMark('inlineCode', 'code'),
    h1: heading === 1, h2: heading === 2, h3: heading === 3,
    h4: heading === 4, h5: heading === 5, h6: heading === 6,
    codeBlock: hasNode('code_block'), callout: hasNode('callout'), toggle: hasNode('toggle'),
    multiBlock: !$from.sameParent(state.selection.$to),
    bullet: !task && (list?.type.name === 'bullet_list' || list?.type.name === 'bulletList'),
    ordered: !task && (list?.type.name === 'ordered_list' || list?.type.name === 'orderedList'),
    task, quote: hasNode('blockquote'), link: hasMark('link'),
  };
}
