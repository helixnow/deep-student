/**
 * 批注正文与学生提交原文的对齐校验。
 *
 * 协议要求模型在批注正文中逐字复述学生原文，新增内容必须包裹在 `<ins>` 内。
 * 但部分模型（尤其多轮批改时）会私自在纯文本里夹带示范例句或扩写段落，
 * 导致未提交的 AI 文本伪装成学生原文展示。
 *
 * 本模块将纯文本片段按段/句与学生提交的 `originalText` 比对：
 * - 命中原文或 bigram 覆盖率达标 → 保持普通原文 (`text`)
 * - 明显不属于原文的长句/段落 → 降级标记为 `ins`（附 `inferredInsertion: true`），
 *   由渲染层以醒目的「建议补充」样式区分，绝不伪装为学生原文。
 */
import type { StreamingMarker } from './streamingMarkerParser';
import { markerOriginalText, restoreVerifiedText } from './suggestionAnchors';

/** 触发原文比对的最小有效字符数（不含空白与标点），避免误伤短衔接词/标点 */
const MIN_CHECK_CHARS = 10;

/** bigram 命中率低于该阈值视为模型私自补充的未提交文本 */
const ORIGINAL_CONTAINMENT_THRESHOLD = 0.45;

/** 恢复缺失首段前缀时用于定位原文起点的最大归一化锚点长度 */
const LEADING_ANCHOR_MAX_CHARS = 48;
/** 触发前缀恢复的最小锚点归一化长度（避免单个高频短词误匹配） */
const LEADING_ANCHOR_MIN_CHARS = 6;
/** 短锚点（<= 16 归一化字符）时仅在原文前段窗口内恢复，防止误配文末重复片段 */
const SHORT_ANCHOR_MAX_ORIG_OFFSET = 200;

const IGNORED_MATCH_CHAR_RE = /[\s\p{P}\p{S}]/u;

function normalizeForMatch(text: string): string {
  return text
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

/**
 * 将原文归一化并记录每个归一化字符在原文中的 UTF-16 起始下标，
 * 便于把归一化偏移精确反查回原文切片位置（保留原有空格与大小写）。
 */
function normalizeWithIndexMap(text: string): { normalized: string; origIndices: number[] } {
  let normalized = '';
  const origIndices: number[] = [];
  let utf16Index = 0;
  for (const ch of text) {
    if (!IGNORED_MATCH_CHAR_RE.test(ch)) {
      const lower = ch.toLowerCase();
      for (const lch of lower) {
        normalized += lch;
        origIndices.push(utf16Index);
      }
    }
    utf16Index += ch.length;
  }
  return { normalized, origIndices };
}

/**
 * 拼接补回的原文前缀与首个文本标记内容，去重衔接处重叠标点/符号与多余空格：
 * `origPos` 指向首个非空白/非标点字符，因此若模型首段自带前导标点或空格（如 `", spends..."`
 * 或 `"  spends..."`），直接拼接会与 `missingPrefix` 末尾标点/空格重复。
 */
function joinPrefixAndContent(missingPrefix: string, content: string): string {
  if (!missingPrefix || !content) return missingPrefix + content;
  const leadingMatch = /^[\s\p{P}\p{S}]+/u.exec(content);
  if (!leadingMatch) return missingPrefix + content;
  const trailingMatch = /[\s\p{P}\p{S}]+$/u.exec(missingPrefix);
  if (!trailingMatch) return missingPrefix + content;

  const trailingSep = trailingMatch[0];
  let leadingSep = leadingMatch[0];
  const rest = content.slice(leadingSep.length);

  // 1. 消费 leadingSep 开头已包含在 missingPrefix 尾部标点序列中的重复标点/符号
  const trailingPuncts = trailingSep.replace(/\s+/gu, '');
  if (trailingPuncts) {
    let cursor = 0;
    let punctIdx = 0;
    let consumedEnd = 0;
    while (cursor < leadingSep.length) {
      const ch = leadingSep[cursor]!;
      if (/\s/u.test(ch)) {
        cursor += 1;
        continue;
      }
      const foundAt = trailingPuncts.indexOf(ch, punctIdx);
      if (foundAt !== -1) {
        punctIdx = foundAt + 1;
        cursor += 1;
        consumedEnd = cursor;
        continue;
      }
      break;
    }
    if (consumedEnd > 0) {
      leadingSep = leadingSep.slice(consumedEnd).replace(/^\s+/u, '');
    }
  }

  // 2. 衔接处空白去重：前缀已以空白结尾时去掉 content 开头多余空白；否则将多余前导空白收敛为单空格
  if (/\s$/u.test(missingPrefix)) {
    leadingSep = leadingSep.replace(/^\s+/u, '');
  } else if (/^\s/u.test(leadingSep)) {
    leadingSep = leadingSep.replace(/^\s+/u, ' ');
  }

  return missingPrefix + leadingSep + rest;
}

/**
 * 恢复批注流开头缺失的学生原文前缀：
 * 部分模型会跳过首句无错的开头词（例如原句 "Nowadays many students spends..."
 * 直接从 `<err>spends</err>` 或 `<replace old="spends" .../>` 开始输出），
 * 导致「批注总览」丢失第一个标记前的前缀。
 *
 * 这里把 marker 流中属于原文的起始片段（排除 `ins` / `pending`）与 `originalText` 对齐；
 * 若首个原文贡献落在 `originalText` 非零偏移处，则将 `originalText.slice(0, origPos)` 补回至
 * 该标记之前，确保首句完整呈现且不重复拼接。
 */
function restoreMissingLeadingPrefix(
  markers: StreamingMarker[],
  originalText: string,
  normalizedOriginal: string,
  origIndices: number[],
): { markers: StreamingMarker[]; restored: boolean } {
  let firstOrigMarkerIdx = -1;
  let reconstructedNorm = '';

  for (let i = 0; i < markers.length; i += 1) {
    const piece = markerOriginalText(markers[i]);
    if (!piece) continue;
    const normPiece = normalizeForMatch(piece);
    if (!normPiece) continue;
    if (firstOrigMarkerIdx === -1) firstOrigMarkerIdx = i;
    reconstructedNorm += normPiece;
    if (reconstructedNorm.length >= LEADING_ANCHOR_MAX_CHARS) break;
  }

  if (firstOrigMarkerIdx === -1 || reconstructedNorm.length < LEADING_ANCHOR_MIN_CHARS) {
    return { markers, restored: false };
  }

  const anchor = reconstructedNorm.slice(0, LEADING_ANCHOR_MAX_CHARS);
  let normIdx = normalizedOriginal.indexOf(anchor);
  let matchedLen = anchor.length;

  if (normIdx === -1 && anchor.length > 16) {
    const shorter = anchor.slice(0, 16);
    normIdx = normalizedOriginal.indexOf(shorter);
    matchedLen = shorter.length;
  }

  if (normIdx <= 0) {
    return { markers, restored: false };
  }

  const origPos = origIndices[normIdx];
  if (origPos === undefined || origPos <= 0) {
    return { markers, restored: false };
  }

  // 短锚点（<= 16 字符，含 16 字符降级锚点）时要求在原文开头合理窗口内且无多处歧义，避免误匹配
  if (matchedLen <= 16) {
    const secondHit = normalizedOriginal.indexOf(anchor.slice(0, matchedLen), normIdx + 1);
    if (origPos > SHORT_ANCHOR_MAX_ORIG_OFFSET || secondHit !== -1) {
      return { markers, restored: false };
    }
  }

  const missingPrefix = originalText.slice(0, origPos);
  if (!missingPrefix.trim()) {
    return { markers, restored: false };
  }

  const next = markers.slice();
  const target = next[firstOrigMarkerIdx];
  if (target && target.type === 'text') {
    next[firstOrigMarkerIdx] = {
      ...target,
      content: joinPrefixAndContent(missingPrefix, target.content),
    };
  } else {
    next.splice(firstOrigMarkerIdx, 0, {
      type: 'text',
      content: missingPrefix,
      isComplete: true,
    });
  }
  return { markers: next, restored: true };
}

function buildBigramSet(normalized: string): Set<string> {
  const bigrams = new Set<string>();
  const chars = Array.from(normalized);
  for (let i = 0; i < chars.length - 1; i += 1) {
    bigrams.add(chars[i] + chars[i + 1]);
  }
  return bigrams;
}

function bigramContainment(normalizedSegment: string, originalBigrams: Set<string>): number {
  const chars = Array.from(normalizedSegment);
  if (chars.length < 2) return 1;
  let hits = 0;
  const total = chars.length - 1;
  for (let i = 0; i < total; i += 1) {
    if (originalBigrams.has(chars[i] + chars[i + 1])) {
      hits += 1;
    }
  }
  return hits / total;
}

/**
 * 将纯文本按段落换行及句末标点切分为保序片段（拼接后与原串逐字一致）。
 */
function splitPreservingSentences(text: string): string[] {
  const result: string[] = [];
  // 先按换行保留段落边界
  const lineParts = text.split(/(\n+)/);
  for (const part of lineParts) {
    if (!part) continue;
    if (/^\n+$/.test(part)) {
      result.push(part);
      continue;
    }
    // 按中英文句末标点切分，保留句末标点与紧随的右引号/括号/空格
    const sentenceRegex = /[^。！？!?.]+(?:[。！？!?]+[”’」》"'）)\]]*\s*|\.(?=\s|$)[”’」》"'）)\]]*\s*|\.+|$)/g;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    while ((match = sentenceRegex.exec(part)) !== null) {
      if (match[0].length === 0) {
        sentenceRegex.lastIndex += 1;
        continue;
      }
      if (match.index > lastIndex) {
        result.push(part.slice(lastIndex, match.index));
      }
      result.push(match[0]);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < part.length) {
      result.push(part.slice(lastIndex));
    }
  }
  return result;
}

function pushText(target: StreamingMarker[], content: string): void {
  if (!content) return;
  const last = target[target.length - 1];
  if (last && last.type === 'text') {
    last.content += content;
  } else {
    target.push({ type: 'text', content, isComplete: true });
  }
}

/**
 * 核验批注流中的 `text` 片段是否源自学生实际提交的 `originalText`。
 * 未提供 `originalText`（如纯图作文或历史兼容调用）时原样返回。
 */
export function reconcileMarkersWithOriginal(
  markers: StreamingMarker[],
  originalText?: string | null,
): StreamingMarker[] {
  if (!originalText || !originalText.trim()) return markers;
  const verified = restoreVerifiedText(markers, originalText);
  if (verified !== markers) return verified;
  const { normalized: normalizedOriginal, origIndices } = normalizeWithIndexMap(originalText);
  if (Array.from(normalizedOriginal).length < MIN_CHECK_CHARS) return markers;

  const originalBigrams = buildBigramSet(normalizedOriginal);
  const reconciled: StreamingMarker[] = [];
  let changed = false;

  for (const marker of markers) {
    if (marker.type !== 'text' || !marker.content) {
      reconciled.push(marker);
      continue;
    }

    const segments = splitPreservingSentences(marker.content);
    for (const seg of segments) {
      if (!seg) continue;
      if (/^\s+$/.test(seg)) {
        pushText(reconciled, seg);
        continue;
      }
      const norm = normalizeForMatch(seg);
      const normChars = Array.from(norm).length;
      if (
        normChars < MIN_CHECK_CHARS
        || normalizedOriginal.includes(norm)
        || bigramContainment(norm, originalBigrams) >= ORIGINAL_CONTAINMENT_THRESHOLD
      ) {
        pushText(reconciled, seg);
        continue;
      }

      // 识别为模型私自补充的未提交文本：保留前后空白为 text，正文转为建议补充 (ins)
      const leadingWs = seg.match(/^\s+/)?.[0] ?? '';
      const trailingWs = seg.match(/\s+$/)?.[0] ?? '';
      const core = seg.slice(leadingWs.length, seg.length - trailingWs.length);
      if (!core) {
        pushText(reconciled, seg);
        continue;
      }
      changed = true;
      if (leadingWs) pushText(reconciled, leadingWs);
      reconciled.push({
        type: 'ins',
        content: core,
        inferredInsertion: true,
        isComplete: true,
      });
      if (trailingWs) pushText(reconciled, trailingWs);
    }
  }

  const base = changed ? reconciled : markers;
  const prefixRestored = restoreMissingLeadingPrefix(
    base,
    originalText,
    normalizedOriginal,
    origIndices,
  );
  if (prefixRestored.restored) return prefixRestored.markers;
  return base;
}
