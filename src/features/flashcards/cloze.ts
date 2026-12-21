import { inspectCloze, replaceClozeDeletions } from '../../../contracts/anki-cloze';
export { type ClozeDeletion, parseClozeDeletions, extractClozeIndices, focusClozeForIndex, clozeSpans, inspectCloze } from '../../../contracts/anki-cloze';

export function renderClozeText(
  text: string,
  revealed: boolean,
  activeIndex?: number | null,
): string {
  return replaceClozeDeletions(text, activeIndex, ({ answer, hint }, targeted) => {
    if (!targeted || revealed) return answer;
    return hint ? `[${hint}]` : '[...]';
  });
}

export function hasValidCloze(text: string | null | undefined): boolean {
  return inspectCloze(text).indices.length > 0;
}

/** 计算文本中下一个未使用的挖空编号（默认 1，已有 c1..cN 则返回 max + 1）。 */
export function nextClozeIndex(text: string): number {
  return (inspectCloze(text).storageIndices.at(-1) ?? 0) + 1;
}

/**
 * 在文本指定选区（或末尾）插入 `{{cN::...}}` 挖空标记，
 * 返回新文本及建议的光标选区范围（无选区时选中占位文本便于直接输入）。
 */
export function insertClozeDeletion(
  value: string,
  selectionStart: number | null | undefined,
  selectionEnd: number | null | undefined,
  placeholder = '...',
): { nextValue: string; nextSelectionStart: number; nextSelectionEnd: number } {
  const safeStart = typeof selectionStart === 'number' && selectionStart >= 0
    ? Math.min(selectionStart, value.length)
    : value.length;
  const safeEnd = typeof selectionEnd === 'number' && selectionEnd >= safeStart
    ? Math.min(selectionEnd, value.length)
    : safeStart;
  const index = nextClozeIndex(value);
  const selected = value.slice(safeStart, safeEnd);
  const inner = selected || placeholder;
  const prefix = `{{c${index}::`;
  const wrapped = `${prefix}${inner}}}`;
  const nextValue = value.slice(0, safeStart) + wrapped + value.slice(safeEnd);
  if (selected) {
    const cursor = safeStart + wrapped.length;
    return { nextValue, nextSelectionStart: cursor, nextSelectionEnd: cursor };
  }
  return {
    nextValue,
    nextSelectionStart: safeStart + prefix.length,
    nextSelectionEnd: safeStart + prefix.length + inner.length,
  };
}
