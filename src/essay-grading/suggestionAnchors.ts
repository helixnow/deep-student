/**
 * 写回使用提交快照、批注原始下标和已采纳集合复原位置。
 * 所有偏移采用 JS 字符串的 UTF-16 单位，与输入区一致。
 */
import type { StreamingMarker } from './streamingMarkerParser';

/** 一处可落回原文的修改（由批注详情卡产出，Workbench 消费） */
export interface SuggestionChange {
  /** 原文片段（del 采纳后撤销时为重插内容） */
  original: string;
  /** 替换内容（del 为 ''） */
  replacement: string;
  /** 原文中紧邻 original 之前的一段上下文锚点（可空） */
  before?: string;
  /** 原文中紧邻 original 之后的一段上下文锚点（可空） */
  after?: string;
  /** 建议的稳定标识（轮次内 marker 下标 + 内容），用于「已采纳」状态 */
  key?: string;
  /** 仅在渲染与回调间共享原始流引用。落盘仍只保存 key，不额外存储正文。 */
  anchor?: { markers: StreamingMarker[]; index: number };
}

/** 上下文锚点的参考长度（字符）：够区分重复片段，又不至于因远处小改动失配 */
export const SUGGESTION_CONTEXT_CHARS = 24;

/** 唯一的完整命中，第二次从 +1 起查找以包含重叠。 */
function onlyOccurrence(text: string, pattern: string): number {
  if (!pattern) return -1;
  const start = text.indexOf(pattern);
  return start < 0 || text.indexOf(pattern, start + 1) >= 0 ? -1 : start;
}

/** 只读查找保留无锚点时的首项语义。写回不能使用这个降级策略。 */
export function findAnchoredIndex(
  text: string,
  target: string,
  before?: string,
  after?: string
): number {
  const left = (before ?? '').slice(-SUGGESTION_CONTEXT_CHARS);
  const right = (after ?? '').slice(0, SUGGESTION_CONTEXT_CHARS);
  if (!left && !right) return target ? text.indexOf(target) : -1;
  const at = onlyOccurrence(text, left + target + right);
  return at < 0 ? -1 : at + left.length;
}

export interface AnchoredReplacement {
  /** 替换后的完整文本 */
  text: string;
  /** 替换发生的位置 */
  index: number;
}

/**
 * 兼容没有提交快照的调用：目标与给定锚点组合必须完整且唯一。
 * 定位失败（原文已被手动改动）返回 null，由调用方提示用户。
 */
export function applyAnchoredReplacement(
  text: string,
  target: string,
  replacement: string,
  before?: string,
  after?: string
): AnchoredReplacement | null {
  const index = before || after
    ? findAnchoredIndex(text, target, before, after)
    : onlyOccurrence(text, target);
  if (index < 0) return null;
  return {
    text: text.slice(0, index) + replacement + text.slice(index + target.length),
    index,
  };
}

// ============================================================================
// 从批改结果 marker 流构造带锚点的修改
// ============================================================================

/** marker 在「提交批改的原文」中的贡献（ins 是新增内容、pending 是未完成尾部，均不在原文中） */
export function markerOriginalText(marker: StreamingMarker): string {
  switch (marker.type) {
    case 'ins':
    case 'pending':
      return '';
    case 'replace':
      return marker.oldText ?? '';
    default:
      return marker.content ?? '';
  }
}

/**
 * 学生可能真的写了“1. ”或“- ”。只在未清理的整篇标记流逐字对应提交稿时
 * 才恢复这些字符。绝不根据编号规律猜测前缀，也不修改解析器共享缓存。
 */
export function restoreVerifiedText(markers: StreamingMarker[], submitted: string): StreamingMarker[] {
  if (!markers.some(m => m.type === 'text' && m.verbatimText != null && m.content !== m.verbatimText)) return markers;
  const literal = markers.map(m =>
    m.type === 'text' && m.verbatimText != null ? { ...m, content: m.verbatimText } : m
  );
  const source = literal.map(markerOriginalText).join('');
  return source.trim() && source.trim() === submitted.trim() ? literal : markers;
}

const ERR_VAGUE_CANDIDATE_RE = /^(?:如|例如|比如|或|或者|之类|等|更|合理|正确|适当|合适|复数|单数|过去式|现在时)/;

/**
 * 可选中文语法形态修饰语（如「应使用复数形式 students」「谓语应使用一般过去时 went」「应使用副词 deeply」）。
 */
const ERR_GRAMMAR_MODIFIER =
  '(?:(?:名词)?复数(?:形式)?|(?:名词)?单数(?:形式)?|一般过去时|过去式|过去分词|现在分词|动词原形|原形|副词(?:形式)?|形容词(?:形式)?|名词(?:形式)?|不定式|冠词|第三人称单数(?:形式)?)?';

/**
 * 从 `<err explanation="...">` 的自然语言解释中保守提取明确替换片段
 * （如「应改为 has」「应使用复数形式 students」「谓语应用 has」「建议写 the government」「should be "has"」）。
 * 仅在提取结果明确、短小、与原文不同且不含泛化提示词时返回，避免误替。
 */
export function extractErrSuggestedReplacement(
  original: string,
  explanation?: string,
): string | undefined {
  if (!original || !explanation) return undefined;

  const patterns: RegExp[] = [
    new RegExp(
      `(?:应改为|应改作|应为|应使用|应用|建议改为|建议写|建议用|可改为|改为|改成|替换为|修改为|写为|拼写为|写作)\\s*${ERR_GRAMMAR_MODIFIER}\\s*[「『"'\`]([^「『"'\`\\n]{1,80}?)[」』"'\`]`,
    ),
    /(?:should be|change(?:d)? to|replace(?:d)? with|correct(?:ed)? to|use)\s+["'`]([^"'`\n]{1,80}?)["'`]/i,
    new RegExp(
      `(?:应改为|应改作|应为|应使用|应用|建议改为|建议写|建议用|可改为|改为|改成|替换为|修改为|拼写为)\\s*${ERR_GRAMMAR_MODIFIER}\\s*([A-Za-z][A-Za-z0-9'\\- ]{0,48}?)(?=[，。；！？、（）()\\n]|$)`,
    ),
  ];

  for (const re of patterns) {
    const m = re.exec(explanation);
    const candidate = m?.[1]?.trim();
    if (!candidate) continue;
    if (candidate === original.trim()) continue;
    if (candidate.length > Math.max(80, original.length * 4)) continue;
    if (ERR_VAGUE_CANDIDATE_RE.test(candidate)) continue;
    // 排除含「或」「/」多选解释
    if (/\s+(?:or|或)\s+/.test(candidate)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * 由 marker 流构造可采纳的修改（replace / del / 带明确修正建议的 err），并附带：
 * - 前后文锚点：按相邻 marker 的原文贡献重建（必须传未过滤的 markers，
 *   筛选视图会把 ins 内容降级为 text，混入锚点会破坏定位）；
 * - 稳定 key：轮次内 marker 下标 + 内容，用于「已采纳」状态。
 * 不可直接落回原文的 marker 类型返回 null。
 */
export function buildSuggestionChange(
  markers: StreamingMarker[],
  index: number
): SuggestionChange | null {
  const marker = markers[index];
  if (!marker) return null;

  let original: string;
  let replacement: string;
  if (marker.type === 'replace' && marker.oldText && marker.newText) {
    original = marker.oldText;
    replacement = marker.newText;
  } else if (marker.type === 'del' && marker.content) {
    original = marker.content;
    replacement = '';
  } else if (marker.type === 'err' && marker.content) {
    const errReplacement =
      marker.newText?.trim() || extractErrSuggestedReplacement(marker.content, marker.explanation);
    if (!errReplacement) return null;
    original = marker.content;
    replacement = errReplacement;
  } else {
    return null;
  }

  let before = '';
  for (let i = index - 1; i >= 0 && before.length < SUGGESTION_CONTEXT_CHARS; i -= 1) {
    before = markerOriginalText(markers[i]) + before;
  }
  let after = '';
  for (let i = index + 1; i < markers.length && after.length < SUGGESTION_CONTEXT_CHARS; i += 1) {
    after += markerOriginalText(markers[i]);
  }

  return {
    original,
    replacement,
    before: before.slice(-SUGGESTION_CONTEXT_CHARS),
    after: after.slice(0, SUGGESTION_CONTEXT_CHARS),
    key: `${index}:${original}=>${replacement}`,
    anchor: { markers, index },
  };
}

/**
 * 有手改时必须能无歧义地把目标映射到当前稿。先验证整稿（包括前后追加），
 * 其次只放行唯一的原句及完整两侧锚点，且其前缀或后缀从头到尾未被修改。
 * 空接缝、重复句和已消失的目标都不能靠邻近字符“猜”位置。
 */
function locateRevision(draft: string, expected: string, offset: number, target: string): number {
  if (draft === expected) return offset;
  const embedded = onlyOccurrence(draft, expected);
  if (embedded >= 0 && (target || (offset > 0 && offset < expected.length))) {
    return embedded + offset;
  }
  if (!target || onlyOccurrence(expected, target) !== offset) return -1;
  const at = onlyOccurrence(draft, target);
  if (at < 0) return -1;
  const left = expected.slice(0, offset);
  const right = expected.slice(offset + target.length);
  const editedLeft = draft.slice(0, at);
  const editedRight = draft.slice(at + target.length);
  if (editedLeft !== left && editedRight !== right) return -1;
  return editedLeft.endsWith(left.slice(-SUGGESTION_CONTEXT_CHARS))
    && editedRight.startsWith(right.slice(0, SUGGESTION_CONTEXT_CHARS)) ? at : -1;
}

/** 根据同一轮次实际提交的稿件、未过滤的 marker 流和已采纳项，应用或撤销一次修改。 */
export function applySuggestionToDraft(
  draft: string,
  submitted: string,
  change: SuggestionChange,
  appliedKeys: ReadonlySet<string>,
  undo = false,
): AnchoredReplacement | null {
  const { anchor, key } = change;
  const target = undo ? change.replacement : change.original;
  const replacement = undo ? change.original : change.replacement;
  if (!change.original || (key && appliedKeys.has(key) !== undo)) return null;
  if (!anchor) {
    // 兼容旧调用端：手改后没有可靠的提交位置，不允许把剩余的同句当成原目标。
    if (!undo && submitted !== draft) return null;
    const result = applyAnchoredReplacement(draft, target, replacement, change.before, change.after);
    if (undo && result?.text !== submitted) return null;
    return result;
  }

  const { markers, index } = anchor;
  const actual = buildSuggestionChange(markers, index);
  if (!actual || actual.original !== change.original || actual.replacement !== change.replacement || actual.key !== key) return null;

  // 只在点击时重建目标位置。前面的替换或删除会改变后文偏移，不修改解析结果。
  const source = restoreVerifiedText(markers, submitted).map(markerOriginalText);
  // 解析器会裁去协议外侧空白。只补回提交稿中可逐字验证的首尾空白。
  const replay = source.join('');
  const start = submitted.indexOf(replay);
  const end = start + replay.length;
  if (start < 0 || submitted.slice(0, start).trim() || submitted.slice(end).trim()) return null;
  const expected = source.slice();
  let found = 0;
  if (appliedKeys.size) {
    for (let i = 0; i < markers.length; i++) {
      const item = buildSuggestionChange(markers, i);
      if (item?.key && appliedKeys.has(item.key)) {
        expected[i] = item.replacement;
        found++;
      }
    }
  }
  if (found !== appliedKeys.size || expected[index] !== target) return null;
  const offset = start + expected.slice(0, index).join('').length;
  const revision = submitted.slice(0, start) + expected.join('') + submitted.slice(end);
  const at = locateRevision(draft, revision, offset, target);
  if (at < 0 || !draft.startsWith(target, at)) return null;
  return {
    text: draft.slice(0, at) + replacement + draft.slice(at + target.length),
    index: at,
  };
}
