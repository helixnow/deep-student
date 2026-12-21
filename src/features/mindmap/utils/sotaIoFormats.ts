/**
 * SOTA 多格式生态互操作与万级节点零卡死纯矢量 SVG 导出器
 *
 * 包含三大能力：
 * 1. Mermaid Mindmap 双向互导（exportToMermaidMindmap / importFromMermaidMindmap）
 * 2. FreeMind / Freeplane (.mm v1.0.1) XML 双向互导（exportToFreemindXml / importFromFreemindXml）
 * 3. 纯几何内存合成矢量 SVG 导出（exportToPureVectorSvg）：零真实 DOM 挂载、零虚拟化切换、
 *    零 getComputedStyle 克隆，突破浏览器 16,384px Canvas 光栅上限，万级节点毫秒级直出。
 */

import { nanoid } from 'nanoid';
import i18n from 'i18next';
import type { Edge, Node } from '@xyflow/react';
import type {
  CanvasExportLayout,
  LayoutConfig,
  LayoutDirection,
  MindMapAssociation,
  MindMapDocument,
  MindMapNode,
} from '../types';
import type { ILayoutEngine, IStyleTheme } from '../registry/types';
import { LayoutRegistry } from '../registry/LayoutRegistry';
import { StyleRegistry } from '../registry/StyleRegistry';
import { DEFAULT_LAYOUT_CONFIG, getBranchColor } from '../constants';
import { getQuickTextColors } from '../constants/colors';
import { NOTE_FONT_SIZE, NOTE_LINE_HEIGHT_RATIO } from '../constants/layout';
import {
  builtinThemes,
  defaultTheme,
  getThemeFontMetrics,
  MM_NODE_LINE_HEIGHT_RATIO,
} from '../styles/themes';
import { registerBuiltinLayouts } from '../layouts';
import { TreeLayoutEngine } from '../layouts/mindmap/TreeLayoutEngine';
import { BalancedLayoutEngine } from '../layouts/mindmap/BalancedLayoutEngine';
import { LogicTreeLayoutEngine } from '../layouts/logic/LogicTreeLayoutEngine';
import { LogicBalancedLayoutEngine } from '../layouts/logic/LogicBalancedLayoutEngine';
import { VerticalOrgChartEngine } from '../layouts/orgchart/VerticalOrgChartEngine';
import { HorizontalOrgChartEngine } from '../layouts/orgchart/HorizontalOrgChartEngine';
import { TimelineLayoutEngine } from '../layouts/timeline/TimelineLayoutEngine';
import {
  buildFishboneEdgePath,
  FishboneLayoutEngine,
  type FishboneEdgeData,
} from '../layouts/fishbone/FishboneLayoutEngine';
import { estimateTextWidth } from './layout/helpers';
import { getCachedNodeIndex } from './node/traverse';
import { isNativeMathNode, type NativeMathNode } from './nativeMathSvg';
import { resolveNodeShowCheckbox } from './nodeDecorations';
import {
  computeSummaryBraceGeometry,
  precomputeVisibleSubtreeBounds,
  sanitizeDocumentSummaries,
  type NodeBoxGeometry,
} from './summaryBraces';
import { sanitizeDocumentAssociations } from './importers';

/** 导入深度与总节点数安全硬顶（与 importers.ts 对齐，防止恶意载荷引发爆栈或 OOM） */
export const MAX_SOTA_IMPORT_DEPTH = 100;
export const MAX_SOTA_IMPORT_NODES = 10_000;
export const MAX_SOTA_XML_CHARS = 32 * 1024 * 1024;
const MAX_EXPORT_DEPTH = 500;

const SAFE_HEX_OR_RGB_COLOR_RE =
  /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgba?|hsla?)\([\d\s.,%/+-]+\)|[a-z]{3,24})$/i;
const UNSAFE_CSS_VALUE_RE = /[;<>"'\\]|url\s*\(|expression\s*\(/i;
const SAFE_SVG_DASHARRAY_RE = /^[\d.\s,%]{1,64}$/;
// 仅接收本地截图的 PNG 签名和 Base64 字符，禁止外链、SVG 载荷和属性注入。
const NODE_PNG_DATA_URL_RE = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/;

function sanitizeColorAttr(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || trimmed.toLowerCase() === 'none') return undefined;
  if (UNSAFE_CSS_VALUE_RE.test(trimmed)) return undefined;
  return SAFE_HEX_OR_RGB_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeFiniteNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

function sanitizeSvgFontWeight(raw: unknown, fallback: '400' | '500' | '600' | '700'): string {
  if (raw === 'bold') return '700';
  if (raw === 'normal') return '400';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const rounded = Math.round(raw / 100) * 100;
    if (rounded >= 100 && rounded <= 900) return String(rounded);
    return fallback;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[1-9]00$/.test(trimmed)) return trimmed;
  }
  return fallback;
}

// eslint-disable-next-line no-control-regex
const XML10_MAY_CONTAIN_ILLEGAL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/;

/**
 * 剥离 XML 1.0 严禁出现的控制字符（U+0000..0008, U+000B, U+000C, U+000E..001F, U+FFFE, U+FFFF）
 * 及未成对的孤立 UTF-16 代理项；对干净字符串保持 O(1) 原引用直通。
 */
export function stripIllegalXml10Chars(str: string): string {
  if (!str || !XML10_MAY_CONTAIN_ILLEGAL_RE.test(str)) return str;
  let out = '';
  let lastValidStart = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      if (i > lastValidStart) out += str.slice(lastValidStart, i);
      lastValidStart = i + 1;
      continue;
    }
    const isIllegal =
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0xdc00 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff;
    if (isIllegal) {
      if (i > lastValidStart) out += str.slice(lastValidStart, i);
      lastValidStart = i + 1;
    }
  }
  if (lastValidStart === 0) return str;
  if (lastValidStart < str.length) out += str.slice(lastValidStart);
  return out;
}

export function assertSafeXmlSource(
  xml: string,
  formatLabel: string,
  maxChars: number = MAX_SOTA_XML_CHARS,
): void {
  if (xml.length > maxChars) {
    throw new Error(`${formatLabel} exceeds maximum size (${maxChars} chars)`);
  }
  if (/<!ENTITY\b/i.test(xml)) {
    throw new Error(
      `Invalid ${formatLabel}: XML entity declarations (<!ENTITY>) are not permitted`,
    );
  }
}

const XML_SPECIAL_RE = /[&<>"']/;
const XML_ATTR_SPECIAL_RE = /[&<>"'\r\n\t]/;

function escapeXml(str: string): string {
  const clean = stripIllegalXml10Chars(str);
  if (!XML_SPECIAL_RE.test(clean)) return clean;
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeXmlAttr(str: string): string {
  const clean = stripIllegalXml10Chars(str);
  if (!XML_ATTR_SPECIAL_RE.test(clean)) return clean;
  return escapeXml(clean)
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

function hasNonAsciiCodeUnit(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

/**
 * 将已做基础 XML 转义的字符串中的非 ASCII 字符（codePoint > 0x7f）编码为
 * FreeMind v1.0.1 标准十六进制字符实体 `&#x...;`，兼容旧版 FreeMind NanoXML 解析器并正确处理代理对。
 */
function encodeFreemindNonAsciiEntities(escapedXml: string): string {
  if (!hasNonAsciiCodeUnit(escapedXml)) return escapedXml;
  let out = '';
  for (const ch of escapedXml) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f) {
      out += `&#x${cp.toString(16)};`;
    } else {
      out += ch;
    }
  }
  return out;
}

function escapeFreemindText(str: string): string {
  return encodeFreemindNonAsciiEntities(escapeXml(str));
}

function escapeFreemindAttr(str: string): string {
  return encodeFreemindNonAsciiEntities(escapeXmlAttr(str));
}

function fallbackUnnamedTopic(): string {
  const translated = i18n?.t?.('mindmap:import.unnamedTopic');
  if (translated && translated !== 'mindmap:import.unnamedTopic') {
    return translated;
  }
  return 'Unnamed Topic';
}

function fallbackImportedMapTitle(): string {
  const translated = i18n?.t?.('mindmap:import.importedMap');
  if (translated && translated !== 'mindmap:import.importedMap') {
    return translated;
  }
  return 'Imported Mind Map';
}

// ============================================================================
// 1. Mermaid Mindmap 导出与导入
// ============================================================================

const MERMAID_NEEDS_MARKDOWN_WRAP_RE = /[\r\n()[\]{}"'`:;%#&<>]|^\s*[-*+]|::/;

function encodeMermaidInnerText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/#/g, '#35;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '#96;')
    .replace(/"/g, '#quot;')
    .replace(/'/g, '#39;')
    .replace(/\n/g, '<br/>');
}

function decodeMermaidEntities(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/#quot;|&quot;/gi, '"')
    .replace(/#39;|&#39;|&apos;/gi, "'")
    .replace(/#96;|&#96;/g, '`')
    .replace(/#40;|&#40;/g, '(')
    .replace(/#41;|&#41;/g, ')')
    .replace(/#91;|&#91;/g, '[')
    .replace(/#93;|&#93;/g, ']')
    .replace(/#59;|&#59;/g, ';')
    .replace(/#35;|&#35;/g, '#')
    .replace(/&lt;|#60;|&#60;/gi, '<')
    .replace(/&gt;|#62;|&#62;/gi, '>')
    .replace(/&amp;|#38;|&#38;/gi, '&');
}

function formatMermaidNodeLine(
  rawText: string,
  depth: number,
  seqIndex: number,
): string {
  const indent = '  '.repeat(depth + 1);
  const text = rawText.trim() || fallbackUnnamedTopic();

  if (depth === 0) {
    if (!MERMAID_NEEDS_MARKDOWN_WRAP_RE.test(text)) {
      return `${indent}root((${text}))`;
    }
    return `${indent}root(("\`${encodeMermaidInnerText(text)}\`"))`;
  }

  if (!MERMAID_NEEDS_MARKDOWN_WRAP_RE.test(text)) {
    return `${indent}${text}`;
  }
  return `${indent}n${seqIndex}["\`${encodeMermaidInnerText(text)}\`"]`;
}

/**
 * 将思维导图文档导出为官方 Mermaid `mindmap` 语法文本。
 * 采用显式栈前序遍历，保证深层导图无调用栈溢出风险。
 */
export function exportToMermaidMindmap(doc: MindMapDocument): string {
  const lines: string[] = ['mindmap'];
  const root = doc.root;
  if (!root) {
    return 'mindmap\n  root((MindMap))\n';
  }

  interface Frame {
    node: MindMapNode;
    depth: number;
  }

  const stack: Frame[] = [{ node: root, depth: 0 }];
  let seqIndex = 0;

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_EXPORT_DEPTH) continue;

    lines.push(formatMermaidNodeLine(node.text ?? '', depth, seqIndex++));

    const children = node.children;
    if (Array.isArray(children) && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], depth: depth + 1 });
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

const MERMAID_SHAPES: ReadonlyArray<{ open: string; close: string }> = [
  { open: '((', close: '))' },
  { open: '))', close: '((' },
  { open: '{{', close: '}}' },
  { open: '[', close: ']' },
  { open: '(', close: ')' },
  { open: ')', close: '(' },
];

/**
 * 校验候选内部文本在剥离首尾定界符后括号层级是否精确平衡（跳过引号 / Markdown 字符串内部括号）。
 * 既防止把 `Transformer(自注意力)与BERT(双向编码)` 错误识别为 `id(label)` 剥离，
 * 也兼容 `root((核心架构(V2)))` 这类包含内嵌成对括号的双层定界符。
 */
function isBalancedMermaidCandidate(
  candidate: string,
  open: string,
  close: string,
): boolean {
  let balance = 0;
  let quoteMode: 'none' | 'md' | 'double' | 'single' | 'backtick' = 'none';
  const isReverseAsymmetric = open[0] === ')';
  const openCh = open[0];
  const closeCh = close[0];

  let i = 0;
  while (i < candidate.length) {
    if (quoteMode === 'md') {
      if (candidate.startsWith('`"', i)) {
        quoteMode = 'none';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (quoteMode === 'double') {
      if (candidate[i] === '"') quoteMode = 'none';
      i += 1;
      continue;
    }
    if (quoteMode === 'single') {
      if (candidate[i] === "'") quoteMode = 'none';
      i += 1;
      continue;
    }
    if (quoteMode === 'backtick') {
      if (candidate[i] === '`') quoteMode = 'none';
      i += 1;
      continue;
    }

    if (candidate.startsWith('"`', i)) {
      quoteMode = 'md';
      i += 2;
      continue;
    }
    if (candidate[i] === '"') {
      quoteMode = 'double';
      i += 1;
      continue;
    }
    if (candidate[i] === "'") {
      quoteMode = 'single';
      i += 1;
      continue;
    }
    if (candidate[i] === '`') {
      quoteMode = 'backtick';
      i += 1;
      continue;
    }

    if (isReverseAsymmetric) {
      if (candidate.startsWith(close, i)) return false;
      i += 1;
      continue;
    }

    if (candidate[i] === openCh) {
      balance += 1;
    } else if (candidate[i] === closeCh) {
      balance -= 1;
      if (balance < 0) return false;
    }
    i += 1;
  }

  return isReverseAsymmetric ? true : balance === 0;
}

/**
 * 剥离单行 Mermaid 节点上的 ID 前缀与形状定界符（如 `root((标题))`、`id1[方框]`、`(圆角)`、`n1["\`多行\`"]`）。
 * 仅在左定界符前为合法无空格标识符（或整行以定界符起始）且配对右定界符精确落在行尾时剥离，
 * 避免误伤 `机器学习 (ML)` 或 `Transformer(自注意力)与BERT(双向编码)`。
 */
export function unwrapMermaidNodeToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (!trimmed) return '';

  let inner = trimmed;
  for (const { open, close } of MERMAID_SHAPES) {
    if (!trimmed.endsWith(close)) continue;
    const openIdx = trimmed.indexOf(open);
    if (openIdx < 0 || openIdx + open.length > trimmed.length - close.length) continue;
    const prefix = trimmed.slice(0, openIdx);
    // 前缀必须为空或合法 Mermaid 节点 ID（不含空格与引号）
    if (prefix.length > 0 && !/^[A-Za-z0-9_.-]+$/.test(prefix)) {
      continue;
    }
    const candidate = trimmed.slice(openIdx + open.length, trimmed.length - close.length);
    if (!isBalancedMermaidCandidate(candidate, open, close)) {
      continue;
    }
    if (candidate.length > 0 || prefix.length > 0) {
      inner = candidate;
      break;
    }
  }

  inner = inner.trim();
  if (inner.startsWith('"`') && inner.endsWith('`"') && inner.length >= 4) {
    inner = inner.slice(2, -2);
  } else if (
    (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) ||
    (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) ||
    (inner.startsWith('`') && inner.endsWith('`') && inner.length >= 2)
  ) {
    inner = inner.slice(1, -1);
  }

  const decoded = decodeMermaidEntities(inner).trim();
  return decoded || fallbackUnnamedTopic();
}

function measureLeadingIndent(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 32) cols += 1;
    else if (ch === 9) cols += 2;
    else break;
  }
  return cols;
}

function stripMermaidCodeFenceAndFrontmatter(source: string): string {
  let body = source.replace(/\r\n?/g, '\n').trim();
  const fenceMatch = /^```(?:mermaid)?\s*\n([\s\S]*?)\n```\s*$/i.exec(body);
  if (fenceMatch) {
    body = fenceMatch[1].trim();
  }
  if (body.startsWith('---\n')) {
    const endIdx = body.indexOf('\n---\n', 4);
    if (endIdx >= 0) {
      body = body.slice(endIdx + 5).trim();
    }
  }
  return body;
}

function hasUnclosedMermaidMarkdownString(text: string): boolean {
  let inMd = false;
  for (let i = 0; i < text.length - 1; i++) {
    if (!inMd && text[i] === '"' && text[i + 1] === '`') {
      inMd = true;
      i += 1;
    } else if (inMd && text[i] === '`' && text[i + 1] === '"') {
      inMd = false;
      i += 1;
    }
  }
  return inMd;
}

/**
 * 合并跨物理行的官方 Mermaid Markdown 字符串节点（如 `id["\`第一行\n第二行\`"]`），
 * 保留起始行缩进并将内部真实换行编码为 `<br/>` 供后续统一反转义。
 */
function coalesceMultilineMermaidLines(rawLines: string[]): string[] {
  const coalesced: string[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const first = rawLines[i];
    if (!hasUnclosedMermaidMarkdownString(first)) {
      coalesced.push(first);
      i += 1;
      continue;
    }
    let combined = first;
    i += 1;
    while (i < rawLines.length) {
      combined += `<br/>${rawLines[i]}`;
      const closedNow = !hasUnclosedMermaidMarkdownString(combined);
      i += 1;
      if (closedNow) break;
    }
    coalesced.push(combined);
  }
  return coalesced;
}

/**
 * 从官方 Mermaid `mindmap` 缩进语法导入思维导图文档。
 */
export function importFromMermaidMindmap(source: string): MindMapDocument {
  if (source.length > MAX_SOTA_XML_CHARS) {
    throw new Error(`Mermaid mindmap exceeds maximum size (${MAX_SOTA_XML_CHARS} chars)`);
  }
  const cleaned = stripMermaidCodeFenceAndFrontmatter(source);
  if (!cleaned) {
    throw new Error('Invalid Mermaid mindmap: empty input');
  }

  // 先合并跨物理行的 Mermaid Markdown 字符串节点（`id["\`...\`"]`），再剥离独立的 %%{...}%% 指令块与 %% 注释行，
  // 防止将多行节点文本内部的 `%%...` 或 `%%{...}%%` 误当注释/指令裁掉。
  const rawLines = coalesceMultilineMermaidLines(cleaned.split('\n'));

  let headerFound = false;
  let inStandaloneDirectiveBlock = false;
  const contentLines: Array<{ indent: number; raw: string }> = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    let trimmed = line.trim();
    if (!trimmed) continue;

    if (inStandaloneDirectiveBlock) {
      const closeIdx = trimmed.indexOf('}%%');
      if (closeIdx === -1) continue;
      inStandaloneDirectiveBlock = false;
      trimmed = trimmed.slice(closeIdx + 3).trim();
      if (!trimmed) continue;
    }

    // 剥离行首单行或多行起始的独立 %%{...}%% 指令块（多行节点内部因前导为 id["` 而不会误命中）
    while (trimmed.startsWith('%%{')) {
      const closeIdx = trimmed.indexOf('}%%', 3);
      if (closeIdx === -1) {
        inStandaloneDirectiveBlock = true;
        trimmed = '';
        break;
      }
      trimmed = trimmed.slice(closeIdx + 3).trim();
    }
    if (!trimmed || trimmed.startsWith('%%')) continue;

    if (!headerFound) {
      if (/^mindmap(?:\s|$)/i.test(trimmed)) {
        headerFound = true;
        const inlineRest = trimmed.slice('mindmap'.length).trim();
        if (inlineRest) {
          contentLines.push({ indent: 1, raw: inlineRest });
        }
        continue;
      }
      throw new Error(`Invalid Mermaid mindmap: expected "mindmap" header, got "${trimmed.slice(0, 32)}"`);
    }

    // 忽略 Mermaid mindmap 图标与样式类修饰行
    if (trimmed.startsWith('::icon(') || trimmed.startsWith(':::')) {
      continue;
    }

    contentLines.push({
      indent: measureLeadingIndent(line),
      raw: trimmed,
    });
  }

  if (!headerFound) {
    throw new Error('Invalid Mermaid mindmap: missing "mindmap" header');
  }
  if (contentLines.length === 0) {
    throw new Error('Invalid Mermaid mindmap: no topic nodes found');
  }

  interface StackItem {
    indent: number;
    depth: number;
    node: MindMapNode;
  }

  const topNodes: MindMapNode[] = [];
  const stack: StackItem[] = [];
  let nodeCount = 0;

  for (let i = 0; i < contentLines.length; i++) {
    const { indent, raw } = contentLines[i];
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    const depth = stack.length > 0 ? stack[stack.length - 1].depth + 1 : 0;
    if (depth > MAX_SOTA_IMPORT_DEPTH) {
      throw new Error(`Mermaid mindmap depth exceeds maximum limit (${MAX_SOTA_IMPORT_DEPTH})`);
    }
    nodeCount += 1;
    if (nodeCount > MAX_SOTA_IMPORT_NODES) {
      throw new Error(`Node count exceeds maximum limit (${MAX_SOTA_IMPORT_NODES})`);
    }

    const node: MindMapNode = {
      id: nanoid(10),
      text: unwrapMermaidNodeToken(raw),
      children: [],
    };

    if (stack.length === 0) {
      topNodes.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }

    stack.push({ indent, depth, node });
  }

  let root: MindMapNode;
  if (topNodes.length === 1) {
    root = { ...topNodes[0], id: 'root' };
  } else {
    nodeCount += 1;
    if (nodeCount > MAX_SOTA_IMPORT_NODES) {
      throw new Error(`Node count exceeds maximum limit (${MAX_SOTA_IMPORT_NODES})`);
    }
    root = {
      id: 'root',
      text: fallbackImportedMapTitle(),
      children: topNodes,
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
// 2. FreeMind / Freeplane (.mm v1.0.1) XML 导出与导入
// ============================================================================

function sanitizeFreemindXmlId(id: string, used: Set<string>): string {
  const base = id.replace(/[^A-Za-z0-9_.-]/g, '_');
  const candidateBase = /^[A-Za-z_]/.test(base) ? base : `ID_${base || nanoid(8)}`;
  let candidate = candidateBase;
  let seq = 1;
  while (used.has(candidate)) {
    candidate = `${candidateBase}_${seq++}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * 导出为标准 FreeMind / Freeplane `.mm` (v1.0.1) XML 格式。
 * 使用显式后序回填栈进行迭代序列化，杜绝深层递归栈溢出。
 */
export function exportToFreemindXml(doc: MindMapDocument): string {
  const root = doc.root;
  const usedXmlIds = new Set<string>();
  const xmlIdByNodeId = new Map<string, string>();

  // 第一趟：迭代收集所有节点 ID 映射，确保跨分支 <arrowlink> 目标 ID 可前向引用
  const preStack: Array<{ node: MindMapNode; depth: number }> = [{ node: root, depth: 0 }];
  while (preStack.length > 0) {
    const { node, depth } = preStack.pop()!;
    if (depth > MAX_EXPORT_DEPTH) continue;
    if (!xmlIdByNodeId.has(node.id)) {
      xmlIdByNodeId.set(node.id, sanitizeFreemindXmlId(node.id, usedXmlIds));
    }
    const children = node.children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i--) {
        preStack.push({ node: children[i], depth: depth + 1 });
      }
    }
  }

  const associationsBySource = new Map<string, MindMapAssociation[]>();
  if (Array.isArray(doc.associations)) {
    for (const assoc of doc.associations) {
      if (!xmlIdByNodeId.has(assoc.source) || !xmlIdByNodeId.has(assoc.target)) continue;
      const bucket = associationsBySource.get(assoc.source);
      if (bucket) bucket.push(assoc);
      else associationsBySource.set(assoc.source, [assoc]);
    }
  }

  interface EmitFrame {
    node: MindMapNode;
    depth: number;
    siblingIndex: number;
    closingTag?: string;
  }

  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>\n<map version="1.0.1">\n'];
  const stack: EmitFrame[] = [{ node: root, depth: 0, siblingIndex: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.closingTag !== undefined) {
      out.push(frame.closingTag);
      continue;
    }

    const { node, depth, siblingIndex } = frame;
    if (depth > MAX_EXPORT_DEPTH) continue;

    const indent = '  '.repeat(depth + 1);
    const xmlId = xmlIdByNodeId.get(node.id) ?? sanitizeFreemindXmlId(node.id, usedXmlIds);
    const attrs: string[] = [
      `ID="${escapeXmlAttr(xmlId)}"`,
      `TEXT="${escapeFreemindAttr(node.text ?? '')}"`,
    ];

    if (depth === 1) {
      const pos =
        node.preferredSide === 'left' || node.preferredSide === 'right'
          ? node.preferredSide
          : siblingIndex % 2 === 0
            ? 'right'
            : 'left';
      attrs.push(`POSITION="${pos}"`);
    }
    if (depth > 0 && node.collapsed) {
      attrs.push('FOLDED="true"');
    }
    const safeBg = sanitizeColorAttr(node.style?.bgColor);
    if (safeBg && safeBg !== 'transparent') {
      attrs.push(`BACKGROUND_COLOR="${escapeXmlAttr(safeBg)}"`);
    }
    const safeFg = sanitizeColorAttr(node.style?.textColor);
    if (safeFg && safeFg !== 'inherit') {
      attrs.push(`COLOR="${escapeXmlAttr(safeFg)}"`);
    }

    const innerElements: string[] = [];
    const innerIndent = '  '.repeat(depth + 2);

    if (node.completed !== undefined) {
      const iconName = node.completed ? 'button_ok' : 'button_cancel';
      innerElements.push(`${innerIndent}<icon BUILTIN="${iconName}"/>\n`);
    }
    if (
      typeof node.priority === 'number' &&
      Number.isInteger(node.priority) &&
      node.priority >= 1 &&
      node.priority <= 6
    ) {
      innerElements.push(`${innerIndent}<icon BUILTIN="full-${node.priority}"/>\n`);
    }

    const outgoingAssocs = associationsBySource.get(node.id);
    if (outgoingAssocs) {
      for (const assoc of outgoingAssocs) {
        const destXmlId = xmlIdByNodeId.get(assoc.target);
        if (!destXmlId) continue;
        const labelAttr = assoc.label
          ? ` MIDDLE_LABEL="${escapeFreemindAttr(assoc.label)}"`
          : '';
        innerElements.push(
          `${innerIndent}<arrowlink DESTINATION="${escapeXmlAttr(destXmlId)}"${labelAttr}/>\n`,
        );
      }
    }

    if (node.note) {
      const paragraphs = node.note
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => `${innerIndent}      <p>${escapeFreemindText(line)}</p>\n`)
        .join('');
      innerElements.push(
        `${innerIndent}<richcontent TYPE="NOTE">\n` +
          `${innerIndent}  <html>\n` +
          `${innerIndent}    <head/>\n` +
          `${innerIndent}    <body>\n` +
          paragraphs +
          `${innerIndent}    </body>\n` +
          `${innerIndent}  </html>\n` +
          `${innerIndent}</richcontent>\n`,
      );
    }

    const children = depth < MAX_EXPORT_DEPTH && Array.isArray(node.children) ? node.children : [];
    if (innerElements.length === 0 && children.length === 0) {
      out.push(`${indent}<node ${attrs.join(' ')}/>\n`);
      continue;
    }

    out.push(`${indent}<node ${attrs.join(' ')}>\n`);
    if (innerElements.length > 0) {
      out.push(innerElements.join(''));
    }

    stack.push({
      node,
      depth,
      siblingIndex,
      closingTag: `${indent}</node>\n`,
    });

    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({
        node: children[i],
        depth: depth + 1,
        siblingIndex: i,
      });
    }
  }

  out.push('</map>\n');
  return out.join('');
}

function directChildElementsByTag(parent: Element, localName: string): Element[] {
  const target = localName.toLowerCase();
  const res: Element[] = [];
  const children = parent.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if ((child.localName || child.tagName).toLowerCase() === target) {
      res.push(child);
    }
  }
  return res;
}

const IGNORED_RICHCONTENT_TAGS = new Set(['head', 'style', 'script', 'meta', 'title']);
const RICHCONTENT_BLOCK_TAGS = new Set(['p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

function findRichContentBodyRoot(rich: Element): Element {
  const stack: Element[] = [rich];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const tag = (cur.localName || cur.tagName).toLowerCase();
    if (tag === 'body') return cur;
    for (let i = cur.children.length - 1; i >= 0; i--) {
      stack.push(cur.children[i]);
    }
  }
  return rich;
}

function serializeRichInlineText(rootEl: Element, brReplacement: string): string {
  let out = '';
  const stack: Node[] = [];
  for (let i = rootEl.childNodes.length - 1; i >= 0; i--) {
    stack.push(rootEl.childNodes[i] as unknown as Node);
  }
  const domStack: globalThis.Node[] = [];
  for (let i = rootEl.childNodes.length - 1; i >= 0; i--) {
    domStack.push(rootEl.childNodes[i]);
  }
  void stack;
  while (domStack.length > 0) {
    const cur = domStack.pop()!;
    if (cur.nodeType === 3) {
      out += (cur.nodeValue ?? '').replace(/\u00a0/g, ' ');
      continue;
    }
    if (cur.nodeType === 1) {
      const el = cur as Element;
      const tag = (el.localName || el.tagName).toLowerCase();
      if (IGNORED_RICHCONTENT_TAGS.has(tag)) continue;
      if (tag === 'br') {
        out += brReplacement;
        continue;
      }
      for (let i = el.childNodes.length - 1; i >= 0; i--) {
        domStack.push(el.childNodes[i]);
      }
    }
  }
  return out;
}

function hasNestedRichBlockElement(el: Element): boolean {
  for (let i = 0; i < el.children.length; i++) {
    const child = el.children[i];
    const tag = (child.localName || child.tagName).toLowerCase();
    if (RICHCONTENT_BLOCK_TAGS.has(tag) || hasNestedRichBlockElement(child)) {
      return true;
    }
  }
  return false;
}

function extractFreemindRichContent(element: Element, targetType: 'NODE' | 'NOTE'): string | undefined {
  const richList = directChildElementsByTag(element, 'richcontent');
  const rich = richList.find(
    (el) => (el.getAttribute('TYPE') || el.getAttribute('type') || '').toUpperCase() === targetType,
  );
  if (!rich) return undefined;

  const contentRoot = findRichContentBodyRoot(rich);

  if (targetType === 'NODE') {
    const collapsed = serializeRichInlineText(contentRoot, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return collapsed || undefined;
  }

  // 仅取 <body> 内不包含子块级段落的叶级块（p / div / li / h1..h6），消除 <li><p>Item</p></li> 重复两遍与 <head><style> CSS 泄漏
  const leafBlocks = Array.from(contentRoot.getElementsByTagName('*')).filter((el) => {
    const tag = (el.localName || el.tagName).toLowerCase();
    if (!RICHCONTENT_BLOCK_TAGS.has(tag)) return false;
    return !hasNestedRichBlockElement(el);
  });

  if (leafBlocks.length > 0) {
    const lines: string[] = [];
    for (let i = 0; i < leafBlocks.length; i++) {
      const blockText = serializeRichInlineText(leafBlocks[i], '\n');
      const subLines = blockText.split('\n').map((s) => s.trim());
      for (const sl of subLines) {
        lines.push(sl);
      }
    }
    while (lines.length > 0 && lines[0] === '') lines.shift();
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.length > 0 ? lines.join('\n') : undefined;
  }

  const raw = serializeRichInlineText(contentRoot, '\n');
  if (!raw) return undefined;
  const fallbackLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return fallbackLines.length > 0 ? fallbackLines.join('\n') : undefined;
}

function allocateFreemindNodeId(
  rawId: string | undefined,
  usedIds: Set<string>,
  forceRoot: boolean,
): string {
  if (forceRoot) {
    usedIds.add('root');
    return 'root';
  }
  const cleaned = rawId?.trim();
  if (cleaned && !usedIds.has(cleaned)) {
    usedIds.add(cleaned);
    return cleaned;
  }
  let generated = nanoid(10);
  while (usedIds.has(generated)) {
    generated = nanoid(10);
  }
  usedIds.add(generated);
  return generated;
}

/**
 * 从 FreeMind / Freeplane `.mm` XML 字符串导入思维导图文档。
 * 支持 TEXT、FOLDED、POSITION、COLOR/BACKGROUND_COLOR、richcontent(NODE/NOTE)、
 * 任务与优先级图标、arrowlink 关联线，并采用显式工作栈防止深层恶意 XML 爆栈。
 */
export function importFromFreemindXml(xml: string): MindMapDocument {
  if (!xml || !xml.trim()) {
    throw new Error('Invalid FreeMind XML: empty input');
  }
  assertSafeXmlSource(xml, 'FreeMind XML');

  const parsedDoc = new DOMParser().parseFromString(xml, 'text/xml');
  const parserError = parsedDoc.querySelector('parsererror');
  if (parserError) {
    throw new Error(`Invalid FreeMind XML: ${parserError.textContent}`);
  }

  const mapEl =
    (parsedDoc.documentElement?.localName || parsedDoc.documentElement?.tagName)?.toLowerCase() === 'map'
      ? parsedDoc.documentElement
      : null;
  if (!mapEl) {
    throw new Error('Invalid FreeMind XML: missing map element');
  }

  const rootElements = directChildElementsByTag(mapEl, 'node');
  if (rootElements.length === 0) {
    throw new Error('Invalid FreeMind XML: no node elements found');
  }

  const usedIds = new Set<string>();
  const idMap = new Map<string, string>();
  const rawArrows: Array<{ sourceKey: string; destKey: string; label?: string }> = [];
  let nodeCount = 0;

  interface WorkItem {
    el: Element;
    depth: number;
    parent: MindMapNode | null;
    forceRoot: boolean;
  }

  const workStack: WorkItem[] = [];
  let rootNode: MindMapNode | null = null;

  if (rootElements.length === 1) {
    workStack.push({ el: rootElements[0], depth: 0, parent: null, forceRoot: true });
  } else {
    nodeCount += 1;
    usedIds.add('root');
    rootNode = {
      id: 'root',
      text: fallbackImportedMapTitle(),
      children: [],
    };
    for (let i = rootElements.length - 1; i >= 0; i--) {
      workStack.push({ el: rootElements[i], depth: 1, parent: rootNode, forceRoot: false });
    }
  }

  while (workStack.length > 0) {
    const { el, depth, parent, forceRoot } = workStack.pop()!;
    if (depth > MAX_SOTA_IMPORT_DEPTH) {
      throw new Error(`FreeMind XML depth exceeds maximum limit (${MAX_SOTA_IMPORT_DEPTH})`);
    }
    nodeCount += 1;
    if (nodeCount > MAX_SOTA_IMPORT_NODES) {
      throw new Error(`Node count exceeds maximum limit (${MAX_SOTA_IMPORT_NODES})`);
    }

    const attrText = el.getAttribute('TEXT') ?? el.getAttribute('text');
    const text =
      (attrText !== null && attrText.length > 0 ? attrText : undefined) ??
      extractFreemindRichContent(el, 'NODE') ??
      fallbackUnnamedTopic();

    const note = extractFreemindRichContent(el, 'NOTE');
    const foldedAttr = (el.getAttribute('FOLDED') ?? el.getAttribute('folded') ?? '').toLowerCase();
    const collapsed = foldedAttr === 'true' ? true : undefined;
    const rawPos = (el.getAttribute('POSITION') ?? el.getAttribute('position') ?? '')
      .trim()
      .toLowerCase();
    const preferredSide: 'left' | 'right' | undefined =
      depth === 1 && (rawPos === 'left' || rawPos === 'right') ? rawPos : undefined;

    const rawId = el.getAttribute('ID') ?? el.getAttribute('id') ?? undefined;
    const assignedId = allocateFreemindNodeId(rawId, usedIds, forceRoot);
    const sourceKey = rawId?.trim() || assignedId;
    if (!idMap.has(sourceKey)) {
      idMap.set(sourceKey, assignedId);
    }

    // 解析图标：完成态与优先级 1..6
    const icons = directChildElementsByTag(el, 'icon')
      .map((iconEl) => iconEl.getAttribute('BUILTIN') ?? iconEl.getAttribute('builtin') ?? '')
      .filter(Boolean);
    const completed = icons.includes('button_ok')
      ? true
      : icons.includes('button_cancel')
        ? false
        : undefined;

    let priority: number | undefined;
    for (let i = 0; i < icons.length; i++) {
      const m = /^full-([1-6])$/.exec(icons[i]);
      if (m) {
        priority = Number.parseInt(m[1], 10);
        break;
      }
    }

    // 解析安全样式颜色
    const bgColor = sanitizeColorAttr(
      el.getAttribute('BACKGROUND_COLOR') ?? el.getAttribute('background_color'),
    );
    const textColor = sanitizeColorAttr(el.getAttribute('COLOR') ?? el.getAttribute('color'));
    const style =
      bgColor || textColor
        ? {
            ...(bgColor ? { bgColor } : {}),
            ...(textColor ? { textColor } : {}),
          }
        : undefined;

    // 收集跨分支自由连线 <arrowlink>
    const arrowEls = directChildElementsByTag(el, 'arrowlink');
    for (let i = 0; i < arrowEls.length; i++) {
      const arrow = arrowEls[i];
      const dest = arrow.getAttribute('DESTINATION') ?? arrow.getAttribute('destination');
      if (dest && dest.trim()) {
        const label =
          arrow.getAttribute('MIDDLE_LABEL') ??
          arrow.getAttribute('END_LABEL') ??
          arrow.getAttribute('START_LABEL') ??
          undefined;
        rawArrows.push({
          sourceKey,
          destKey: dest.trim(),
          ...(label ? { label: label.trim() } : {}),
        });
      }
    }

    const builtNode: MindMapNode = {
      id: assignedId,
      text,
      ...(note ? { note } : {}),
      ...(collapsed ? { collapsed: true } : {}),
      ...(completed !== undefined ? { completed } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(preferredSide ? { preferredSide } : {}),
      ...(style ? { style } : {}),
      children: [],
    };

    if (parent) {
      parent.children.push(builtNode);
    } else {
      rootNode = builtNode;
    }

    const childEls = directChildElementsByTag(el, 'node');
    for (let i = childEls.length - 1; i >= 0; i--) {
      workStack.push({
        el: childEls[i],
        depth: depth + 1,
        parent: builtNode,
        forceRoot: false,
      });
    }
  }

  if (!rootNode) {
    throw new Error('Invalid FreeMind XML: failed to construct root node');
  }

  const candidateAssociations = rawArrows.map((arrow) => ({
    source: idMap.get(arrow.sourceKey) ?? '',
    target: idMap.get(arrow.destKey) ?? '',
    ...(arrow.label ? { label: arrow.label } : {}),
  }));
  const associations = sanitizeDocumentAssociations(candidateAssociations, rootNode);

  return {
    version: '1.0',
    root: rootNode,
    meta: {
      createdAt: new Date().toISOString(),
    },
    ...(associations ? { associations } : {}),
  };
}

// ============================================================================
// 3. 万级节点零卡死纯几何矢量 SVG 导出器（exportToPureVectorSvg）
// ============================================================================

export interface PureVectorSvgExportOptions {
  /** 已打开的画布可直接复用当前分支、过滤和间距对应的最终布局。 */
  layout?: CanvasExportLayout;
  /** 按布局节点 ID 提供局部 PNG 截图，替换该节点框内的全部绘制内容。 */
  nodeImages?: ReadonlyMap<string, string>;
  /** 来自离屏真实排版的简单公式和文本引用，共享文档内嵌字体。 */
  nodeVectors?: ReadonlyMap<string, NativeMathNode>;
  /** 离屏公式和图片的实际内容高度。未变化时复用已有布局。 */
  nodeHeights?: Record<string, number>;
  /** 位图绘制时分组裁剪路径，保留所有曲线，避免对超长路径整体求交。 */
  forRasterization?: boolean;
  /** 独立排版一级分支时沿用整图的彩虹色序。 */
  branchIndexOffset?: number;
  /** 指定布局引擎 ID（缺省读取 doc.meta.renderConfig.layoutId，回退 'balanced'） */
  layoutId?: string;
  /** 指定布局方向（缺省读取 doc.meta.renderConfig.direction，回退引擎默认方向） */
  direction?: LayoutDirection;
  /** 指定主题 ID（缺省读取 doc.meta.renderConfig.styleId / doc.meta.theme，回退 'default'） */
  styleId?: string;
  /** 画布背景色覆盖（传 'transparent' 可导出透明背景） */
  backgroundColor?: string;
  /** 画布四周留白内边距（px，默认 40） */
  padding?: number;
}

const FALLBACK_ENGINE_INSTANCES: Record<string, ILayoutEngine> = {
  tree: new TreeLayoutEngine(),
  balanced: new BalancedLayoutEngine(),
  'mindmap-tree': new TreeLayoutEngine(),
  'mindmap-balanced': new BalancedLayoutEngine(),
  'logic-tree': new LogicTreeLayoutEngine(),
  'logic-balanced': new LogicBalancedLayoutEngine(),
  'orgchart-vertical': new VerticalOrgChartEngine(),
  'orgchart-horizontal': new HorizontalOrgChartEngine(),
  timeline: new TimelineLayoutEngine(),
  fishbone: new FishboneLayoutEngine(),
};

function resolveVectorLayoutEngine(layoutId: string | undefined): ILayoutEngine {
  if (LayoutRegistry.size === 0) {
    registerBuiltinLayouts();
  }
  if (layoutId) {
    const registered = LayoutRegistry.get(layoutId);
    if (registered) return registered;
    const builtin = FALLBACK_ENGINE_INSTANCES[layoutId];
    if (builtin) return builtin;
  }
  return LayoutRegistry.get('balanced') ?? FALLBACK_ENGINE_INSTANCES.balanced;
}

function resolveVectorTheme(styleId: string | undefined): IStyleTheme {
  if (styleId) {
    const registered = StyleRegistry.get(styleId);
    if (registered) return registered;
    const hit = builtinThemes.find((t) => t.id === styleId);
    if (hit) return hit;
  }
  return defaultTheme;
}

const STANDALONE_LIGHT_TOKEN_MAP: Record<string, string> = {
  'var(--brand-gradient)': '#2A6F5E',
  'hsl(var(--primary-foreground))': '#FFFFFF',
  'var(--mm-bg-elevated)': '#FFFFFF',
  'var(--mm-text)': '#182220',
  'var(--mm-text-secondary)': '#4A5855',
  'var(--mm-border)': '#D4DFDC',
  'hsl(var(--border))': '#CBD5E1',
  'hsl(var(--background))': '#F8FAFC',
};

const STANDALONE_DARK_TOKEN_MAP: Record<string, string> = {
  'var(--brand-gradient)': '#388E7A',
  'hsl(var(--primary-foreground))': '#F2F7F5',
  'var(--mm-bg-elevated)': '#22262B',
  'var(--mm-text)': '#E4E7EC',
  'var(--mm-text-secondary)': '#B6BEC9',
  'var(--mm-border)': '#3C434D',
  'hsl(var(--border))': '#3C434D',
  'hsl(var(--background))': '#17191C',
};

/**
 * 将依赖宿主页面 CSS 变量的主题色值解析为独立 SVG 查看器（Figma / QuickLook / 浏览器直开）可直接渲染的实体颜色。
 */
function resolveStandaloneSvgPaint(
  raw: string | undefined,
  isDark: boolean,
  fallback: string,
): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const map = isDark ? STANDALONE_DARK_TOKEN_MAP : STANDALONE_LIGHT_TOKEN_MAP;
  if (map[trimmed]) return map[trimmed];
  if (trimmed.includes('var(')) return fallback;
  return trimmed;
}

function parseBorderStroke(
  border: string | undefined,
  isDark: boolean,
): { width: number; color: string } | null {
  if (!border || border === 'none' || border === 'transparent') return null;
  const widthMatch = /(\d+(?:\.\d+)?)px/.exec(border);
  const width = widthMatch ? Number.parseFloat(widthMatch[1]) : 1;
  if (!(width > 0)) return null;
  const stripped = border
    .replace(/\b\d+(?:\.\d+)?px\b/g, '')
    .replace(/\b(?:solid|dashed|dotted|double)\b/gi, '')
    .trim();
  if (!stripped || stripped === 'transparent') return null;
  return {
    width,
    color: resolveStandaloneSvgPaint(stripped, isDark, isDark ? '#3C434D' : '#D4DFDC'),
  };
}

function resolveAnchorPoint(
  box: NodeBoxGeometry,
  pos: string | undefined,
  fallbackSide: 'left' | 'right' | 'top' | 'bottom',
  isUnderline: boolean,
): { x: number; y: number } {
  const effectivePos = pos && pos !== 'both' ? pos : fallbackSide;
  const anchorY = isUnderline ? box.y + box.height : box.y + box.height / 2;
  switch (effectivePos) {
    case 'left':
      return { x: box.x, y: anchorY };
    case 'right':
      return { x: box.x + box.width, y: anchorY };
    case 'top':
      return { x: box.x + box.width / 2, y: box.y };
    case 'bottom':
      return { x: box.x + box.width / 2, y: box.y + box.height };
    default:
      return { x: box.x + box.width, y: anchorY };
  }
}

function buildPureEdgeSvgPath(
  edge: Edge,
  sourceNode: Node,
  targetNode: Node,
  sourceBox: NodeBoxGeometry,
  targetBox: NodeBoxGeometry,
  fallbackEdgeType: string,
): string {
  const sData = (sourceNode.data ?? {}) as Record<string, unknown>;
  const tData = (targetNode.data ?? {}) as Record<string, unknown>;
  const sLevel = typeof sData.level === 'number' ? sData.level : 0;
  const tLevel = typeof tData.level === 'number' ? tData.level : 1;

  const sUnderline = sourceNode.type === 'branchNode' && sLevel >= 2 && sData.forceBoxChrome !== true;
  const tUnderline = targetNode.type === 'branchNode' && tLevel >= 2 && tData.forceBoxChrome !== true;

  const goingLeft = targetBox.x + targetBox.width / 2 < sourceBox.x + sourceBox.width / 2;
  const sSourcePos =
    edge.sourceHandle === 'left' || edge.sourceHandle === 'right'
      ? edge.sourceHandle
      : (sData.sourcePosition as string | undefined) === 'both'
        ? goingLeft
          ? 'left'
          : 'right'
        : (sData.sourcePosition as string | undefined);
  const tTargetPos = tData.targetPosition as string | undefined;

  const sPt = resolveAnchorPoint(sourceBox, sSourcePos, goingLeft ? 'left' : 'right', sUnderline);
  const tPt = resolveAnchorPoint(targetBox, tTargetPos, goingLeft ? 'right' : 'left', tUnderline);

  const sx = roundCoord(sPt.x);
  const sy = roundCoord(sPt.y);
  const tx = roundCoord(tPt.x);
  const ty = roundCoord(tPt.y);

  const effectiveType = edge.type || fallbackEdgeType;

  if (effectiveType === 'fishbone') {
    return buildFishboneEdgePath(sx, sy, tx, ty, edge.data as Partial<FishboneEdgeData> | undefined);
  }

  if (effectiveType === 'straight') {
    return `M${sx} ${sy}L${tx} ${ty}`;
  }

  if (effectiveType === 'orgchart' || effectiveType === 'orgchart-horizontal') {
    const eData = (edge.data ?? {}) as {
      edgeMode?: string;
      direction?: string;
      railOffset?: number;
    };
    const dir = eData.direction ?? (effectiveType === 'orgchart-horizontal' ? 'right' : 'down');
    const isVertical = dir === 'up' || dir === 'down';
    if (eData.edgeMode === 'trunk') {
      return isVertical ? `M${sx} ${sy}L${sx} ${ty}` : `M${sx} ${sy}L${tx} ${sy}`;
    }
    if (isVertical) {
      if (Math.abs(tx - sx) < 1) return `M${sx} ${sy}L${tx} ${ty}`;
      const goingDown = ty > sy;
      const midY = roundCoord(
        typeof eData.railOffset === 'number'
          ? sy + (goingDown ? eData.railOffset : -eData.railOffset)
          : (sy + ty) / 2,
      );
      return `M${sx} ${sy}L${sx} ${midY}L${tx} ${midY}L${tx} ${ty}`;
    }
    if (Math.abs(ty - sy) < 1) return `M${sx} ${sy}L${tx} ${ty}`;
    const goingRight = tx > sx;
    const midX = roundCoord(
      typeof eData.railOffset === 'number'
        ? sx + (goingRight ? eData.railOffset : -eData.railOffset)
        : (sx + tx) / 2,
    );
    return `M${sx} ${sy}L${midX} ${sy}L${midX} ${ty}L${tx} ${ty}`;
  }

  if (effectiveType === 'orthogonal' || effectiveType === 'step' || effectiveType === 'smoothstep') {
    const verticalFirst = sSourcePos === 'top' || sSourcePos === 'bottom';
    if (verticalFirst) {
      const midY = roundCoord((sy + ty) / 2);
      return `M${sx} ${sy}L${sx} ${midY}L${tx} ${midY}L${tx} ${ty}`;
    }
    const midX = roundCoord((sx + tx) / 2);
    return `M${sx} ${sy}L${midX} ${sy}L${midX} ${ty}L${tx} ${ty}`;
  }

  // 默认三次贝塞尔平滑曲线（curved / bezier）
  const verticalFirst = sSourcePos === 'top' || sSourcePos === 'bottom';
  if (verticalFirst) {
    const cy = roundCoord((sy + ty) / 2);
    return `M${sx} ${sy}C${sx} ${cy} ${tx} ${cy} ${tx} ${ty}`;
  }
  const cx = roundCoord((sx + tx) / 2);
  return `M${sx} ${sy}C${cx} ${sy} ${cx} ${ty} ${tx} ${ty}`;
}

function roundCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 按 NodeContent 的标题行顺序绘制，宽度含 4px 间隙，与 layout/helpers.titleDecorationWidth 一致。 */
function svgTitleDecorations(
  node: MindMapNode,
  isRoot: boolean,
  left: number,
  right: number,
  centerY: number,
  isDark: boolean,
  color: string,
) {
  const checkbox = isRoot ? node.style?.showCheckbox : resolveNodeShowCheckbox(node);
  const icon = node.style?.icon;
  if (!checkbox && !icon && node.priority == null && node.progress == null && !node.href) return;

  const paints = isDark ? STANDALONE_DARK_TOKEN_MAP : STANDALONE_LIGHT_TOKEN_MAP;
  const [red, amber, , green, blue] = getQuickTextColors(isDark);
  const muted = paints['var(--mm-text-secondary)'];
  const border = paints['var(--mm-border)'];
  const contrast = paints['var(--mm-bg-elevated)'];
  const primary = isRoot ? color : green;
  let marks = '';
  if (checkbox) {
    const cx = roundCoord(left + 10);
    marks += `<rect x="${cx - 7}" y="-7" width="14" height="14" rx="4" stroke="${primary}" stroke-width="1.5" fill="${node.completed ? primary : 'none'}"/>`;
    if (node.completed) {
      marks += `<path transform="translate(${cx} 0)" d="M-4 0l3 3 5-6" fill="none" stroke="${isRoot ? green : contrast}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    left += 24;
  }
  if (Number.isFinite(node.priority)) {
    const level = Math.round(sanitizeFiniteNumber(node.priority, 1, 1, 6));
    const fill = level === 1 ? red : level === 2 ? amber : level === 3 ? green : muted;
    const cx = roundCoord(left + 7.5);
    marks += `<circle cx="${cx}" cy="0" r="7.5" fill="${fill}"/><text x="${cx}" y="3.5" text-anchor="middle" font-size="10" font-weight="600" fill="${contrast}">${level}</text>`;
    left += 19;
  }
  if (Number.isFinite(node.progress)) {
    const percent = Math.round(sanitizeFiniteNumber(node.progress, 0, 0, 100));
    const cx = roundCoord(left + 7);
    const ring = `<circle cx="${cx}" cy="0" r="5" fill="none" stroke-width="2"`;
    marks += `${ring} stroke="${border}"/>`;
    if (percent > 0) {
      const length = 10 * Math.PI;
      const dash = length * percent / 100;
      marks += `${ring} stroke="${percent === 100 ? green : (isRoot ? color : blue)}" stroke-linecap="round" stroke-dasharray="${dash} ${length - dash}" transform="rotate(-90 ${cx} 0)"/>`;
    }
    left += 18;
  }
  if (typeof icon === 'string' && icon) {
    marks += `<text x="${roundCoord(left + 10)}" y="5" text-anchor="middle" font-size="16" fill="${color}">${escapeXml(icon)}</text>`;
    left += 24;
  }
  // 只标记链接的存在，避免把目标地址带入可分享的 SVG。
  if (node.href) {
    marks += `<path transform="translate(${roundCoord(right - 10)} 0) rotate(-45)" d="M-2-3H-5a3 3 0 0 0 0 6h3M2-3h3a3 3 0 0 1 0 6H2M-4 0h8" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round"/>`;
    right -= 24;
  }
  return { left, right, svg: `<g transform="translate(0 ${roundCoord(centerY)})">${marks}</g>` };
}

/**
 * 纯内存单趟文本断行器（无 Canvas / DOM 依赖，与 helpers.ts 东亚宽字符宽度模型严格对齐）。
 */
function wrapSvgTextLines(text: string, fontSize: number, maxContentWidth: number): string[] {
  if (!text) return [''];
  const safeMax = Math.max(fontSize, maxContentWidth);
  if (text.indexOf('\n') === -1 && estimateTextWidth(text, fontSize) <= safeMax) {
    return [text];
  }

  const narrowSize = fontSize * 0.6;
  const lines: string[] = [];
  let lineStart = 0;
  let curWidth = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines.push(text.slice(lineStart, i));
      lineStart = i + 1;
      curWidth = 0;
      continue;
    }

    let charLen = 1;
    let charWidth = narrowSize;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        charLen = 2;
      }
      charWidth = fontSize;
    } else if (
      code >= 0x2e80 &&
      (code <= 0x9fff ||
        (code >= 0xac00 && code <= 0xd7af) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe4f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6))
    ) {
      charWidth = fontSize;
    }

    if (curWidth + charWidth > safeMax && i > lineStart) {
      lines.push(text.slice(lineStart, i));
      lineStart = i;
      curWidth = charWidth;
    } else {
      curWidth += charWidth;
    }

    if (charLen === 2) i += 1;
  }

  if (lineStart <= text.length) {
    lines.push(text.slice(lineStart));
  }
  return lines.length > 0 ? lines : [''];
}

/**
 * 纯几何合成独立矢量 SVG 字符串。
 * 无需挂载 DOM、等待 ReactFlow 渲染或调用 snapdom。
 */
export function exportToPureVectorSvg(
  doc: MindMapDocument,
  options: PureVectorSvgExportOptions = {},
): string {
  const { layout } = options;
  if (layout && layout.root !== doc.root) doc = { ...doc, root: layout.root };
  const renderCfg = doc.meta?.renderConfig;
  const layoutId = options.layoutId ?? renderCfg?.layoutId ?? 'balanced';
  const engine = resolveVectorLayoutEngine(layoutId);
  const direction = layout?.direction ?? options.direction ?? renderCfg?.direction ?? engine.defaultDirection;
  const styleId = layout?.styleId ?? options.styleId ?? renderCfg?.styleId ?? doc.meta?.theme ?? 'default';
  const theme = resolveVectorTheme(styleId);
  const isDark = styleId === 'dark' || styleId.endsWith('-dark');

  const layoutConfig: LayoutConfig = renderCfg?.layoutConfig
    ? { ...DEFAULT_LAYOUT_CONFIG, ...renderCfg.layoutConfig, direction }
    : { ...DEFAULT_LAYOUT_CONFIG, direction };

  const layoutResult = layout?.config && options.nodeHeights
    ? engine.calculate(doc.root, {
        ...layout.config,
        measuredNodeHeights: { ...layout.config.measuredNodeHeights, ...options.nodeHeights },
      }, direction)
    : layout ?? engine.calculate(doc.root, layoutConfig, direction);
  const { nodes, edges, bounds } = layoutResult;

  const padding =
    typeof options.padding === 'number' && Number.isFinite(options.padding) && options.padding >= 0
      ? options.padding
      : 40;
  const fallbackCanvasBg = isDark ? '#17191C' : '#F4F6F5';
  const backgroundColor =
    options.backgroundColor !== undefined
      ? options.backgroundColor === 'transparent'
        ? 'transparent'
        : sanitizeColorAttr(options.backgroundColor) ?? fallbackCanvasBg
      : resolveStandaloneSvgPaint(theme.canvas?.background, isDark, fallbackCanvasBg);

  // 构建 O(1) 节点查找表与几何包围盒表
  const nodeById = new Map<string, Node>();
  const boxById = new Map<string, NodeBoxGeometry>();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const isConn = n.type === 'connectorNode';
    nodeById.set(n.id, n);
    boxById.set(n.id, {
      x: n.position.x,
      y: n.position.y,
      width: n.width ?? (isConn ? 2 : 120),
      height: n.height ?? (isConn ? 2 : 36),
    });
  }

  // 若启用彩虹分支色且节点未预置 branchIndex，单趟从根的一级子节点派生 branchIndex
  const useRainbow = Boolean(theme.useBranchPalette);
  const branchIdxById = new Map<string, number>();
  if (useRainbow && Array.isArray(doc.root?.children)) {
    for (let b = 0; b < doc.root.children.length; b++) {
      const topBranch = doc.root.children[b];
      const stack: MindMapNode[] = [topBranch];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        branchIdxById.set(cur.id, b + (options.branchIndexOffset ?? 0));
        if (!cur.collapsed && Array.isArray(cur.children)) {
          for (let k = 0; k < cur.children.length; k++) {
            stack.push(cur.children[k]);
          }
        }
      }
    }
  }

  let minX = bounds.minX;
  let minY = bounds.minY;
  let maxX = bounds.maxX;
  let maxY = bounds.maxY;

  // 1. 收集并合并不受单元素开销拖累的同色连线子路径（Subpath Folding）
  const defaultEdgeStroke = resolveStandaloneSvgPaint(
    theme.edge?.stroke,
    isDark,
    isDark ? '#3C434D' : '#BCCBC6',
  );
  const activeEdgeStroke = resolveStandaloneSvgPaint(
    theme.edge?.strokeActive,
    isDark,
    isDark ? '#6B9EBD' : '#2A6F5E',
  );
  const defaultEdgeWidth = sanitizeFiniteNumber(theme.edge?.strokeWidth, 1.5, 0.25, 24);
  const fallbackEdgeType = layout?.edgeType ?? renderCfg?.edgeType ?? theme.edge?.type ?? 'bezier';
  const edgePathsByGroup = new Map<string, { stroke: string; width: number; dParts: string[] }>();

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const sNode = nodeById.get(edge.source);
    const tNode = nodeById.get(edge.target);
    const sBox = boxById.get(edge.source);
    const tBox = boxById.get(edge.target);
    if (!sNode || !tNode || !sBox || !tBox) continue;

    const d = buildPureEdgeSvgPath(edge, sNode, tNode, sBox, tBox, fallbackEdgeType);
    if (!d) continue;

    let stroke = defaultEdgeStroke;
    if (useRainbow) {
      const bIdx = branchIdxById.get(edge.target);
      if (bIdx !== undefined) {
        const tLevel = typeof (tNode.data as { level?: number } | undefined)?.level === 'number'
          ? (tNode.data as { level: number }).level
          : 1;
        stroke = getBranchColor(bIdx, Math.max(0, tLevel - 1), isDark);
      }
    }
    const isMainRib = (edge.data as { boneRole?: string } | undefined)?.boneRole === 'main-rib';
    const strokeWidth = isMainRib ? Math.max(2, defaultEdgeWidth) : defaultEdgeWidth;
    const groupKey = `${stroke}|${strokeWidth}`;
    let group = edgePathsByGroup.get(groupKey);
    if (!group) {
      group = { stroke, width: strokeWidth, dParts: [] };
      edgePathsByGroup.set(groupKey, group);
    }
    group.dParts.push(d);
  }

  // 2. 计算归纳总结大括号（Summary Braces）几何并扩展画布边界（单趟 O(N) 预计算子树包围盒）
  const summaryFragments: string[] = [];
  const validSummaries = sanitizeDocumentSummaries(doc.summaries, doc.root);
  if (validSummaries && validSummaries.length > 0) {
    const precomputedSubtreeBounds = precomputeVisibleSubtreeBounds(doc.root, boxById);
    const pillBg = resolveStandaloneSvgPaint(
      theme.node?.branch.background,
      isDark,
      isDark ? '#22262B' : '#FBFCFC',
    );
    const pillFg = resolveStandaloneSvgPaint(
      theme.node?.branch.foreground,
      isDark,
      isDark ? '#E4E7EC' : '#182220',
    );
    for (let i = 0; i < validSummaries.length; i++) {
      const geom = computeSummaryBraceGeometry(
        validSummaries[i],
        doc.root,
        boxById,
        direction,
        precomputedSubtreeBounds,
      );
      if (!geom) continue;
      if (geom.bounds.minX < minX) minX = geom.bounds.minX;
      if (geom.bounds.minY < minY) minY = geom.bounds.minY;
      if (geom.bounds.maxX > maxX) maxX = geom.bounds.maxX;
      if (geom.bounds.maxY > maxY) maxY = geom.bounds.maxY;

      summaryFragments.push(
        `<path d="${geom.path}" fill="none" stroke="${escapeXmlAttr(activeEdgeStroke)}" stroke-width="1.75" stroke-linecap="round"/>`,
      );

      if (geom.label) {
        const labelFontSize = 12.5;
        const pillW = Math.ceil(estimateTextWidth(geom.label, labelFontSize) + 20);
        const pillH = 24;
        let pillX = geom.labelX;
        let pillY = geom.labelY - pillH / 2;
        if (geom.orientation === 'left') pillX = geom.labelX - pillW;
        else if (geom.orientation === 'down') {
          pillX = geom.labelX - pillW / 2;
          pillY = geom.labelY;
        } else if (geom.orientation === 'up') {
          pillX = geom.labelX - pillW / 2;
          pillY = geom.labelY - pillH;
        }
        if (pillX < minX) minX = pillX;
        if (pillY < minY) minY = pillY;
        if (pillX + pillW > maxX) maxX = pillX + pillW;
        if (pillY + pillH > maxY) maxY = pillY + pillH;

        summaryFragments.push(
          `<rect x="${roundCoord(pillX)}" y="${roundCoord(pillY)}" width="${pillW}" height="${pillH}" rx="12" fill="${escapeXmlAttr(pillBg)}" stroke="${escapeXmlAttr(activeEdgeStroke)}" stroke-width="1"/>` +
            `<text x="${roundCoord(pillX + pillW / 2)}" y="${roundCoord(pillY + pillH / 2 + labelFontSize * 0.34)}" text-anchor="middle" font-size="${labelFontSize}" font-weight="500" fill="${escapeXmlAttr(pillFg)}">${escapeXml(geom.label)}</text>`,
        );
      }
    }
  }

  // 3. 计算跨分支自由关联线（Associations）几何（按显式颜色生成纯 SVG 1.1 兼容箭头 marker，避免 SVG 2 context-stroke 失效）
  const associationFragments: string[] = [];
  const associationMarkerDefs: string[] = [];
  const assocEndMarkerByStroke = new Map<string, string>();
  const assocStartMarkerByStroke = new Map<string, string>();
  const ensureAssocEndMarker = (strokeColor: string): string => {
    const cached = assocEndMarkerByStroke.get(strokeColor);
    if (cached) return cached;
    const id = `mm-assoc-arrow-end-${assocEndMarkerByStroke.size}`;
    assocEndMarkerByStroke.set(strokeColor, id);
    associationMarkerDefs.push(
      `<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 1 1.5 L 8.5 5 L 1 8.5" fill="none" stroke="${escapeXmlAttr(strokeColor)}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></marker>`,
    );
    return id;
  };
  const ensureAssocStartMarker = (strokeColor: string): string => {
    const cached = assocStartMarkerByStroke.get(strokeColor);
    if (cached) return cached;
    const id = `mm-assoc-arrow-start-${assocStartMarkerByStroke.size}`;
    assocStartMarkerByStroke.set(strokeColor, id);
    associationMarkerDefs.push(
      `<marker id="${id}" viewBox="0 0 10 10" refX="2" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 9 1.5 L 1.5 5 L 9 8.5" fill="none" stroke="${escapeXmlAttr(strokeColor)}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></marker>`,
    );
    return id;
  };
  if (Array.isArray(doc.associations) && doc.associations.length > 0) {
    for (let i = 0; i < doc.associations.length; i++) {
      const assoc = doc.associations[i];
      if (!assoc || typeof assoc !== 'object') continue;
      const sBox = boxById.get(assoc.source);
      const tBox = boxById.get(assoc.target);
      if (!sBox || !tBox) continue;

      const sx = roundCoord(sBox.x + sBox.width / 2);
      const sy = roundCoord(sBox.y + sBox.height / 2);
      const tx = roundCoord(tBox.x + tBox.width / 2);
      const ty = roundCoord(tBox.y + tBox.height / 2);
      const dx = tx - sx;
      const dy = ty - sy;
      const dist = Math.hypot(dx, dy) || 1;
      const offset = Math.min(80, dist * 0.25);
      const extraDx =
        ((typeof assoc.controlOffset1?.dx === 'number' && Number.isFinite(assoc.controlOffset1.dx)
          ? assoc.controlOffset1.dx
          : 0) +
          (typeof assoc.controlOffset2?.dx === 'number' && Number.isFinite(assoc.controlOffset2.dx)
            ? assoc.controlOffset2.dx
            : 0)) *
        0.5;
      const extraDy =
        ((typeof assoc.controlOffset1?.dy === 'number' && Number.isFinite(assoc.controlOffset1.dy)
          ? assoc.controlOffset1.dy
          : 0) +
          (typeof assoc.controlOffset2?.dy === 'number' && Number.isFinite(assoc.controlOffset2.dy)
            ? assoc.controlOffset2.dy
            : 0)) *
        0.5;
      const ctrlX = roundCoord((sx + tx) / 2 - (dy / dist) * offset + extraDx);
      const ctrlY = roundCoord((sy + ty) / 2 + (dx / dist) * offset + extraDy);

      if (ctrlX < minX) minX = ctrlX;
      if (ctrlY < minY) minY = ctrlY;
      if (ctrlX > maxX) maxX = ctrlX;
      if (ctrlY > maxY) maxY = ctrlY;

      const stroke = sanitizeColorAttr(assoc.style?.stroke) ?? activeEdgeStroke;
      const strokeW = sanitizeFiniteNumber(assoc.style?.strokeWidth, 1.5, 0.25, 24);
      const rawDash = typeof assoc.style?.strokeDasharray === 'string' ? assoc.style.strokeDasharray.trim() : '';
      const dash = rawDash && SAFE_SVG_DASHARRAY_RE.test(rawDash) ? rawDash : '6 4';
      const arrowMode =
        assoc.arrowMode === 'both' || assoc.arrowMode === 'none' || assoc.arrowMode === 'end'
          ? assoc.arrowMode
          : 'end';
      const markerAttrs =
        arrowMode === 'none'
          ? ''
          : arrowMode === 'both'
            ? ` marker-start="url(#${ensureAssocStartMarker(stroke)})" marker-end="url(#${ensureAssocEndMarker(stroke)})"`
            : ` marker-end="url(#${ensureAssocEndMarker(stroke)})"`;

      associationFragments.push(
        `<path d="M${sx} ${sy}Q${ctrlX} ${ctrlY} ${tx} ${ty}" fill="none" stroke="${escapeXmlAttr(stroke)}" stroke-width="${strokeW}" stroke-dasharray="${escapeXmlAttr(dash)}"${markerAttrs}/>`,
      );
      if (typeof assoc.label === 'string' && assoc.label) {
        const midX = roundCoord(0.25 * sx + 0.5 * ctrlX + 0.25 * tx);
        const midY = roundCoord(0.25 * sy + 0.5 * ctrlY + 0.25 * ty);
        associationFragments.push(
          `<text x="${midX}" y="${midY - 4}" text-anchor="middle" font-size="12" fill="${escapeXmlAttr(stroke)}">${escapeXml(assoc.label)}</text>`,
        );
      }
    }
  }

  // 4. 拼装节点矢量图元（循环外预计算静态主题色与字号，将万级节点循环内字符串与正则开销降至最低）
  const rootMetrics = getThemeFontMetrics(theme, true);
  const branchMetrics = getThemeFontMetrics(theme, false);
  const rootThemeStyle = theme.node?.root ?? defaultTheme.node!.root;
  const branchThemeStyle = theme.node?.branch ?? defaultTheme.node!.branch;
  const leafThemeStyle = theme.node?.leaf ?? defaultTheme.node!.leaf;

  const resolvedRootBg = escapeXmlAttr(
    resolveStandaloneSvgPaint(rootThemeStyle.background, isDark, isDark ? '#2A3340' : '#1E3A34'),
  );
  const resolvedBranchBg = escapeXmlAttr(
    resolveStandaloneSvgPaint(branchThemeStyle.background, isDark, isDark ? '#22262B' : '#FBFCFC'),
  );
  const resolvedLeafBg =
    leafThemeStyle.background === 'transparent'
      ? 'transparent'
      : escapeXmlAttr(
          resolveStandaloneSvgPaint(leafThemeStyle.background, isDark, 'transparent'),
        );

  const resolvedRootFg = escapeXmlAttr(
    resolveStandaloneSvgPaint(rootThemeStyle.foreground, isDark, '#F2F7F5'),
  );
  const resolvedBranchFg = escapeXmlAttr(
    resolveStandaloneSvgPaint(branchThemeStyle.foreground, isDark, isDark ? '#E4E7EC' : '#182220'),
  );
  const resolvedLeafFg = escapeXmlAttr(
    resolveStandaloneSvgPaint(leafThemeStyle.foreground, isDark, isDark ? '#B6BEC9' : '#41524E'),
  );

  const rootBorder = parseBorderStroke(rootThemeStyle.border, isDark);
  const branchBorder = parseBorderStroke(branchThemeStyle.border, isDark);
  const defaultRootStrokeAttr =
    rootBorder && rootBorder.width > 0
      ? ` stroke="${escapeXmlAttr(rootBorder.color)}" stroke-width="${rootBorder.width}"`
      : '';
  const defaultBranchStrokeAttr =
    branchBorder && branchBorder.width > 0
      ? ` stroke="${escapeXmlAttr(branchBorder.color)}" stroke-width="${branchBorder.width}"`
      : '';
  const escapedDefaultEdgeStroke = escapeXmlAttr(defaultEdgeStroke);
  const unnamedFallback = fallbackUnnamedTopic();

  // 布局数据只保留部分字段。用实际导出子树的只读索引查询标题装饰。
  const sourceNodes = getCachedNodeIndex(doc.root).nodeById;
  const mathFonts = new Set<string>();
  const nodeFragments: string[] = new Array(nodes.length);
  let nodeFragCount = 0;

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.type === 'connectorNode') continue;

    const data = (n.data ?? {}) as Record<string, unknown>;
    const isRoot = Boolean(data.isRoot) || n.type === 'rootNode';
    const level = typeof data.level === 'number' ? data.level : isRoot ? 0 : 1;
    const nodeStyle = data.style as MindMapNode['style'] | undefined;
    const x = roundCoord(sanitizeFiniteNumber(n.position.x, 0, -1e7, 1e7));
    const y = roundCoord(sanitizeFiniteNumber(n.position.y, 0, -1e7, 1e7));
    const w = roundCoord(sanitizeFiniteNumber(n.width, 120, 1, 10000));
    const h = roundCoord(sanitizeFiniteNumber(n.height, 36, 1, 10000));

    const image = options.nodeImages?.get(n.id);
    if (typeof image === 'string' && NODE_PNG_DATA_URL_RE.test(image)) {
      nodeFragments[nodeFragCount++] =
        `<g data-node-id="${escapeXmlAttr(n.id)}"><image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="none" href="${image}"/></g>`;
      continue;
    }

    const vector = options.nodeVectors?.get(n.id);
    if (isNativeMathNode(vector)) {
      vector.fonts?.forEach(font => mathFonts.add(font));
      nodeFragments[nodeFragCount++] =
        `<g data-node-id="${escapeXmlAttr(n.id)}" transform="translate(${x} ${y})">${stripIllegalXml10Chars(vector.markup)}</g>`;
      continue;
    }

    const levelTheme = isRoot ? rootThemeStyle : level === 1 ? branchThemeStyle : leafThemeStyle;
    const customBg = nodeStyle?.bgColor ? sanitizeColorAttr(nodeStyle.bgColor) : undefined;
    const hasCustomBg = Boolean(customBg && customBg !== 'transparent');
    const isUnderlineNode =
      !isRoot && level >= 2 && data.forceBoxChrome !== true && !hasCustomBg;

    const fill = hasCustomBg
      ? escapeXmlAttr(customBg!)
      : isRoot
        ? resolvedRootBg
        : level === 1
          ? resolvedBranchBg
          : resolvedLeafBg;
    const textColor = nodeStyle?.textColor && sanitizeColorAttr(nodeStyle.textColor);
    const textFill = textColor
      ? escapeXmlAttr(textColor)
      : isRoot ? resolvedRootFg : level === 1 ? resolvedBranchFg : resolvedLeafFg;

    const defaultFontSize = isRoot ? rootMetrics.fontSize : branchMetrics.fontSize;
    const rawFontSize =
      nodeStyle?.headingLevel === 'h1'
        ? 22
        : nodeStyle?.headingLevel === 'h2'
          ? 18
          : nodeStyle?.headingLevel === 'h3'
            ? 16
            : nodeStyle?.fontSize ?? levelTheme.fontSize ?? defaultFontSize;
    const fontSize = sanitizeFiniteNumber(rawFontSize, defaultFontSize, 8, 96);

    const fontWeight = sanitizeSvgFontWeight(
      nodeStyle?.fontWeight ?? levelTheme.fontWeight,
      isRoot ? '600' : '400',
    );

    const fontStyleAttr = nodeStyle?.fontStyle === 'italic' ? ' font-style="italic"' : '';
    const completed = Boolean(data.completed);
    const textDeco =
      completed || nodeStyle?.textDecoration === 'line-through'
        ? ' text-decoration="line-through"'
        : nodeStyle?.textDecoration === 'underline'
          ? ' text-decoration="underline"'
          : '';

    let shapeSvg = '';
    if (isUnderlineNode) {
      let underlineStroke = escapedDefaultEdgeStroke;
      if (useRainbow) {
        const bIdx = branchIdxById.get(n.id);
        if (bIdx !== undefined) {
          underlineStroke = getBranchColor(bIdx, Math.max(0, level - 1), isDark);
        }
      }
      shapeSvg = `<line x1="${x}" y1="${roundCoord(y + h)}" x2="${roundCoord(x + w)}" y2="${roundCoord(y + h)}" stroke="${underlineStroke}" stroke-width="1.5"/>`;
    } else {
      const rx = sanitizeFiniteNumber(levelTheme.borderRadius, isRoot ? 10 : 8, 0, 120);
      let strokeAttrs = isRoot ? defaultRootStrokeAttr : defaultBranchStrokeAttr;
      if (!isRoot && useRainbow && level === 1) {
        const bIdx = branchIdxById.get(n.id);
        if (bIdx !== undefined) {
          strokeAttrs = ` stroke="${getBranchColor(bIdx, 0, isDark)}" stroke-width="1.25"`;
        }
      }
      shapeSvg = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"${strokeAttrs}/>`;
    }

    const rawLabel =
      typeof data.label === 'string' && data.label.length > 0 ? data.label : unnamedFallback;
    const rawNote =
      typeof data.note === 'string' && data.note.trim().length > 0 ? data.note.trim() : '';

    const padX = isRoot ? rootMetrics.paddingX / 2 : isUnderlineNode ? 6 : branchMetrics.paddingX / 2;
    const noteLines = rawNote
      ? wrapSvgTextLines(rawNote, NOTE_FONT_SIZE, Math.max(NOTE_FONT_SIZE, w - 16))
      : null;
    const noteLineHeight = Math.ceil(NOTE_FONT_SIZE * NOTE_LINE_HEIGHT_RATIO);
    const noteBlockH = noteLines ? noteLines.length * noteLineHeight + 4 : 0;

    const sourceNode = sourceNodes.get(n.id);
    const decorations = sourceNode && svgTitleDecorations(
      sourceNode, isRoot, x + padX, x + w - padX, y + (h - noteBlockH) / 2, isDark, textFill,
    );
    const titleWidth = decorations ? decorations.right - decorations.left : w - padX * 2;
    const baseHeight = isRoot ? layoutConfig.rootNodeHeight : layoutConfig.nodeHeight;
    const lines =
      !rawNote && h <= baseHeight && rawLabel.indexOf('\n') === -1
        ? [rawLabel]
        : wrapSvgTextLines(rawLabel, fontSize, Math.max(fontSize, titleWidth));
    const lineHeight = Math.ceil(fontSize * MM_NODE_LINE_HEIGHT_RATIO);
    const totalTextH = lines.length * lineHeight + noteBlockH;
    const startBaselineY = roundCoord(y + (h - totalTextH) / 2 + fontSize * 0.84);
    const textAnchorX = roundCoord(decorations ? (decorations.left + decorations.right) / 2 : x + w / 2);

    let tspans = '';
    if (lines.length === 1) {
      tspans = `<tspan x="${textAnchorX}">${escapeXml(lines[0])}</tspan>`;
    } else {
      const tspanParts = new Array<string>(lines.length);
      for (let l = 0; l < lines.length; l++) {
        const dyAttr = l === 0 ? '' : ` dy="${lineHeight}"`;
        tspanParts[l] = `<tspan x="${textAnchorX}"${dyAttr}>${escapeXml(lines[l])}</tspan>`;
      }
      tspans = tspanParts.join('');
    }

    let noteSvg = '';
    if (noteLines && noteLines.length > 0) {
      const noteStartY = roundCoord(
        startBaselineY + (lines.length - 1) * lineHeight + noteLineHeight + 2,
      );
      const noteX = roundCoord(x + 8);
      const noteParts = new Array<string>(noteLines.length);
      for (let nl = 0; nl < noteLines.length; nl++) {
        const dyAttr = nl === 0 ? '' : ` dy="${noteLineHeight}"`;
        noteParts[nl] = `<tspan x="${noteX}"${dyAttr}>${escapeXml(noteLines[nl])}</tspan>`;
      }
      noteSvg = `<text x="${noteX}" y="${noteStartY}" font-size="${NOTE_FONT_SIZE}" fill="${textFill}" fill-opacity="0.68">${noteParts.join('')}</text>`;
    }

    // 折叠数量徽章
    let badgeSvg = '';
    if (data.collapsed && data.hasChildren && typeof data.childCount === 'number' && data.childCount > 0) {
      const badgeText = String(data.childCount);
      const badgeW = Math.max(18, badgeText.length * 7 + 8);
      const isLeftSide = data.side === 'left';
      const bx = isLeftSide ? roundCoord(x - badgeW - 4) : roundCoord(x + w + 4);
      const by = roundCoord(y + h / 2 - 9);
      if (bx < minX) minX = bx;
      if (bx + badgeW > maxX) maxX = bx + badgeW;
      badgeSvg =
        `<rect x="${bx}" y="${by}" width="${badgeW}" height="18" rx="9" fill="${resolvedBranchBg}" stroke="${escapedDefaultEdgeStroke}" stroke-width="1"/>` +
        `<text x="${roundCoord(bx + badgeW / 2)}" y="${roundCoord(by + 12.5)}" text-anchor="middle" font-size="10" font-weight="700" fill="${resolvedBranchFg}">${escapeXml(badgeText)}</text>`;
    }

    nodeFragments[nodeFragCount++] =
      `<g data-node-id="${escapeXmlAttr(n.id)}">` +
      shapeSvg +
      (decorations?.svg ?? '') +
      `<text x="${textAnchorX}" y="${startBaselineY}" text-anchor="middle" font-size="${fontSize}" font-weight="${fontWeight}"${fontStyleAttr}${textDeco} fill="${textFill}">${tspans}</text>` +
      noteSvg +
      badgeSvg +
      `</g>`;
  }

  const vbX = Math.floor(minX - padding);
  const vbY = Math.floor(minY - padding);
  const vbW = Math.max(1, Math.ceil(maxX - minX + padding * 2));
  const vbH = Math.max(1, Math.ceil(maxY - minY + padding * 2));

  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${vbW}" height="${vbH}" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" style="font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;">`,
  ];

  if (mathFonts.size) out.push(...mathFonts);
  if (associationMarkerDefs.length > 0) {
    out.push(`<defs>${associationMarkerDefs.join('')}</defs>`);
  }

  if (backgroundColor && backgroundColor !== 'transparent') {
    out.push(
      `<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="${escapeXmlAttr(backgroundColor)}"/>`,
    );
  }

  // 输出同色合并后的树边层
  out.push('<g data-layer="edges" fill="none" stroke-linecap="round" stroke-linejoin="round">');
  for (const [, group] of edgePathsByGroup) {
    const head = `<path stroke="${escapeXmlAttr(group.stroke)}" stroke-width="${sanitizeFiniteNumber(group.width, 1.5, 0.25, 24)}" d="`;
    if (options.forRasterization && group.dParts.length > 64) {
      for (let i = 0; i < group.dParts.length; i += 64) {
        out.push(head, group.dParts.slice(i, i + 64).join(' '), '"/>');
      }
    } else {
      out.push(head, group.dParts.join(' '), '"/>');
    }
  }
  out.push('</g>');

  if (summaryFragments.length > 0) {
    out.push('<g data-layer="summaries">', ...summaryFragments, '</g>');
  }
  if (associationFragments.length > 0) {
    out.push('<g data-layer="associations">', ...associationFragments, '</g>');
  }

  out.push('<g data-layer="nodes">');
  for (let i = 0; i < nodeFragCount; i++) {
    out.push(nodeFragments[i]);
  }
  out.push('</g></svg>');

  return out.join('');
}
