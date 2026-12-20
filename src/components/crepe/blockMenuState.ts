import { isListItem, type BlockTarget } from './blockTarget';

/** 块柄可能指向光标之外。只在捕获的各块格式一致时标示当前格式。 */
export function currentCrepeBlockKind(target: BlockTarget): string | undefined {
  const parentName = target.doc.resolve(target.pos).parent.type.name;
  const kind = (node: BlockTarget['nodes'][number]) => {
    if (isListItem(node)) {
      if (node.attrs.checked != null) return 'task-list';
      return parentName === 'ordered_list' || parentName === 'orderedList' ? 'ordered-list' : 'bullet-list';
    }
    switch (node.type.name) {
      case 'heading': return `heading-${node.attrs.level}`;
      case 'blockquote': return 'quote';
      case 'code_block':
      case 'codeBlock': return 'code-block';
      default: return node.type.name;
    }
  };
  const first = target.nodes[0] && kind(target.nodes[0]);
  return target.nodes.every(node => kind(node) === first) ? first : undefined;
}

export interface BlockMenuKeyContext {
  key: string;
  editorTarget: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}

/** ProseMirror keeps the same doc object for selection-only transactions. */
export function isCrepeBlockMenuDocCurrent(currentDoc: unknown, openedDoc: unknown): boolean {
  return currentDoc === openedDoc;
}

export function shouldDismissCrepeBlockMenuForKey(context: BlockMenuKeyContext): boolean {
  if (context.key === 'Escape') return true;
  if (!context.editorTarget) return false;
  if (context.isComposing) return true;
  if (context.metaKey || context.ctrlKey || context.altKey) return false;
  return context.key.length === 1
    || context.key === 'Backspace'
    || context.key === 'Delete'
    || context.key === 'Enter';
}

export interface BlockMenuNavContext {
  key: string;
  /** 当前高亮索引，-1 表示尚未高亮任何项 */
  activeIndex: number;
  itemCount: number;
  isDisabled?: (index: number) => boolean;
}

/**
 * 块菜单键盘导航的下一个高亮索引：↑↓ 循环、Home/End 跳首尾。
 * 返回 null 表示该键不属于导航键，调用方走原有分支。
 */
export function getNextCrepeBlockMenuIndex(context: BlockMenuNavContext): number | null {
  const { key, activeIndex, itemCount } = context;
  if (itemCount <= 0) return null;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return null;
  const direction = key === 'ArrowUp' || key === 'End' ? -1 : 1;
  let index = activeIndex < 0 || key === 'Home' || key === 'End'
    ? direction > 0 ? 0 : itemCount - 1
    : (activeIndex + direction + itemCount) % itemCount;
  for (let step = 0; step < itemCount; step += 1) {
    if (!context.isDisabled?.(index)) return index;
    index = (index + direction + itemCount) % itemCount;
  }
  return null;
}

/**
 * 块菜单输入过滤（typeahead）：从当前高亮项的下一项开始循环查找
 * label 以 query 为前缀（忽略大小写）的菜单项。找不到返回 null。
 */
export function findCrepeBlockMenuTypeaheadIndex(
  labels: readonly string[],
  query: string,
  activeIndex: number,
): number | null {
  const normalized = query.trim().toLowerCase();
  if (!normalized || labels.length === 0) return null;
  const start = activeIndex < 0 ? 0 : (activeIndex + 1) % labels.length;
  for (let step = 0; step < labels.length; step += 1) {
    const index = (start + step) % labels.length;
    if (labels[index].toLowerCase().startsWith(normalized)) return index;
  }
  return null;
}
