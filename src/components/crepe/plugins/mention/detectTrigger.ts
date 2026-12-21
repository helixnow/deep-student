import type { EditorState } from '@milkdown/prose/state';
import { isInCodeContext } from '../wikilink/codeContext';

/**
 * 中文正文不要求在 @ 前加空格，也接受全角 ＠。英文词内的 @ 通常是邮箱；
 * 国际化地址的本地部分也可能是汉字，出现完整域名时取消补全。
 */
export function detectMentionTrigger(
  textBefore: string,
): { triggerStartInText: number; query: string } | null {
  const at = Math.max(textBefore.lastIndexOf('@'), textBefore.lastIndexOf('＠'));
  if (at < 0) return null;
  const prefix = textBefore.slice(0, at);
  if (/[\p{L}\p{N}_+.-]$/u.test(prefix) && !/\p{Script=Han}$/u.test(prefix)) return null;
  const query = textBefore.slice(at + 1);
  if (/[\s\ufffc]/u.test(query)) return null;
  if (/\p{Script=Han}$/u.test(prefix) && /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u.test(query)) return null;
  return { triggerStartInText: at, query };
}

/** 代码块（含嵌套 code）与行内 code mark 内不触发（与 wikilink 共用同一判定） */
export function shouldSkipMentionContext(state: EditorState): boolean {
  return isInCodeContext(state, state.selection.from);
}
