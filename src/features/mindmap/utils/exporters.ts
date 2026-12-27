/**
 * 知识导图导出器
 *
 * 支持格式：
 * - OPML (Outline Processor Markup Language)
 * - Markdown (大纲格式，含子树导出)
 * - JSON (原生格式)
 * - .xmind（content.json 最小合法包，标题树 + 备注 + 任务 marker + 关联线）
 * - 大图复用布局直接输出 SVG、PNG 或打印，仅给公式、插图等富内容节点生成快照。
 */

import { snapdom } from '@zumer/snapdom';
import { getNodesBounds, getViewportForBounds, type Node } from '@xyflow/react';
import i18n from 'i18next';
import JSZip from 'jszip';
import { fileManager } from '@/utils/fileManager';
import type { CanvasExportLayout, MindMapDocument, MindMapNode, MindMapSummaryBrace } from '../types';
import { containsLatex } from './renderLatex';
import { escapeMarkdownNoteLine, formatMarkdownListItem, markFencedLines } from './pasteMarkdown';
import { LARGE_GRAPH_PROGRESSIVE_THRESHOLD } from '../constants/layout';
import { exportLargePng, planLargePng } from './largePngExport';
import type { NativeMathNode } from './nativeMathSvg';
import { canEncodeLargePng, encodeLargePng } from './encodeLargePng';
import { openPngFileSink, type PngFileSink } from './pngFileSink';
import { exportBranchPng } from './branchPngExport';
import { sanitizeDocumentSummaries } from './summaryBraces';
import {
  defaultMindMapStore,
  type MindMapStoreApi,
} from '../store/mindmapStore';
import {
  exportToFreemindXml,
  exportToMermaidMindmap,
  exportToPureVectorSvg,
  stripIllegalXml10Chars,
  type PureVectorSvgExportOptions,
} from './sotaIoFormats';

export {
  exportToFreemindXml,
  exportToMermaidMindmap,
  exportToPureVectorSvg,
  type PureVectorSvgExportOptions,
};

const MAX_LEGACY_EXPORT_DEPTH = 500;

/** 超过该节点规模的 SVG 导出自动切换至零 DOM 纯矢量几何快路径，彻底消除万节点卡死 */
export const PURE_VECTOR_SVG_NODE_THRESHOLD = 600;

function countDocumentNodes(root: MindMapNode | undefined | null): number {
  if (!root) return 0;
  let count = 0;
  const stack: MindMapNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    count += 1;
    const children = node.children;
    for (let i = 0; i < children.length; i += 1) {
      stack.push(children[i]);
    }
  }
  return count;
}

/**
 * 纯几何矢量 SVG 序列化接口（零 DOM 克隆，支持万级节点瞬时导出）
 */
export function exportToSvg(
  doc: MindMapDocument,
  options?: PureVectorSvgExportOptions,
): string {
  return exportToPureVectorSvg(doc, options);
}

// ============================================================================
// OPML 导出
// ============================================================================

function escapeXml(str: string): string {
  return stripIllegalXml10Chars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * XML 属性值转义：额外转义换行/回车/制表符。
 * XML 解析器会对属性值做空白归一化（换行变空格），多行 note 若不用
 * 字符引用转义，round-trip 后换行会丢失。
 */
function escapeXmlAttr(str: string): string {
  return escapeXml(str)
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

function nodeToOpmlOutline(rootNode: MindMapNode, baseIndent: number): string {
  interface OpmlFrame {
    node: MindMapNode;
    indent: number;
    depth: number;
    closingTag?: string;
  }
  const out: string[] = [];
  const stack: OpmlFrame[] = [{ node: rootNode, indent: baseIndent, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.closingTag !== undefined) {
      out.push(frame.closingTag);
      continue;
    }
    const { node, indent, depth } = frame;
    if (depth > MAX_LEGACY_EXPORT_DEPTH) continue;

    const indentStr = '  '.repeat(indent);
    const attrs = [`text="${escapeXmlAttr(node.text)}"`];
    if (node.note) {
      attrs.push(`_note="${escapeXmlAttr(node.note)}"`);
    }
    if (node.completed !== undefined) {
      attrs.push(`_complete="${node.completed ? 'true' : 'false'}"`);
    }
    if (node.refs && node.refs.length > 0) {
      const refsStr = node.refs.map((r) => `${r.name}(${r.sourceId})`).join('; ');
      attrs.push(`_refs="${escapeXmlAttr(refsStr)}"`);
    }

    const children =
      depth < MAX_LEGACY_EXPORT_DEPTH && Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      out.push(`${indentStr}<outline ${attrs.join(' ')} />\n`);
      continue;
    }

    out.push(`${indentStr}<outline ${attrs.join(' ')}>\n`);
    stack.push({
      node,
      indent,
      depth,
      closingTag: `${indentStr}</outline>\n`,
    });
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push({ node: children[i]!, indent: indent + 1, depth: depth + 1 });
    }
  }

  return out.join('');
}

/**
 * 导出为 OPML 格式
 */
export function exportToOpml(doc: MindMapDocument, title?: string): string {
  const docTitle = title || doc.root.text || 'MindMap';
  const createdAt = doc.meta?.createdAt || new Date().toISOString();

  let opml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  opml += `<opml version="2.0">\n`;
  opml += `  <head>\n`;
  opml += `    <title>${escapeXml(docTitle)}</title>\n`;
  opml += `    <dateCreated>${escapeXml(createdAt)}</dateCreated>\n`;
  opml += `  </head>\n`;
  opml += `  <body>\n`;
  opml += nodeToOpmlOutline(doc.root, 2);
  opml += `  </body>\n`;
  opml += `</opml>\n`;

  return opml;
}

// ============================================================================
// Markdown 导出
// ============================================================================

function nodeToMarkdown(rootNode: MindMapNode, baseLevel: number): string {
  const out: string[] = [];
  const stack: Array<{ node: MindMapNode; level: number; depth: number }> = [
    { node: rootNode, level: baseLevel, depth: 0 },
  ];

  while (stack.length > 0) {
    const { node, level, depth } = stack.pop()!;
    if (depth > MAX_LEGACY_EXPORT_DEPTH) continue;

    // 每个标题只占一行，导入时沿用行内换行转空格的规则。
    const title = node.text.replace(/\r\n?|\n/g, '<br />');
    if (level === 0) {
      out.push(`# ${title}\n`);
    } else {
      const indent = '  '.repeat(level - 1);
      out.push(`${indent}${formatMarkdownListItem(title, node.completed)}\n`);
    }

    if (node.note) {
      const indent = '  '.repeat(level === 0 ? 1 : level);
      const noteLines = node.note.split(/\r\n?|\n/);
      const fenced = markFencedLines(noteLines);
      // 未闭合围栏、波浪号或公式自身的缩进可能与大纲冲突，用引用限制在当前节点内。
      const quote = fenced.includes('unclosed') ||
        noteLines.some(line => /^\s*~{3,}|^\s+\$\$\s*$/.test(line));
      noteLines.forEach((line, index) => {
        const content = quote ? '> ' + line : fenced[index] ? line : escapeMarkdownNoteLine(line);
        out.push(`${indent}${content}\n`);
      });
    }
    if (level === 0) out.push('\n');

    if (node.refs && node.refs.length > 0) {
      const indent = level === 0 ? '' : '  '.repeat(level);
      for (const ref of node.refs) {
        out.push(`${indent}> [${ref.name}](${ref.sourceId})\n`);
      }
      if (level === 0) out.push('\n');
    }

    const children =
      depth < MAX_LEGACY_EXPORT_DEPTH && Array.isArray(node.children) ? node.children : [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push({ node: children[i]!, level: level + 1, depth: depth + 1 });
    }
  }

  return out.join('');
}

/**
 * 导出为 Markdown 格式（大纲结构）
 */
export function exportToMarkdown(doc: MindMapDocument): string {
  return nodeToMarkdown(doc.root, 0);
}

export interface SubtreeMarkdownOptions {
  /**
   * true 时子树根输出为 `# 标题`（与整篇文档导出一致）；
   * 默认 false：根输出为顶格列表项 `- 标题`，便于粘贴到任意大纲工具。
   */
  rootAsHeading?: boolean;
}

/**
 * 导出单个子树为 Markdown（供剪贴板 / 局部导出使用）。
 *
 * 输出契约（与 importFromMarkdown / pasteMarkdown.markdownListToNodes 往返对称）：
 * - 每个节点一行 `- 文本`，层级用 2 空格缩进表达；
 * - 任务节点输出 GFM checkbox `- [ ]` / `- [x]`；
 * - 备注输出为比条目深一级缩进的续行（行首列表标记会被 `\` 转义，导入侧反转义）；
 * - 输出以换行符结尾。
 */
export function exportSubtreeToMarkdown(
  node: MindMapNode,
  options: SubtreeMarkdownOptions = {},
): string {
  return nodeToMarkdown(node, options.rootAsHeading ? 0 : 1);
}

/**
 * 导出节点森林（多个顶层子树）为 Markdown 列表，契约同 exportSubtreeToMarkdown。
 */
export function exportNodesToMarkdown(nodes: MindMapNode[]): string {
  return nodes.map((node) => nodeToMarkdown(node, 1)).join('');
}

// ============================================================================
// JSON 导出
// ============================================================================

/**
 * 导出为 JSON 格式（原生格式）
 */
export function exportToJson(doc: MindMapDocument): string {
  return JSON.stringify(doc, null, 2);
}

/**
 * 导出为压缩的 JSON 格式
 */
export function exportToJsonCompact(doc: MindMapDocument): string {
  return JSON.stringify(doc);
}

// ============================================================================
// .xmind 导出（content.json 最小合法包）
// ============================================================================

interface XmindSummaryTopicJson {
  id: string;
  title: string;
}

interface XmindSummaryJson {
  id: string;
  range: string;
  topicId: string;
}

interface XmindTopicJson {
  id: string;
  title: string;
  notes?: { plain: { content: string } };
  markers?: Array<{ markerId: string }>;
  style?: { properties: Record<string, string> };
  summaries?: XmindSummaryJson[];
  children?: {
    attached?: XmindTopicJson[];
    summary?: XmindSummaryTopicJson[];
  };
}

function buildSingleXmindTopicShell(node: MindMapNode): XmindTopicJson {
  const topic: XmindTopicJson = {
    id: node.id,
    title: node.text,
  };
  if (node.note) {
    topic.notes = { plain: { content: node.note } };
  }
  const markers: Array<{ markerId: string }> = [];
  if (node.completed !== undefined) {
    markers.push({ markerId: node.completed ? 'task-done' : 'task-start' });
  }
  if (
    typeof node.priority === 'number' &&
    Number.isInteger(node.priority) &&
    node.priority >= 1 &&
    node.priority <= 6
  ) {
    markers.push({ markerId: `priority-${node.priority}` });
  }
  if (markers.length > 0) {
    topic.markers = markers;
  }
  if (node.style?.bgColor) {
    topic.style = { properties: { 'svg:fill': node.style.bgColor } };
  }
  return topic;
}

function attachXmindTopicSummaries(
  topic: XmindTopicJson,
  node: MindMapNode,
  attached: XmindTopicJson[] | undefined,
  summariesByParent?: ReadonlyMap<string, MindMapSummaryBrace[]>,
): void {
  const children = node.children || [];
  const rawSummaries = summariesByParent?.get(node.id);
  let xmindSummaries: XmindSummaryJson[] | undefined;
  let summaryTopics: XmindSummaryTopicJson[] | undefined;
  if (rawSummaries && rawSummaries.length > 0 && children.length >= 2) {
    const indexByChildId = new Map(children.map((child, idx) => [child.id, idx]));
    const seenRanges = new Set<string>();
    const usedTopicIds = new Set<string>();
    const builtSummaries: XmindSummaryJson[] = [];
    const builtSummaryTopics: XmindSummaryTopicJson[] = [];

    for (const summary of rawSummaries) {
      const idxA = indexByChildId.get(summary.startChildId);
      const idxB = indexByChildId.get(summary.endChildId);
      if (idxA === undefined || idxB === undefined || idxA === idxB) continue;
      const startIdx = Math.min(idxA, idxB);
      const endIdx = Math.max(idxA, idxB);
      const rangeKey = `${startIdx}:${endIdx}`;
      if (seenRanges.has(rangeKey)) continue;
      seenRanges.add(rangeKey);

      let topicId = `${summary.id}_topic`;
      let suffix = 1;
      while (usedTopicIds.has(topicId)) {
        topicId = `${summary.id}_topic_${suffix}`;
        suffix += 1;
      }
      usedTopicIds.add(topicId);

      builtSummaries.push({
        id: summary.id,
        range: `(${startIdx},${endIdx})`,
        topicId,
      });
      builtSummaryTopics.push({
        id: topicId,
        title: summary.label,
      });
    }

    if (builtSummaries.length > 0) {
      xmindSummaries = builtSummaries;
      summaryTopics = builtSummaryTopics;
    }
  }

  if (xmindSummaries) {
    topic.summaries = xmindSummaries;
  }
  if (attached || summaryTopics) {
    topic.children = {
      ...(attached ? { attached } : {}),
      ...(summaryTopics ? { summary: summaryTopics } : {}),
    };
  }
}

function nodeToXmindTopic(
  rootNode: MindMapNode,
  summariesByParent?: ReadonlyMap<string, MindMapSummaryBrace[]>,
): XmindTopicJson {
  interface XmindFrame {
    node: MindMapNode;
    depth: number;
    topic: XmindTopicJson;
    parentAttached?: XmindTopicJson[];
    visitedChildren: boolean;
  }
  const rootTopic = buildSingleXmindTopicShell(rootNode);
  const stack: XmindFrame[] = [
    { node: rootNode, depth: 0, topic: rootTopic, visitedChildren: false },
  ];
  const attachedByTopic = new WeakMap<XmindTopicJson, XmindTopicJson[]>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, depth, topic } = frame;
    const children =
      depth < MAX_LEGACY_EXPORT_DEPTH && Array.isArray(node.children) ? node.children : [];

    if (!frame.visitedChildren && children.length > 0) {
      const attachedBucket: XmindTopicJson[] = [];
      attachedByTopic.set(topic, attachedBucket);
      stack.push({ ...frame, visitedChildren: true });
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i]!;
        const childTopic = buildSingleXmindTopicShell(child);
        stack.push({
          node: child,
          depth: depth + 1,
          topic: childTopic,
          parentAttached: attachedBucket,
          visitedChildren: false,
        });
      }
      continue;
    }

    const attached = attachedByTopic.get(topic);
    attachXmindTopicSummaries(
      topic,
      node,
      attached && attached.length > 0 ? attached : undefined,
      summariesByParent,
    );
    if (frame.parentAttached) {
      frame.parentAttached.push(topic);
    }
  }

  return rootTopic;
}

/**
 * 构建 .xmind content.json 结构（单 sheet）。
 *
 * 导出范围（与 importFromXmindZip 可无损往返的最小集合）：
 * 标题树、纯文本备注、completed → task-done / task-start marker、
 * priority → priority-1..6 marker、summaries → 主题概要与范围、
 * 关联线 → sheet 级 relationships、节点 bgColor → 主题填充色（svg:fill）。
 * 不导出：其余样式 / 主题、图标、挖空区间、资源引用（refs）、折叠状态。
 */
export function buildXmindContentJson(doc: MindMapDocument, title?: string): unknown[] {
  const validSummaries = sanitizeDocumentSummaries(doc.summaries, doc.root);
  const summariesByParent = new Map<string, MindMapSummaryBrace[]>();
  if (validSummaries) {
    for (const summary of validSummaries) {
      const bucket = summariesByParent.get(summary.parentId);
      if (bucket) bucket.push(summary);
      else summariesByParent.set(summary.parentId, [summary]);
    }
  }
  const relationships = (doc.associations || []).map((assoc) => ({
    id: assoc.id,
    end1Id: assoc.source,
    end2Id: assoc.target,
    ...(assoc.label ? { title: assoc.label } : {}),
  }));
  return [{
    id: 'sheet-1',
    class: 'sheet',
    title: title || doc.root.text || 'MindMap',
    rootTopic: nodeToXmindTopic(doc.root, summariesByParent),
    ...(relationships.length > 0 ? { relationships } : {}),
  }];
}

/**
 * 导出为 .xmind 压缩包字节（zip 打包复用导入侧已有的 JSZip 依赖）。
 * 包含 content.json + metadata.json + manifest.json 的最小合法结构，
 * 兼容 .xmind 导图包。
 */
export async function exportToXmindZip(doc: MindMapDocument, title?: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('content.json', JSON.stringify(buildXmindContentJson(doc, title)));
  zip.file('metadata.json', JSON.stringify({
    creator: { name: 'Deep Student', version: '1.0' },
  }));
  zip.file('manifest.json', JSON.stringify({
    'file-entries': { 'content.json': {}, 'metadata.json': {} },
  }));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/**
 * 导出 .xmind 并弹出保存对话框。UI 只需传入文档与文件名（不含扩展名）。
 */
export async function exportToXmindFile(
  doc: MindMapDocument,
  filename: string,
  title?: string,
): Promise<{ saved: boolean }> {
  const data = await exportToXmindZip(doc, title);
  const saveResult = await fileManager.saveBinaryFile({
    title: i18n.t('mindmap:export.dialogExportXmind'),
    defaultFileName: `${sanitizeFilename(filename)}.xmind`,
    data,
    filters: [{ name: i18n.t('mindmap:export.filterXmind'), extensions: ['xmind'] }],
  });
  return { saved: !saveResult.canceled };
}

// ============================================================================
// 纯文本导出
// ============================================================================

function nodeToPlainText(rootNode: MindMapNode, baseLevel: number): string {
  const out: string[] = [];
  const stack: Array<{ node: MindMapNode; level: number; depth: number }> = [
    { node: rootNode, level: baseLevel, depth: 0 },
  ];

  while (stack.length > 0) {
    const { node, level, depth } = stack.pop()!;
    if (depth > MAX_LEGACY_EXPORT_DEPTH) continue;
    const indent = '  '.repeat(level);
    out.push(`${indent}${node.text}\n`);

    const children =
      depth < MAX_LEGACY_EXPORT_DEPTH && Array.isArray(node.children) ? node.children : [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push({ node: children[i]!, level: level + 1, depth: depth + 1 });
    }
  }

  return out.join('');
}

/**
 * 导出为纯文本（缩进表示层级）
 */
export function exportToPlainText(doc: MindMapDocument): string {
  return nodeToPlainText(doc.root, 0);
}

// ============================================================================
// 通用导出接口
// ============================================================================

export type ExportFormat =
  | 'opml'
  | 'markdown'
  | 'mermaid'
  | 'freemind'
  | 'mm'
  | 'pure-svg'
  | 'json'
  | 'json-compact'
  | 'text';

export interface ExportOptions {
  format: ExportFormat;
  title?: string;
  svgOptions?: PureVectorSvgExportOptions;
}

/**
 * 统一导出接口
 */
export function exportMindMap(
  doc: MindMapDocument,
  options: ExportOptions
): { content: string; mimeType: string; extension: string } {
  switch (options.format) {
    case 'opml':
      return {
        content: exportToOpml(doc, options.title),
        mimeType: 'text/x-opml',
        extension: 'opml',
      };
    case 'markdown':
      return {
        content: exportToMarkdown(doc),
        mimeType: 'text/markdown',
        extension: 'md',
      };
    case 'mermaid':
      return {
        content: exportToMermaidMindmap(doc),
        mimeType: 'text/vnd.mermaid',
        extension: 'mmd',
      };
    case 'freemind':
    case 'mm':
      return {
        content: exportToFreemindXml(doc),
        mimeType: 'application/x-freemind',
        extension: 'mm',
      };
    case 'pure-svg':
      return {
        content: exportToPureVectorSvg(doc, options.svgOptions),
        mimeType: 'image/svg+xml',
        extension: 'svg',
      };
    case 'json':
      return {
        content: exportToJson(doc),
        mimeType: 'application/json',
        extension: 'json',
      };
    case 'json-compact':
      return {
        content: exportToJsonCompact(doc),
        mimeType: 'application/json',
        extension: 'json',
      };
    case 'text':
      return {
        content: exportToPlainText(doc),
        mimeType: 'text/plain',
        extension: 'txt',
      };
    default:
      throw new Error(`Unsupported export format: ${options.format}`);
  }
}

/**
 * 导出 Mermaid mindmap 文件（.mmd）
 */
export async function exportToMermaidFile(
  doc: MindMapDocument,
  filename = 'mindmap',
): Promise<{ saved: boolean }> {
  const sanitized = sanitizeFilename(filename);
  const saveResult = await fileManager.saveTextFile({
    title: i18n.t('mindmap:export.dialogExportMermaid'),
    defaultFileName: `${sanitized}.mmd`,
    content: exportToMermaidMindmap(doc),
    filters: [{ name: i18n.t('mindmap:export.filterMermaid'), extensions: ['mmd', 'mermaid'] }],
  });
  return { saved: !saveResult.canceled };
}

/**
 * 导出 FreeMind 导图文件（.mm）
 */
export async function exportToFreemindFile(
  doc: MindMapDocument,
  filename = 'mindmap',
): Promise<{ saved: boolean }> {
  const sanitized = sanitizeFilename(filename);
  const saveResult = await fileManager.saveTextFile({
    title: i18n.t('mindmap:export.dialogExportFreemind'),
    defaultFileName: `${sanitized}.mm`,
    content: exportToFreemindXml(doc),
    filters: [{ name: i18n.t('mindmap:export.filterFreemind'), extensions: ['mm'] }],
  });
  return { saved: !saveResult.canceled };
}

/**
 * 导出 SVG。画布中有富内容时只嵌入对应节点的图像，文本和连线仍是矢量。
 */
export async function exportToPureVectorSvgFile(
  doc: MindMapDocument,
  filename = 'mindmap',
  svgOptions?: PureVectorSvgExportOptions,
  isCancelled?: () => boolean,
): Promise<{ saved: boolean }> {
  const sanitized = sanitizeFilename(filename);
  const layout = svgOptions?.layout;
  const images = layout && !svgOptions?.nodeImages ? await captureRichNodes(layout, undefined, 2, isCancelled) : undefined;
  if (isCancelled?.()) return { saved: false };
  const saveResult = await fileManager.saveTextFile({
    title: i18n.t('mindmap:export.dialogPureSvg'),
    defaultFileName: `${sanitized}.svg`,
    content: exportToPureVectorSvg(doc, { ...svgOptions, ...images }),
    filters: [{ name: i18n.t('mindmap:export.filterSvg'), extensions: ['svg'] }],
  });
  return { saved: !saveResult.canceled };
}

/**
 * 触发文件下载（使用原生保存对话框，跨平台兼容）
 */
export async function downloadAsFile(
  content: string,
  filename: string,
  mimeType: string
): Promise<void> {
  const ext = filename.split('.').pop() || 'txt';
  try {
    await fileManager.saveTextFile({
      title: filename,
      defaultFileName: filename,
      content,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
  } catch (error) {
    console.error('[exporters] downloadAsFile failed:', error);
  }
}

// ============================================================================
// 图片导出 (PNG/SVG)
// ============================================================================

export type ImageFormat = 'png' | 'svg' | 'pdf';

export interface PngSettings {
  scale: 1 | 2 | 3;
  byBranch: boolean;
  /** 只在本次设置面板与确认导出之间复用，不跨文档保留。 */
  prepared?: {
    layout: CanvasExportLayout;
    sampleScale: number;
    images: NonNullable<Awaited<ReturnType<typeof captureRichNodes>>>;
  };
  /** 预览未就绪就点保存时，接手正在进行的离屏渲染。 */
  takePreview?: (layout: CanvasExportLayout, options: ImageExportOptions) =>
    ReturnType<typeof captureRichNodes> | undefined;
}
export type LargePngChoice = 'tiles' | 'overview' | 'svg' | 'branches' | 'cancel';
export interface LargePngInfo {
  width: number;
  height: number;
  total: number;
  branches?: number;
}

export type ExportPhase = 'prepare' | 'capture' | 'branches' | 'tiles' | 'encode';

export interface ImageExportOptions {
  format: ImageFormat;
  filename?: string;
  scale?: number;
  /** 设置面板指定绝对像素倍率，快捷导出仍沿用原来的设备像素比。 */
  pngSettings?: PngSettings;
  backgroundColor?: string;
  padding?: number;
  /** 指定导出的容器元素，避免多实例时全局选择器命中错误实例 */
  container?: HTMLElement | null;
  /** 当前 MindMapContentView 的实例 store；未传时兼容旧的默认 store。 */
  store?: MindMapStoreApi;
  /** 仅交互导出展示分图选项。程序化调用仍默认返回单张 PNG。 */
  chooseLargePng?: (info: LargePngInfo) => Promise<LargePngChoice>;
  onPngProgress?: (done: number, total: number, phase?: ExportPhase) => boolean;
  /** 有此回调时必须脱离实时画布。取消、卸载、切换文档都不再保存。 */
  isCancelled?: () => boolean;
}

// 同一份画布只启动一次导出，互不相关的标签可以并行。
const exportingStores = new WeakSet<MindMapStoreApi>();

/**
 * 零依赖 PDF 导出：把整图图片装进隐藏 iframe 并触发系统打印，
 * 用户在打印对话框中选择「另存为 PDF」即可得到 PDF 文件。
 *
 * 注意：macOS WKWebView 对 window.print() 支持有限（可能静默无效）；
 * 若打印对话框未弹出，需要 Tauri 后端 webview.print() 桥接
 * （方案与接线需求见 W08 报告），本函数接口保持不变。
 */
async function printImageBlobAsPdf(blob: Blob, title: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText =
    'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;visibility:hidden;';
  document.body.appendChild(iframe);

  const cleanup = () => {
    URL.revokeObjectURL(url);
    iframe.remove();
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const idoc = iframe.contentDocument;
      const iwin = iframe.contentWindow;
      if (!idoc || !iwin) {
        reject(new Error('Print frame unavailable'));
        return;
      }
      idoc.open();
      idoc.write(
        '<!doctype html><html><head><style>'
        + '@page{margin:10mm}html,body{margin:0;padding:0}'
        + 'img{max-width:100%;max-height:100vh;object-fit:contain;display:block}'
        + '</style></head><body></body></html>',
      );
      idoc.close();
      // 通过属性赋值设置标题（打印任务名/默认 PDF 文件名），避免 HTML 注入
      idoc.title = title;
      const img = idoc.createElement('img');
      img.onload = () => {
        try {
          iwin.focus();
          iwin.print();
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error('Print failed'));
        }
      };
      img.onerror = () => reject(new Error('Failed to load exported image for printing'));
      img.src = url;
      idoc.body.appendChild(img);
    });
  } finally {
    // 打印对话框关闭时机无法可靠感知，延迟清理保证对话框仍能读取图像
    window.setTimeout(cleanup, 60_000);
  }
}

// 额外 padding 用于防止 bezier 曲线等 edge 被裁剪
const EDGE_PADDING = 20;
export const PNG_LAYOUT_PADDING = 40 + EDGE_PADDING;
/** 浏览器/WebKit/Skia Canvas 单边最大安全像素上限与总面积上限 */
export const MAX_CANVAS_DIMENSION = 16_384;
export const MAX_CANVAS_AREA = 268_000_000;

function imageScale(width: number, height: number, scale: number): number {
  const limit = Math.min(
    MAX_CANVAS_DIMENSION / Math.max(width, height),
    Math.sqrt(MAX_CANVAS_AREA / (width * height)),
  );
  if (scale <= limit) return scale;
  // 与原截图路径保持相同的缩放取整。特别长的图也要能生成完整概览。
  return limit < 0.1 ? limit : Math.floor(limit * 100) / 100;
}

/** 设置页和最终文件共用同一限制，1× 表示每个布局像素对应一个输出像素。 */
export function pngOutputSize(width: number, height: number, requested: number) {
  const scale = imageScale(width, height, requested);
  return {
    scale,
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 只检查当前分支中实际展开的节点。 */
export function richNodeIds(layout: CanvasExportLayout): string[] {
  const ids: string[] = [];
  const stack = [layout.root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.images?.length || node.refs?.length || node.excerpts?.length || node.anchors?.length ||
        node.excerptQuote || node.imageAssetId || node.cardNote || node.isFlashcard ||
        node.structureClass || containsLatex(node.text) ||
        (node.note && containsLatex(node.note))) ids.push(node.id);
    if (!node.collapsed) {
      for (const child of node.children) stack.push(child);
    }
  }
  return ids;
}

export function canRasterizeVectorLayout(doc: MindMapDocument, layout: CanvasExportLayout): boolean {
  return layout.nodes.length > LARGE_GRAPH_PROGRESSIVE_THRESHOLD && !doc.associations?.length &&
    richNodeIds(layout).length === 0;
}

export async function captureRichNodes(
  layout: CanvasExportLayout, ids = richNodeIds(layout), scale = 2, isCancelled?: () => boolean,
  onProgress?: (done: number, total: number) => void,
) {
  if (!ids.length) return undefined;
  const { rasterizeRichNodes } = await import('./rasterizeRichNodes');
  if (isCancelled?.()) throw new DOMException('Export cancelled', 'AbortError');
  const measured = new Map<string, number>();
  const nodeVectors = new Map<string, NativeMathNode>();
  const nodeImages = await rasterizeRichNodes(
    layout, ids, scale, (id, height) => measured.set(id, Math.ceil(height)), isCancelled, onProgress,
    (id, vector) => nodeVectors.set(id, vector),
  );
  // 只更新导出的几何。屏幕外富节点此前可能只有单行估高，直接缩放会压扁插图。
  for (const node of layout.nodes) {
    if (measured.get(node.id) === node.height) measured.delete(node.id);
  }
  return { nodeImages, nodeVectors: nodeVectors.size ? nodeVectors : undefined, nodeHeights: measured.size ? Object.fromEntries(measured) : undefined };
}

function checkExport(options: ImageExportOptions) {
  if (options.isCancelled?.()) throw new DOMException('Export cancelled', 'AbortError');
}

/** 有可写目标时边生成边写。系统不支持流时仍走已有的跨平台保存入口。 */
async function saveGeneratedImage(
  options: ImageExportOptions,
  title: string,
  filename: string,
  extension: 'png' | 'zip',
  generate: Blob | ((sink?: PngFileSink) => Promise<Uint8Array | Blob | void>),
) {
  checkExport(options);
  const target = {
    title,
    defaultFileName: `${filename}.${extension}`,
    filters: [{ name: extension === 'png' ? i18n.t('mindmap:export.filterPng') : 'ZIP', extensions: [extension] }],
  };
  const mimeType = extension === 'png' ? 'image/png' : 'application/zip';
  // 导出库也可能在另一个窗口创建 Blob，不能依赖当前窗口的 instanceof。
  const sink = await openPngFileSink({ ...target, mimeType, isCancelled: options.isCancelled }, typeof generate !== 'function');
  try {
    checkExport(options);
    const output = typeof generate === 'function' ? await generate(sink) : generate;
    if (sink && output && 'arrayBuffer' in output) {
      const chunkSize = 256 * 1024;
      for (let offset = 0; offset < output.size; offset += chunkSize) {
        checkExport(options);
        await sink.write(new Uint8Array(await output.slice(offset, offset + chunkSize).arrayBuffer()));
      }
    }
    checkExport(options);
    if (sink) return await sink.close();
    if (!output) throw new Error('Missing image data');
    const data = 'arrayBuffer' in output ? new Uint8Array(await output.arrayBuffer()) : output;
    checkExport(options);
    const result = await fileManager.saveBinaryFile({ ...target, data, mimeType });
    return { saved: !result.canceled };
  } catch (error) {
    await sink?.abort();
    throw error;
  }
}

/** 整图只解码一次。直接绘制到目标像素大小，不创建文档原尺寸的位图。 */
async function saveVectorPng(
  svg: Blob, filename: string, options: ImageExportOptions,
  branches?: { count: number; save: () => Promise<{ saved: boolean }> },
) {
  const url = URL.createObjectURL(svg);
  const canvas = document.createElement('canvas');
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    checkExport(options);
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height) throw new Error('Empty SVG');
    const scale = imageScale(width, height, options.pngSettings?.scale ?? options.scale ?? 2);
    // snapdom 也会乘设备像素比。高分屏保留同等精度，同时限制实际分配的像素。
    const pixelScale = options.pngSettings ? scale : Math.min(
      scale * Math.max(1, window.devicePixelRatio || 1),
      32767 / Math.max(width, height),
      Math.sqrt(MAX_CANVAS_AREA / (width * height)),
    );
    const pixelWidth = Math.max(1, Math.round(width * pixelScale));
    const pixelHeight = Math.max(1, Math.round(height * pixelScale));
    const plan = options.chooseLargePng && planLargePng(width, height, pixelScale);
    if (plan && options.chooseLargePng) {
      const choice = await options.chooseLargePng({
        width: pixelWidth, height: pixelHeight, total: plan.total, branches: branches?.count,
      });
      if (choice === 'cancel') return { saved: false };
      if (choice === 'branches') return branches ? await branches.save() : { saved: false };
      if (choice === 'svg') {
        const content = await svg.text();
        checkExport(options);
        const result = await fileManager.saveTextFile({
          title: i18n.t('mindmap:export.dialogSvg'),
          defaultFileName: `${filename}.svg`,
          content,
          filters: [{ name: i18n.t('mindmap:export.filterSvg'), extensions: ['svg'] }],
        });
        return { saved: !result.canceled };
      }
      if (choice === 'tiles') {
        return await saveGeneratedImage(options, i18n.t('mindmap:export.splitPng'), filename, 'zip',
          sink => exportLargePng(image, svg, plan, (done, total) =>
            !options.isCancelled?.() && options.onPngProgress?.(done, total, 'tiles') !== false, sink));
      }
    }
    checkExport(options);
    if (canEncodeLargePng(pixelWidth, pixelHeight)) {
      let useCanvas = false;
      try {
        const result = await saveGeneratedImage(options, i18n.t('mindmap:export.dialogPng'), filename, 'png',
          async sink => {
            try {
              return await encodeLargePng(image, pixelWidth, pixelHeight, {
                sink, isCancelled: options.isCancelled,
                onProgress: (done, total) => options.onPngProgress?.(done, total, 'encode'),
              });
            } catch (error) {
              // 只允许未打开写入目标的编码失败回退。写入错误或用户取消不可重新发起保存。
              useCanvas = !sink && !(error instanceof DOMException && error.name === 'AbortError');
              throw error;
            }
          });
        return { ...result, overview: scale < 0.1 };
      } catch (error) {
        if (!useCanvas || options.isCancelled?.()) throw error;
        console.warn('[MindMap] PNG worker unavailable, using canvas', error);
      }
    }
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    // 超长图即使受单边上限缩到 1×，分配 RGBA 存储和整图栅格化也可能挤满一帧。
    if (canvas.width * canvas.height * 4 > 64 * 1024 * 1024) {
      context.clearRect(0, 0, 1, 1);
      await afterExportPaint();
    }
    checkExport(options);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Failed to encode PNG');
    checkExport(options);
    const result = await saveGeneratedImage(options, i18n.t('mindmap:export.dialogPng'), filename, 'png', blob);
    return { ...result, overview: scale < 0.1 };
  } finally {
    canvas.width = canvas.height = 0;
    URL.revokeObjectURL(url);
  }
}

function afterExportPaint(): Promise<void> {
  return new Promise(resolve => {
    const frame = requestAnimationFrame(() => {
      clearTimeout(fallback);
      setTimeout(resolve, 0);
    });
    const fallback = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve();
    }, 200);
  });
}

// 等待所有节点完成 measured（DOM 渲染 + 尺寸测量），最长等待 maxMs
async function waitForNodesMeasured(rfInstance: { getNodes: () => unknown[] }, maxMs = 2000): Promise<void> {
  await afterExportPaint();

  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const nodes = rfInstance.getNodes() as Node[];
    const allMeasured = nodes.every(n => n.measured?.width && n.measured?.height);
    if (allMeasured) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  // 超时仍有未 measured 的节点，继续导出但可能不完整
  console.warn('[Export] waitForNodesMeasured timed out after %dms, some nodes may lack measured dimensions', maxMs);
}

/**
 * 将 ReactFlow 画布导出为图片
 *
 * 大图或含富内容的导图复用画布布局，只截取富节点，避免切换当前画布的交互状态。
 */
export async function exportToImage(
  options: ImageExportOptions = { format: 'png' }
): Promise<{ saved: boolean; overview?: boolean }> {
  const storeApi = options.store ?? defaultMindMapStore;
  if (exportingStores.has(storeApi)) throw new Error('Export already in progress');
  exportingStores.add(storeApi);
  // ★ 2026-07 加固：导出中断（尺寸超限/容器缺失等）时完整恢复交互状态。
  // 旧实现的各中断路径只重置 isExporting/progress，选中/焦点/背诵模式会永久丢失。
  let restoreInteractionState: (() => void) | null = null;

  try {
  const {
    format,
    filename = 'mindmap',
    scale = 2,
    backgroundColor = '#ffffff',
    padding = 40,
    container,
  } = options;

  // SVG 是矢量格式，不需要像素缩放
  const effectiveScale = format === 'svg' ? 1 : scale;

  const currentState = storeApi.getState();
  // 从 store 获取 ReactFlow 实例
  const rfGetter = currentState._reactFlowGetter;
  const rfInstance = rfGetter?.();
  const layout = rfInstance?.getExportLayout?.() ?? undefined;
  const initialNodes = layout?.nodes ?? rfInstance?.getNodes() ?? [];
  const precheckScopeRoot =
    container || (typeof document !== 'undefined' ? document.querySelector('.mindmap-container') : null);
  const precheckReactFlowContainer = precheckScopeRoot?.querySelector('.react-flow') as HTMLElement | null;

  // 在第一次异步操作之前取出同一版不可变文档和布局。后续编辑与大纲切换可以卸载整个画布。
  checkExport(options);
  const capture = (source: CanvasExportLayout, sampleScale = 2) =>
    captureRichNodes(source, undefined, sampleScale, options.isCancelled,
      (done, total) => options.onPngProgress?.(done, total, 'capture'));
  if (format === 'svg' && currentState.document?.root) {
    if (
      initialNodes.length === 0 ||
      !precheckReactFlowContainer ||
      layout ||
      countDocumentNodes(currentState.document.root) > PURE_VECTOR_SVG_NODE_THRESHOLD
    ) {
      const sanitizedFilename = sanitizeFilename(filename);
      const images = layout && precheckReactFlowContainer ? await capture(layout) : undefined;
      checkExport(options);
      const svgContent = exportToPureVectorSvg(currentState.document, {
        layout,
        ...images,
        layoutId: currentState.layoutId,
        direction: currentState.layoutDirection,
        styleId: currentState.styleId,
        backgroundColor,
        padding,
      });
      const saveResult = await fileManager.saveTextFile({
        title: i18n.t('mindmap:export.dialogSvg'),
        defaultFileName: `${sanitizedFilename}.svg`,
        content: svgContent,
        filters: [{ name: i18n.t('mindmap:export.filterSvg'), extensions: ['svg'] }],
      });
      return { saved: !saveResult.canceled };
    }
  }

  if (initialNodes.length === 0) {
    throw new Error('No nodes to export');
  }

  if (format !== 'svg' && layout && precheckReactFlowContainer) {
    const prepared = options.pngSettings?.prepared;
    const sampleScale = Math.max(2, options.pngSettings?.scale ?? 2);
    const images = prepared?.layout === layout && prepared.sampleScale === sampleScale
      ? prepared.images
      : await (options.pngSettings?.takePreview?.(layout, options) ?? capture(layout, sampleScale));
    checkExport(options);
    const render = {
      layout, ...images, forRasterization: format === 'png',
      backgroundColor, layoutId: currentState.layoutId, padding: padding + EDGE_PADDING,
    };
    const sanitized = sanitizeFilename(filename);
    const branchCount = layout.root.collapsed ? 0 : layout.root.children.length;
    const saveBranches = (wholeSvg?: Blob) => saveGeneratedImage(
      options, i18n.t('mindmap:export.pngBranchZip'), sanitized, 'zip',
      sink => exportBranchPng(currentState.document, {
        ...render, wholeSvg, scale: options.pngSettings?.scale ?? 2,
      }, (done, total) => !options.isCancelled?.() && options.onPngProgress?.(done, total, 'branches') !== false, sink),
    );
    if (format === 'png' && options.pngSettings?.byBranch) return await saveBranches();
    const svg = new Blob([exportToPureVectorSvg(currentState.document, render)], { type: 'image/svg+xml;charset=utf-8' });
    if (format === 'pdf') {
      await printImageBlobAsPdf(svg, sanitized);
      return { saved: true };
    }
    return await saveVectorPng(svg, sanitized, options, branchCount > 1
      ? { count: branchCount, save: () => saveBranches(svg) } : undefined);
  }

  // 没有布局的旧调用方才可使用实时 DOM。后台导出绝不能重置后来发生的选中和编辑。
  if (options.pngSettings || options.isCancelled) throw new Error('Layout not ready for image export');

  // 导出前先禁用虚拟化，确保所有节点都被渲染
  // 清除选中和焦点状态，确保导出的是纯净的导图，没有高亮框和操作按钮
  const store = storeApi.getState();
  const originalSelection = store.selection;
  const originalFocusedNodeId = store.focusedNodeId;
  const originalEditingNodeId = store.editingNodeId;
  const originalEditingNoteNodeId = store.editingNoteNodeId;
  const originalReciteMode = store.reciteMode;

  restoreInteractionState = () => {
    const current = storeApi.getState();
    current.setIsExporting(false);
    current.setExportProgress(0);
    current.setSelection(originalSelection);
    current.setFocusedNodeId(originalFocusedNodeId);
    current.setEditingNodeId(originalEditingNodeId);
    current.setEditingNoteNodeId(originalEditingNoteNodeId);
    if (originalReciteMode) {
      current.setReciteMode(true);
    }
  };

  store.setIsExporting(true);
  store.setSelection([]);
  store.setFocusedNodeId(null);
  store.setEditingNodeId(null);
  store.setEditingNoteNodeId(null);
  // 导出完整文本，不带背诵遮挡
  if (originalReciteMode) {
    store.setReciteMode(false);
  }
  store.setExportProgress(10);
  
  // 等待所有节点 DOM 渲染并完成尺寸测量（替代固定 500ms 延迟）
  if (rfInstance) {
    await waitForNodesMeasured(rfInstance);
  }
  
  storeApi.getState().setExportProgress(40);
  // 让 UI 有机会刷新
  await new Promise(resolve => setTimeout(resolve, 50));

  // 重新获取节点数据，确保拿到虚拟化禁用后最新的 measured 尺寸
  const freshNodes = (rfInstance?.getNodes() ?? []) as Node[];
  if (freshNodes.length === 0) {
    throw new Error('No nodes to export after rendering');
  }

  // 计算所有节点的精确边界
  const nodesBounds = getNodesBounds(freshNodes);

  // 内容实际尺寸 + padding + edge 安全余量
  const totalPadding = padding + EDGE_PADDING;
  const contentWidth = nodesBounds.width + totalPadding * 2;
  const contentHeight = nodesBounds.height + totalPadding * 2;

  // 计算使内容完美适配的 viewport transform
  // 注意：contentWidth/Height 已含 totalPadding，getViewportForBounds 的 padding 参数
  // 会在其内部再从 width/height 中扣除 2*totalPadding 作为有效区域，
  // 所以有效区域 = nodesBounds 自身尺寸，zoom 结果为 1.0，totalPadding 通过 translate 偏移实现。
  const viewport = getViewportForBounds(
    nodesBounds,
    contentWidth,
    contentHeight,
    0.5,   // minZoom
    2,     // maxZoom
    totalPadding,
  );

  // [安全修复] 同时校验 Canvas 总像素上限 (~268MP) 与单边最大像素上限 (16384px)
  // 宽扁树或超深单链导图极易先触碰单边纹理上限而未超面积上限，必须双重钳制缩放比例
  const safeScale = imageScale(contentWidth, contentHeight, effectiveScale);
  if (safeScale < 0.1) {
    throw new Error('Mind map is too large to export as image. Please try splitting it.');
  }

  // [问题2修复] container 已指定时，不回退到全局搜索
  const scopeRoot = container || document.querySelector('.mindmap-container');
  const reactFlowContainer = scopeRoot?.querySelector('.react-flow') as HTMLElement;
  if (!reactFlowContainer) {
    throw new Error('ReactFlow container not found');
  }

  const viewportEl = reactFlowContainer.querySelector('.react-flow__viewport') as HTMLElement;
  if (!viewportEl) {
    throw new Error('ReactFlow viewport not found');
  }

  // 保存原始状态（容器尺寸、CSS、类名 + viewport transform）
  const originalTransform = viewportEl.style.transform;
  const originalCssText = reactFlowContainer.style.cssText;
  const originalClasses = Array.from(reactFlowContainer.classList);

  // 将外层主题容器的 CSS 变量和关键类名临时下放到 reactFlowContainer
  // 因为 snapdom 是从 reactFlowContainer 开始克隆，如果不下放会导致导出图中丢失主题变量（如 --mm-border）
  if (scopeRoot instanceof HTMLElement) {
    scopeRoot.classList.forEach(cls => {
      if (cls.includes('theme') || cls === 'dark' || cls.includes('mindmap') || cls === 'mm-exporting') {
        reactFlowContainer.classList.add(cls);
      }
    });
    for (let i = 0; i < scopeRoot.style.length; i++) {
      const prop = scopeRoot.style[i];
      if (prop.startsWith('--')) {
        reactFlowContainer.style.setProperty(prop, scopeRoot.style.getPropertyValue(prop));
      }
    }
  }

  // 临时设置：
  // 1. viewport transform → 使所有节点精确 fit 到 contentWidth x contentHeight 区域
  // 2. 容器尺寸 → contentWidth x contentHeight，这样 overflow:hidden 恰好裁剪到内容边界
  viewportEl.style.transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`;
  reactFlowContainer.style.width = `${contentWidth}px`;
  reactFlowContainer.style.height = `${contentHeight}px`;

  // [问题5优化] 自动降级重试逻辑
  const tryExport = async (currentScale: number, attempt = 1): Promise<{ saved: boolean }> => {
    const sanitizedFilename = sanitizeFilename(filename);
    try {
      if (attempt > 1) {
        console.warn(`[Export] Retrying with reduced scale: ${currentScale} (Attempt ${attempt})`);
        storeApi.getState().setExportProgress(50 + (attempt * 10)); // 每次重试增加一点进度反馈
      }

      // 对 reactFlowContainer 截图（不是 viewportEl）
      // 容器有 overflow:hidden，配合临时设置的尺寸和 transform，精确捕获内容区域
      const result = await snapdom(reactFlowContainer, {
        scale: currentScale,
        backgroundColor,
        embedFonts: true, // 强制内联字体，确保 PNG 渲染 KaTeX 等外部字体时不丢失
        outerTransforms: true,
        exclude: [
          '.react-flow__background',
          '.react-flow__controls',
          '.react-flow__minimap',
          '.react-flow__handle',
          '.react-flow__attribution',
          '.mm-canvas-mode-switch',
          '.mm-canvas-touch-actions',
          '.mm-node-actions',
          '.mm-collapse-btn:not(.is-collapsed)',
        ],
      });

      if (format === 'pdf') {
        // PDF 走 PNG 光栅 → 系统打印（打印对话框中「另存为 PDF」）
        const blob = await result.toBlob({ type: 'png' });
        if (!blob) throw new Error('Failed to generate PNG blob');

        storeApi.getState().setExportProgress(90);
        await new Promise(resolve => setTimeout(resolve, 50));

        await printImageBlobAsPdf(blob, sanitizedFilename);
        return { saved: true };
      }

      if (format === 'svg') {
        const blob = await result.toBlob({ type: 'svg' });
        if (!blob) throw new Error('Failed to generate SVG blob');
        
        storeApi.getState().setExportProgress(90);
        await new Promise(resolve => setTimeout(resolve, 50));

        const svgContent = await blob.text();
        const saveResult = await fileManager.saveTextFile({
          title: i18n.t('mindmap:export.dialogSvg'),
          defaultFileName: `${sanitizedFilename}.svg`,
          content: svgContent,
          filters: [{ name: i18n.t('mindmap:export.filterSvg'), extensions: ['svg'] }],
        });
        if (saveResult.canceled) return { saved: false };
      } else {
        const blob = await result.toBlob({ type: 'png' });
        if (!blob) throw new Error('Failed to generate PNG blob');
        
        storeApi.getState().setExportProgress(90);
        await new Promise(resolve => setTimeout(resolve, 50));

        return await saveGeneratedImage(options, i18n.t('mindmap:export.dialogPng'), sanitizedFilename, 'png', blob);
      }
      return { saved: true };
    } catch (error) {
      // 如果是因为尺寸过大导致的错误，尝试降级
      const isSizeError = error instanceof Error && (
        error.message.includes('too large') || 
        error.message.includes('Failed to generate')
      );
      
      if (isSizeError && currentScale > 0.5) {
        // 降级策略：每次减半，最低 0.5
        const nextScale = Math.max(0.5, currentScale * 0.5);
        return await tryExport(nextScale, attempt + 1);
      } else {
        throw error;
      }
    }
  };

  try {
    storeApi.getState().setExportProgress(60);
    // 让 UI 有机会刷新，因为 snapdom 是重型操作
    await new Promise(resolve => setTimeout(resolve, 50));
    
    // 开始尝试导出，初始使用计算出的安全比例
    const exportResult = await tryExport(safeScale);
    return exportResult;

  } catch (error) {
    console.error('Image export failed:', error);
    // [问题4修复] 使用 cause 保留原始错误链
    throw new Error(
      `Failed to export ${format.toUpperCase()}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      { cause: error },
    );
  } finally {
    // 恢复原始状态
    viewportEl.style.transform = originalTransform;
    reactFlowContainer.style.cssText = originalCssText;
    reactFlowContainer.className = originalClasses.join(' ');
  }

  } catch (error) {
    if ((error instanceof DOMException && error.name === 'AbortError') || options.isCancelled?.()) {
      return { saved: false };
    }
    throw error;
  } finally {
    // 矢量直出、取消保存和准备阶段失败也必须释放锁，只有 DOM 路径改过交互状态。
    try {
      restoreInteractionState?.();
    } finally {
      exportingStores.delete(storeApi);
    }
  }
}

/**
 * 清理文件名，移除不合法字符
 */
function sanitizeFilename(filename: string): string {
  const sanitized = filename
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  return sanitized || 'mindmap';
}
