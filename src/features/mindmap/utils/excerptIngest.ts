/**
 * 摘录入图与汇聚中枢（MarginNote 5 式学习流，W08 + C7 §3）纯逻辑：
 * - 摘录载荷 → 节点标题 / 引文 / 区域截图 / 复合摘录槽（distillExcerpt, buildExcerptSlotFromPayload）
 * - 待整理池（Staging Tray）条目构造、转换与跨组件原子拖拽标记
 * - 双热区投放判定：节点中部 60% 合并进当前卡片，外侧边缘新建子卡片（computeNodeDropZone）
 * - 放置位置解析：合并 / 子节点 / 新分支，含深度上限回退（resolveExcerptPlacement）
 * - 划选即入图的确定性落点：选中节点 → 上次摘录上下文 → 专注根 / 根（resolveAutoExcerptParent）
 * - 画布空白处投放的分支插入序号（computeBranchInsertIndex）
 * - 视口安全边距判定：已在可视区内则不移动镜头（isScreenRectWithinViewportInset）
 * - 拖拽进入/离开的深度计数，避免子元素抖动（createExcerptDragDepthTracker）
 * - 分支矿物语义色解析与反向广播（resolveNodeBranchColors + vfs_anchor_edges 元数据同步）
 *
 * 本模块不依赖 React 与插件内核实例，内核能力经 registerMindMapAnchorEdgeSink 注入。
 */

import { nanoid } from 'nanoid';
import {
  DS_EXCERPT_MIME,
  fnv1a64Hex,
  sanitizeExcerptDragPayload,
  type AnchorEdgeUpsertInput,
  type ExcerptDragPayload,
  type MindmapSemanticAnchor,
  type SemanticAnchor,
} from '@/ui-kernel/contracts/interop';
import { StyleRegistry } from '../registry';
import {
  COLORFUL_DARK_PALETTE,
  COLORFUL_LIGHT_PALETTE,
  DARK_SAFE_PALETTE,
  DEFAULT_LIGHT_PALETTE,
  MINIMAL_DARK_PALETTE,
  MINIMAL_LIGHT_PALETTE,
  PAPER_DARK_PALETTE,
  PAPER_LIGHT_PALETTE,
} from '../styles/themes/palettes';
import type {
  MindMapExcerptSlot,
  MindMapExcerptSlotKind,
  MindMapImage,
  MindMapNode,
  MindMapStagingExcerpt,
} from '../types';
import { isSafeImageSrc } from './imageSanitize';
import {
  dedupeSemanticAnchors,
  formatMindMapSourcePill,
  safeSerializeAnchor,
} from './nodeAnchors';
import { getCachedNodeIndex, type NodeIndex } from './node/traverse';

/** 节点标题最大码点数（超出截断并补省略号） */
export const EXCERPT_TITLE_MAX_CODE_POINTS = 72;
/** 摘录原文最大字符数（对齐 interop / nodeAnchors 4000 上限，确保 500 词级长学术摘录零截断） */
export const EXCERPT_QUOTE_MAX_CHARS = 4000;
/** 多摘录批量拖拽扩展 MIME */
export const DS_EXCERPT_BATCH_MIME = 'application/x-deepstudent-excerpts';
export const DS_EXCERPT_BATCH_ALT_MIME = 'application/x-deepstudent-excerpt-batch';
/** 单次批量摘录上限（防御性保护） */
export const MAX_EXCERPT_BATCH_SIZE = 500;
/** 区域截图缩略图默认显示宽度 */
export const EXCERPT_REGION_IMAGE_WIDTH = 220;
/** 视口安全边距（占可视区宽高比例）：新节点落在此内缩矩形内则镜头不动 */
export const EXCERPT_VIEWPORT_INSET_RATIO = 0.12;
/** 同一摘录重复到达的去重窗口（双击 / mouseup 抖动） */
export const AUTO_EXCERPT_DEDUPE_WINDOW_MS = 400;

// ============================================================================
// 文本提炼与复合摘录槽
// ============================================================================

export interface ExcerptSourceRef {
  sourceId: string;
  type: SemanticAnchor['kind'];
  name: string;
  locator: string;
  page?: number;
  anchorUri: string;
  anchor: SemanticAnchor;
}

export interface DistilledExcerpt {
  text: string;
  excerptQuote?: string;
  /** 渐进式长摘录沉淀：完整一字不差原文 + 页码/出处溯源尾注 */
  note?: string;
  /** 结构化页码与来源溯源引用摘要 */
  sourceRef?: ExcerptSourceRef;
  imageAssetId?: string;
  image?: MindMapImage;
}

const CJK_SENTENCE_END_SET = new Set(['。', '！', '？', '；']);
const ASCII_PUNCT_END_SET = new Set(['!', '?', ';']);
const ACADEMIC_ABBREV_SET = new Set([
  'e.g',
  'i.e',
  'et al',
  'etc',
  'cf',
  'vs',
  'v',
  'fig',
  'figs',
  'eq',
  'eqs',
  'thm',
  'lem',
  'prop',
  'cor',
  'def',
  'rem',
  'ex',
  'sec',
  'sect',
  'ch',
  'chap',
  'vol',
  'no',
  'nos',
  'pp',
  'p',
  'dr',
  'prof',
  'mr',
  'mrs',
  'ms',
  'st',
]);
const MAJOR_CLAUSE_BREAK_CHARS = new Set(['：', ':', '—', '；', ';']);
const MINOR_CLAUSE_BREAK_CHARS = new Set(['，', ',', '、', '）', ')']);

function collapseInlineWhitespace(value: string): string {
  return value.replace(/[ \t\f\v\u00a0\u3000]+/g, ' ').trim();
}

/** 规范化摘录正文（供标题提炼与去重指纹使用）：统一换行、压缩行内空白、去掉空行 */
export function normalizeExcerptText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(collapseInlineWhitespace)
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * 提取一字不差的完整摘录原文：仅统一 CRLF 换行符并去除首尾外层空白，
 * 完整保留内部段落空行、缩进、数学公式与标点字符。
 */
export function extractVerbatimExcerptText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim();
}

/** 格式化出处与页码溯源文本，如 "Linear Algebra Done Right (P.218)" 或 "P.218" */
export function formatExcerptProvenance(
  payload: Pick<ExcerptDragPayload, 'anchor' | 'sourceTitle'>,
): string {
  const pill = formatMindMapSourcePill(payload.anchor);
  const title = (payload.sourceTitle ?? payload.anchor.label ?? '').trim();
  if (title && title !== pill) {
    return `${title} (${pill})`;
  }
  return pill;
}

export function buildExcerptSourceRef(payload: ExcerptDragPayload): ExcerptSourceRef {
  const locator = formatMindMapSourcePill(payload.anchor);
  const name = formatExcerptProvenance(payload);
  return {
    sourceId: payload.anchor.resourceId,
    type: payload.anchor.kind,
    name,
    locator,
    ...(payload.anchor.kind === 'pdf' ? { page: payload.anchor.page } : {}),
    anchorUri: payload.anchorUri,
    anchor: payload.anchor,
  };
}

/** 构造完整原文 + 页码溯源的节点备注（保证一字不差包含原文与页码标识） */
export function buildProgressiveExcerptNote(verbatimText: string, provenance: string): string {
  const cleanProv = provenance.trim();
  if (!cleanProv || verbatimText.endsWith(cleanProv)) {
    return verbatimText;
  }
  return `${verbatimText}\n\n\u2014 ${cleanProv}`;
}

function stripLeadingMarkdownDecorators(line: string): string {
  let cleaned = line.trim();
  cleaned = cleaned.replace(/^#{1,6}\s+/, '');
  cleaned = cleaned.replace(/^>\s*/, '');
  return cleaned.trim() || line.trim();
}

function isAbbreviationBeforeDot(prefixBeforeDot: string): boolean {
  const trimmed = prefixBeforeDot.trimEnd();
  if (!trimmed) return false;
  if (/^\d+(?:\.\d+)*$/.test(trimmed)) return true;
  if (/(?:^|\s)[A-Z]$/.test(trimmed)) return true;
  const twoWordMatch = /(?:^|\s)(et\s+al)$/i.exec(trimmed);
  if (twoWordMatch) return true;
  const tokenMatch = /([A-Za-z]+(?:\.[A-Za-z]+)*)$/.exec(trimmed);
  if (!tokenMatch) return false;
  return ACADEMIC_ABBREV_SET.has(tokenMatch[1].toLowerCase());
}

/**
 * 智能提取首句：跳过行内公式 `$...$`、括号内引用 `(cf. p. 218)` 与常见学术缩写 `e.g.` / `Fig. 1.`，
 * 若命中的前缀仅是极短编号标签（如 `Theorem 2.1.`）且后方仍有正文，则继续扫描以涵盖命题主干。
 */
function extractFirstSemanticSentence(line: string): string {
  const cps = Array.from(line);
  let inInlineMath = false;
  let bracketDepth = 0;

  for (let i = 0; i < cps.length; i += 1) {
    const ch = cps[i];
    const prev = i > 0 ? cps[i - 1] : '';
    const next = i + 1 < cps.length ? cps[i + 1] : '';

    if (ch === '$' && prev !== '\\') {
      inInlineMath = !inInlineMath;
      continue;
    }
    if (inInlineMath) continue;

    if (ch === '(' || ch === '[' || ch === '（' || ch === '【') {
      bracketDepth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '）' || ch === '】') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (bracketDepth > 0) continue;

    let isSentenceEnd = false;
    if (CJK_SENTENCE_END_SET.has(ch)) {
      isSentenceEnd = true;
    } else if (ASCII_PUNCT_END_SET.has(ch) && (next === '' || /\s/u.test(next))) {
      isSentenceEnd = true;
    } else if (ch === '.' && (next === '' || /\s/u.test(next))) {
      const prefix = cps.slice(0, i).join('');
      if (!isAbbreviationBeforeDot(prefix)) {
        isSentenceEnd = true;
      }
    }

    if (isSentenceEnd) {
      const candidate = cps.slice(0, i + 1).join('').trim();
      const hasRemainingText = cps.slice(i + 1).join('').trim().length > 0;
      const isShortTheoremPrefix =
        hasRemainingText &&
        i + 1 < 15 &&
        /^(?:(?:theorem|lemma|proposition|corollary|definition|remark|example|claim|proof|step|part|定理|引理|命题|推论|定义|注记|例)\s*[\dA-Za-z.]*|\d+(?:\.\d+)*)[.。：:;；!]$/iu.test(
          candidate,
        );
      if (isShortTheoremPrefix) {
        continue;
      }
      return candidate;
    }
  }
  return line.trim();
}

/**
 * 超长句语义断点截断：当首句仍超过 `max` 码点时，优先在冒号/破折号/分号、逗号/顿号/右括号、
 * 或英文单词空格边界处优雅收束并补省略号，同时避免把未闭合的 `$...$` 行内公式拦腰截断。
 */
export function truncateCodePointsAtSemanticBoundary(value: string, max: number): string {
  const cps = Array.from(value);
  if (cps.length <= max) return value;

  const hardLimit = Math.max(1, max - 1);
  const inMathAt = new Array<boolean>(cps.length).fill(false);
  let mathOpen = false;
  let lastMathOpenIdx = -1;
  for (let i = 0; i < cps.length; i += 1) {
    if (cps[i] === '$' && (i === 0 || cps[i - 1] !== '\\')) {
      mathOpen = !mathOpen;
      if (mathOpen) lastMathOpenIdx = i;
    }
    inMathAt[i] = mathOpen;
  }

  let cutIndex = -1;
  const majorMin = Math.min(18, Math.floor(hardLimit * 0.35));
  for (let i = hardLimit - 1; i >= majorMin; i -= 1) {
    if (inMathAt[i]) continue;
    const ch = cps[i];
    if (MAJOR_CLAUSE_BREAK_CHARS.has(ch)) {
      if ((ch === ':' || ch === ';') && i + 1 < cps.length && !/\s/u.test(cps[i + 1])) {
        continue;
      }
      cutIndex = ch === '—' && i > 0 && cps[i - 1] === '—' ? i - 1 : i;
      break;
    }
  }

  if (cutIndex < 0) {
    const minorMin = Math.min(28, Math.floor(hardLimit * 0.45));
    for (let i = hardLimit - 1; i >= minorMin; i -= 1) {
      if (inMathAt[i]) continue;
      const ch = cps[i];
      if (MINOR_CLAUSE_BREAK_CHARS.has(ch)) {
        if (ch === ',' && i + 1 < cps.length && /\d/.test(cps[i + 1]) && i > 0 && /\d/.test(cps[i - 1])) {
          continue;
        }
        cutIndex = ch === '）' || ch === ')' ? i + 1 : i;
        break;
      }
    }
  }

  if (cutIndex < 0) {
    const wordMin = Math.floor(hardLimit * 0.55);
    for (let i = hardLimit; i >= wordMin; i -= 1) {
      if (!inMathAt[i] && cps[i] === ' ') {
        cutIndex = i;
        break;
      }
    }
  }

  if (cutIndex < 0) {
    if (inMathAt[hardLimit - 1] && lastMathOpenIdx >= Math.floor(hardLimit * 0.6)) {
      cutIndex = lastMathOpenIdx;
    } else {
      cutIndex = hardLimit;
    }
  }

  const prefix = cps
    .slice(0, cutIndex)
    .join('')
    .replace(/[,，、:：;；\-—\s]+$/u, '')
    .trimEnd();
  return `${prefix || cps.slice(0, hardLimit).join('').trimEnd()}\u2026`;
}

/** 首句（或语义断点子句）作为节点标题，超过 72 码点在语义断点处截断并补省略号 */
export function distillExcerptTitle(
  normalized: string,
  maxCodePoints = EXCERPT_TITLE_MAX_CODE_POINTS,
): string {
  const rawFirstLine = normalized.split('\n')[0] ?? '';
  const firstLine = stripLeadingMarkdownDecorators(rawFirstLine);
  const sentence = extractFirstSemanticSentence(firstLine);
  return truncateCodePointsAtSemanticBoundary(sentence || firstLine, maxCodePoints);
}

export function buildExcerptImageAssetId(
  payload: Pick<ExcerptDragPayload, 'imageDataUrl' | 'anchorUri'>,
): string {
  return `img_${fnv1a64Hex(payload.imageDataUrl ?? payload.anchorUri)}`;
}

/**
 * 摘录载荷 → 节点字段（支持渐进式长摘录降噪排版）。
 * - 显式短标题（`options.explicitTitle` 或载荷携带的 `title`）在不超过上限时直接采用；
 * - region-image：标题优先用短说明文字，否则「来源标题 (P.12)」；附 imageAssetId 与安全缩略图；
 * - text / transcript-cue：智能提取首句或语义断点作精炼标题；当完整原文与标题不同时，
 *   将一字不差的完整原文保存至 `excerptQuote`，并将「完整原文 + 页码溯源」沉淀至 `note` / `sourceRef`。
 */
export function distillExcerpt(
  payload: ExcerptDragPayload & { title?: string },
  options: { regionDefaultTitle: string; explicitTitle?: string },
): DistilledExcerpt {
  const rawText = payload.text ?? '';
  const verbatim = extractVerbatimExcerptText(rawText);
  const normalized = normalizeExcerptText(rawText);
  const pill = formatMindMapSourcePill(payload.anchor);
  const provenance = formatExcerptProvenance(payload);
  const sourceRef = buildExcerptSourceRef(payload);
  const fallbackTitle = `${payload.sourceTitle ?? payload.anchor.label ?? options.regionDefaultTitle} (${pill})`;

  const rawExplicitTitle = (options.explicitTitle ?? payload.title ?? '').trim();
  const cleanExplicitTitle = rawExplicitTitle
    ? collapseInlineWhitespace(stripLeadingMarkdownDecorators(rawExplicitTitle))
    : '';
  const validExplicitTitle =
    cleanExplicitTitle && Array.from(cleanExplicitTitle).length <= EXCERPT_TITLE_MAX_CODE_POINTS
      ? cleanExplicitTitle
      : '';

  if (payload.excerptKind === 'region-image') {
    const caption = normalized.replace(/\n/g, ' ');
    const text =
      validExplicitTitle ||
      (caption && Array.from(caption).length <= EXCERPT_TITLE_MAX_CODE_POINTS
        ? caption
        : `${payload.sourceTitle ?? options.regionDefaultTitle} (${pill})`);
    const imageAssetId = buildExcerptImageAssetId(payload);
    const result: DistilledExcerpt = { text, imageAssetId, sourceRef };
    if (verbatim && verbatim !== text) {
      result.excerptQuote = verbatim.slice(0, EXCERPT_QUOTE_MAX_CHARS);
      result.note = buildProgressiveExcerptNote(verbatim, provenance);
    }
    const src = payload.imageDataUrl;
    if (src && src.startsWith('data:image/') && isSafeImageSrc(src)) {
      result.image = { id: imageAssetId, src, width: EXCERPT_REGION_IMAGE_WIDTH };
    }
    return result;
  }

  if (!normalized && !validExplicitTitle) {
    return { text: fallbackTitle, sourceRef };
  }
  const text = validExplicitTitle || distillExcerptTitle(normalized);
  const result: DistilledExcerpt = { text, sourceRef };
  if (verbatim && verbatim !== text) {
    result.excerptQuote = verbatim.slice(0, EXCERPT_QUOTE_MAX_CHARS);
    result.note = buildProgressiveExcerptNote(verbatim, provenance);
  }
  return result;
}

function resolveSlotKindFromPayload(payload: ExcerptDragPayload): MindMapExcerptSlotKind {
  if (payload.anchor.kind === 'qbank') return 'qbank';
  if (payload.anchor.kind === 'media' || payload.excerptKind === 'transcript-cue') return 'media';
  if (payload.excerptKind === 'region-image' || payload.imageDataUrl) return 'image';
  return 'text';
}

/** 从标准化摘录载荷构造复合卡片摘录槽（去重 ID 用归一化指纹，槽正文保留一字不差原文） */
export function buildExcerptSlotFromPayload(
  payload: ExcerptDragPayload,
  distilled?: DistilledExcerpt,
): MindMapExcerptSlot {
  const normalizedForId = normalizeExcerptText(payload.text ?? '').slice(0, EXCERPT_QUOTE_MAX_CHARS);
  const verbatimText = extractVerbatimExcerptText(payload.text ?? '').slice(0, EXCERPT_QUOTE_MAX_CHARS);
  const kind = resolveSlotKindFromPayload(payload);
  const rawImage = payload.imageDataUrl?.trim();
  const safeImage =
    rawImage && (rawImage.startsWith('vfs://') || isSafeImageSrc(rawImage))
      ? rawImage
      : undefined;
  const imageAssetId =
    distilled?.imageAssetId ??
    (safeImage ? buildExcerptImageAssetId(payload) : undefined);

  const id = `slot_${fnv1a64Hex(`${payload.anchorUri}:${normalizedForId}:${imageAssetId ?? ''}`)}`;
  return {
    id,
    kind,
    ...(verbatimText ? { text: verbatimText } : {}),
    ...(safeImage ? { imageDataUrl: safeImage } : {}),
    ...(imageAssetId ? { imageAssetId } : {}),
    ...(payload.anchor.kind === 'media' ? { startMs: payload.anchor.startMs } : {}),
    ...(payload.anchor.kind === 'media' && payload.anchor.endMs !== undefined
      ? { endMs: payload.anchor.endMs }
      : {}),
    ...(payload.anchor.kind === 'qbank' && payload.anchor.questionId
      ? { questionId: payload.anchor.questionId }
      : {}),
    anchor: payload.anchor,
    ...(payload.sourceTitle ? { sourceTitle: payload.sourceTitle } : {}),
    createdAt: payload.createdAt,
  };
}

/** 去重追加复合摘录槽 */
export function appendExcerptSlot(
  existing: readonly MindMapExcerptSlot[] | undefined,
  slot: MindMapExcerptSlot,
): MindMapExcerptSlot[] {
  const list = existing ? [...existing] : [];
  const incomingAnchorUri = safeSerializeAnchor(slot.anchor) ?? '';
  const incomingNormText = normalizeExcerptText(slot.text ?? '');
  const isDup = list.some((item) => {
    if (item.id === slot.id) return true;
    const uri = safeSerializeAnchor(item.anchor) ?? '';
    return (
      uri === incomingAnchorUri &&
      normalizeExcerptText(item.text ?? '') === incomingNormText &&
      (item.imageAssetId ?? item.imageDataUrl ?? '') ===
        (slot.imageAssetId ?? slot.imageDataUrl ?? '')
    );
  });
  if (!isDup) {
    list.push(slot);
  }
  return list;
}

/** 合并模式：把新摘录原文追加到已有 excerptQuote（空行分隔，总长受限） */
export function appendExcerptQuote(existing: string | undefined, incoming: string): string | undefined {
  const next = extractVerbatimExcerptText(incoming);
  if (!next) return existing;
  if (!existing?.trim()) return next.slice(0, EXCERPT_QUOTE_MAX_CHARS * 2);
  if (existing.includes(next)) return existing;
  return `${existing}\n\n${next}`.slice(0, EXCERPT_QUOTE_MAX_CHARS * 2);
}

/** 去重合并长摘录完整备注（保持原文一字不差与出处尾注） */
export function appendExcerptNote(
  existing: string | undefined,
  incomingNote: string | undefined,
): string | undefined {
  const next = incomingNote ? extractVerbatimExcerptText(incomingNote) : '';
  if (!next) return existing;
  if (!existing?.trim()) return next;
  if (existing.includes(next)) return existing;
  return `${existing}\n\n${next}`;
}

/** 按 id 去重追加区域截图 */
export function appendExcerptImage(
  existing: MindMapImage[] | undefined,
  image: MindMapImage | undefined,
): MindMapImage[] | undefined {
  if (!image) return existing;
  if (existing?.some((item) => (image.id && item.id === image.id) || item.src === image.src)) {
    return existing;
  }
  return [...(existing ?? []), image];
}

// ============================================================================
// 待整理池（Staging Tray）转换与拖拽桥接
// ============================================================================

let activeStagingDragId: string | null = null;

export function setActiveStagingExcerptDragId(stagingId: string | null): void {
  activeStagingDragId = stagingId;
}

export function getActiveStagingExcerptDragId(): string | null {
  return activeStagingDragId;
}

export function consumeActiveStagingExcerptDragId(): string | null {
  const current = activeStagingDragId;
  activeStagingDragId = null;
  return current;
}

export function buildStagingExcerptFromPayload(
  payload: ExcerptDragPayload,
  options: { regionDefaultTitle: string; id?: string },
): MindMapStagingExcerpt {
  const distilled = distillExcerpt(payload, { regionDefaultTitle: options.regionDefaultTitle });
  const rawImage = payload.imageDataUrl?.trim();
  const safeImage =
    rawImage && (rawImage.startsWith('vfs://') || isSafeImageSrc(rawImage))
      ? rawImage
      : undefined;
  return {
    id: options.id ?? `stg_${nanoid(10)}`,
    excerptKind: payload.excerptKind,
    text: payload.text,
    title: distilled.text,
    ...(distilled.excerptQuote ? { excerptQuote: distilled.excerptQuote } : {}),
    ...(safeImage ? { imageDataUrl: safeImage } : {}),
    ...(distilled.imageAssetId ? { imageAssetId: distilled.imageAssetId } : {}),
    anchor: payload.anchor,
    anchorUri: payload.anchorUri,
    ...(payload.sourceTitle ? { sourceTitle: payload.sourceTitle } : {}),
    createdAt: payload.createdAt,
  };
}

export function stagingExcerptToDragPayload(
  item: MindMapStagingExcerpt,
): ExcerptDragPayload | null {
  return sanitizeExcerptDragPayload({
    excerptKind: item.excerptKind,
    text: item.text,
    imageDataUrl: item.imageDataUrl,
    anchor: item.anchor,
    sourceTitle: item.sourceTitle,
    createdAt: item.createdAt,
  });
}

// ============================================================================
// 双热区投放（C7 §3.2）：节点中心 60% 合并进当前卡片 | 外侧边缘新建子卡片
// ============================================================================

export type NodeExcerptDropZone = 'merge' | 'child';

export interface NodeDropBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 计算摘录悬停在已有节点上时的双热区落点：
 * - 按住 Alt 键强制为 `'merge'`（兼容键盘直达习惯）；
 * - 指针落在节点中部 60% 主体区（横向 `[0.20, 0.80]` 且纵向 `[0.12, 0.88]`）为 `'merge'`（「合并入当前卡片」）；
 * - 指针落在节点外侧边缘 / 右侧区（横向 `< 0.20` 或 `> 0.80`，或上下外沿）为 `'child'`（「新建子卡片」）；
 * - 带 `±0.025` 迟滞带（hysteresis），消除热区边界微颤。
 */
export function computeNodeDropZone(
  rect: NodeDropBox,
  pointer: { clientX: number; clientY: number },
  options?: {
    altKey?: boolean;
    prevZone?: NodeExcerptDropZone | null;
  },
): NodeExcerptDropZone {
  if (options?.altKey) return 'merge';
  if (
    rect.width <= 1 ||
    rect.height <= 1 ||
    !Number.isFinite(pointer.clientX) ||
    !Number.isFinite(pointer.clientY)
  ) {
    return 'child';
  }
  const relX = (pointer.clientX - rect.left) / rect.width;
  const relY = (pointer.clientY - rect.top) / rect.height;

  const hysteresis =
    options?.prevZone === 'merge' ? -0.025 : options?.prevZone === 'child' ? 0.025 : 0;
  const minX = 0.2 + hysteresis;
  const maxX = 0.8 - hysteresis;
  const minY = 0.12 + hysteresis;
  const maxY = 0.88 - hysteresis;

  if (relX >= minX && relX <= maxX && relY >= minY && relY <= maxY) {
    return 'merge';
  }
  return 'child';
}

// ============================================================================
// 放置位置
// ============================================================================

export interface IngestExcerptOptions {
  /**
   * 'child'  = 在 targetNodeId 下新建子节点；
   * 'merge'  = 把出处与原文合并进 targetNodeId；
   * 'branch' = 在 viewRootId ?? root 下按 insertIndex 新建一级分支。
   */
  mode: 'child' | 'merge' | 'branch';
  targetNodeId?: string;
  insertIndex?: number;
}

export type ExcerptPlacement =
  | { kind: 'merge'; nodeId: string }
  | { kind: 'insert'; parentId: string; index: number };

interface TreeLookup {
  node: MindMapNode;
  parent: MindMapNode | null;
  depth: number;
}

function lookupNode(root: MindMapNode, nodeId: string | null | undefined): TreeLookup | null {
  if (!nodeId) return null;
  const stack: TreeLookup[] = [{ node: root, parent: null, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.node.id === nodeId) return current;
    for (const child of current.node.children ?? []) {
      stack.push({ node: child, parent: current.node, depth: current.depth + 1 });
    }
  }
  return null;
}

export function nodeExistsInTree(root: MindMapNode, nodeId: string | null | undefined): boolean {
  return lookupNode(root, nodeId) !== null;
}

/**
 * 解析摘录落点。
 * - merge：目标存在即合并；
 * - child：目标为空白叶子（非根）时改为合并；目标已在深度上限则回退为其后的同级；
 * - branch：父为专注根（有效时）或根，序号钳制到 [0, children.length]。
 */
export function resolveExcerptPlacement(
  root: MindMapNode,
  options: IngestExcerptOptions,
  context: { viewRootId: string | null; maxDepth: number },
): ExcerptPlacement | null {
  if (options.mode === 'branch') {
    const scope = lookupNode(root, context.viewRootId)?.node ?? root;
    const count = scope.children.length;
    const requested = options.insertIndex ?? count;
    const index = Math.max(0, Math.min(count, Math.floor(Number.isFinite(requested) ? requested : count)));
    return { kind: 'insert', parentId: scope.id, index };
  }

  const fallbackId = lookupNode(root, context.viewRootId)?.node.id ?? root.id;
  // Explicit drops must not silently merge into root after the hovered node was deleted.
  if (options.targetNodeId && !lookupNode(root, options.targetNodeId)) return null;
  const target = lookupNode(root, options.targetNodeId) ?? lookupNode(root, fallbackId);
  if (!target) return null;

  if (options.mode === 'merge') {
    return { kind: 'merge', nodeId: target.node.id };
  }

  const isBlankLeaf =
    target.parent !== null && target.node.text.trim() === '' && target.node.children.length === 0;
  if (isBlankLeaf) {
    return { kind: 'merge', nodeId: target.node.id };
  }

  if (target.depth >= context.maxDepth - 1) {
    if (!target.parent) return null;
    const siblingIndex = target.parent.children.findIndex((child) => child.id === target.node.id);
    return { kind: 'insert', parentId: target.parent.id, index: siblingIndex + 1 };
  }
  return { kind: 'insert', parentId: target.node.id, index: target.node.children.length };
}

// ============================================================================
// 多条摘录原子批量入图（MarginNote 5 SOTA：幂等去重 + O(depth) 路径结构共享）
// ============================================================================

export interface IngestExcerptBatchOptions {
  /**
   * 'child'  = 在 targetNodeId 下批量新建子节点（默认）；
   * 'merge'  = 把全部摘录合并进 targetNodeId 形成复合摘录卡片；
   * 'branch' = 在 viewRootId ?? root 下按 insertIndex 连续新建一级分支。
   */
  mode?: 'child' | 'merge' | 'branch';
  targetNodeId?: string;
  insertIndex?: number;
  /** 可选：按输入下标覆盖某条摘录的显式短标题 */
  explicitTitles?: Readonly<Record<number, string>>;
  /** 幂等去重范围：默认 'tree'（自动跳过树中已存在的相同摘录引用与批内重复项） */
  dedupeScope?: 'tree' | 'target' | 'batch-only';
}

export interface ExcerptsBatchTreeContext {
  viewRootId?: string | null;
  maxDepth?: number;
  maxNodes?: number;
  regionDefaultTitle?: string;
  idFactory?: () => string;
}

export interface ExcerptsBatchTreeResult {
  root: MindMapNode;
  createdNodeIds: string[];
  mergedNodeId: string | null;
  affectedNodeIds: string[];
  skippedCount: number;
  truncatedByLimitCount: number;
  parentId: string | null;
  changed: boolean;
}

const existingExcerptKeysCache = new WeakMap<MindMapNode, ReadonlySet<string>>();

/** 构造单条摘录载荷的确定性幂等指纹 */
export function buildExcerptDedupeKey(payload: ExcerptDragPayload): string {
  const normText = normalizeExcerptText(payload.text ?? '');
  const rawImg = payload.imageDataUrl?.trim();
  const imgKey =
    rawImg && (rawImg.startsWith('vfs://') || isSafeImageSrc(rawImg))
      ? buildExcerptImageAssetId(payload)
      : '';
  return `${payload.anchorUri}\u0000${normText}\u0000${imgKey}`;
}

function collectExcerptKeysFromSubtree(subtreeRoot: MindMapNode, out: Set<string>): void {
  const stack: MindMapNode[] = [subtreeRoot];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (Array.isArray(node.excerpts) && node.excerpts.length > 0) {
      for (let i = 0; i < node.excerpts.length; i += 1) {
        const slot = node.excerpts[i];
        out.add(`slot:${slot.id}`);
        const uri = safeSerializeAnchor(slot.anchor);
        if (uri) {
          const normText = normalizeExcerptText(slot.text ?? '');
          const imgKey = slot.imageAssetId ?? '';
          out.add(`${uri}\u0000${normText}\u0000${imgKey}`);
        }
      }
    }
    if (Array.isArray(node.anchors) && node.anchors.length > 0) {
      const fallbackNorm = normalizeExcerptText(node.excerptQuote ?? node.text ?? '');
      const imgKey = node.imageAssetId ?? '';
      for (let i = 0; i < node.anchors.length; i += 1) {
        const uri = safeSerializeAnchor(node.anchors[i]);
        if (uri) {
          out.add(`${uri}\u0000${fallbackNorm}\u0000${imgKey}`);
        }
      }
    }
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]);
    }
  }
}

/** 提取树中所有已存在摘录的幂等去重键集合（按不可变 root 引用 WeakMap 缓存） */
export function collectExistingExcerptKeys(root: MindMapNode): ReadonlySet<string> {
  const cached = existingExcerptKeysCache.get(root);
  if (cached) return cached;
  const keys = new Set<string>();
  collectExcerptKeysFromSubtree(root, keys);
  existingExcerptKeysCache.set(root, keys);
  return keys;
}

function replaceNodeAlongSpine(
  root: MindMapNode,
  index: NodeIndex,
  targetId: string,
  updater: (target: MindMapNode) => MindMapNode,
): MindMapNode | null {
  const target = index.nodeById.get(targetId);
  if (!target) return null;
  const nextTarget = updater(target);
  if (nextTarget === target) return root;
  if (targetId === root.id) return nextTarget;

  let childId = targetId;
  let updatedChild = nextTarget;
  let parent = index.parentById.get(childId) ?? null;
  while (parent) {
    const hintIdx = index.indexById.get(childId);
    const actualIdx =
      hintIdx !== undefined && parent.children[hintIdx]?.id === childId
        ? hintIdx
        : parent.children.findIndex((c) => c.id === childId);
    if (actualIdx < 0) return null;
    const nextChildren = parent.children.slice();
    nextChildren[actualIdx] = updatedChild;
    updatedChild = {
      ...parent,
      children: nextChildren,
    };
    childId = parent.id;
    parent = index.parentById.get(childId) ?? null;
  }
  return updatedChild;
}

interface PreparedBatchExcerpt {
  payload: ExcerptDragPayload;
  distilled: DistilledExcerpt;
  slot: MindMapExcerptSlot;
}

function buildMindMapNodeFromPreparedExcerpt(
  item: PreparedBatchExcerpt,
  nodeId: string,
): MindMapNode {
  const { payload, distilled, slot } = item;
  return {
    id: nodeId,
    text: distilled.text,
    ...(distilled.note ? { note: distilled.note } : {}),
    children: [],
    anchors: [payload.anchor],
    excerpts: [slot],
    ...(distilled.excerptQuote ? { excerptQuote: distilled.excerptQuote } : {}),
    ...(distilled.imageAssetId ? { imageAssetId: distilled.imageAssetId } : {}),
    ...(distilled.image ? { images: [distilled.image] } : {}),
  };
}

function mergePreparedExcerptsIntoNode(
  node: MindMapNode,
  items: readonly PreparedBatchExcerpt[],
): MindMapNode {
  let nextText = node.text;
  let nextNote = node.note;
  let nextAnchors = node.anchors;
  let nextExcerpts = node.excerpts;
  let nextQuote = node.excerptQuote;
  let nextImageAssetId = node.imageAssetId;
  let nextImages = node.images;
  let nextExpanded = node.isExpandedCard;

  for (let i = 0; i < items.length; i += 1) {
    const { payload, distilled, slot } = items[i];
    nextAnchors = dedupeSemanticAnchors(nextAnchors, [payload.anchor]);
    nextExcerpts = appendExcerptSlot(nextExcerpts, slot);
    if (nextExcerpts.length >= 2 && nextExpanded === undefined) {
      nextExpanded = true;
    }
    if (!nextText.trim()) {
      nextText = distilled.text;
      if (distilled.excerptQuote) {
        nextQuote = appendExcerptQuote(nextQuote, distilled.excerptQuote);
      }
      if (distilled.note) {
        nextNote = appendExcerptNote(nextNote, distilled.note);
      }
    } else {
      const rawIncoming = extractVerbatimExcerptText(payload.text ?? '') || distilled.text;
      nextQuote = appendExcerptQuote(nextQuote, rawIncoming);
      if (distilled.note) {
        nextNote = appendExcerptNote(nextNote, distilled.note);
      }
    }
    if (distilled.imageAssetId && !nextImageAssetId) {
      nextImageAssetId = distilled.imageAssetId;
    }
    nextImages = appendExcerptImage(nextImages, distilled.image);
  }

  return {
    ...node,
    text: nextText,
    ...(nextNote ? { note: nextNote } : {}),
    ...(nextAnchors && nextAnchors.length > 0 ? { anchors: nextAnchors } : {}),
    ...(nextExcerpts && nextExcerpts.length > 0 ? { excerpts: nextExcerpts } : {}),
    ...(nextQuote ? { excerptQuote: nextQuote } : {}),
    ...(nextImageAssetId ? { imageAssetId: nextImageAssetId } : {}),
    ...(nextImages && nextImages.length > 0 ? { images: nextImages } : {}),
    ...(nextExpanded !== undefined ? { isExpandedCard: nextExpanded } : {}),
  };
}

/**
 * 纯函数批量摘录树构造器（零副作用，99.9%+ 路径结构共享）：
 * - 自动对树中已有相同摘录引用及同一批次内的重复项进行幂等去重；
 * - 仅沿 root → 目标父节点（或合并目标）的 O(depth) 脊柱浅拷贝，其余全部分支与兄弟节点保持严格引用相等；
 * - 一次计算生成包含全部新增摘录卡片的新树根。
 */
export function buildExcerptsBatchTree(
  root: MindMapNode,
  payloads: readonly (ExcerptDragPayload & { title?: string })[],
  options: IngestExcerptBatchOptions = {},
  context: ExcerptsBatchTreeContext = {},
): ExcerptsBatchTreeResult {
  const noOpResult = (skippedCount = 0, truncatedByLimitCount = 0): ExcerptsBatchTreeResult => ({
    root,
    createdNodeIds: [],
    mergedNodeId: null,
    affectedNodeIds: [],
    skippedCount,
    truncatedByLimitCount,
    parentId: null,
    changed: false,
  });

  if (!Array.isArray(payloads) || payloads.length === 0) {
    return noOpResult(0);
  }

  const maxDepth = context.maxDepth ?? 100;
  const maxNodes = context.maxNodes ?? 10000;
  const regionDefaultTitle = context.regionDefaultTitle ?? 'Excerpt';
  const makeId = context.idFactory ?? (() => `node_${nanoid(10)}`);
  const mode = options.mode ?? 'child';

  const placement = resolveExcerptPlacement(
    root,
    {
      mode,
      targetNodeId: options.targetNodeId,
      insertIndex: options.insertIndex,
    },
    {
      viewRootId: context.viewRootId ?? null,
      maxDepth,
    },
  );
  if (!placement) {
    return noOpResult(0);
  }

  const index = getCachedNodeIndex(root);
  const dedupeScope = options.dedupeScope ?? 'tree';
  const seenKeys = new Set<string>();
  if (dedupeScope === 'tree') {
    for (const key of collectExistingExcerptKeys(root)) {
      seenKeys.add(key);
    }
  } else if (dedupeScope === 'target') {
    const scopeId = placement.kind === 'merge' ? placement.nodeId : placement.parentId;
    const scopeNode = index.nodeById.get(scopeId);
    if (scopeNode) collectExcerptKeysFromSubtree(scopeNode, seenKeys);
  }

  const prepared: PreparedBatchExcerpt[] = [];
  let skippedCount = 0;
  const boundedPayloads =
    payloads.length > MAX_EXCERPT_BATCH_SIZE ? payloads.slice(0, MAX_EXCERPT_BATCH_SIZE) : payloads;

  for (let i = 0; i < boundedPayloads.length; i += 1) {
    const rawItem = boundedPayloads[i];
    if (!rawItem) {
      skippedCount += 1;
      continue;
    }
    const explicitTitle = options.explicitTitles?.[i] ?? rawItem.title;
    const distilled = distillExcerpt(rawItem, {
      regionDefaultTitle,
      ...(explicitTitle ? { explicitTitle } : {}),
    });
    const slot = buildExcerptSlotFromPayload(rawItem, distilled);
    const dedupeKey = buildExcerptDedupeKey(rawItem);
    const slotKey = `slot:${slot.id}`;
    if (seenKeys.has(dedupeKey) || seenKeys.has(slotKey)) {
      skippedCount += 1;
      continue;
    }
    seenKeys.add(dedupeKey);
    seenKeys.add(slotKey);
    prepared.push({ payload: rawItem, distilled, slot });
  }

  if (prepared.length === 0) {
    return noOpResult(skippedCount);
  }

  // Case 1: 显式合并模式（或单条摘录落到空白非根叶子）
  if (placement.kind === 'merge' && (mode === 'merge' || prepared.length === 1)) {
    const nextRoot = replaceNodeAlongSpine(root, index, placement.nodeId, (target) =>
      mergePreparedExcerptsIntoNode(target, prepared),
    );
    if (!nextRoot) return noOpResult(skippedCount);
    const parentNode = index.parentById.get(placement.nodeId) ?? null;
    return {
      root: nextRoot,
      createdNodeIds: [],
      mergedNodeId: placement.nodeId,
      affectedNodeIds: [placement.nodeId],
      skippedCount,
      truncatedByLimitCount: 0,
      parentId: parentNode?.id ?? null,
      changed: true,
    };
  }

  // Case 2: 多条摘录以 'child' 投放到空白非根叶子 -> 第 1 条填充空白叶子，其余作为同级紧随其后
  if (placement.kind === 'merge' && mode === 'child' && prepared.length > 1) {
    const blankNode = index.nodeById.get(placement.nodeId);
    const blankParent = index.parentById.get(placement.nodeId) ?? null;
    if (!blankNode || !blankParent) return noOpResult(skippedCount);

    const availableForSiblings = Math.max(0, maxNodes - index.totalCount);
    const extraSlice = prepared.slice(1, 1 + availableForSiblings);
    const truncatedByLimitCount = Math.max(0, prepared.length - 1 - extraSlice.length);
    const usedIds = new Set<string>(index.nodeById.keys());
    const allocUniqueId = (): string => {
      let id = makeId();
      while (usedIds.has(id)) id = makeId();
      usedIds.add(id);
      return id;
    };

    const filledBlank = mergePreparedExcerptsIntoNode(blankNode, [prepared[0]]);
    const extraNodes = extraSlice.map((item) =>
      buildMindMapNodeFromPreparedExcerpt(item, allocUniqueId()),
    );
    const createdNodeIds = extraNodes.map((n) => n.id);

    const nextRoot = replaceNodeAlongSpine(root, index, blankParent.id, (parentNode) => {
      const siblingIdx = parentNode.children.findIndex((c) => c.id === blankNode.id);
      if (siblingIdx < 0) return parentNode;
      const nextChildren = parentNode.children.slice();
      nextChildren.splice(siblingIdx, 1, filledBlank, ...extraNodes);
      return {
        ...parentNode,
        ...(parentNode.collapsed ? { collapsed: false } : {}),
        children: nextChildren,
      };
    });
    if (!nextRoot) return noOpResult(skippedCount, truncatedByLimitCount);
    return {
      root: nextRoot,
      createdNodeIds,
      mergedNodeId: blankNode.id,
      affectedNodeIds: [blankNode.id, ...createdNodeIds],
      skippedCount,
      truncatedByLimitCount,
      parentId: blankParent.id,
      changed: true,
    };
  }

  // Case 3: 标准批量插入子节点或一级分支
  const insertPlacement = placement as Extract<ExcerptPlacement, { kind: 'insert' }>;
  const availableSlots = Math.max(0, maxNodes - index.totalCount);
  if (availableSlots <= 0) {
    return noOpResult(skippedCount, prepared.length);
  }
  const acceptedSlice = prepared.slice(0, availableSlots);
  const truncatedByLimitCount = Math.max(0, prepared.length - acceptedSlice.length);

  const usedIds = new Set<string>(index.nodeById.keys());
  const allocUniqueId = (): string => {
    let id = makeId();
    while (usedIds.has(id)) id = makeId();
    usedIds.add(id);
    return id;
  };

  const createdNodes = acceptedSlice.map((item) =>
    buildMindMapNodeFromPreparedExcerpt(item, allocUniqueId()),
  );
  const createdNodeIds = createdNodes.map((n) => n.id);

  const nextRoot = replaceNodeAlongSpine(root, index, insertPlacement.parentId, (parentNode) => {
    const boundedIdx = Math.max(0, Math.min(insertPlacement.index, parentNode.children.length));
    const nextChildren = parentNode.children.slice();
    nextChildren.splice(boundedIdx, 0, ...createdNodes);
    return {
      ...parentNode,
      ...(parentNode.collapsed ? { collapsed: false } : {}),
      children: nextChildren,
    };
  });

  if (!nextRoot) {
    return noOpResult(skippedCount, truncatedByLimitCount);
  }

  return {
    root: nextRoot,
    createdNodeIds,
    mergedNodeId: null,
    affectedNodeIds: createdNodeIds,
    skippedCount,
    truncatedByLimitCount,
    parentId: insertPlacement.parentId,
    changed: true,
  };
}

// ============================================================================
// 多摘录拖拽数据包解析（JSON 数组 / 包络对象 / NDJSON / 单载荷全兼容）
// ============================================================================

export interface ParsedExcerptDragBatch {
  payloads: Array<ExcerptDragPayload & { title?: string }>;
  isBatch: boolean;
}

function sanitizeExcerptPayloadWithOptionalTitle(
  raw: unknown,
): (ExcerptDragPayload & { title?: string }) | null {
  const sanitized = sanitizeExcerptDragPayload(raw);
  if (!sanitized) return null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rawTitle = (raw as Record<string, unknown>).title;
    if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
      return { ...sanitized, title: rawTitle.trim() };
    }
  }
  return sanitized;
}

/**
 * 解析任意拖拽输入（单对象、JSON 数组、`{ excerpts | payloads | items | batch }` 包络、或 NDJSON 字符串）。
 */
export function parseExcerptDragPayloads(raw: unknown): ParsedExcerptDragBatch {
  if (!raw) return { payloads: [], isBatch: false };

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { payloads: [], isBatch: false };
    try {
      return parseExcerptDragPayloads(JSON.parse(trimmed));
    } catch {
      const lines = trimmed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('{'));
      if (lines.length > 1) {
        const items: Array<ExcerptDragPayload & { title?: string }> = [];
        for (const line of lines.slice(0, MAX_EXCERPT_BATCH_SIZE)) {
          try {
            const parsed = sanitizeExcerptPayloadWithOptionalTitle(JSON.parse(line));
            if (parsed) items.push(parsed);
          } catch {
            // Skip malformed line
          }
        }
        return { payloads: items, isBatch: items.length > 0 };
      }
      return { payloads: [], isBatch: false };
    }
  }

  if (Array.isArray(raw)) {
    const out: Array<ExcerptDragPayload & { title?: string }> = [];
    for (const entry of raw.slice(0, MAX_EXCERPT_BATCH_SIZE)) {
      const item = sanitizeExcerptPayloadWithOptionalTitle(entry);
      if (item) out.push(item);
    }
    return { payloads: out, isBatch: true };
  }

  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    const envelopeArray =
      Array.isArray(record.excerpts)
        ? record.excerpts
        : Array.isArray(record.payloads)
          ? record.payloads
          : Array.isArray(record.items)
            ? record.items
            : Array.isArray(record.batch)
              ? record.batch
              : null;
    if (envelopeArray) {
      const out: Array<ExcerptDragPayload & { title?: string }> = [];
      for (const entry of envelopeArray.slice(0, MAX_EXCERPT_BATCH_SIZE)) {
        const item = sanitizeExcerptPayloadWithOptionalTitle(entry);
        if (item) out.push(item);
      }
      return { payloads: out, isBatch: true };
    }

    const single = sanitizeExcerptPayloadWithOptionalTitle(record);
    return single ? { payloads: [single], isBatch: false } : { payloads: [], isBatch: false };
  }

  return { payloads: [], isBatch: false };
}

/** 判定 DragEvent 是否携带单条或批量摘录专属 MIME（严禁误吞 Files 或工作台资源拖拽） */
export function hasCanvasExcerptDragMime(
  event: Pick<DragEvent, 'dataTransfer'> | null | undefined,
  hasSingleMime?: (event: Pick<DragEvent, 'dataTransfer'> | null | undefined) => boolean,
): boolean {
  const dt = event?.dataTransfer;
  let types: string[] = [];
  if (dt?.types) {
    try {
      types = Array.from(dt.types);
    } catch {
      types = [];
    }
  }
  if (
    types.includes(DS_EXCERPT_MIME) ||
    types.includes(DS_EXCERPT_BATCH_MIME) ||
    types.includes(DS_EXCERPT_BATCH_ALT_MIME)
  ) {
    return true;
  }
  if (types.length > 0) {
    return false;
  }
  if (dt && typeof dt.getData === 'function') {
    for (const mime of [DS_EXCERPT_BATCH_MIME, DS_EXCERPT_BATCH_ALT_MIME, DS_EXCERPT_MIME]) {
      try {
        if (dt.getData(mime)) return true;
      } catch {
        // Ignore cross-origin security error
      }
    }
  }
  return hasSingleMime ? hasSingleMime(event) : false;
}

/** 从原生 DragEvent 读取单条或批量摘录载荷 */
export function readExcerptDragPayloads(
  event: Pick<DragEvent, 'dataTransfer'> | null | undefined,
  fallbackSingleReader?: (
    event: Pick<DragEvent, 'dataTransfer'> | null | undefined,
  ) => ExcerptDragPayload | null,
): ParsedExcerptDragBatch {
  if (!hasCanvasExcerptDragMime(event, fallbackSingleReader ? (e) => fallbackSingleReader(e) !== null : undefined)) {
    return { payloads: [], isBatch: false };
  }

  const dt = event?.dataTransfer;
  if (dt && typeof dt.getData === 'function') {
    for (const mime of [DS_EXCERPT_BATCH_MIME, DS_EXCERPT_BATCH_ALT_MIME, DS_EXCERPT_MIME]) {
      let raw = '';
      try {
        raw = dt.getData(mime) ?? '';
      } catch {
        raw = '';
      }
      if (!raw) continue;
      const parsed = parseExcerptDragPayloads(raw);
      if (parsed.payloads.length > 0) {
        const isBatchMime = mime === DS_EXCERPT_BATCH_MIME || mime === DS_EXCERPT_BATCH_ALT_MIME;
        return { payloads: parsed.payloads, isBatch: parsed.isBatch || isBatchMime };
      }
    }
  }

  const fallback = fallbackSingleReader?.(event) ?? null;
  return fallback ? { payloads: [fallback], isBatch: false } : { payloads: [], isBatch: false };
}

// ============================================================================
// 划选即入图：确定性落点与待整理池分流
// ============================================================================

export interface ExcerptInsertContext {
  /** 上次摘录插入时的父节点 */
  parentId: string;
  /** 上次摘录新建的节点 */
  createdId: string;
}

/** 当前是否存在明确的自动入图落点（选中节点 / 上次上下文 / 分支专注根） */
export function hasExplicitAutoExcerptTarget(
  root: MindMapNode,
  state: {
    focusedNodeId: string | null;
    selection: readonly string[];
    viewRootId: string | null;
    lastExcerptContext: ExcerptInsertContext | null;
  },
): boolean {
  if (state.focusedNodeId && nodeExistsInTree(root, state.focusedNodeId)) return true;
  const lastSel = state.selection[state.selection.length - 1];
  if (lastSel && nodeExistsInTree(root, lastSel)) return true;
  if (state.lastExcerptContext && nodeExistsInTree(root, state.lastExcerptContext.parentId)) {
    return true;
  }
  if (state.viewRootId && nodeExistsInTree(root, state.viewRootId)) return true;
  return false;
}

/**
 * 落点优先级：
 * 1. 当前选中节点（仍在树中）。若它正是上次摘录刚建的节点（用户没有换选），
 *    继续落到上次的父节点下作为同级，避免连续划选把摘录串成一条深链；
 * 2. 上次摘录的父节点（仍在树中）；
 * 3. 专注根（有效时）；
 * 4. 根节点——绝不丢弃摘录。
 */
export function resolveAutoExcerptParent(
  root: MindMapNode,
  state: {
    focusedNodeId: string | null;
    selection: readonly string[];
    viewRootId: string | null;
    lastExcerptContext: ExcerptInsertContext | null;
  },
): string {
  const last = state.lastExcerptContext;
  const lastParentValid = last ? nodeExistsInTree(root, last.parentId) : false;
  const candidates = [state.focusedNodeId, state.selection[state.selection.length - 1]];
  for (const candidate of candidates) {
    if (!candidate || !nodeExistsInTree(root, candidate)) continue;
    if (last && lastParentValid && candidate === last.createdId) return last.parentId;
    return candidate;
  }
  if (last && lastParentValid) return last.parentId;
  if (state.viewRootId && nodeExistsInTree(root, state.viewRootId)) return state.viewRootId;
  return root.id;
}

/** 同一摘录（anchorUri + 正文）短时间内重复到达时返回 true */
export function createAutoExcerptDeduper(windowMs = AUTO_EXCERPT_DEDUPE_WINDOW_MS) {
  let lastKey: string | null = null;
  let lastAt = -Infinity;
  return (payload: Pick<ExcerptDragPayload, 'anchorUri' | 'text'>, now = Date.now()): boolean => {
    const key = `${payload.anchorUri}\u0000${payload.text.trim()}`;
    const duplicate = key === lastKey && now - lastAt < windowMs;
    lastKey = key;
    lastAt = now;
    return duplicate;
  };
}

// ============================================================================
// 画布投放几何
// ============================================================================

export interface BranchSlotGeometry {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 空白处投放：按指针在分支轴上的位置计算插入序号。
 * axis 'y'：左右展开布局（兄弟上下排列）；'x'：上下展开布局（兄弟左右排列）。
 */
export function computeBranchInsertIndex(
  pointer: { x: number; y: number },
  children: readonly BranchSlotGeometry[],
  axis: 'x' | 'y' = 'y',
): number {
  let index = 0;
  for (const child of children) {
    const center = axis === 'y' ? child.y + child.height / 2 : child.x + child.width / 2;
    const value = axis === 'y' ? pointer.y : pointer.x;
    if (center < value) index += 1;
  }
  return index;
}

export interface ScreenRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 节点屏幕矩形是否完整落在视口内缩 insetRatio 的安全区内（落在内则镜头不动） */
export function isScreenRectWithinViewportInset(
  rect: ScreenRect,
  viewport: ScreenRect,
  insetRatio = EXCERPT_VIEWPORT_INSET_RATIO,
): boolean {
  const insetX = (viewport.right - viewport.left) * insetRatio;
  const insetY = (viewport.bottom - viewport.top) * insetRatio;
  return (
    rect.left >= viewport.left + insetX &&
    rect.right <= viewport.right - insetX &&
    rect.top >= viewport.top + insetY &&
    rect.bottom <= viewport.bottom - insetY
  );
}

/**
 * dragenter / dragleave 深度计数：在节点文字、胶囊等子元素间移动会成对触发
 * enter/leave，只有深度回到 0 才算真正离开容器。
 */
export function createExcerptDragDepthTracker() {
  let depth = 0;
  return {
    enter(): number {
      depth += 1;
      return depth;
    },
    /** 返回 true 表示已真正离开容器 */
    leave(): boolean {
      depth = Math.max(0, depth - 1);
      return depth === 0;
    },
    reset(): void {
      depth = 0;
    },
    get depth(): number {
      return depth;
    },
  };
}

// ============================================================================
// 分支语义色解析与出处反向链接边（vfs_anchor_edges）
// ============================================================================

const BUILTIN_STYLE_PALETTES: Readonly<Record<string, readonly string[]>> = {
  default: DEFAULT_LIGHT_PALETTE,
  cardLight: DEFAULT_LIGHT_PALETTE,
  dark: DARK_SAFE_PALETTE,
  defaultDark: DARK_SAFE_PALETTE,
  'default-dark': DARK_SAFE_PALETTE,
  cardDark: DARK_SAFE_PALETTE,
  minimal: MINIMAL_LIGHT_PALETTE,
  minimalDark: MINIMAL_DARK_PALETTE,
  'minimal-dark': MINIMAL_DARK_PALETTE,
  colorful: COLORFUL_LIGHT_PALETTE,
  colorfulDark: COLORFUL_DARK_PALETTE,
  'colorful-dark': COLORFUL_DARK_PALETTE,
  paper: PAPER_LIGHT_PALETTE,
  paperDark: PAPER_DARK_PALETTE,
  'paper-dark': PAPER_DARK_PALETTE,
};

export function resolveStyleBranchPalette(styleId = 'default'): readonly string[] {
  const registered = (StyleRegistry.get(styleId) || StyleRegistry.getDefault())?.palette;
  if (registered && registered.length > 0) return registered;
  return BUILTIN_STYLE_PALETTES[styleId] ?? DEFAULT_LIGHT_PALETTE;
}

/**
 * 解析整棵树每个节点的语义分支色（`branchColor`）：
 * - 节点自身显式设置 `style.bgColor` 时最优先；
 * - 一级分支（`root.children[index]`）默认取当前主题矿物色板 `palette[index % palette.length]`，整支后代继承；
 * - 根节点缺省使用青瓷松绿主色（色板第 4 色 `#2A6F5E` / 暗色 `#5EA893`）。
 */
export function resolveNodeBranchColors(
  root: MindMapNode,
  styleId = 'default',
): Map<string, string> {
  const palette = resolveStyleBranchPalette(styleId);
  const defaultRootColor = palette[3] ?? palette[0] ?? '#2A6F5E';
  const map = new Map<string, string>();

  const rootColor = root.style?.bgColor?.trim() || root.branchColor?.trim() || defaultRootColor;
  map.set(root.id, rootColor);

  const topBranches = root.children ?? [];
  for (let i = 0; i < topBranches.length; i += 1) {
    const branch = topBranches[i];
    const paletteColor = palette[i % palette.length] ?? defaultRootColor;
    const walk = (node: MindMapNode, inherited: string) => {
      const resolved = node.style?.bgColor?.trim() || node.branchColor?.trim() || inherited;
      map.set(node.id, resolved);
      for (const child of node.children ?? []) {
        walk(child, resolved);
      }
    };
    walk(branch, paletteColor);
  }
  return map;
}

export function resolveSingleNodeBranchColor(
  root: MindMapNode,
  nodeId: string,
  styleId = 'default',
): string | undefined {
  return resolveNodeBranchColors(root, styleId).get(nodeId);
}

export interface MindMapSourceAnchorWithBranchColor extends MindmapSemanticAnchor {
  branchColor?: string;
}

export interface MindMapAnchorEdgeUpsertInput extends AnchorEdgeUpsertInput {
  sourceAnchor: MindMapSourceAnchorWithBranchColor;
  branchColor?: string;
  metadata?: {
    branchColor?: string;
  };
}

export function buildMindMapAnchorEdgeId(mindmapId: string, nodeId: string, targetUri: string): string {
  return `edge_${fnv1a64Hex(`mindmap:${mindmapId}:${nodeId}:${targetUri}`)}`;
}

function collectNodeTargetAnchors(node: MindMapNode) {
  const slotAnchors = (node.excerpts ?? []).map((slot) => slot.anchor);
  return dedupeSemanticAnchors(node.anchors, slotAnchors);
}

function nodeEdgeInputs(
  mindmapId: string,
  node: MindMapNode,
  branchColor: string | undefined,
  studySpaceId: string | null | undefined,
  out: MindMapAnchorEdgeUpsertInput[],
): void {
  const targetAnchors = collectNodeTargetAnchors(node);
  if (targetAnchors.length === 0) return;
  const label = (node.text ?? '').slice(0, 120);
  const resolvedColor = branchColor || node.style?.bgColor?.trim() || node.branchColor?.trim();

  for (const targetAnchor of targetAnchors) {
    const uri = safeSerializeAnchor(targetAnchor);
    if (!uri) continue;
    out.push({
      edgeId: buildMindMapAnchorEdgeId(mindmapId, node.id, uri),
      sourceKind: 'mindmap',
      sourceResourceId: mindmapId,
      sourceSubId: node.id,
      sourceAnchor: {
        kind: 'mindmap',
        resourceId: mindmapId,
        nodeId: node.id,
        ...(label.trim() ? { label } : {}),
        ...(resolvedColor ? { branchColor: resolvedColor } : {}),
      },
      sourceLabel: label,
      targetAnchor,
      ...(resolvedColor ? { branchColor: resolvedColor, metadata: { branchColor: resolvedColor } } : {}),
      ...(studySpaceId ? { studySpaceId } : {}),
    });
  }
}

/** 收集整棵树的出处边（确定性 edgeId + 分支矿物语义色元数据） */
export function collectMindMapAnchorEdgeInputs(
  mindmapId: string,
  root: MindMapNode,
  studySpaceId?: string | null,
  styleId = 'default',
): MindMapAnchorEdgeUpsertInput[] {
  const out: MindMapAnchorEdgeUpsertInput[] = [];
  const colorMap = resolveNodeBranchColors(root, styleId);
  const stack: MindMapNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    nodeEdgeInputs(mindmapId, node, colorMap.get(node.id), studySpaceId, out);
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return out;
}

export function collectNodeAnchorEdgeInputs(
  mindmapId: string,
  node: MindMapNode,
  studySpaceId?: string | null,
  branchColor?: string,
): MindMapAnchorEdgeUpsertInput[] {
  const out: MindMapAnchorEdgeUpsertInput[] = [];
  nodeEdgeInputs(mindmapId, node, branchColor, studySpaceId, out);
  return out;
}

/** 内核 anchors 服务中导图同步所需的最小能力 */
export interface MindMapAnchorEdgeSink {
  upsertAnchorEdges(edges: readonly AnchorEdgeUpsertInput[]): Promise<unknown>;
  pruneAnchorEdgesBySource(params: {
    sourceKind: string;
    sourceResourceId: string;
    keepEdgeIds?: readonly string[];
  }): Promise<unknown>;
}

const anchorEdgeSinks: MindMapAnchorEdgeSink[] = [];
const lastSyncedSignature = new Map<string, string>();

/** 宿主（MindMapContentView）挂载时注入内核 anchors；最近注册者生效 */
export function registerMindMapAnchorEdgeSink(sink: MindMapAnchorEdgeSink): () => void {
  anchorEdgeSinks.push(sink);
  lastSyncedSignature.clear();
  return () => {
    const index = anchorEdgeSinks.lastIndexOf(sink);
    if (index >= 0) anchorEdgeSinks.splice(index, 1);
    lastSyncedSignature.clear();
  };
}

function activeSink(): MindMapAnchorEdgeSink | null {
  return anchorEdgeSinks[anchorEdgeSinks.length - 1] ?? null;
}

const ACTIVE_STUDY_SPACE_STORAGE_KEY = 'ds.studySpace.activeId.v1';

function readActiveStudySpaceId(): string | undefined {
  if (typeof localStorage === 'undefined') return undefined;
  try {
    const raw = localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY);
    if (!raw) return undefined;
    let value = raw.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = JSON.parse(value) as string;
    }
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed || trimmed === '__inbox__' || trimmed === '__all__' || trimmed === 'null') {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}

function swallow(promise: Promise<unknown> | unknown, context: string): void {
  if (promise && typeof (promise as Promise<unknown>).catch === 'function') {
    (promise as Promise<unknown>).catch((error: unknown) => {
      console.warn(`[MindMapAnchorEdges::${context}] sync failed`, error);
    });
  }
}

/** 即时上报单个节点的出处边（摘录入图 / 追加锚点后，阅读器页边徽标与底色 <16ms 更新） */
export function upsertNodeAnchorEdges(
  mindmapId: string | null,
  node: MindMapNode | null | undefined,
  options?: {
    studySpaceId?: string | null;
    root?: MindMapNode | null;
    styleId?: string;
    branchColor?: string;
  },
): void {
  const sink = activeSink();
  if (!sink || !mindmapId || !node) return;
  try {
    const resolvedSpaceId =
      options?.studySpaceId === undefined ? readActiveStudySpaceId() : options.studySpaceId;
    const resolvedColor =
      options?.branchColor ??
      (options?.root
        ? resolveSingleNodeBranchColor(options.root, node.id, options.styleId ?? 'default')
        : undefined);
    const edges = collectNodeAnchorEdgeInputs(mindmapId, node, resolvedSpaceId, resolvedColor);
    if (edges.length === 0) return;
    swallow(sink.upsertAnchorEdges(edges), 'upsertNode');
    lastSyncedSignature.delete(mindmapId);
  } catch (error) {
    console.warn('[MindMapAnchorEdges::upsertNode] sync failed', error);
  }
}

/** 批量上报多个节点的出处边（单次色彩树解析 + 单次 IPC 批量 upsert） */
export function upsertNodesAnchorEdges(
  mindmapId: string | null,
  nodes: readonly (MindMapNode | null | undefined)[],
  options?: {
    studySpaceId?: string | null;
    root?: MindMapNode | null;
    styleId?: string;
  },
): void {
  const sink = activeSink();
  if (!sink || !mindmapId || nodes.length === 0) return;
  try {
    const resolvedSpaceId =
      options?.studySpaceId === undefined ? readActiveStudySpaceId() : options.studySpaceId;
    const colorMap = options?.root
      ? resolveNodeBranchColors(options.root, options.styleId ?? 'default')
      : null;
    const edges: MindMapAnchorEdgeUpsertInput[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node) continue;
      const resolvedColor = colorMap?.get(node.id);
      nodeEdgeInputs(mindmapId, node, resolvedColor, resolvedSpaceId, edges);
    }
    if (edges.length === 0) return;
    swallow(sink.upsertAnchorEdges(edges), 'upsertNodesBatch');
    lastSyncedSignature.delete(mindmapId);
  } catch (error) {
    console.warn('[MindMapAnchorEdges::upsertNodesBatch] sync failed', error);
  }
}

/**
 * 保存成功、删除节点或切换分支色后全量对账：upsert 当前全部边并按来源剪除已不存在的边。
 * 与上次对账结果（含 branchColor）相同时跳过（避免每次保存都走 IPC）。永不抛错。
 */
export function syncMindMapAnchorEdges(
  mindmapId: string | null,
  root: MindMapNode | null | undefined,
  options?: { force?: boolean; studySpaceId?: string | null; styleId?: string },
): void {
  const sink = activeSink();
  if (!sink || !mindmapId || !root) return;
  try {
    const resolvedSpaceId =
      options?.studySpaceId === undefined ? readActiveStudySpaceId() : options.studySpaceId;
    const edges = collectMindMapAnchorEdgeInputs(
      mindmapId,
      root,
      resolvedSpaceId,
      options?.styleId ?? 'default',
    );
    const keepEdgeIds = edges.map((edge) => edge.edgeId!);
    const signature = edges
      .map(
        (edge) =>
          `${edge.edgeId}|${edge.sourceLabel ?? ''}|${edge.branchColor ?? ''}|${edge.studySpaceId ?? ''}`,
      )
      .sort()
      .join(',');
    if (!options?.force && lastSyncedSignature.get(mindmapId) === signature) return;
    lastSyncedSignature.set(mindmapId, signature);
    const onFailure = (error: unknown) => {
      if (lastSyncedSignature.get(mindmapId) === signature) lastSyncedSignature.delete(mindmapId);
      console.warn('[MindMapAnchorEdges::sync] sync failed', error);
    };
    if (edges.length > 0) swallow(sink.upsertAnchorEdges(edges).catch(onFailure), 'upsert');
    swallow(
      sink.pruneAnchorEdgesBySource({
        sourceKind: 'mindmap',
        sourceResourceId: mindmapId,
        keepEdgeIds,
      }).catch(onFailure),
      'prune',
    );
  } catch (error) {
    console.warn('[MindMapAnchorEdges::sync] sync failed', error);
  }
}

/** 仅供测试 */
export function __resetMindMapAnchorEdgeSyncForTests(): void {
  anchorEdgeSinks.length = 0;
  lastSyncedSignature.clear();
  activeStagingDragId = null;
}
