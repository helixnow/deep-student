/**
 * 知识导图导入器
 *
 * 支持格式：
 * - .xmind（content.json / content.xml，zip 流式读 + 体积上限）
 * - .mmap（MindManager，zip 内 Document.xml，与后端 chat 导入能力对齐）
 * - OPML (Outline Processor Markup Language)
 * - Markdown（大纲格式，与粘贴解析共用 pasteMarkdown 真源）
 * - .mm 大纲文件（XML）
 * - JSON（原生格式）
 */

import { nanoid } from 'nanoid';
import i18n from 'i18next';
import JSZip from 'jszip';
import type {
  MindMapAssociation,
  MindMapDocument,
  MindMapImage,
  MindMapNode,
  MindMapSheetMeta,
  MindMapSummaryBrace,
  NodeStyle,
} from '../types';
import { markdownListToNodes } from './pasteMarkdown';
import { createImageSanitizeBudget, sanitizeNodeImages } from './imageSanitize';
import {
  normalizeNodeExcerptFields,
  sanitizeStagingExcerpts,
} from './nodeAnchors';
import { sanitizeDocumentSummaries } from './summaryBraces';
import {
  assertSafeXmlSource,
  importFromFreemindXml,
  importFromMermaidMindmap,
  unwrapMermaidNodeToken,
} from './sotaIoFormats';

export { importFromFreemindXml, importFromMermaidMindmap, unwrapMermaidNodeToken };

export const MINDMAP_SUPPORTED_IMPORT_EXTENSIONS = [
  'xmind',
  'mmap',
  'opml',
  'md',
  'markdown',
  'mmd',
  'mermaid',
  'json',
  'mm',
  'txt',
] as const;

export function getMindMapImportDialogFilters(): Array<{ name: string; extensions: string[] }> {
  return [
    {
      name: i18n.t('mindmap:import.filterName'),
      extensions: [...MINDMAP_SUPPORTED_IMPORT_EXTENSIONS],
    },
    {
      name: i18n.t('mindmap:import.filterMermaid'),
      extensions: ['mmd', 'mermaid'],
    },
    {
      name: i18n.t('mindmap:import.filterFreemind'),
      extensions: ['mm'],
    },
  ];
}

/**
 * 最大导入深度限制，防止恶意数据导致栈溢出
 * ★ P0 修复
 */
const MAX_IMPORT_DEPTH = 100;

/**
 * 最大导入节点数量限制
 */
const MAX_IMPORT_NODES = 10000;

const XMIND_CONTENT_JSON = 'content.json';
const XMIND_CONTENT_XML = 'content.xml';

export const MAX_XMIND_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_XMIND_CONTENT_BYTES = 32 * 1024 * 1024;
export const MAX_TEXT_IMPORT_BYTES = 32 * 1024 * 1024;

interface XmindSummaryJson {
  id?: string;
  range?: string;
  topicId?: string;
  title?: string;
}

interface XmindTopicJson {
  id?: string;
  title?: string;
  notes?: {
    plain?: { content?: string };
    html?: { content?: string };
  };
  markers?: Array<{ markerId?: string }>;
  labels?: string[];
  style?: {
    properties?: Record<string, unknown>;
  };
  /** 主题图片（可解析的小图内联嵌入；其余计数上报并留备注占位） */
  image?: { src?: string; width?: unknown; height?: unknown };
  /** 主题概要：解析为原生 MindMapSummaryBrace（无法映射的单节点/越界条目计入 droppedSummaries） */
  summaries?: XmindSummaryJson[];
  children?: {
    attached?: XmindTopicJson[];
    summary?: XmindTopicJson[];
  };
}

const MAX_ASSOCIATION_LABEL_CHARS = 240;
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SAFE_FUNC_COLOR_RE = /^(?:rgba?|hsla?|oklch|oklab)\([\d\s.,%/+-]+\)$/i;
const SAFE_NAMED_COLOR_RE = /^[a-z]{3,24}$/i;
const SAFE_VAR_COLOR_RE = /^var\(--[a-z0-9_-]{1,64}\)$/i;
const UNSAFE_CSS_TOKEN_RE = /[;<>"'\\]|url\s*\(|expression\s*\(/i;
const SAFE_DASHARRAY_RE = /^[\d.\s,%]{1,64}$/;

function sanitizeCssColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  if (trimmed.toLowerCase() === 'none') return undefined;
  if (UNSAFE_CSS_TOKEN_RE.test(trimmed)) return undefined;
  if (
    SAFE_HEX_COLOR_RE.test(trimmed) ||
    SAFE_FUNC_COLOR_RE.test(trimmed) ||
    SAFE_NAMED_COLOR_RE.test(trimmed) ||
    SAFE_VAR_COLOR_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return undefined;
}

function collectTreeNodeIds(root: MindMapNode): Set<string> {
  const ids = new Set<string>();
  const stack: MindMapNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.id) ids.add(node.id);
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        stack.push(child);
      }
    }
  }
  return ids;
}

function sanitizeAssociationStyle(raw: unknown): MindMapAssociation['style'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const style: NonNullable<MindMapAssociation['style']> = {};
  const stroke = sanitizeCssColor(candidate.stroke);
  if (stroke) style.stroke = stroke;
  if (
    typeof candidate.strokeWidth === 'number' &&
    Number.isFinite(candidate.strokeWidth) &&
    candidate.strokeWidth >= 0 &&
    candidate.strokeWidth <= 24
  ) {
    style.strokeWidth = candidate.strokeWidth;
  }
  if (typeof candidate.strokeDasharray === 'string') {
    const dash = candidate.strokeDasharray.trim();
    if (dash && SAFE_DASHARRAY_RE.test(dash)) {
      style.strokeDasharray = dash;
    }
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

/**
 * 节点样式白名单清洗：阻断 JSON 导入中携带非法字符串数值（如 fontSize 注入 SVG 属性/脚本）或危险 CSS 值。
 */
export function sanitizeNodeStyle(raw: unknown): NodeStyle | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const style: NodeStyle = {};

  if (candidate.bgColor === 'transparent') {
    style.bgColor = 'transparent';
  } else {
    const bg = sanitizeCssColor(candidate.bgColor);
    if (bg) style.bgColor = bg;
  }

  if (candidate.textColor === 'inherit') {
    style.textColor = 'inherit';
  } else {
    const fg = sanitizeCssColor(candidate.textColor);
    if (fg) style.textColor = fg;
  }

  if (
    typeof candidate.fontSize === 'number' &&
    Number.isFinite(candidate.fontSize) &&
    candidate.fontSize >= 8 &&
    candidate.fontSize <= 96
  ) {
    style.fontSize = candidate.fontSize;
  }

  if (candidate.fontWeight === 'normal' || candidate.fontWeight === 'bold') {
    style.fontWeight = candidate.fontWeight;
  }
  if (candidate.fontStyle === 'normal' || candidate.fontStyle === 'italic') {
    style.fontStyle = candidate.fontStyle;
  }
  if (
    candidate.textDecoration === 'none' ||
    candidate.textDecoration === 'underline' ||
    candidate.textDecoration === 'line-through'
  ) {
    style.textDecoration = candidate.textDecoration;
  }
  if (
    candidate.headingLevel === 'h1' ||
    candidate.headingLevel === 'h2' ||
    candidate.headingLevel === 'h3'
  ) {
    style.headingLevel = candidate.headingLevel;
  }
  if (typeof candidate.icon === 'string') {
    const trimmedIcon = candidate.icon.trim();
    if (trimmedIcon && trimmedIcon.length <= 16 && !/[<>"'\\]/.test(trimmedIcon)) {
      style.icon = trimmedIcon;
    }
  }
  if (typeof candidate.showCheckbox === 'boolean') {
    style.showCheckbox = candidate.showCheckbox;
  }

  return Object.keys(style).length > 0 ? style : undefined;
}

/**
 * 校验并清洗导入文档中的跨分支关联线列表：
 * - 丢弃端点不存在、自指环、重复无向节点对的条目；
 * - 去重/补全唯一 id；修剪并截断 label；按白名单清洗 style。
 */
export function sanitizeDocumentAssociations(
  raw: unknown,
  root: MindMapNode,
): MindMapAssociation[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const validNodeIds = collectTreeNodeIds(root);
  const out: MindMapAssociation[] = [];
  const seenIds = new Set<string>();
  const seenPairs = new Set<string>();
  const reservedExplicitIds = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawId = (item as Record<string, unknown>).id;
    if (typeof rawId === 'string' && rawId.trim()) {
      reservedExplicitIds.add(rawId.trim());
    }
  }

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    const source = typeof candidate.source === 'string' ? candidate.source.trim() : '';
    const target = typeof candidate.target === 'string' ? candidate.target.trim() : '';
    if (!source || !target || source === target) continue;
    if (!validNodeIds.has(source) || !validNodeIds.has(target)) continue;

    const pairKey = source < target ? `${source}\0${target}` : `${target}\0${source}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    const rawId = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    let id = rawId && !seenIds.has(rawId) ? rawId : '';
    if (!id) {
      id = `assoc_${nanoid(10)}`;
      while (seenIds.has(id) || reservedExplicitIds.has(id)) {
        id = `assoc_${nanoid(10)}`;
      }
    }
    seenIds.add(id);

    const rawLabel =
      typeof candidate.label === 'string'
        ? candidate.label.replace(/\r\n?/g, ' ').trim().slice(0, MAX_ASSOCIATION_LABEL_CHARS)
        : '';
    const style = sanitizeAssociationStyle(candidate.style);

    out.push({
      id,
      source,
      target,
      ...(rawLabel ? { label: rawLabel } : {}),
      ...(style ? { style } : {}),
    });
  }

  return out.length > 0 ? out : undefined;
}

/**
 * .xmind 导入丢弃项统计（P3 导入报告）。
 * 传入 importFromXmindZip 可选参数收集静默丢弃的图片/概要数量，供 UI toast 展示。
 * embeddedImages 记录成功内联为 data URL 的小图数量（不算丢弃）。
 */
export interface XmindImportReport {
  droppedImages: number;
  droppedSummaries: number;
  embeddedImages: number;
}

export function createXmindImportReport(): XmindImportReport {
  return { droppedImages: 0, droppedSummaries: 0, embeddedImages: 0 };
}

/** .xmind sheet 级关联线（自由连线，非父子边） */
interface XmindRelationshipJson {
  id?: string;
  end1Id?: string;
  end2Id?: string;
  title?: string;
}

/**
 * .xmind 任务进度 marker → completed。
 * task-done 视为已完成，其余 task-*（start/half/quarter 等中间进度）视为未完成任务。
 */
function taskMarkerToCompleted(markerIds: string[]): boolean | undefined {
  const taskMarker = markerIds.find((id) => id.startsWith('task-'));
  if (!taskMarker) return undefined;
  return taskMarker === 'task-done';
}

/**
 * .xmind 非任务元数据 → 原生字段与备注映射：
 * - `priority-1..6` marker → 直接写入原生 `node.priority`（1–6，不再降级拼接 `[PN] ` 标题前缀）；
 * - labels → 备注附注行「标签：…」；
 * - 其余非 task/1..6 priority marker（flag/star/smiley 等）→ 备注附注行「.xmind 标记：…」。
 */
function collectXmindExtras(
  markerIds: string[],
  labels: string[],
): { priority?: number; noteSuffixLines: string[] } {
  let priority: number | undefined;
  let matchedPriorityMarker: string | undefined;
  for (const id of markerIds) {
    const match = /^priority-(\d+)$/.exec(id);
    if (!match) continue;
    const value = Number.parseInt(match[1], 10);
    if (Number.isInteger(value) && value >= 1 && value <= 6) {
      priority = value;
      matchedPriorityMarker = id;
      break;
    }
  }
  const otherMarkers = markerIds.filter(
    (id) => !id.startsWith('task-') && id !== matchedPriorityMarker,
  );
  const noteSuffixLines: string[] = [];
  if (labels.length > 0) {
    noteSuffixLines.push(i18n.t('mindmap:import.labelsNote', { labels: labels.join(', ') }));
  }
  if (otherMarkers.length > 0) {
    noteSuffixLines.push(i18n.t('mindmap:import.markersNote', { markers: otherMarkers.join(', ') }));
  }
  return { ...(priority !== undefined ? { priority } : {}), noteSuffixLines };
}

/** 解析 .xmind 概要范围表达式（如 "(0,1)" / "[1, 3]"），返回 0-based [start, end] */
function parseXmindSummaryRange(rawRange: string | undefined): [number, number] | null {
  if (!rawRange) return null;
  const match = /^\s*[([]\s*(\d+)\s*,\s*(\d+)\s*[)\]]\s*$/.exec(rawRange);
  if (!match) return null;
  const a = Number.parseInt(match[1], 10);
  const b = Number.parseInt(match[2], 10);
  if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
  return a <= b ? [a, b] : [b, a];
}

function allocateSummaryBraceId(requestedId: string | undefined, usedIds: Set<string>): string {
  const cleaned = requestedId?.trim();
  if (cleaned && !usedIds.has(cleaned)) {
    usedIds.add(cleaned);
    return cleaned;
  }
  let generated = `sum_${nanoid(8)}`;
  while (usedIds.has(generated)) generated = `sum_${nanoid(8)}`;
  usedIds.add(generated);
  return generated;
}

function appendXmindSummaryEntry(
  entry: { id?: string; range?: string; label?: string },
  parentId: string,
  attachedChildren: MindMapNode[],
  outSummaries: MindMapSummaryBrace[],
  usedSummaryIds: Set<string>,
  report?: XmindImportReport,
): void {
  const range = parseXmindSummaryRange(entry.range);
  if (
    !range ||
    range[0] === range[1] ||
    range[0] < 0 ||
    range[1] >= attachedChildren.length
  ) {
    if (report) report.droppedSummaries += 1;
    return;
  }
  const startChild = attachedChildren[range[0]];
  const endChild = attachedChildren[range[1]];
  if (!startChild || !endChild || startChild.id === endChild.id) {
    if (report) report.droppedSummaries += 1;
    return;
  }
  outSummaries.push({
    id: allocateSummaryBraceId(entry.id, usedSummaryIds),
    parentId,
    startChildId: startChild.id,
    endChildId: endChild.id,
    label: (entry.label ?? '').replace(/\r\n?/g, ' ').trim(),
  });
}

/** 组合原始备注与附注行；两者皆空时返回 undefined */
function composeNote(baseNote: string | undefined, suffixLines: string[]): string | undefined {
  const parts = [...(baseNote ? [baseNote] : []), ...suffixLines];
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function createImportStats() {
  return { nodeCount: 0 };
}

function claimImportedNode(stats: { nodeCount: number }, depth: number, format: string): void {
  if (depth > MAX_IMPORT_DEPTH) {
    throw new Error(`${format} depth exceeds maximum limit (${MAX_IMPORT_DEPTH})`);
  }
  stats.nodeCount += 1;
  if (stats.nodeCount > MAX_IMPORT_NODES) {
    throw new Error(`Node count exceeds maximum limit (${MAX_IMPORT_NODES})`);
  }
}

function stripHtml(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new DOMParser().parseFromString(value, 'text/html');
  return parsed.body.textContent?.trim() || undefined;
}

function allocateXmindNodeId(
  requestedId: string | undefined,
  usedIds: Set<string>,
  forceRoot: boolean,
): string {
  if (forceRoot) {
    usedIds.add('root');
    return 'root';
  }
  if (requestedId && !usedIds.has(requestedId)) {
    usedIds.add(requestedId);
    return requestedId;
  }
  let generated = nanoid(10);
  while (usedIds.has(generated)) generated = nanoid(10);
  usedIds.add(generated);
  return generated;
}

/**
 * 图片节点降级占位（B12）：无法内联嵌入的图片不再完全静默丢弃，
 * 而是在备注中保留占位说明（原主题含几张图片），配合导入报告 toast 提示。
 */
function imagePlaceholderLines(droppedImageCount: number): string[] {
  if (droppedImageCount <= 0) return [];
  return [i18n.t('mindmap:import.imagePlaceholderNote', {
    count: droppedImageCount,
    defaultValue: '[Image placeholder] The original topic contained {{count}} image(s) that could not be embedded',
  })];
}

// ============================================================================
// 内嵌图片提取（.xmind zip 内 resources/attachments 小图 → data URL）
// ============================================================================

/** 单张内联图片的体积上限；超过则降级为备注占位（避免文档 JSON 膨胀） */
export const MAX_INLINE_IMAGE_BYTES = 256 * 1024;

/** 整次导入可内联的图片数量上限；超出的引用直接降级为备注占位 */
export const MAX_IMPORT_IMAGE_COUNT = 128;

/**
 * 整次导入的图片累计解压字节预算（瞬时内存防线）：
 * 高度可压缩的重复内容可以把大量图片装进 16 MiB 压缩包，
 * 单图 256 KiB 上限乘以节点数上限（10000）理论上仍可达 GiB 级，必须有累计硬顶。
 * 该预算按「实际解压出的字节」记账（含最终未内联的图片），在流式读取中途硬中断。
 */
export const MAX_IMPORT_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * 整次导入的内联 data URL 累计字符预算（文档持久化体积防线）：
 * base64 比原始字节膨胀约 1/3，这里限制的是真正写进文档 JSON 的字符量。
 */
export const MAX_IMPORT_IMAGE_INLINE_TOTAL_BYTES = 8 * 1024 * 1024;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

/** 转换阶段（同步）收集的图片引用；zip 解析（异步）在拓扑构建完成后统一进行 */
interface PendingNodeImage {
  node: MindMapNode;
  src?: string;
  width?: number;
  height?: number;
}

function toFiniteNumber(value: unknown): number | undefined {
  const num = typeof value === 'string' ? Number(value) : value;
  return typeof num === 'number' && Number.isFinite(num) && num > 0 ? num : undefined;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * 单次导入的图片预算（对整个 resolvePendingImages 调用即整次导入生效）。
 * 三条独立防线：图片数量、累计解压字节（瞬时内存）、累计内联字符（文档体积）。
 */
interface ImageImportBudget {
  imagesRemaining: number;
  decompressedBytesRemaining: number;
  inlineBytesRemaining: number;
}

function createImageImportBudget(): ImageImportBudget {
  return {
    imagesRemaining: MAX_IMPORT_IMAGE_COUNT,
    decompressedBytesRemaining: MAX_IMPORT_IMAGE_TOTAL_BYTES,
    inlineBytesRemaining: MAX_IMPORT_IMAGE_INLINE_TOTAL_BYTES,
  };
}

/** 尝试把一条图片引用内联进节点；成功返回 true，失败（缺资源/超限/超预算/类型不明）返回 false */
async function tryEmbedImage(
  zip: JSZip,
  item: PendingNodeImage,
  budget: ImageImportBudget,
): Promise<boolean> {
  const raw = item.src?.trim();
  if (!raw) return false;
  // .xmind 内部引用形如 xap:resources/xxx.png 或 xap:attachments/xxx.png
  const path = raw.replace(/^xap:/i, '').replace(/^\/+/, '');
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) return false;
  const entry = zip.file(path);
  if (!entry) return false;
  if (budget.imagesRemaining <= 0) return false;

  // 解压前前置拒绝：advertised uncompressed size 超过单图上限或剩余累计预算时
  // 一个字节都不解压。zip 头部字段可伪造，所以这只是省内存的快路径，
  // 真正的防线是 readZipEntryWithLimit 内的流式累计硬中断。
  const perImageLimit = Math.min(MAX_INLINE_IMAGE_BYTES, budget.decompressedBytesRemaining);
  if (perImageLimit <= 0) return false;
  const advertised = zipEntryAdvertisedSize(entry);
  if (advertised !== undefined && advertised > perImageLimit) return false;

  let bytes: Uint8Array;
  try {
    bytes = await readZipEntryWithLimit(
      entry,
      perImageLimit,
      `image exceeds inline limit (${perImageLimit} bytes)`,
    );
  } catch {
    return false;
  }
  if (bytes.byteLength === 0) return false;
  // 解压预算按实际解压字节记账，即使后面因内联预算不足而放弃该图
  budget.decompressedBytesRemaining -= bytes.byteLength;

  const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
  if (dataUrl.length > budget.inlineBytesRemaining) return false;
  budget.imagesRemaining -= 1;
  budget.inlineBytesRemaining -= dataUrl.length;

  const image: MindMapImage = {
    src: dataUrl,
    name: path.split('/').pop(),
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
  };
  item.node.images = [...(item.node.images ?? []), image];
  return true;
}

/**
 * 统一解析转换阶段收集的图片引用：
 * 可内联的挂到 node.images（导入报告计 embeddedImages），
 * 其余按节点聚合计入 droppedImages 并在备注追加占位行（保持既有降级行为）。
 * 整次导入共享一份图片预算（数量/累计解压字节/累计内联字符）。
 */
async function resolvePendingImages(
  zip: JSZip,
  pending: PendingNodeImage[],
  report?: XmindImportReport,
): Promise<void> {
  const budget = createImageImportBudget();
  const droppedByNode = new Map<MindMapNode, number>();
  for (const item of pending) {
    if (await tryEmbedImage(zip, item, budget)) {
      if (report) report.embeddedImages += 1;
    } else {
      droppedByNode.set(item.node, (droppedByNode.get(item.node) ?? 0) + 1);
      if (report) report.droppedImages += 1;
    }
  }
  for (const [node, count] of droppedByNode) {
    node.note = composeNote(node.note, imagePlaceholderLines(count));
  }
}

function xmindJsonTopicToNode(
  topic: XmindTopicJson,
  depth: number,
  stats: { nodeCount: number },
  usedIds: Set<string>,
  idMap: Map<string, string>,
  forceRoot = false,
  report?: XmindImportReport,
  pendingImages?: PendingNodeImage[],
  outSummaries?: MindMapSummaryBrace[],
  usedSummaryIds?: Set<string>,
): MindMapNode {
  claimImportedNode(stats, depth, '.xmind');
  const plainNote = topic.notes?.plain?.content?.trim();
  const htmlNote = stripHtml(topic.notes?.html?.content);
  const assignedId = allocateXmindNodeId(topic.id, usedIds, forceRoot);
  // 记录 原始 topic id → 实际节点 id，供 relationships 端点重映射
  if (topic.id && !idMap.has(topic.id)) {
    idMap.set(topic.id, assignedId);
  }
  const markerIds = (topic.markers || [])
    .map((marker) => marker?.markerId)
    .filter((id): id is string => typeof id === 'string');
  const completed = taskMarkerToCompleted(markerIds);
  const labels = (topic.labels || []).filter(
    (label): label is string => typeof label === 'string' && label.trim().length > 0,
  );
  const extras = collectXmindExtras(markerIds, labels);
  const children = (topic.children?.attached || []).map((child) =>
    xmindJsonTopicToNode(
      child,
      depth + 1,
      stats,
      usedIds,
      idMap,
      false,
      report,
      pendingImages,
      outSummaries,
      usedSummaryIds,
    ));
  // 解析 .xmind 概要（summaries + children.summary）为原生 MindMapSummaryBrace
  if (Array.isArray(topic.summaries) && topic.summaries.length > 0) {
    const summaryTitlesById = new Map<string, string>();
    for (const summaryTopic of topic.children?.summary ?? []) {
      if (summaryTopic?.id) {
        summaryTitlesById.set(summaryTopic.id, summaryTopic.title?.trim() ?? '');
      }
    }
    const targetSummaries = outSummaries ?? [];
    const summaryIds = usedSummaryIds ?? new Set<string>();
    for (const entry of topic.summaries) {
      const label =
        (entry?.topicId ? summaryTitlesById.get(entry.topicId) : undefined) ??
        entry?.title?.trim() ??
        '';
      appendXmindSummaryEntry(
        { id: entry?.id, range: entry?.range, label },
        assignedId,
        children,
        targetSummaries,
        summaryIds,
        report,
      );
    }
  } else if (Array.isArray(topic.children?.summary) && topic.children.summary.length > 0) {
    if (report) report.droppedSummaries += topic.children.summary.length;
  }
  const safeFill = sanitizeCssColor(topic.style?.properties?.['svg:fill']);
  const node: MindMapNode = {
    id: assignedId,
    text: topic.title?.trim() || i18n.t('mindmap:import.unnamedTopic'),
    note: composeNote(plainNote || htmlNote, extras.noteSuffixLines),
    ...(extras.priority !== undefined ? { priority: extras.priority } : {}),
    ...(completed !== undefined ? { completed } : {}),
    ...(safeFill ? { style: { bgColor: safeFill } } : {}),
    children,
  };
  if (topic.image && typeof topic.image === 'object') {
    pendingImages?.push({
      node,
      src: typeof topic.image.src === 'string' ? topic.image.src : undefined,
      width: toFiniteNumber(topic.image.width),
      height: toFiniteNumber(topic.image.height),
    });
  }
  return node;
}

function directChildrenByLocalName(element: Element, localName: string): Element[] {
  return Array.from(element.children).filter(
    (child) => child.localName.toLowerCase() === localName.toLowerCase(),
  );
}

function firstDescendantByLocalName(element: Element, localName: string): Element | null {
  return Array.from(element.getElementsByTagName('*')).find(
    (child) => child.localName.toLowerCase() === localName.toLowerCase(),
  ) || null;
}

/** 按 localName 匹配属性（.xmind XML 属性常带命名空间前缀：xhtml:src / svg:width） */
function attrByLocalName(element: Element, localName: string): string | undefined {
  for (const attr of Array.from(element.attributes)) {
    if (attr.localName === localName) return attr.value;
  }
  return undefined;
}

function xmindXmlTopicToNode(
  topic: Element,
  depth: number,
  stats: { nodeCount: number },
  usedIds: Set<string>,
  idMap: Map<string, string>,
  forceRoot = false,
  report?: XmindImportReport,
  pendingImages?: PendingNodeImage[],
  outSummaries?: MindMapSummaryBrace[],
  usedSummaryIds?: Set<string>,
): MindMapNode {
  claimImportedNode(stats, depth, '.xmind');
  // <xhtml:img>（localName=img）先收集引用，拓扑构建完成后统一尝试从 zip 内联
  const imageElements = directChildrenByLocalName(topic, 'img');
  const title = directChildrenByLocalName(topic, 'title')[0]?.textContent?.trim();
  const notes = directChildrenByLocalName(topic, 'notes')[0];
  const note = notes
    ? firstDescendantByLocalName(notes, 'plain')?.textContent?.trim()
      || firstDescendantByLocalName(notes, 'html')?.textContent?.trim()
      || undefined
    : undefined;
  // XML marker：<marker-refs><marker-ref marker-id="task-done"/></marker-refs>
  const markerRefs = directChildrenByLocalName(topic, 'marker-refs')[0];
  const markerIds = markerRefs
    ? directChildrenByLocalName(markerRefs, 'marker-ref')
      .map((ref) => ref.getAttribute('marker-id'))
      .filter((id): id is string => !!id)
    : [];
  const completed = taskMarkerToCompleted(markerIds);
  // XML labels：<labels><label>…</label></labels>
  const labelsContainer = directChildrenByLocalName(topic, 'labels')[0];
  const labels = labelsContainer
    ? directChildrenByLocalName(labelsContainer, 'label')
      .map((label) => label.textContent?.trim())
      .filter((label): label is string => !!label)
    : [];
  const extras = collectXmindExtras(markerIds, labels);
  const childrenContainer = directChildrenByLocalName(topic, 'children')[0];
  const topicsGroups = childrenContainer
    ? directChildrenByLocalName(childrenContainer, 'topics').filter(
      (group) => !group.getAttribute('type') || group.getAttribute('type') === 'attached',
    )
    : [];
  const childTopics = topicsGroups.flatMap((group) => directChildrenByLocalName(group, 'topic'));
  const originalId = topic.getAttribute('id') || undefined;
  const assignedId = allocateXmindNodeId(originalId, usedIds, forceRoot);
  if (originalId && !idMap.has(originalId)) {
    idMap.set(originalId, assignedId);
  }
  const children = childTopics.map((child) =>
    xmindXmlTopicToNode(
      child,
      depth + 1,
      stats,
      usedIds,
      idMap,
      false,
      report,
      pendingImages,
      outSummaries,
      usedSummaryIds,
    ));
  // 解析 XML <summaries><summary range="(0,1)" topic-id="..."/> + <topics type="summary">
  const summaryGroups = childrenContainer
    ? directChildrenByLocalName(childrenContainer, 'topics').filter(
      (group) => group.getAttribute('type') === 'summary',
    )
    : [];
  const summaryTopics = summaryGroups.flatMap((g) => directChildrenByLocalName(g, 'topic'));
  const summariesContainer = directChildrenByLocalName(topic, 'summaries')[0];
  const summaryElements = summariesContainer
    ? directChildrenByLocalName(summariesContainer, 'summary')
    : [];
  if (summaryElements.length > 0) {
    const summaryTitlesById = new Map<string, string>();
    for (const summaryTopic of summaryTopics) {
      const stId = summaryTopic.getAttribute('id')?.trim();
      if (stId) {
        summaryTitlesById.set(
          stId,
          directChildrenByLocalName(summaryTopic, 'title')[0]?.textContent?.trim() ?? '',
        );
      }
    }
    const targetSummaries = outSummaries ?? [];
    const summaryIds = usedSummaryIds ?? new Set<string>();
    for (const summaryEl of summaryElements) {
      const topicId = summaryEl.getAttribute('topic-id')?.trim() || undefined;
      const fallbackTitle = directChildrenByLocalName(summaryEl, 'title')[0]?.textContent?.trim();
      const label = (topicId ? summaryTitlesById.get(topicId) : undefined) ?? fallbackTitle ?? '';
      appendXmindSummaryEntry(
        {
          id: summaryEl.getAttribute('id') ?? undefined,
          range: summaryEl.getAttribute('range') ?? undefined,
          label,
        },
        assignedId,
        children,
        targetSummaries,
        summaryIds,
        report,
      );
    }
  } else if (summaryTopics.length > 0) {
    if (report) report.droppedSummaries += summaryTopics.length;
  }
  const node: MindMapNode = {
    id: assignedId,
    text: title || i18n.t('mindmap:import.unnamedTopic'),
    note: composeNote(note, extras.noteSuffixLines),
    ...(extras.priority !== undefined ? { priority: extras.priority } : {}),
    ...(completed !== undefined ? { completed } : {}),
    children,
  };
  for (const img of imageElements) {
    pendingImages?.push({
      node,
      src: attrByLocalName(img, 'src'),
      width: toFiniteNumber(attrByLocalName(img, 'width')),
      height: toFiniteNumber(attrByLocalName(img, 'height')),
    });
  }
  return node;
}

/**
 * 把 .xmind 关联线端点重映射到导入后的节点 id，丢弃端点缺失/自指的连线。
 */
function remapXmindRelationships(
  relationships: Array<{ end1?: string; end2?: string; label?: string }>,
  idMap: Map<string, string>,
): MindMapAssociation[] {
  const associations: MindMapAssociation[] = [];
  for (const rel of relationships) {
    const source = rel.end1 ? idMap.get(rel.end1) : undefined;
    const target = rel.end2 ? idMap.get(rel.end2) : undefined;
    if (!source || !target || source === target) continue;
    const label = rel.label?.trim();
    associations.push({
      id: `assoc_${nanoid(10)}`,
      source,
      target,
      ...(label ? { label } : {}),
    });
  }
  return associations;
}

function createXmindDocument(
  root: MindMapNode,
  associations?: MindMapAssociation[],
  sheets?: MindMapSheetMeta[],
  summaries?: MindMapSummaryBrace[],
): MindMapDocument {
  const validSummaries = sanitizeDocumentSummaries(summaries, root);
  return {
    version: '1.0',
    root,
    meta: {
      createdAt: new Date().toISOString(),
      ...(sheets && sheets.length > 0 ? { sheets } : {}),
    },
    ...(associations && associations.length > 0 ? { associations } : {}),
    ...(validSummaries && validSummaries.length > 0 ? { summaries: validSummaries } : {}),
  };
}

/**
 * 多 sheet 文件保持「合成虚拟根」策略（运行时仍是单树模型），
 * 但在根备注中说明来源，并把 sheet → 一级子节点的对应关系记录到
 * meta.sheets（多 sheet 数据模型第一步，未来多画布 UI 可直接升格）。
 */
function createMultiSheetRoot(
  children: MindMapNode[],
  sheetTitles: string[],
): { root: MindMapNode; sheets: MindMapSheetMeta[] } {
  const normalizedTitles = sheetTitles.map(
    (title) => title.trim() || i18n.t('mindmap:import.unnamedTopic'),
  );
  const root: MindMapNode = {
    id: 'root',
    text: i18n.t('mindmap:import.importedMap'),
    note: i18n.t('mindmap:import.multiSheetNote', {
      count: children.length,
      titles: normalizedTitles.join(', '),
    }),
    children,
  };
  const sheets: MindMapSheetMeta[] = children.map((child, index) => ({
    id: `sheet_${nanoid(8)}`,
    title: normalizedTitles[index] ?? i18n.t('mindmap:import.unnamedTopic'),
    rootNodeId: child.id,
  }));
  return { root, sheets };
}

interface XmindStreamHelper {
  on(event: 'data', callback: (chunk: Uint8Array) => void): XmindStreamHelper;
  on(event: 'end', callback: () => void): XmindStreamHelper;
  on(event: 'error', callback: (error: Error) => void): XmindStreamHelper;
  pause(): XmindStreamHelper;
  resume(): XmindStreamHelper;
}

/** JSZip 内部记录的 advertised uncompressed size（zip 头部声明值，可被伪造，仅作前置拒绝） */
function zipEntryAdvertisedSize(entry: JSZip.JSZipObject): number | undefined {
  const size = (entry as unknown as {
    _data?: { uncompressedSize?: number };
  })._data?.uncompressedSize;
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : undefined;
}

/**
 * 流式读取 zip entry：先按 advertised size 前置拒绝（省内存快路径），
 * 再在解压过程中做累计字节数硬中断（pause + reject，不等待整个 entry 解压完成）。
 * advertised size 可被伪造，流式累计才是真正的防线。
 */
async function readZipEntryWithLimit(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  limitErrorMessage: string,
): Promise<Uint8Array> {
  const advertisedSize = zipEntryAdvertisedSize(entry);
  if (advertisedSize !== undefined && advertisedSize > maxBytes) {
    throw new Error(limitErrorMessage);
  }

  const stream = (entry as unknown as {
    internalStream(type: 'uint8array'): XmindStreamHelper;
  }).internalStream('uint8array');
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    stream
      .on('data', (chunk) => {
        if (settled) return;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          settled = true;
          stream.pause();
          reject(new Error(limitErrorMessage));
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      })
      .on('end', () => {
        if (settled) return;
        settled = true;
        const combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(combined);
      })
      .resume();
  });
}

async function readXmindContent(entry: JSZip.JSZipObject): Promise<string> {
  const bytes = await readZipEntryWithLimit(
    entry,
    MAX_XMIND_CONTENT_BYTES,
    `.xmind content exceeds maximum size (${MAX_XMIND_CONTENT_BYTES} bytes)`,
  );
  return new TextDecoder().decode(bytes);
}

/**
 * Import .xmind content.json and content.xml as the existing tree model.
 * 可选 report 参数收集被丢弃的图片/概要计数（导入报告，向后兼容）。
 */
export async function importFromXmindZip(
  data: Uint8Array | ArrayBuffer,
  report?: XmindImportReport,
): Promise<MindMapDocument> {
  if (data.byteLength > MAX_XMIND_ARCHIVE_BYTES) {
    throw new Error(`.xmind archive exceeds maximum size (${MAX_XMIND_ARCHIVE_BYTES} bytes)`);
  }
  const zip = await JSZip.loadAsync(data);
  const jsonEntry = zip.file(XMIND_CONTENT_JSON);
  if (jsonEntry) {
    const raw = JSON.parse(await readXmindContent(jsonEntry)) as unknown;
    const candidates = Array.isArray(raw) ? raw : [raw];
    const sheets = candidates.filter((candidate): candidate is {
      title?: string;
      rootTopic: XmindTopicJson;
      relationships?: XmindRelationshipJson[];
    } => {
      if (!candidate || typeof candidate !== 'object' || !('rootTopic' in candidate)) return false;
      const rootTopic = (candidate as { rootTopic?: unknown }).rootTopic;
      return !!rootTopic && typeof rootTopic === 'object';
    });
    if (sheets.length === 0) throw new Error('Invalid .xmind archive: missing root topic');
    const stats = createImportStats();
    const usedIds = new Set<string>();
    const idMap = new Map<string, string>();
    const pendingImages: PendingNodeImage[] = [];
    const collectedSummaries: MindMapSummaryBrace[] = [];
    const usedSummaryIds = new Set<string>();
    // sheet 级关联线（拓扑转换完成后统一按 idMap 重映射）
    const rawRelationships = sheets.flatMap((sheet) =>
      (Array.isArray(sheet.relationships) ? sheet.relationships : []).map((rel) => ({
        end1: rel?.end1Id,
        end2: rel?.end2Id,
        label: rel?.title,
      })));
    if (sheets.length === 1) {
      const root = xmindJsonTopicToNode(
        sheets[0].rootTopic, 0, stats, usedIds, idMap, true, report, pendingImages, collectedSummaries, usedSummaryIds,
      );
      await resolvePendingImages(zip, pendingImages, report);
      return createXmindDocument(root, remapXmindRelationships(rawRelationships, idMap), undefined, collectedSummaries);
    }
    claimImportedNode(stats, 0, '.xmind');
    usedIds.add('root');
    const children = sheets.map((sheet) =>
      xmindJsonTopicToNode(sheet.rootTopic, 1, stats, usedIds, idMap, false, report, pendingImages, collectedSummaries, usedSummaryIds));
    await resolvePendingImages(zip, pendingImages, report);
    const sheetTitles = sheets.map((sheet) => sheet.title || sheet.rootTopic.title || '');
    const merged = createMultiSheetRoot(children, sheetTitles);
    return createXmindDocument(
      merged.root,
      remapXmindRelationships(rawRelationships, idMap),
      merged.sheets,
      collectedSummaries,
    );
  }

  const xmlEntry = zip.file(XMIND_CONTENT_XML);
  if (xmlEntry) {
    const rawXml = await readXmindContent(xmlEntry);
    assertSafeXmlSource(rawXml, '.xmind XML', MAX_XMIND_CONTENT_BYTES);
    const xml = new DOMParser().parseFromString(rawXml, 'text/xml');
    const parserError = xml.querySelector('parsererror');
    if (parserError) throw new Error(`Invalid .xmind XML: ${parserError.textContent}`);
    const sheetElements = Array.from(xml.getElementsByTagName('*'))
      .filter((element) => element.localName === 'sheet');
    const rootTopics = sheetElements
      .map((sheet) => directChildrenByLocalName(sheet, 'topic')[0])
      .filter((topic): topic is Element => !!topic);
    if (rootTopics.length === 0) throw new Error('Invalid .xmind archive: missing root topic');
    const stats = createImportStats();
    const usedIds = new Set<string>();
    const idMap = new Map<string, string>();
    const pendingImages: PendingNodeImage[] = [];
    const collectedSummaries: MindMapSummaryBrace[] = [];
    const usedSummaryIds = new Set<string>();
    // XML relationships：<relationships><relationship end1=".." end2=".."><title>..</title></relationship>
    const rawRelationships = sheetElements
      .flatMap((sheet) => directChildrenByLocalName(sheet, 'relationships'))
      .flatMap((container) => directChildrenByLocalName(container, 'relationship'))
      .map((rel) => ({
        end1: rel.getAttribute('end1') ?? undefined,
        end2: rel.getAttribute('end2') ?? undefined,
        label: directChildrenByLocalName(rel, 'title')[0]?.textContent ?? undefined,
      }));
    if (rootTopics.length === 1) {
      const root = xmindXmlTopicToNode(
        rootTopics[0], 0, stats, usedIds, idMap, true, report, pendingImages, collectedSummaries, usedSummaryIds,
      );
      await resolvePendingImages(zip, pendingImages, report);
      return createXmindDocument(root, remapXmindRelationships(rawRelationships, idMap), undefined, collectedSummaries);
    }
    claimImportedNode(stats, 0, '.xmind');
    usedIds.add('root');
    const children = rootTopics.map((topic) =>
      xmindXmlTopicToNode(topic, 1, stats, usedIds, idMap, false, report, pendingImages, collectedSummaries, usedSummaryIds));
    await resolvePendingImages(zip, pendingImages, report);
    // sheet 标题优先取 <sheet><title>，缺失时回退到该 sheet 根主题标题
    const sheetTitles = sheetElements
      .filter((sheet) => directChildrenByLocalName(sheet, 'topic').length > 0)
      .map((sheet) =>
        directChildrenByLocalName(sheet, 'title')[0]?.textContent?.trim()
        || directChildrenByLocalName(
          directChildrenByLocalName(sheet, 'topic')[0], 'title',
        )[0]?.textContent?.trim()
        || '');
    const merged = createMultiSheetRoot(children, sheetTitles);
    return createXmindDocument(
      merged.root,
      remapXmindRelationships(rawRelationships, idMap),
      merged.sheets,
      collectedSummaries,
    );
  }

  throw new Error('Invalid .xmind archive: content.json or content.xml not found');
}

// ============================================================================
// .mmap（MindManager）导入
// ============================================================================

function mmapTopicToNode(
  topic: Element,
  depth: number,
  stats: { nodeCount: number },
  usedIds: Set<string>,
  forceRoot = false,
): MindMapNode {
  claimImportedNode(stats, depth, '.mmap');
  // MindManager 结构：<Topic><Text PlainText="…"/><SubTopics><Topic/>…</SubTopics></Topic>
  const text = directChildrenByLocalName(topic, 'Text')[0]
    ?.getAttribute('PlainText')
    ?.trim();
  const children = directChildrenByLocalName(topic, 'SubTopics')
    .flatMap((container) => directChildrenByLocalName(container, 'Topic'))
    .map((child) => mmapTopicToNode(child, depth + 1, stats, usedIds));
  return {
    id: allocateXmindNodeId(topic.getAttribute('OId') ?? undefined, usedIds, forceRoot),
    text: text || i18n.t('mindmap:import.unnamedTopic'),
    children,
  };
}

/**
 * 从 .mmap（MindManager，zip 内 Document.xml）导入。
 * 结构解析与后端 chat 附件导入（builtin_resource_executor::parse_mmap_to_mindmap）
 * 对齐：OneTopic → Topic 为根，Text@PlainText 为标题，SubTopics/Topic 递归。
 * 样式、图标、备注等 MindManager 专有数据不支持（静默丢弃）。
 */
export async function importFromMmapZip(data: Uint8Array | ArrayBuffer): Promise<MindMapDocument> {
  if (data.byteLength > MAX_XMIND_ARCHIVE_BYTES) {
    throw new Error(`.mmap archive exceeds maximum size (${MAX_XMIND_ARCHIVE_BYTES} bytes)`);
  }
  const zip = await JSZip.loadAsync(data);
  const entry = zip.file('Document.xml');
  if (!entry) {
    throw new Error('Invalid .mmap archive: Document.xml not found');
  }
  const rawMmapXml = await readXmindContent(entry);
  assertSafeXmlSource(rawMmapXml, '.mmap Document.xml', MAX_XMIND_CONTENT_BYTES);
  const xml = new DOMParser().parseFromString(rawMmapXml, 'text/xml');
  const parserError = xml.querySelector('parsererror');
  if (parserError) throw new Error(`Invalid .mmap Document.xml: ${parserError.textContent}`);

  const oneTopic = Array.from(xml.getElementsByTagName('*')).find(
    (element) => element.localName.toLowerCase() === 'onetopic',
  );
  if (!oneTopic) throw new Error('Invalid .mmap archive: missing OneTopic element');
  const rootTopic = directChildrenByLocalName(oneTopic, 'Topic')[0];
  if (!rootTopic) throw new Error('Invalid .mmap archive: OneTopic has no Topic');

  const stats = createImportStats();
  const usedIds = new Set<string>();
  const root = mmapTopicToNode(rootTopic, 0, stats, usedIds, true);
  return {
    version: '1.0',
    root,
    meta: { createdAt: new Date().toISOString() },
  };
}

// ============================================================================
// OPML 导入
// ============================================================================

interface OpmlOutline {
  text: string;
  _note?: string;
  completed?: boolean;
  children: OpmlOutline[];
}

/**
 * 解析 OPML 完成态属性：
 * - _complete="true|false"（本应用导出的完成态属性）
 * - _status="checked"（OmniOutliner 等工具的勾选态）
 */
function parseOpmlCompleted(element: Element): boolean | undefined {
  const complete = element.getAttribute('_complete');
  if (complete === 'true') return true;
  if (complete === 'false') return false;
  const status = element.getAttribute('_status');
  if (status === 'checked') return true;
  if (status === 'unchecked') return false;
  return undefined;
}

/**
 * 解析 OPML outline 元素
 * ★ P0 修复：添加深度限制
 */
function parseOpmlOutline(
  element: Element,
  depth: number = 0,
  stats: { nodeCount: number }
): OpmlOutline {
  if (depth > MAX_IMPORT_DEPTH) {
    throw new Error(`OPML depth exceeds maximum limit (${MAX_IMPORT_DEPTH})`);
  }

  stats.nodeCount += 1;
  if (stats.nodeCount > MAX_IMPORT_NODES) {
    throw new Error(`Node count exceeds maximum limit (${MAX_IMPORT_NODES})`);
  }

  // 部分工具（如 OmniOutliner 导出）用 title 属性而非 text
  const text = element.getAttribute('text') || element.getAttribute('title') || '';
  // 常见大纲工具的注释属性为 _note；note 作为兼容兜底
  const note = element.getAttribute('_note') || element.getAttribute('note') || undefined;
  const completed = parseOpmlCompleted(element);
  const children: OpmlOutline[] = [];

  const childElements = Array.from(element.children).filter(
    (child) => child.tagName.toLowerCase() === 'outline'
  );
  childElements.forEach((child) => {
    children.push(parseOpmlOutline(child, depth + 1, stats));
  });

  return { text, _note: note, completed, children };
}

/**
 * 将 OPML outline 转换为 MindMapNode
 * ★ P0 修复：添加深度限制
 */
function opmlOutlineToNode(outline: OpmlOutline, depth: number = 0): MindMapNode {
  // 深度限制检查
  const children = depth < MAX_IMPORT_DEPTH
    ? outline.children.map(child => opmlOutlineToNode(child, depth + 1))
    : [];
    
  return {
    id: nanoid(10),
    text: outline.text,
    note: outline._note,
    ...(outline.completed !== undefined ? { completed: outline.completed } : {}),
    children,
  };
}

/**
 * 从 OPML 格式导入
 */
export function importFromOpml(opmlContent: string): MindMapDocument {
  assertSafeXmlSource(opmlContent, 'OPML', MAX_TEXT_IMPORT_BYTES);
  const parser = new DOMParser();
  const doc = parser.parseFromString(opmlContent, 'text/xml');

  const parserError = doc.querySelector('parsererror');
  if (parserError) {
    throw new Error(`Invalid OPML: ${parserError.textContent}`);
  }

  const body = doc.querySelector('body');
  if (!body) {
    throw new Error('Invalid OPML: missing body element');
  }

  const outlines = body.querySelectorAll(':scope > outline');
  if (outlines.length === 0) {
    throw new Error('Invalid OPML: no outline elements found');
  }

  // 如果只有一个顶级 outline，用它作为根节点
  // 否则创建一个虚拟根节点
  let root: MindMapNode;
  if (outlines.length === 1) {
    const stats = { nodeCount: 0 };
    root = opmlOutlineToNode(parseOpmlOutline(outlines[0], 0, stats));
    root.id = 'root';
  } else {
    const children: MindMapNode[] = [];
    const stats = { nodeCount: 0 };
    outlines.forEach((outline) => {
      children.push(opmlOutlineToNode(parseOpmlOutline(outline, 0, stats)));
    });
    root = {
      id: 'root',
      text: doc.querySelector('head > title')?.textContent || i18n.t('mindmap:import.importedMap'),
      children,
    };
  }

  return {
    version: '1.0',
    root,
    meta: {
      createdAt: new Date().toISOString(),
    },
  };
}

// ============================================================================
// Markdown 导入
// ============================================================================

/**
 * 从 Markdown 格式导入。
 *
 * ★ B5 修复：文件导入与剪贴板粘贴共用 pasteMarkdown.markdownListToNodes 作为
 * 唯一解析真源，因此文件导入同样支持：
 * - `- * + •  ‣ ◦` 无序列表与 `1.` / `1)` 有序列表；
 * - `# 标题` 层级、GFM 任务项 `- [ ]` / `- [x]`；
 * - 纯缩进大纲（无项目符号）；
 * - 多个顶级条目（森林）——合成虚拟根，而非旧行为的「首行强制为单根」。
 *
 * 深度（100）/节点数（10000）上限由 markdownListToNodes 内部守卫。
 */
export function importFromMarkdown(markdown: string): MindMapDocument {
  const forest = markdownListToNodes(markdown);

  let root: MindMapNode;
  if (forest.length === 0) {
    root = { id: 'root', text: i18n.t('mindmap:import.emptyMap'), children: [] };
  } else if (forest.length === 1) {
    root = { ...forest[0], id: 'root' };
  } else {
    root = {
      id: 'root',
      text: i18n.t('mindmap:import.importedMap'),
      children: forest,
    };
  }

  return {
    version: '1.0',
    root,
    meta: {
      createdAt: new Date().toISOString(),
    },
  };
}

// ============================================================================
// .mm 导入
// ============================================================================

/**
 * 从 `.mm`（FreeMind / Freeplane XML）导入：
 * 委托至显式工作栈版 `importFromFreemindXml`，支持 FOLDED 折叠、POSITION 左右朝向、
 * richcontent 正文与备注、优先级/完成态内置图标、背景与字体安全颜色及 arrowlink 关联线。
 */
export function importFromMmOutline(xmlContent: string): MindMapDocument {
  return importFromFreemindXml(xmlContent);
}

// ============================================================================
// JSON 导入
// ============================================================================

/**
 * 验证并计算树的深度和节点数
 * ★ P0 修复：防止恶意数据导致问题
 */
function validateTree(node: unknown, depth: number = 0): { depth: number; nodeCount: number } {
  if (depth > MAX_IMPORT_DEPTH) {
    throw new Error(`Tree depth exceeds maximum limit (${MAX_IMPORT_DEPTH})`);
  }
  
  if (typeof node !== 'object' || node === null) {
    throw new Error('Invalid node: expected object');
  }
  
  const nodeObj = node as Record<string, unknown>;
  let maxChildDepth = depth;
  let totalNodes = 1;
  
  if (Array.isArray(nodeObj.children)) {
    for (const child of nodeObj.children) {
      const result = validateTree(child, depth + 1);
      maxChildDepth = Math.max(maxChildDepth, result.depth);
      totalNodes += result.nodeCount;
      
      if (totalNodes > MAX_IMPORT_NODES) {
        throw new Error(`Node count exceeds maximum limit (${MAX_IMPORT_NODES})`);
      }
    }
  }
  
  return { depth: maxChildDepth, nodeCount: totalNodes };
}

/**
 * 从 JSON 格式导入
 * ★ P0 修复：添加 try-catch、深度验证和节点数量限制
 */
export function importFromJson(jsonContent: string): MindMapDocument {
  // 修复: 添加 try-catch 包装 JSON.parse
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonContent);
  } catch (e) {
    throw new Error(`Invalid JSON format: ${e instanceof Error ? e.message : 'parse error'}`);
  }

  // 类型验证
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid JSON: expected object');
  }
  
  const doc = parsed as Record<string, unknown>;
  
  // 验证基本结构
  if (!doc.version || !doc.root) {
    throw new Error('Invalid JSON: missing version or root');
  }

  // 修复: 验证树的深度和节点数量
  validateTree(doc.root);

  // 图片清洗预算整次导入共享一份（与 xmind 导入的 resolvePendingImages 同一原则）
  const imageBudget = createImageSanitizeBudget();

  // 确保所有节点都有 ID（带深度限制），并对 images 做运行时清洗：
  // 对象展开会保留任意字段，image.src 未经校验就会直接交给 <img> 渲染——
  // 这里按白名单重建（data URL MIME/体积 + https allowlist），不合法项删除。
  function ensureIds(node: MindMapNode, depth: number = 0): MindMapNode {
    // 深度限制检查
    const result: MindMapNode =
      depth > MAX_IMPORT_DEPTH
        ? {
            ...node,
            id: typeof node.id === 'string' && node.id ? node.id : nanoid(10),
            text: typeof node.text === 'string' ? node.text : '',
            children: [],
          }
        : {
            ...node,
            id: typeof node.id === 'string' && node.id ? node.id : nanoid(10),
            text: typeof node.text === 'string' ? node.text : '',
            children: (node.children || []).map(child => ensureIds(child, depth + 1)),
          };
    if ('style' in result) {
      const sanitizedStyle = sanitizeNodeStyle((node as { style?: unknown }).style);
      if (sanitizedStyle) result.style = sanitizedStyle;
      else delete result.style;
    }
    if ('preferredSide' in result) {
      const side = (node as { preferredSide?: unknown }).preferredSide;
      if (side === 'left' || side === 'right') result.preferredSide = side;
      else delete result.preferredSide;
    }
    if ('images' in result) {
      const images = sanitizeNodeImages((node as { images?: unknown }).images, imageBudget);
      if (images) result.images = images;
      else delete result.images;
    }
    normalizeNodeExcerptFields(result);
    return result;
  }

  const rawMeta = doc.meta as Record<string, unknown> | undefined;
  const createdAt =
    typeof rawMeta?.createdAt === 'string'
      ? rawMeta.createdAt
      : new Date().toISOString();

  const normalizedRoot = ensureIds(doc.root as MindMapNode, 0);
  const stagingExcerpts = sanitizeStagingExcerpts(doc.stagingExcerpts);
  const summaries = sanitizeDocumentSummaries(doc.summaries, normalizedRoot);
  const associations = sanitizeDocumentAssociations(doc.associations, normalizedRoot);

  return {
    version: '1.0',
    root: normalizedRoot,
    meta: {
      ...(rawMeta || {}),
      createdAt,
    },
    ...(stagingExcerpts ? { stagingExcerpts } : {}),
    ...(summaries ? { summaries } : {}),
    ...(associations ? { associations } : {}),
  };
}

// ============================================================================
// 通用导入接口
// ============================================================================

export type ImportFormat =
  | 'opml'
  | 'markdown'
  | 'mermaid'
  | 'json'
  | 'mm'
  | 'freemind'
  | 'xmind'
  | 'mmap'
  /** 已确认是 XML 但既非 OPML 也非 .mm（importMindMap 报明确错误，不再误报 Invalid OPML） */
  | 'unknown-xml'
  | 'auto';

/** zip 包（.xmind / .mmap）魔数：PK\x03\x04 */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;

function looksLikeZip(bytes: Uint8Array): boolean {
  return ZIP_MAGIC.every((byte, index) => bytes[index] === byte);
}

const MERMAID_INLINE_SHAPE_HEAD_RE = /^(?:[A-Za-z0-9_.-]+)?(?:\(\(|\)\)|\{\{|\[|\(|\))/;
const MARKDOWN_BLOCK_LINE_RE = /^(?:[-*+•‣◦]\s|\d+[.)]\s|#{1,6}\s|>\s)/;

/**
 * 嗅探文本是否为 Mermaid `mindmap` 语法（兼容可选 ```mermaid 代码围栏、YAML 头及 %%{init:...}%% 指令）。
 * 严守小写 `mindmap` 关键字及非 Markdown 列表正文校验，防止将 `Mindmap of Biology\n- Cell` 普通笔记误判劫持。
 */
export function looksLikeMermaidMindmap(content: string): boolean {
  let body = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!body) return false;
  let hasExplicitMermaidFence = false;
  const fenceMatch = /^```(mermaid)?\s*\n([\s\S]*?)\n```\s*$/i.exec(body);
  if (fenceMatch) {
    hasExplicitMermaidFence = Boolean(fenceMatch[1]);
    body = fenceMatch[2].trim();
  }
  if (body.startsWith('---\n')) {
    const endIdx = body.indexOf('\n---\n', 4);
    if (endIdx >= 0) {
      body = body.slice(endIdx + 5).trim();
    }
  }
  const withoutDirectives = body.replace(/%%\{[\s\S]*?\}%%/g, '');
  const lines = withoutDirectives.split('\n');
  let headerFound = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('%%')) continue;
    if (!headerFound) {
      const headerRe = hasExplicitMermaidFence ? /^mindmap(?:\s|$)/i : /^mindmap(?:\s|$)/;
      if (!headerRe.test(trimmed)) return false;
      headerFound = true;
      const inlineRest = trimmed.slice('mindmap'.length).trim();
      if (inlineRest) {
        return hasExplicitMermaidFence || MERMAID_INLINE_SHAPE_HEAD_RE.test(inlineRest);
      }
      continue;
    }
    if (trimmed.startsWith('::icon(') || trimmed.startsWith(':::')) continue;
    if (!hasExplicitMermaidFence && MARKDOWN_BLOCK_LINE_RE.test(trimmed)) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * 自动检测格式（基于文本内容）。
 * - zip 魔数被解码为文本时也能识别为 xmind（但二进制内容需走 importFromFile /
 *   importFromXmindZip 的字节路径，本函数只做提示性识别）；
 * - XML 按根元素区分 opml / mm；其他 XML 根元素返回 'unknown-xml'——
 *   不再回退 opml 导致「Invalid OPML: missing body element」这类误导性报错；
 * - 含 `mindmap` 头的缩进导图代码识别为 'mermaid'。
 */
export function detectFormat(content: string): Exclude<ImportFormat, 'auto'> {
  const trimmed = content.trim();

  if (trimmed.startsWith('PK\u0003\u0004')) {
    return 'xmind';
  }

  if (trimmed.startsWith('<?xml') || trimmed.startsWith('<')) {
    // 只嗅探开头片段，避免对超大文件做整体正则
    const head = trimmed.slice(0, 4096);
    if (/<opml[\s>/]/i.test(head)) return 'opml';
    if (/<map[\s>/]/i.test(head)) return 'mm';
    // 提取首个真实元素名（跳过 XML 声明 / DOCTYPE / 注释）：
    // 能解析出元素说明确实是 XML/HTML 文档，但不是我们认识的导图格式
    const withoutProlog = head.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<![^>]*>/g, '').trimStart();
    if (/^<[A-Za-z_][\w:.-]*/.test(withoutProlog)) return 'unknown-xml';
    if (trimmed.startsWith('<?xml')) return 'unknown-xml';
  }

  if (trimmed.startsWith('{')) {
    return 'json';
  }

  if (looksLikeMermaidMindmap(trimmed)) {
    return 'mermaid';
  }

  return 'markdown';
}

/**
 * 统一导入接口（文本内容）。
 * .xmind / .mmap 是 zip 二进制格式，无法从字符串导入——
 * 请使用 importFromFile 或 importFromXmindZip / importFromMmapZip。
 */
export function importMindMap(
  content: string,
  format: ImportFormat = 'auto'
): MindMapDocument {
  if (content.length > MAX_TEXT_IMPORT_BYTES) {
    throw new Error(`Import content exceeds maximum size (${MAX_TEXT_IMPORT_BYTES} chars)`);
  }
  const actualFormat = format === 'auto' ? detectFormat(content) : format;

  switch (actualFormat) {
    case 'opml':
      return importFromOpml(content);
    case 'markdown':
      return importFromMarkdown(content);
    case 'mermaid':
      return importFromMermaidMindmap(content);
    case 'json':
      return importFromJson(content);
    case 'mm':
    case 'freemind':
      return importFromFreemindXml(content);
    case 'xmind':
      throw new Error('.xmind import requires binary data; use importFromFile or importFromXmindZip');
    case 'mmap':
      throw new Error('.mmap import requires binary data; use importFromFile or importFromMmapZip');
    case 'unknown-xml':
      // 明确报「不认识的 XML 根元素」，而不是把任意 XML 塞给 OPML 解析器误报 Invalid OPML
      throw new Error(
        'Unrecognized XML mind map format: expected an OPML (<opml>) or FreeMind (<map>) document',
      );
    default:
      throw new Error(`Unsupported import format: ${actualFormat}`);
  }
}

/**
 * 从文件导入。
 * ★ B11 修复：扩展名路由补齐 .xmind / .mmap（二进制 zip）与 .mm（XML）；
 * 无扩展名时按 zip 魔数嗅探（zip 内容按文本解码会损坏，必须走字节路径），
 * 先按 .xmind 解析、失败再按 .mmap 解析——与后端 chat 附件导入顺序一致。
 */
const REJECTED_BINARY_EXTENSIONS = new Set([
  'pdf', 'epub', 'docx', 'doc', 'xlsx', 'xls', 'xlsb', 'ods', 'pptx', 'ppt',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'heic', 'heif',
  'mp3', 'wav', 'ogg', 'm4a', 'flac', 'mp4', 'webm', 'mov', 'avi', 'mkv',
  'apkg', 'colpkg', 'zip', 'rar', '7z', 'tar', 'gz', 'sqlite', 'db', 'wasm', 'exe',
]);

function looksLikeUnsupportedBinary(bytes: Uint8Array): boolean {
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return true; // %PDF-
  }
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return true; // PNG
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x00) return true;
  }
  return false;
}

async function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(reader.result instanceof ArrayBuffer ? reader.result : new ArrayBuffer(0));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read binary file'));
    reader.readAsArrayBuffer(blob);
  });
}

async function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read text file'));
    reader.readAsText(blob);
  });
}

export async function importFromFile(file: File): Promise<MindMapDocument> {
  const hasDot = file.name.includes('.');
  const extension = hasDot ? file.name.split('.').pop()?.toLowerCase() : undefined;

  if (extension && REJECTED_BINARY_EXTENSIONS.has(extension)) {
    throw new Error(
      i18n.t('mindmap:import.unsupportedFileType', {
        ext: `.${extension}`,
        defaultValue: `不支持将 .${extension} 文件导入为思维导图（仅支持 .xmind、.mmap、.opml、.md、.mmd、.json、.mm、.txt；PDF/Office/EPUB 请在资源库导入）`,
      }),
    );
  }

  if (extension === 'xmind') {
    return importFromXmindZip(await readBlobAsArrayBuffer(file));
  }

  if (extension === 'mmap') {
    return importFromMmapZip(await readBlobAsArrayBuffer(file));
  }

  const isKnownTextExt =
    extension === 'opml' ||
    extension === 'json' ||
    extension === 'md' ||
    extension === 'markdown' ||
    extension === 'mmd' ||
    extension === 'mermaid' ||
    extension === 'mm' ||
    extension === 'txt';

  const headBlob = typeof file.slice === 'function' ? file.slice(0, 512) : null;
  const probeSlice =
    headBlob && !isKnownTextExt
      ? new Uint8Array(await readBlobAsArrayBuffer(headBlob))
      : !isKnownTextExt
        ? new Uint8Array((await readBlobAsArrayBuffer(file)).slice(0, 512))
        : null;
  if (!isKnownTextExt) {
    if (probeSlice && looksLikeZip(probeSlice)) {
      const bytes = await readBlobAsArrayBuffer(file);
      try {
        return await importFromXmindZip(bytes);
      } catch (xmindError) {
        try {
          return await importFromMmapZip(bytes);
        } catch (mmapError) {
          throw new Error(
            i18n.t('mindmap:import.unrecognizedZip', {
              defaultValue: '无法识别该压缩包为思维导图（非有效的 .xmind 或 .mmap 文件）',
            }) + ` [${xmindError instanceof Error ? xmindError.message : String(xmindError)}; ${mmapError instanceof Error ? mmapError.message : String(mmapError)}]`,
          );
        }
      }
    }
  }

  if (probeSlice && looksLikeUnsupportedBinary(probeSlice)) {
    throw new Error(
      i18n.t('mindmap:import.binaryFileRejected', {
        defaultValue: '检测到二进制文件（如 PDF 或图片），无法作为思维导图文本解析',
      }),
    );
  }

  if (typeof file.size === 'number' && file.size > MAX_TEXT_IMPORT_BYTES) {
    throw new Error(`Import file exceeds maximum size (${MAX_TEXT_IMPORT_BYTES} bytes)`);
  }

  const content = await readBlobAsText(file);
  if (content.length > MAX_TEXT_IMPORT_BYTES) {
    throw new Error(`Import file exceeds maximum size (${MAX_TEXT_IMPORT_BYTES} chars)`);
  }
  if (content.startsWith('%PDF-') || content.slice(0, 512).includes('\u0000')) {
    throw new Error(
      i18n.t('mindmap:import.binaryFileRejected', {
        defaultValue: '检测到二进制文件（如 PDF 或图片），无法作为思维导图文本解析',
      }),
    );
  }

  let format: ImportFormat = 'auto';
  if (extension === 'opml') {
    format = 'opml';
  } else if (extension === 'json') {
    format = 'json';
  } else if (extension === 'mmd' || extension === 'mermaid') {
    format = 'mermaid';
  } else if (extension === 'md' || extension === 'markdown' || extension === 'txt') {
    // 若 .md / .txt 内整体为 Mermaid mindmap 块则自动分流，否则走 Markdown / 纯缩进大纲
    format = looksLikeMermaidMindmap(content) ? 'mermaid' : 'markdown';
  } else if (extension === 'mm') {
    format = 'mm';
  }

  return importMindMap(content, format);
}
