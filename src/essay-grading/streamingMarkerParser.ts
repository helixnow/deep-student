/**
 * 流式标记解析器 - 支持增量解析不完整的标记符
 * 
 * 核心思路：
 * 1. 维护一个"已确认完成"的片段列表
 * 2. 维护一个"待处理"缓冲区（可能包含不完整的标记）
 * 3. 每次新数据到达时，尝试从缓冲区中解析出完整的标记
 */

import type { GradeCode } from './types';
import type { ErrorType } from './markerTypes';
import { reconcileMarkersWithOriginal } from './reconcileAnnotatedMarkers';

export type MarkerType = 'del' | 'ins' | 'replace' | 'note' | 'good' | 'err' | 'text' | 'pending';

export interface StreamingMarker {
  type: MarkerType;
  content: string;
  /** 仅普通文本保留清理 Markdown 前的值，供提交稿逐字核验，不直接用作显示或写回。 */
  verbatimText?: string;
  // del
  reason?: string;
  // replace
  oldText?: string;
  newText?: string;
  // note
  comment?: string;
  // err（词汇表见 markerTypes.ErrorType，与后端 MARKER_INSTRUCTIONS 一致）
  errorType?: ErrorType;
  explanation?: string;
  /** 由原文核验识别出的 AI 补充段落（非学生提交原文，视觉上按建议补充区分） */
  inferredInsertion?: boolean;
  // 标记是否完整
  isComplete: boolean;
}

/**
 * 评分解析结果（类型真相源）。
 * markerParser 的 ParsedScore 从这里 re-export，ScoreCard 等消费方应从本模块导入。
 */
export interface ParsedScore {
  total: number;
  maxTotal: number;
  /** 等级代码，使用 essay_grading:score.grade.{code} 获取本地化文案 */
  grade: GradeCode;
  dimensions: DimensionScore[];
  isComplete: boolean;
}

export interface DimensionScore {
  name: string;
  score: number;
  maxScore: number;
  comment?: string;
}

/** 润色提升项 */
export interface PolishItem {
  original: string;
  polished: string;
}

const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * 解码属性值里的 XML 实体：模型按 XML 写属性时会把 & 写成 &amp;
 *（如雅思维度「Grammatical Range &amp; Accuracy」），不解码会原样显示在雷达图上。
 * 只认标准命名实体与数字实体，其余 & 保持原样。
 */
export function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
    if (dec || hex) {
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return XML_NAMED_ENTITIES[String(name).toLowerCase()] ?? match;
  });
}

/**
 * 宽松提取属性值：
 * 允许属性值内部出现同种引号字符（例如：text="包含 "引号" 的内容"）。
 * 结束引号判定：后续是空白+下一个属性，或字符串结束。返回值已解码 XML 实体。
 */
export function extractAttributeValue(attrs: string, attrName: string): string | undefined {
  // (?:^|\s) 边界防止匹配到其他属性名的后缀（如 old 误匹配 bold）
  const attrStartRegex = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(['"])`, 'i');
  const startMatch = attrStartRegex.exec(attrs);
  if (!startMatch || startMatch.index == null) {
    // 兼容无引号数值属性（如 total=46 max=60）
    const unquotedRegex = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*([^\\s"'=<>` + '`' + `/]+)`, 'i');
    const unquotedMatch = unquotedRegex.exec(attrs);
    return unquotedMatch?.[1] ? decodeXmlEntities(unquotedMatch[1]) : undefined;
  }

  const quoteChar = startMatch[1];
  const valueStart = startMatch.index + startMatch[0].length;

  for (let i = valueStart; i < attrs.length; i += 1) {
    if (attrs[i] !== quoteChar) continue;
    const tail = attrs.slice(i + 1);
    if (/^\s*$/.test(tail) || /^\s+[A-Za-z_][\w:.-]*\s*=/.test(tail)) {
      return decodeXmlEntities(attrs.slice(valueStart, i));
    }
  }

  const rest = attrs.slice(valueStart).trim();
  return rest ? decodeXmlEntities(rest) : undefined;
}

/**
 * 剥离嵌套在标记内容中的其他标记标签（保留内层文本）。
 * LLM 违反"标记不嵌套"约定时，避免原始 XML 标签泄漏到 UI/导出文本。
 */
const NESTED_MARKER_TAG_REGEX = /<\/?(?:del|ins|note|good|err)\b[^>]*>|<replace\b[^>]*\/?>/gi;

export function stripNestedMarkerTags(content: string): string {
  if (!content || !content.includes('<')) return content;
  return content.replace(NESTED_MARKER_TAG_REGEX, '');
}

/**
 * 流式解析结果
 */
export interface StreamingParseResult {
  markers: StreamingMarker[];
  pendingText: string; // 未能确定的尾部文本
  score: ParsedScore | null;
  /** 流式中 <score> 已开始但未闭合：评分段整体不进正文，由渲染层显示「评分中」占位 */
  scorePending: boolean;
  /** 润色提升段落 */
  polishItems: PolishItem[];
  /** 参考范文段落（纯文本） */
  modelEssay: string | null;
}

// ============================================================================
// 不完整标记检测
// ============================================================================

/**
 * wire 协议的已知标签名（不含 polish-item/original/polished：
 * 它们只出现在 section 内部，进入本检测前 section 已被剥离）
 */
const KNOWN_TAG_NAMES = [
  'del',
  'ins',
  'replace',
  'note',
  'good',
  'err',
  'score',
  'dim',
  'section-polish',
  'section-model-essay',
];

/**
 * 判断以 '<' 开头的片段是否可能是一个已知标记的开始。
 * 正文中的裸 '<'（如 "a < b"、"<3"）返回 false，不进入 pending。
 */
function couldBeMarkerStart(fragment: string): boolean {
  let rest = fragment.slice(1);
  if (rest.startsWith('/')) rest = rest.slice(1);

  const nameMatch = rest.match(/^[a-zA-Z-]*/);
  const name = (nameMatch ? nameMatch[0] : '').toLowerCase();
  const boundaryChar = rest.charAt(name.length);

  if (boundaryChar === '') {
    // 标签名可能在 chunk 边界被截断（如 "<sec"），按前缀判断
    return KNOWN_TAG_NAMES.some((tag) => tag.startsWith(name));
  }
  // 名字后已有边界字符时必须精确匹配已知标签名
  if (/[\s>/]/.test(boundaryChar)) return KNOWN_TAG_NAMES.includes(name);
  return false;
}

/**
 * 向前回溯的最大距离：超过该距离仍未闭合的标签视为模型输出错误而非 chunk 边界，
 * 不再无限扩大 pending 区（同时限定回溯扫描的开销）。
 */
const MAX_PENDING_LOOKBEHIND = 3000;

/**
 * 在 before 之前查找 tagName 的开始标签位置，要求标签名后是合法边界字符，
 * 避免 `</err>` 误与正文中的 `<errata` 等同前缀词配对。
 */
function findPairedOpenTagBefore(lower: string, tagName: string, before: number): number {
  const token = `<${tagName}`;
  let searchFrom = before;
  while (searchFrom >= 0) {
    const pos = lower.lastIndexOf(token, searchFrom);
    if (pos === -1) return -1;
    const boundary = lower.charAt(pos + token.length);
    if (boundary === '' || /[\s>/]/.test(boundary)) return pos;
    searchFrom = pos - 1;
  }
  return -1;
}

/**
 * 检查文本末尾是否有不完整的标记，返回 pending 起始位置（-1 表示无）。
 *
 * 从尾部向前扫描 '<'：
 * - 正文裸 '<'（如 "a < b"）不是标记开始，跳过；
 * - 未闭合的已知开始标签把 pending 起点前移到该标签处；
 * - 完整闭合的结束标签直接跳到其配对的开始标签之前继续扫描，
 *   这样外层未闭合标签内已完成的内层标记（如流式中的 <score><dim>…</dim><dim…）
 *   不会截断 pending 判定。
 */
function findIncompleteMarkerStart(text: string): number {
  const lower = text.toLowerCase();
  let best = -1;
  let searchEnd = text.length;

  while (searchEnd > 0) {
    const openPos = text.lastIndexOf('<', searchEnd - 1);
    if (openPos === -1) break;
    if (text.length - openPos > MAX_PENDING_LOOKBEHIND) break;
    searchEnd = openPos;

    const fragment = text.slice(openPos);
    // 正文裸 '<'：跳过，继续向前找
    if (!couldBeMarkerStart(fragment)) continue;

    const headEnd = fragment.indexOf('>');
    if (headEnd === -1) {
      // 结束标签片段（如 "</de"）：其配对的开始标签在更前面，继续向前扫描，
      // 由那个未闭合的开始标签决定 pending 起点，避免开始标签留在确认区导致原始标签泄漏
      if (fragment.startsWith('</')) continue;
      // 开始标签头尚未接收完整
      best = openPos;
      continue;
    }

    const head = fragment.slice(0, headEnd + 1);
    // 自闭合标签（<replace .../>）自身完整，继续检查更前面的内容
    if (/\/\s*>$/.test(head)) continue;

    if (head.startsWith('</')) {
      // 完整的结束标签：跳到其配对的开始标签之前（协议无同名嵌套，取最近的同名开始标签）
      const closeNameMatch = head.match(/^<\/([a-zA-Z][a-zA-Z-]*)/);
      const tagName = closeNameMatch ? closeNameMatch[1].toLowerCase() : '';
      const pairedOpen = tagName ? findPairedOpenTagBefore(lower, tagName, openPos) : -1;
      if (pairedOpen === -1) break; // 孤儿结束标签，此前内容视为已稳定
      searchEnd = pairedOpen;
      continue;
    }

    // 普通开始标签：检查对应结束标签是否已到达
    const openNameMatch = head.match(/^<([a-zA-Z][a-zA-Z-]*)/);
    if (openNameMatch) {
      const closeTag = `</${openNameMatch[1].toLowerCase()}>`;
      if (lower.indexOf(closeTag, openPos) === -1) {
        best = openPos;
        continue;
      }
    }
    // 该开始标签已被后方结束标签闭合，之前的内容视为已稳定
    break;
  }

  return best;
}

// ============================================================================
// 完整标记解析（正则预编译，避免每次调用重建）
// ============================================================================

const DEL_REGEX = /<del(?:\s+([\s\S]*?))?>([\s\S]*?)<\/del>/gi;
const INS_REGEX = /<ins>([\s\S]*?)<\/ins>/gi;
// 禁止跨越下一个 <replace 标签头，避免缺 '/' 的畸形 <replace ...> 吞掉后续正文直至下一个 />
const REPLACE_REGEX = /<replace\s+((?:(?!<replace\b)[\s\S])*?)\/>/gi;
// 畸形容错：<replace ...>（缺 '/'）成对形式与仅开始标签形式。
// 成对形式的内文限定为不含 '<'，避免与远处的孤儿 </replace> 误配而吞掉中间的合法标记
const REPLACE_MALFORMED_PAIRED_REGEX = /<replace\b([^>]*[^/\s])\s*>([^<]*)<\/replace>/gi;
const REPLACE_MALFORMED_OPEN_REGEX = /<replace\b([^>]*)>/gi;
const NOTE_REGEX = /<note\s+([\s\S]*?)>([\s\S]*?)<\/note>/gi;
const GOOD_REGEX = /<good(?:\s+([\s\S]*?))?>([\s\S]*?)<\/good>/gi;
const ERR_REGEX = /<err\s+([\s\S]*?)>([\s\S]*?)<\/err>/gi;

function buildReplaceMarker(attrs: string): StreamingMarker {
  const oldText = extractAttributeValue(attrs, 'old');
  const newText = extractAttributeValue(attrs, 'new');
  return {
    type: 'replace',
    content: `${oldText ?? ''} → ${newText ?? ''}`,
    oldText,
    newText,
    reason: extractAttributeValue(attrs, 'reason'),
    isComplete: true,
  };
}

/**
 * 解析完整的标记
 */
function parseCompleteMarkers(text: string): { markers: StreamingMarker[], remaining: string } {
  const markers: StreamingMarker[] = [];

  // 收集所有匹配
  interface MatchInfo {
    index: number;
    length: number;
    marker: StreamingMarker;
  }
  
  const allMatches: MatchInfo[] = [];
  
  // 解析各类标记
  // del
  let match;
  DEL_REGEX.lastIndex = 0;
  while ((match = DEL_REGEX.exec(text)) !== null) {
    allMatches.push({
      index: match.index,
      length: match[0].length,
      marker: {
        type: 'del',
        content: stripNestedMarkerTags(match[2]),
        reason: extractAttributeValue(match[1] || '', 'reason'),
        isComplete: true,
      },
    });
  }
  
  // ins
  INS_REGEX.lastIndex = 0;
  while ((match = INS_REGEX.exec(text)) !== null) {
    allMatches.push({
      index: match.index,
      length: match[0].length,
      marker: {
        type: 'ins',
        content: stripNestedMarkerTags(match[1]),
        isComplete: true,
      },
    });
  }
  
  // replace（规范的自闭合形式）
  REPLACE_REGEX.lastIndex = 0;
  while ((match = REPLACE_REGEX.exec(text)) !== null) {
    allMatches.push({
      index: match.index,
      length: match[0].length,
      marker: buildReplaceMarker(match[1] || ''),
    });
  }

  // replace 畸形容错 1：<replace old new reason>原文</replace>（缺 '/' 的成对形式）
  REPLACE_MALFORMED_PAIRED_REGEX.lastIndex = 0;
  while ((match = REPLACE_MALFORMED_PAIRED_REGEX.exec(text)) !== null) {
    const attrs = match[1] || '';
    const marker = buildReplaceMarker(attrs);
    // 属性缺失时不产出标记，安全降级为原样文本
    if (marker.oldText === undefined && marker.newText === undefined) continue;
    allMatches.push({ index: match.index, length: match[0].length, marker });
  }

  // replace 畸形容错 2：<replace old new reason>（缺 '/' 且无结束标签）
  REPLACE_MALFORMED_OPEN_REGEX.lastIndex = 0;
  while ((match = REPLACE_MALFORMED_OPEN_REGEX.exec(text)) !== null) {
    const attrs = match[1] || '';
    // 规范自闭合形式已由 REPLACE_REGEX 处理
    if (attrs.trimEnd().endsWith('/')) continue;
    const marker = buildReplaceMarker(attrs);
    if (marker.oldText === undefined && marker.newText === undefined) continue;
    // 若同起点存在更长的成对畸形匹配，排序阶段"同起点更长优先"会让本匹配被跳过
    allMatches.push({ index: match.index, length: match[0].length, marker });
  }
  
  // note
  NOTE_REGEX.lastIndex = 0;
  while ((match = NOTE_REGEX.exec(text)) !== null) {
    allMatches.push({
      index: match.index,
      length: match[0].length,
      marker: {
        type: 'note',
        content: stripNestedMarkerTags(match[2]),
        comment: extractAttributeValue(match[1] || '', 'text'),
        isComplete: true,
      },
    });
  }
  
  // good
  GOOD_REGEX.lastIndex = 0;
  while ((match = GOOD_REGEX.exec(text)) !== null) {
    const attrs = match[1] || '';
    const comment =
      extractAttributeValue(attrs, 'reason') ||
      extractAttributeValue(attrs, 'comment') ||
      extractAttributeValue(attrs, 'explanation') ||
      extractAttributeValue(attrs, 'text');
    allMatches.push({
      index: match.index,
      length: match[0].length,
      marker: {
        type: 'good',
        content: stripNestedMarkerTags(match[2]),
        ...(comment ? { comment } : {}),
        isComplete: true,
      },
    });
  }
  
  // err (supports both attribute orders: type/explanation or explanation/type, plus optional fix/new/suggestion)
  ERR_REGEX.lastIndex = 0;
  while ((match = ERR_REGEX.exec(text)) !== null) {
    const attrs = match[1] || '';
    const extractedType = extractAttributeValue(attrs, 'type');
    const errFix =
      extractAttributeValue(attrs, 'fix') ||
      extractAttributeValue(attrs, 'new') ||
      extractAttributeValue(attrs, 'suggestion');
    allMatches.push({
      index: match.index,
      length: match[0].length,
      marker: {
        type: 'err',
        content: stripNestedMarkerTags(match[2]),
        errorType: (extractedType || 'grammar') as StreamingMarker['errorType'],
        explanation: extractAttributeValue(attrs, 'explanation'),
        newText: errFix || undefined,
        isComplete: true,
      },
    });
  }
  
  // 按位置排序；同起点时优先更长的匹配（与 markerParser 语义一致：外层标记优先于嵌套/局部匹配）
  allMatches.sort((a, b) => a.index - b.index || b.length - a.length);
  
  // 构建结果，处理重叠
  let processedTo = 0;
  for (const matchInfo of allMatches) {
    // 跳过与已处理区间重叠的匹配（如嵌套在 note 内部的 good）。
    // 被跳过匹配中超出已处理区间的尾部内容仍会落入后续的普通文本切片，
    // 交错场景下最多降级为原样文本显示，不会丢失内容。
    if (matchInfo.index < processedTo) {
      continue;
    }
    
    // 添加标记前的普通文本
    if (matchInfo.index > processedTo) {
      const textBefore = text.slice(processedTo, matchInfo.index);
      if (textBefore) {
        markers.push({ type: 'text', content: textBefore, isComplete: true });
      }
    }
    
    markers.push(matchInfo.marker);
    processedTo = matchInfo.index + matchInfo.length;
  }
  
  // 剩余文本
  const remaining = text.slice(processedTo);
  
  return { markers, remaining };
}

/**
 * 确认区增量解析缓存。
 *
 * 流式过程中确认区（pending 之前的文本）只会向前增长且已消费的前缀不可变
 * （未闭合的已知标签被 pending 屏蔽在确认区之外），因此可以缓存
 * "已消费前缀 → 已解析标记"，每个 chunk 只对新增后缀跑正则，
 * 避免全文 O(n²) 重扫。前缀不匹配（score/section 移除导致文本回缩、
 * 切换会话等）时自动回退全量解析并重建缓存。
 */
interface ConfirmedParseCache {
  consumedPrefix: string;
  markers: StreamingMarker[];
}

let confirmedParseCache: ConfirmedParseCache | null = null;

function parseConfirmedMarkers(
  text: string,
  allowIncremental: boolean
): { markers: StreamingMarker[]; remaining: string } {
  if (!allowIncremental) {
    confirmedParseCache = null;
    return parseCompleteMarkers(text);
  }

  const cache = confirmedParseCache;
  if (cache && cache.consumedPrefix.length > 0 && text.startsWith(cache.consumedPrefix)) {
    const suffix = text.slice(cache.consumedPrefix.length);
    const { markers: suffixMarkers, remaining } = parseCompleteMarkers(suffix);
    const consumed = suffix.length - remaining.length;
    const merged = cache.markers.concat(suffixMarkers);
    if (consumed > 0) {
      confirmedParseCache = {
        consumedPrefix: text.slice(0, cache.consumedPrefix.length + consumed),
        markers: merged.slice(),
      };
    }
    return { markers: merged, remaining };
  }

  const { markers, remaining } = parseCompleteMarkers(text);
  const consumed = text.length - remaining.length;
  confirmedParseCache = {
    consumedPrefix: text.slice(0, consumed),
    markers: markers.slice(),
  };
  return { markers, remaining };
}

// ============================================================================
// 评分解析
// ============================================================================

const SCORE_REGEX = /<score\b([^>]*)>([\s\S]*?)<\/score>/gi;
// 评语惰性匹配到 </dim>，允许评语中出现 '<'（如 "a < b"），并兼容自闭合 <dim .../>
const DIM_REGEX = /<dim\b([^>]*?)(?:\/>|>([\s\S]*?)<\/dim>)/gi;

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(value, max));

function finalizeParsedScore(
  total: number,
  maxTotal: number,
  dimensions: DimensionScore[],
): ParsedScore | null {
  if (!Number.isFinite(maxTotal) || maxTotal <= 0 || !Number.isFinite(total)) return null;
  const safeTotal = clamp(total, 0, maxTotal);

  let finalTotal = safeTotal;
  if (dimensions.length >= 2) {
    const dimsMaxSum = dimensions.reduce((sum, dim) => sum + dim.maxScore, 0);
    const dimSum = dimensions.reduce((sum, dim) => sum + dim.score, 0);
    if (Math.abs(dimsMaxSum - maxTotal) < 0.01 && Math.abs(dimSum - safeTotal) > 0.5) {
      finalTotal = clamp(dimSum, 0, maxTotal);
    }
  }

  const percentage = (finalTotal / maxTotal) * 100;
  let grade: GradeCode;
  if (percentage >= 90) {
    grade = 'excellent';
  } else if (percentage >= 75) {
    grade = 'good';
  } else if (percentage >= 60) {
    grade = 'pass';
  } else {
    grade = 'fail';
  }

  return { total: finalTotal, maxTotal, grade, dimensions, isComplete: true };
}

function parseJsonFallbackScore(text: string): ParsedScore | null {
  const candidates: string[] = [];
  const fencedRegex = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/gi;
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(text)) !== null) {
    if (match[1]) candidates.push(match[1]);
  }
  const bareRegex = /\{[^{}]*"total"\s*:\s*[-+]?\d[\s\S]*?\}(?:\s*)$/g;
  while ((match = bareRegex.exec(text)) !== null) {
    candidates.push(match[0]);
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const obj = JSON.parse(candidates[i]) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const total = Number(obj.total ?? obj.overall_score ?? obj.score);
      const maxTotal = Number(obj.max ?? obj.max_total ?? obj.maxTotal);
      if (!Number.isFinite(total) || !Number.isFinite(maxTotal) || maxTotal <= 0) continue;
      const dimensions: DimensionScore[] = [];
      if (Array.isArray(obj.dimensions)) {
        for (const item of obj.dimensions) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const name = typeof rec.name === 'string' ? rec.name.trim() : '';
          const score = Number(rec.score);
          const maxScore = Number(rec.max ?? rec.max_score ?? rec.maxScore);
          if (name && Number.isFinite(score) && Number.isFinite(maxScore) && maxScore > 0) {
            dimensions.push({
              name,
              score: clamp(score, 0, maxScore),
              maxScore,
              comment: typeof rec.comment === 'string' && rec.comment.trim() ? rec.comment.trim() : undefined,
            });
          }
        }
      }
      const finalized = finalizeParsedScore(total, maxTotal, dimensions);
      if (finalized) return finalized;
    } catch {
      // 忽略非法 JSON
    }
  }
  return null;
}

function parseMarkdownFallbackScore(text: string): ParsedScore | null {
  const tail = text.slice(Math.max(0, text.length - 2000));
  const patterns: readonly RegExp[] = [
    /(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*\*)?(?:总分|综合评分|总评得分|得分|最终得分|Total\s*Score|Overall\s*(?:Score|Band)|Final\s*Score)(?:\*\*)?\s*[：:]\s*\*{0,2}(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\*{0,2}/gim,
    /(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*\*)?(?:总分|综合评分|最终得分)(?:\*\*)?\s*[：:]\s*\*{0,2}(\d+(?:\.\d+)?)\s*分?\s*[（(]\s*满分\s*(\d+(?:\.\d+)?)\s*分?\s*[）)]/gim,
  ];
  let total: number | null = null;
  let maxTotal: number | null = null;
  for (const regex of patterns) {
    let m: RegExpExecArray | null;
    while ((m = regex.exec(tail)) !== null) {
      const t = parseFloat(m[1] ?? '');
      const mx = parseFloat(m[2] ?? '');
      if (Number.isFinite(t) && Number.isFinite(mx) && mx > 0) {
        total = t;
        maxTotal = mx;
      }
    }
  }
  if (total === null || maxTotal === null) return null;
  return finalizeParsedScore(total, maxTotal, []);
}

/**
 * 解析评分。
 * - 多个 <score> 时取最后一个（与后端 pipeline.parseScoreFromResult 对齐）
 * - <score> 与 <dim> 属性均支持任意顺序（逐属性提取）
 * - 超满分统一 clamp 到 max（与后端一致），total 与 dim 都 clamp
 * - 求和制多维度（dimensions.length >= 2 且各维满分之和等于 maxTotal）且与总分差超过 0.5 时以维度之和为准
 * - 完成态下兼容未闭合 <score>、JSON 评分块、Markdown 总分汇总（绝不编造分数）
 *
 * 供 markerParser.parseScore 复用（统一实现，避免双份逻辑漂移）。
 */
export function parseScoreFromText(
  text: string,
  options?: { allowFallback?: boolean },
): ParsedScore | null {
  SCORE_REGEX.lastIndex = 0;
  let scoreMatch: RegExpExecArray | null = null;
  let candidate: RegExpExecArray | null;
  while ((candidate = SCORE_REGEX.exec(text)) !== null) {
    scoreMatch = candidate;
  }

  const scoreAttrs: string | null = scoreMatch ? (scoreMatch[1] ?? '') : null;
  const dimsContent: string = scoreMatch ? (scoreMatch[2] ?? '') : '';

  if (scoreAttrs !== null) {
    const total = parseFloat(
      extractAttributeValue(scoreAttrs, 'total') ?? extractAttributeValue(scoreAttrs, 'score') ?? ''
    );
    const maxTotal = parseFloat(
      extractAttributeValue(scoreAttrs, 'max') ?? extractAttributeValue(scoreAttrs, 'max_total') ?? ''
    );

    if (Number.isFinite(maxTotal) && maxTotal > 0 && Number.isFinite(total)) {
      const dimensions: DimensionScore[] = [];
      let dimMatch: RegExpExecArray | null;
      DIM_REGEX.lastIndex = 0;
      while ((dimMatch = DIM_REGEX.exec(dimsContent)) !== null) {
        const dimAttrs = dimMatch[1] ?? '';
        const name = extractAttributeValue(dimAttrs, 'name');
        const score = parseFloat(extractAttributeValue(dimAttrs, 'score') ?? '');
        const maxScore = parseFloat(extractAttributeValue(dimAttrs, 'max') ?? '');
        const comment = (dimMatch[2] ?? extractAttributeValue(dimAttrs, 'comment') ?? '').trim() || undefined;
        if (name && !isNaN(score) && !isNaN(maxScore) && maxScore > 0) {
          dimensions.push({
            name,
            score: clamp(score, 0, maxScore),
            maxScore,
            comment,
          });
        }
      }
      const parsed = finalizeParsedScore(total, maxTotal, dimensions);
      if (parsed) return parsed;
    }
  }

  if (options?.allowFallback) {
    return parseJsonFallbackScore(text) ?? parseMarkdownFallbackScore(text);
  }
  return null;
}

/**
 * 移除评分标签（宽松匹配：不要求属性顺序/存在性，畸形 score 标签也不会泄漏到正文）
 */
export function removeScoreTag(text: string): string {
  return text.replace(/<score\b[^>]*>[\s\S]*?<\/score>/gi, '').trim();
}

// ============================================================================
// 代码块与 Markdown 清理
// ============================================================================

/**
 * 移除代码块中的内容，用占位符替换
 * 返回处理后的文本和代码块内容映射
 */
function extractCodeBlocks(text: string): { cleanText: string; codeBlocks: Map<string, string> } {
  const codeBlocks = new Map<string, string>();
  // 早退：无代码块围栏时跳过替换扫描
  if (!text.includes('```')) {
    return { cleanText: text, codeBlocks };
  }
  let counter = 0;
  
  // 匹配 ```...``` 代码块
  const cleanText = text.replace(/```[\s\S]*?```/g, (match) => {
    const placeholder = `__CODE_BLOCK_${counter++}__`;
    codeBlocks.set(placeholder, match);
    return placeholder;
  });
  
  return { cleanText, codeBlocks };
}

/**
 * 恢复单段文本中的代码块占位符。
 * 用函数形式替换，避免代码块内的 $&、$' 等被当作特殊替换模式。
 */
function restorePlaceholdersInText(content: string, codeBlocks: Map<string, string>): string {
  if (codeBlocks.size === 0 || !content.includes('__CODE_BLOCK_')) return content;
  let restored = content;
  for (const [placeholder, original] of codeBlocks) {
    restored = restored.replace(placeholder, () => original);
  }
  return restored;
}

/**
 * 清理 Markdown 语法（转为纯文本显示）
 */
function cleanMarkdownSyntax(text: string): string {
  return text
    // 移除标题标记 (# ## ### 等)
    .replace(/^#{1,6}\s+/gm, '')
    // 移除水平分隔线 (---, ***, ___)
    .replace(/^(?:---|\*\*\*|___)\s*$/gm, '')
    // 移除引用标记 (> )
    .replace(/^>\s?/gm, '')
    // 移除粗体标记
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    // 移除斜体标记
    .replace(/\*([^*]+)\*/g, '$1')
    // 移除代码块标记符（但保留内容）
    .replace(/```\w*\n?/g, '')
    // 移除行内代码标记
    .replace(/`([^`]+)`/g, '$1')
    // 移除无序列表标记 (- item, * item, + item)
    .replace(/^[\t ]*[-*+]\s+/gm, '')
    // 移除有序列表标记 (1. item, 2. item)
    .replace(/^[\t ]*\d+\.\s+/gm, '');
}

/**
 * 后处理单个标记：恢复代码块占位符（所有类型的 content），
 * 并对普通文本清理 Markdown 语法。
 * 以标记对象身份做 WeakMap 记忆化——增量解析缓存复用的旧标记
 * 无需每个 chunk 重复跑正则（同一对象 ⇒ 同一源文本 ⇒ 同一结果）。
 */
const decoratedMarkerCache = new WeakMap<StreamingMarker, StreamingMarker>();

function decorateMarker(marker: StreamingMarker, codeBlocks: Map<string, string>): StreamingMarker {
  if (!marker.content) return marker;
  const cached = decoratedMarkerCache.get(marker);
  if (cached) return cached;

  const literal = restorePlaceholdersInText(marker.content, codeBlocks);
  const content = marker.type === 'text' ? cleanMarkdownSyntax(literal) : literal;
  const decorated = content !== literal
    ? { ...marker, content, verbatimText: literal }
    : content === marker.content ? marker : { ...marker, content };
  decoratedMarkerCache.set(marker, decorated);
  return decorated;
}

// ============================================================================
// 流式解析主函数
// ============================================================================

/**
 * 单槽结果缓存：同一帧内多个组件用相同输入调用时直接复用结果，
 * 避免长文全量重解析的重复开销（结果视为不可变，可安全共享引用）。
 */
let lastParseCache: { text: string; isComplete: boolean; result: StreamingParseResult } | null = null;

/**
 * 流式解析主函数
 * 
 * @param text 当前累积的全部文本
 * @param isComplete 流式是否已完成
 */
export function parseStreamingContent(text: string, isComplete: boolean): StreamingParseResult {
  if (
    lastParseCache &&
    lastParseCache.isComplete === isComplete &&
    lastParseCache.text === text
  ) {
    return lastParseCache.result;
  }
  const result = doParseStreamingContent(text, isComplete);
  lastParseCache = { text, isComplete, result };
  return result;
}

/** 总览与逐句视图共用同一份校验结果，保留原始解析缓存供其他提交稿复用。 */
export function parseGradingResult(text: string, isComplete: boolean, originalText?: string | null): StreamingParseResult {
  const parsed = parseStreamingContent(text, isComplete);
  if (!isComplete || !originalText?.trim()) return parsed;
  const markers = reconcileMarkersWithOriginal(parsed.markers, originalText);
  return markers === parsed.markers ? parsed : { ...parsed, markers };
}

function doParseStreamingContent(text: string, isComplete: boolean): StreamingParseResult {
  // 1. 提取代码块，避免解析代码块内的标记
  const { cleanText, codeBlocks } = extractCodeBlocks(text);
  
  // 2. 先尝试解析评分（多个时取最后一个，优先正文内，完成态兼容代码围栏包裹的 <score>/JSON 与 Markdown 汇总）
  let score = parseScoreFromText(cleanText, { allowFallback: isComplete });
  if (!score && isComplete && codeBlocks.size > 0) {
    score = parseScoreFromText(text, { allowFallback: true });
    if (score) {
      // 移除仅包含评分标签的代码块，避免原始 XML <score> 泄漏到正文
      for (const [placeholder, original] of codeBlocks) {
        if (/^```(?:xml|html|json)?\s*<score\b[\s\S]*?<\/score>\s*```$/i.test(original.trim())) {
          codeBlocks.set(placeholder, '');
        }
      }
    }
  }
  
  // 3. 移除评分标签和 section 标签后处理剩余内容。
  //    孤儿 </score> 直接清除；未闭合的 <score 块整体剥离：流式中评分段与
  //    section 一样不进正文（否则各维度评语会以待定灰字接在正文后面），
  //    流已结束时说明流被截断，同样不能让原始标签泄漏进正文
  let contentWithoutScore = removeSectionTags(removeScoreTag(cleanText))
    .replace(/<\/score>/gi, '');
  const unclosedScore = /<score\b[\s\S]*$/i;
  const hasUnclosedScore = unclosedScore.test(contentWithoutScore);
  if (hasUnclosedScore) {
    contentWithoutScore = contentWithoutScore.replace(unclosedScore, '').trimEnd();
  }
  const scorePending = hasUnclosedScore && !isComplete;
  
  // 4. 查找不完整标记的起始位置
  const incompleteStart = isComplete ? -1 : findIncompleteMarkerStart(contentWithoutScore);
  
  // 5. 分割确定部分和待定部分
  let confirmedText: string;
  let pendingText: string;
  
  if (incompleteStart === -1) {
    confirmedText = contentWithoutScore;
    pendingText = '';
  } else {
    confirmedText = contentWithoutScore.slice(0, incompleteStart);
    pendingText = contentWithoutScore.slice(incompleteStart);
  }
  
  // 6. 解析确定部分的标记（流式期间走增量缓存，完成态走确定性全量解析）
  const { markers, remaining } = parseConfirmedMarkers(confirmedText, !isComplete);
  
  // 7. 如果有剩余的确定文本，添加为普通文本（step 9 统一清理 Markdown）
  if (remaining) {
    markers.push({ type: 'text', content: remaining, isComplete: true });
  }
  
  // 8. 如果有待定文本，添加为 pending 类型
  if (pendingText) {
    pendingText = restorePlaceholdersInText(pendingText, codeBlocks);
    markers.push({ type: 'pending', content: pendingText, isComplete: false });
  }
  
  // 9. 恢复代码块占位符（所有标记的 content）并清理文本标记中的 Markdown 语法
  const cleanedMarkers = markers.map(marker => decorateMarker(marker, codeBlocks));
  
  // 10. 提取润色提升和参考范文 sections（使用 cleanText 以排除代码块内的误匹配）
  const polishItems = extractPolishItems(cleanText);
  const modelEssay = extractModelEssay(cleanText);

  return { markers: cleanedMarkers, pendingText, score, scorePending, polishItems, modelEssay };
}

// ============================================================================
// Section extractors
// ============================================================================

const POLISH_SECTION_REGEX = /<section-polish>([\s\S]*?)<\/section-polish>/i;
const POLISH_ITEM_REGEX = /<polish-item>\s*<original>([\s\S]*?)<\/original>\s*<polished>([\s\S]*?)<\/polished>\s*<\/polish-item>/gi;
const MODEL_ESSAY_REGEX = /<section-model-essay>([\s\S]*?)<\/section-model-essay>/i;

/**
 * 提取 <section-polish> 中的润色项
 */
function extractPolishItems(text: string): PolishItem[] {
  const sectionMatch = text.match(POLISH_SECTION_REGEX);
  if (!sectionMatch) return [];
  const content = sectionMatch[1];
  const items: PolishItem[] = [];
  let m;
  POLISH_ITEM_REGEX.lastIndex = 0;
  while ((m = POLISH_ITEM_REGEX.exec(content)) !== null) {
    items.push({ original: m[1].trim(), polished: m[2].trim() });
  }
  return items;
}

/**
 * 提取 <section-model-essay> 中的范文文本
 */
function extractModelEssay(text: string): string | null {
  const match = text.match(MODEL_ESSAY_REGEX);
  return match ? match[1].trim() : null;
}

/**
 * 移除 section 标签（用于批注正文视图，避免 section 内容出现在主文中）
 * 开闭标签按标签名配对（反向引用 \1），避免 <section-polish>...</section-model-essay>
 * 这类交错标签被误配整段删除。
 */
export function removeSectionTags(text: string): string {
  // 早退：无 section 标签时跳过三趟替换
  if (!/<\/?section-/i.test(text)) return text.trim();
  return text
    // 完整闭合的 section 标签，开闭标签名必须一致
    .replace(/<section-(polish|model-essay)>[\s\S]*?<\/section-\1>/gi, '')
    // 流式中未闭合的 section 开始标签（含已接收的部分内容）
    .replace(/<section-(?:polish|model-essay)>[\s\S]*$/i, '')
    // 交错/畸形残留的孤儿结束标签
    .replace(/<\/section-(?:polish|model-essay)>/gi, '')
    .trim();
}

/**
 * 判断文本是否包含行内批注标记（不含 score）
 * 用于决定是否使用批注视图渲染，仅当存在 del/ins/replace/note/good/err 时才走批注视图
 */
export function hasInlineMarkers(text: string): boolean {
  const inlineMarkerPattern = /<(del|ins|replace|note|good|err)\b/i;
  return inlineMarkerPattern.test(text);
}

/**
 * 判断文本是否包含评分标记
 */
export function hasScoreMarker(text: string): boolean {
  return /<score\b/i.test(text);
}
