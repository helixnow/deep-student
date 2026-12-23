import { preferredScrollBehavior } from '@/styles/motion-springs';
/**
 * XLSX 表格预览组件
 * 使用 ExcelJS 库解析和显示 Excel 文件（替换了存在 CVE 的 SheetJS xlsx@0.18.5）
 *
 * 工具栏已移至 FileContentView 统一管理
 * 本组件保留底部 Sheet 导航栏 + 状态条（选区信息 / 表格尺寸）
 *
 * 保真能力：
 * - 单元格样式（粗体/斜体/下划线/删除线/字色/填充色/对齐/字号）内联输出，仅对有样式的单元格生成
 * - 常见数字格式（百分比/千分位/小数位/货币符号/日期时间）尽力而为
 * - 列宽（colgroup）、合并单元格（含截断边界裁剪）、冻结行列头（sticky）
 * - Excel 式单元格点击/拖选高亮 + 行列头联动 + 键盘方向键移动选区
 */

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useTranslation } from 'react-i18next';
import ExcelJS from 'exceljs';
import { useVirtualizer } from '@tanstack/react-virtual';
import { CaretLeft, CaretRight, DownloadSimple, Warning, Table as TableIcon } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { MAX_SEARCH_MATCHES, PreviewSearchContext } from '@/components/shared/PreviewSearchContext';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import {
  normalizeBase64,
  decodeBase64ToArrayBuffer,
  waitForNextFrame,
  clampNumber,
} from './previewUtils';
// ============================================================================
// 数字格式（numFmt）尽力而为的格式化
// ============================================================================

/** 根据 numFmt 判断日期值是否需要时间/日期部分 */
function formatDateValue(date: Date, numFmt?: string): string {
  // 无效日期（如损坏的公式结果）直接输出空串，避免渲染 "Invalid Date"
  if (Number.isNaN(date.getTime())) return '';
  // 先剥离 locale/条件方括号段（[$-th-TH] 等含 'h'/'d'，但保留 [hh] 等经过时间 token）
  // 与引号字面量（"小时" 等），只在真正的格式 token 上探测，避免误判
  const fmt = (numFmt ?? '')
    .toLowerCase()
    .replace(/\[(?![hms]+\])[^\]]*\]/g, '')
    .replace(/"[^"]*"/g, '')
    // am/pm 中的 'm' 会被误判为月份 token，先剥离
    .replace(/am\/pm|a\/p/g, '');
  const hasTime = /[hs]/.test(fmt) || /:m|m:/.test(fmt);
  // 分钟 m 总是紧邻 ':' 或 h；剔除这些组合后剩余的 m 才是月份
  const hasDate = /[yd]/.test(fmt) || /m/.test(fmt.replace(/:m{1,2}|m{1,2}:|h+m{1,2}/g, ''));
  // Excel 存储无时区的日历时间，ExcelJS 解码为 UTC。按本机时区读会错日或错时。
  const options = { timeZone: 'UTC' };
  if (hasTime && hasDate) return date.toLocaleString(undefined, options);
  if (hasTime) return date.toLocaleTimeString(undefined, options);
  return date.toLocaleDateString(undefined, options);
}

/** Decode only display literals. Excel's spacing (_), fill (*) and colour markers
 * are layout instructions. Never evaluate formula text. */
function numberAffix(text: string): string {
  return text.replace(/"([^"]*)"|\\(.)|\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]|[_*].|\?/g,
    (_, literal, escaped, currency) => literal ?? escaped ?? currency ?? '');
}

function formatNumericValue(value: number, numFmt?: string): string {
  if (!numFmt || numFmt === 'General' || numFmt === '@' || !Number.isFinite(value)) return String(value);
  const sections = numFmt.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const section = value < 0 && sections.length > 1 ? 1 : value === 0 && sections.length > 2 ? 2 : 0;
  const fmt = sections[section];
  if (!fmt) return '';
  // Retain offsets into the original format, so the prefix/suffix preserve quoted units.
  const tokens = fmt.replace(/"[^"]*"|\[[^\]]*\]|[\\_*]./g, token => ' '.repeat(token.length));
  const match = /[0#][0#,]*(?:\.[0#]+)?(?:E[+-]0+)?/i.exec(tokens);
  if (!match) {
    const literal = numberAffix(fmt).trim();
    return value === 0 && literal ? literal : String(value);
  }
  const [integer, fraction = ''] = match[0].split(/[Ee]/)[0].split('.');
  const minFraction = Math.min(20, fraction.replace(/#/g, '').length);
  const maxFraction = Math.min(20, fraction.length);
  const scale = integer.match(/,+$/)?.[0].length ?? 0;
  const amount = Math.abs(value) * (tokens.includes('%') ? 100 : 1) / (1000 ** scale);
  const prefix = numberAffix(fmt.slice(0, match.index));
  const suffix = numberAffix(fmt.slice(match.index + match[0].length));
  const negative = value < 0 && section === 0 ? '-' : '';
  const exponent = /E([+-])(0+)/i.exec(match[0]);
  let amountText: string;
  if (exponent) {
    const [mantissa, power] = amount.toExponential(maxFraction).split('e');
    const sign = power.startsWith('-') ? '-' : exponent[1] === '+' ? '+' : '';
    amountText = mantissa + 'E' + sign + power.slice(1).padStart(exponent[2].length, '0');
  } else if (Number.isSafeInteger(amount) && /^0+$/.test(match[0])) {
    amountText = String(amount).padStart(integer.length, '0');
  } else {
    amountText = amount.toLocaleString(undefined, {
      minimumIntegerDigits: clampNumber(integer.replace(/[^0]/g, '').length, 1, 21),
      minimumFractionDigits: minFraction, maximumFractionDigits: maxFraction,
      useGrouping: /[#0],[#0]/.test(integer),
    });
  }
  return negative + prefix + amountText + suffix;
}

interface SheetMetadata {
  merges: MergeBounds[];
  emptyResults: string[];
  lastRow: number;
  lastCol: number;
}

/**
 * ExcelJS compares literal tag names. Some producers prefix SpreadsheetML (e.g. x:sheet)
 * instead of using the default namespace. Leave other namespaces, text and CDATA alone.
 */
function normalizeGridXml(xml: string): string {
  const prefix = /\bxmlns:([\w.-]+)\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main["']/.exec(xml)?.[1];
  if (!prefix) return xml;
  return xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(\/?)([\w.-]+):/g,
    (tag, slash, ns) => ns === prefix ? '<' + slash : tag);
}

function sheetMetadata(xml: string): SheetMetadata {
  const merges: MergeBounds[] = [];
  let lastRow = 0;
  let lastCol = 0;
  // Preserve merges separately. ExcelJS checks each new merge against every earlier one
  // and allocates a cell for every covered coordinate, even outside the viewport.
  const group = /<mergeCells\b[^>]*>([\s\S]*?)<\/mergeCells>/.exec(xml)?.[1];
  if (group) {
    for (const [, start, end] of group.matchAll(/<mergeCell\b[^>]*?\bref\s*=\s*["']([A-Z]+\d+):([A-Z]+\d+)["']/gi)) {
      const a = parseCellAddress(start);
      const b = parseCellAddress(end);
      if (!a || !b || a.row < 1 || b.row < a.row || b.col < a.col || b.row > 1048576 || b.col > 16384) continue;
      merges.push({ top: a.row, left: a.col, bottom: b.row, right: b.col });
      lastRow = Math.max(lastRow, b.row);
      lastCol = Math.max(lastCol, b.col);
    }
    merges.sort((a, b) => a.top - b.top);
  }

  // ExcelJS folds a typed empty string result and a missing formula result together.
  // Only inspect string cells with an explicit empty value. Avoid parsing the full sheet DOM.
  const emptyResults: string[] = [];
  if (/\bt=["']str["']/.test(xml)) {
    for (const [, attr, body] of xml.matchAll(/<c\s+([^>]*\bt=["']str["'][^>]*?)(?<!\/)>([\s\S]*?)<\/c>/g)) {
      if (!/<f\b/.test(body) || !/<v\s*(?:\/>|><\/v>)/.test(body)) continue;
      const address = /\br=["']([A-Z]+\d+)["']/.exec(attr)?.[1];
      if (address) emptyResults.push(address);
    }
  }
  return { merges, emptyResults, lastRow, lastCol };
}

/** Build an in-memory grid-only package. The original bytes and download stay untouched. */
async function readGridWorkbook(buffer: ArrayBuffer): Promise<CachedWorkbook> {
  const { default: JSZip } = await import('jszip');
  const archive = await JSZip.loadAsync(buffer);
  const grid = new JSZip();
  const parser = new DOMParser();
  const read = async (path: string) => {
    const source = await archive.file(path)?.async('string');
    if (source === undefined) return '';
    const xml = normalizeGridXml(source);
    grid.file(path, xml);
    return xml;
  };
  // Include the package declaration in integrity checks even when omitting non-grid parts.
  const types = await archive.file('[Content_Types].xml')?.async('string');
  if (!types || parser.parseFromString(types, 'application/xml').documentElement.localName !== 'Types') {
    throw new Error('Invalid package XML');
  }
  const book = parser.parseFromString(await read('xl/workbook.xml'), 'application/xml');
  const rels = parser.parseFromString(await read('xl/_rels/workbook.xml.rels'), 'application/xml');
  const paths = new Map(Array.from(rels.getElementsByTagNameNS('*', 'Relationship'),
    rel => [rel.getAttribute('Id'), rel.getAttribute('Target')]));
  await read('xl/styles.xml');
  await read('xl/sharedStrings.xml');
  const metadata = new Map<string, SheetMetadata>();
  for (const sheet of Array.from(book.getElementsByTagNameNS('*', 'sheet'))) {
    const target = paths.get(sheet.getAttribute('r:id'));
    if (!target) continue;
    const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
    if (!/^xl\/worksheets\/sheet\d+\.xml$/i.test(path)) continue;
    const xml = await read(path);
    if (xml) metadata.set(sheet.getAttribute('name') ?? '', sheetMetadata(xml));
  }
  if (!metadata.size && book.getElementsByTagNameNS('*', 'sheet').length) throw new Error('Invalid workbook XML');
  // Only cell text and presentation are needed. Filter buttons, drawings and linked targets
  // are not displayed here and can reference package types the grid reader cannot parse.
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await grid.generateAsync({ type: 'arraybuffer' }), {
    ignoreNodes: ['mergeCells', 'tableParts', 'drawing', 'picture', 'hyperlinks'],
  });
  for (const sheet of workbook.worksheets) {
    const meta = metadata.get(sheet.name);
    if (!meta) continue;
    for (const address of meta.emptyResults) {
      const pos = parseCellAddress(address);
      const cell = pos && sheet.findCell(pos.row, pos.col);
      if (cell?.type === ExcelJS.ValueType.Formula && cell.result == null) cell.model.result = '';
    }
    meta.lastRow = Math.max(meta.lastRow, sheet.rowCount);
    // columnCount skips completely blank rows, including styled, merged templates.
    for (let i = 1, n = sheet.rowCount; i <= n; i++) {
      meta.lastCol = Math.max(meta.lastCol, sheet.findRow(i)?.cellCount ?? 0);
    }
  }
  return { workbook, metadata, sheets: new Map() };
}

/** 将 ExcelJS 单元格值安全地转为字符串（应用常见 numFmt） */
function cellToString(cell: ExcelJS.Cell): string {
  const v = cell.value;
  if (v == null) return '';
  const numFmt = cell.numFmt;
  if (v instanceof Date) {
    return formatDateValue(v, numFmt);
  }
  if (typeof v === 'number') {
    return formatNumericValue(v, numFmt);
  }
  if (typeof v === 'boolean') {
    return v ? 'TRUE' : 'FALSE';
  }
  if (typeof v === 'object') {
    if ('richText' in v) {
      return (v as ExcelJS.CellRichTextValue).richText.map((rt) => rt.text).join('');
    }
    if ('error' in v) {
      return String((v as ExcelJS.CellErrorValue).error ?? '');
    }
    if ('formula' in v || 'sharedFormula' in v) {
      // ExcelJS 的 value 副本会漏掉 0、false 和空字符串。没有缓存结果时
      // 只展示经过下游转义的公式原文，不求值，也不把空字符串当成缺失。
      const r = cell.result as ExcelJS.CellFormulaValue['result'];
      if (r == null) {
        const formula = cell.formula;
        return formula ? '=' + formula : '';
      }
      if (r instanceof Date) return formatDateValue(r, numFmt);
      if (typeof r === 'number') return formatNumericValue(r, numFmt);
      if (typeof r === 'boolean') return r ? 'TRUE' : 'FALSE';
      if (typeof r === 'object' && 'error' in r) return String(r.error ?? '');
      return String(r);
    }
    if ('hyperlink' in v) {
      // ExcelJS 反序列化超链接时直接把原 value 塞进 text（cell-xform reconcile），
      // 因此 text 实际可能是富文本对象或公式结果数值，而非类型声明中的 string
      const text: unknown = (v as ExcelJS.CellHyperlinkValue).text;
      if (typeof text === 'string') return text;
      if (typeof text === 'number') return formatNumericValue(text, numFmt);
      if (text && typeof text === 'object' && 'richText' in text) {
        return (text as ExcelJS.CellRichTextValue).richText.map((rt) => rt.text).join('');
      }
      return String((v as ExcelJS.CellHyperlinkValue).hyperlink ?? '');
    }
  }
  return String(v);
}

/** 值是否为数值/日期类（Excel 默认右对齐） */
function isNumericLike(cell: ExcelJS.Cell): boolean {
  const v = cell.value;
  if (typeof v === 'number' || v instanceof Date) return true;
  if (v && typeof v === 'object') {
    if ('formula' in v || 'sharedFormula' in v) {
      const r = cell.result;
      return typeof r === 'number' || r instanceof Date;
    }
    // 与 cellToString 的超链接分支保持一致：text 可能是数值（reconcile 塞入原值）
    if ('hyperlink' in v) {
      return typeof (v as { text?: unknown }).text === 'number';
    }
  }
  return false;
}

/** 渲染列数上限（异常宽表可能声明数千列，同样需要截断） */
const MAX_RENDER_COLS = 256;

/** Count matching cells across sheets, including rows outside the virtual viewport. */
function findWorkbookCells(worksheets: ExcelJS.Worksheet[], query: string) {
  const matches: Array<CellPos & { sheet: number }> = [];
  if (!query) return matches;
  const term = query.toLowerCase();
  for (const [sheet, worksheet] of worksheets.entries()) {
    worksheet.eachRow((row, index) => {
      if (matches.length >= MAX_SEARCH_MATCHES) return;
      row.eachCell((cell, col) => {
        if (col <= MAX_RENDER_COLS && matches.length < MAX_SEARCH_MATCHES &&
            cellToString(cell).toLowerCase().includes(term)) {
          matches.push({ sheet, row: index, col });
        }
      });
    });
    if (matches.length >= MAX_SEARCH_MATCHES) break;
  }
  return matches;
}

import { inspectOfficeZipContainer } from './officeZipContainer';
const CORRUPT_XLSX_ERROR_RE =
  /end of central directory|corrupted zip|invalid zip|unexpected end|bad archive|invalid signature|not a valid|malformed|truncated|xml|invalid (?:block|stored|distance|code|bit|literal)|incorrect (?:header|data) check|unknown compression|uncompressed data size mismatch|data size mismatch|crc|deflate|inflate/i;

interface CachedWorkbook {
  workbook: ExcelJS.Workbook;
  metadata: Map<string, SheetMetadata>;
  /** 已计算 Sheet 的分段与宽度（索引 → SheetData） */
  sheets: Map<number, SheetData>;
}

/**
 * 模块级解析结果缓存（LRU，容量 2）：
 * 用户在同一会话中切走再切回同一文件（组件被卸载重建）时避免整本重新解析。
 * 使用紧凑内容指纹作为键，避免组件卸载后缓存继续持有几十 MB 的 Base64 字符串。
 */
const workbookCache = new Map<string, CachedWorkbook>();
const WORKBOOK_CACHE_MAX = 2;

/**
 * 内容指纹：双 FNV-1a 32-bit（不同素数/种子，等效 64-bit）+ 长度 + 8 点均匀采样 + 首尾片段。
 * 相比单 32-bit FNV，显著降低不同文件碰撞导致错误命中缓存的概率。
 */
function workbookCacheKey(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4 | 0;
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 16777619);
    h2 = Math.imul(h2 ^ code, 0x85ebca77);
  }
  const n = content.length;
  let samples = '';
  for (let k = 0; k < 8; k += 1) {
    samples += n > 0 ? content.charAt(Math.floor(((n - 1) * k) / 7)) : '';
  }
  return `${n}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}:${samples}:${content.slice(0, 16)}:${content.slice(-16)}`;
}

function getCachedWorkbook(key: string): CachedWorkbook | null {
  const hit = workbookCache.get(key);
  if (!hit) return null;
  // LRU：命中后移到末尾
  workbookCache.delete(key);
  workbookCache.set(key, hit);
  return hit;
}

function setCachedWorkbook(key: string, value: CachedWorkbook): void {
  workbookCache.delete(key);
  workbookCache.set(key, value);
  while (workbookCache.size > WORKBOOK_CACHE_MAX) {
    const oldest = workbookCache.keys().next().value;
    if (oldest === undefined) break;
    workbookCache.delete(oldest);
  }
}

/** 解析 A1 格式单元格地址为 {row, col}（1-based） */
function parseCellAddress(addr: string): { row: number; col: number } | null {
  const match = /^([A-Z]+)(\d+)$/i.exec(addr.trim());
  if (!match) return null;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return { row: parseInt(match[2], 10), col };
}

function columnLabel(col: number): string {
  let value = col;
  let label = '';
  while (value > 0) {
    value -= 1;
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26);
  }
  return label;
}

interface MergeMaps {
  /** 主单元格 "row:col" → 跨度 */
  masters: Map<string, { rowspan: number; colspan: number }>;
  /** 被合并覆盖（需跳过渲染）的单元格 "row:col" */
  covered: Set<string>;
}

interface MergeBounds {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

function buildMergeMaps(merges: MergeBounds[], maxRow: number, maxCol: number): MergeMaps {
  const masters = new Map<string, { rowspan: number; colspan: number }>();
  const covered = new Set<string>();

  for (const merge of merges) {
    // 防御异常区间（end 在 start 之前的畸形数据会产生负跨度、错位整行）
    if (merge.bottom < merge.top || merge.right < merge.left) continue;
    // 主单元格（左上角）在截断区外：整个合并区间不会被渲染
    if (merge.top > maxRow || merge.left > maxCol) continue;

    // 裁剪合并区间到截断边界，避免 rowspan/colspan 越界
    const endRow = Math.min(merge.bottom, maxRow);
    const endCol = Math.min(merge.right, maxCol);
    const rowspan = endRow - merge.top + 1;
    const colspan = endCol - merge.left + 1;
    if (rowspan <= 1 && colspan <= 1) continue;

    masters.set(`${merge.top}:${merge.left}`, { rowspan, colspan });
    for (let r = merge.top; r <= endRow; r++) {
      for (let c = merge.left; c <= endCol; c++) {
        if (r === merge.top && c === merge.left) continue;
        covered.add(`${r}:${c}`);
      }
    }
  }

  return { masters, covered };
}

// ============================================================================
// 单元格样式 → 内联 CSS（有限保真，仅对有样式的单元格输出）
// ============================================================================

/** Office 默认主题色（theme 0-9），tint 尽力而为 */
const THEME_COLORS = [
  'FFFFFF', '000000', 'E7E6E6', '44546A', '4472C4',
  'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47',
];

/** 旧版 indexed 调色板（BIFF8 标准 0-63） */
const INDEXED_COLORS = [
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080',
  '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF',
  '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF',
  '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99',
  '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696',
  '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333',
];

interface LooseColor {
  argb?: string;
  theme?: number;
  tint?: number;
  indexed?: number;
}

/** Excel tint 算法：正值向白、负值向黑 */
function applyTint(channel: number, tint: number): number {
  const next = tint > 0 ? channel + (255 - channel) * tint : channel * (1 + tint);
  return Math.round(clampNumber(next, 0, 255));
}

/** 解析 ExcelJS 颜色（argb / theme+tint / indexed）为 #rrggbb，失败返回 null */
function resolveColor(color: LooseColor | undefined): string | null {
  if (!color) return null;
  let hex: string | null = null;
  if (typeof color.argb === 'string') {
    if (/^[0-9A-Fa-f]{8}$/.test(color.argb)) {
      // alpha=00（完全透明，常见于"自动"颜色的序列化）视为无颜色，
      // 否则透明填充会被错误渲染成实色
      if (color.argb.slice(0, 2) === '00') return null;
      hex = color.argb.slice(2);
    } else if (/^[0-9A-Fa-f]{6}$/.test(color.argb)) {
      hex = color.argb;
    }
  } else if (typeof color.theme === 'number') {
    hex = THEME_COLORS[color.theme] ?? null;
  } else if (typeof color.indexed === 'number') {
    hex = INDEXED_COLORS[color.indexed] ?? null;
  }
  if (!hex) return null;

  const tint = typeof color.tint === 'number' ? color.tint : 0;
  if (tint !== 0) {
    const r = applyTint(parseInt(hex.slice(0, 2), 16), tint);
    const g = applyTint(parseInt(hex.slice(2, 4), 16), tint);
    const b = applyTint(parseInt(hex.slice(4, 6), 16), tint);
    hex = [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  }
  return `#${hex.toLowerCase()}`;
}

/** 相对亮度（0-1），用于填充色上的文字对比色 */
function hexLuminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

/**
 * 从 ExcelJS 单元格样式生成内联 CSS。
 * 性能：无样式单元格不设置行内样式，不产生额外 DOM 负担；
 * 跳过黑色字体/白色填充（交给主题变量，保证暗色主题可读）。
 */
function cellStyle(cell: ExcelJS.Cell): React.CSSProperties {
  const style = cell.style;
  const css: React.CSSProperties = {};
  if (!style) return css;
  let hasFontColor = false;

  const font = style.font;
  if (font) {
    if (font.bold) css.fontWeight = 600;
    if (font.italic) css.fontStyle = 'italic';
    const deco: string[] = [];
    if (font.underline && font.underline !== 'none') deco.push('underline');
    if (font.strike) deco.push('line-through');
    if (deco.length > 0) css.textDecoration = deco.join(' ');
    if (typeof font.size === 'number' && Number.isFinite(font.size) && font.size > 0 && font.size !== 11) {
      // clamp 防御异常字号（NaN/Infinity 已排除；极端值会撑爆行高）
      css.fontSize = `calc(${clampNumber(font.size, 5, 128)}pt * var(--xlsx-font-scale, 1) * 0.85)`;
    }
    const fontColor = resolveColor(font.color as LooseColor | undefined);
    // 黑色字体视为默认色，交给主题 foreground（否则暗色主题下不可读）
    if (fontColor && fontColor !== '#000000') {
      css.color = fontColor;
      hasFontColor = true;
    }
  }

  const fill = style.fill;
  if (fill && fill.type === 'pattern' && (fill as ExcelJS.FillPattern).pattern === 'solid') {
    const fillColor = resolveColor((fill as ExcelJS.FillPattern).fgColor as LooseColor | undefined);
    // 白色填充视为无填充，交给主题背景
    if (fillColor && fillColor !== '#ffffff') {
      css.backgroundColor = fillColor;
      if (!hasFontColor) {
        // 填充色来自文件数据（假设黑字白底设计），必须按亮度给对比色，
        // 不能用主题 token（暗色主题的 foreground 在浅色填充上不可读）
        css.color = hexLuminance(fillColor) > 0.55 ? '#1f2328' : '#ffffff';
      }
    }
  }

  const align = style.alignment;
  if (align) {
    if (align.horizontal === 'center' || align.horizontal === 'right' || align.horizontal === 'justify') {
      css.textAlign = align.horizontal;
    } else if (align.horizontal === 'left') {
      css.textAlign = 'left';
    }
    if (align.vertical === 'top') css.verticalAlign = 'top';
    else if (align.vertical === 'middle') css.verticalAlign = 'middle';
  }
  return css;
}

/** Excel 列宽（字符数）→ 像素（Calibri 11 近似），限制在合理区间 */
function columnWidthPx(width: number): number {
  return Math.round(clampNumber(width * 7 + 5, 28, 480));
}

interface SheetBlock {
  start: number;
  end: number;
  merges: MergeBounds[];
}

interface SheetData {
  worksheet: ExcelJS.Worksheet;
  totalRows: number;
  totalCols: number;
  renderedCols: number;
  isEmpty: boolean;
  frozenRows: number;
  frozenCols: number;
  pinned?: SheetBlock;
  blocks: SheetBlock[];
  widths: number[];
  width: number;
}

/** Keep a vertical merge in one tbody. Only visible blocks ever create cell nodes. */
function layoutSheet(worksheet: ExcelJS.Worksheet, meta: SheetMetadata): SheetData {
  const { lastRow: totalRows, lastCol: totalCols, merges } = meta;
  const renderedCols = Math.min(totalCols, MAX_RENDER_COLS);
  const frozen = worksheet.views?.find(view => view.state === 'frozen');
  const frozenRows = frozen?.state === 'frozen' ? clampNumber(frozen.ySplit ?? 0, 0, totalRows) : 0;
  const frozenCols = frozen?.state === 'frozen' ? clampNumber(frozen.xSplit ?? 0, 0, renderedCols) : 0;
  let mergeIndex = 0;
  const block = (start: number, rows: number): SheetBlock => {
    const result: SheetBlock = { start, end: Math.min(start + rows - 1, totalRows), merges: [] };
    while (mergeIndex < merges.length && merges[mergeIndex].top <= result.end) {
      const range = merges[mergeIndex++];
      if (range.left > renderedCols) continue;
      result.merges.push(range);
      result.end = Math.max(result.end, range.bottom);
    }
    return result;
  };
  const pinned = frozenRows ? block(1, frozenRows) : undefined;
  const blocks: SheetBlock[] = [];
  const blockRows = clampNumber(Math.floor(320 / Math.max(1, renderedCols)), 4, 48);
  for (let start = (pinned?.end ?? 0) + 1; start <= totalRows;) {
    const next = block(start, blockRows);
    blocks.push(next);
    start = next.end + 1;
  }
  const widths = Array.from({ length: renderedCols }, (_, i) => {
    const width = worksheet.getColumn(i + 1)?.width;
    return width && width > 0 ? Math.max(84, columnWidthPx(width)) : 144;
  });
  // Keep the width stable when a later row contains a long string, date or amount.
  // Inspect values only when opening this sheet, never inside a scroll handler.
  worksheet.eachRow(row => row.eachCell((cell, col) => {
    if (col > renderedCols) return;
    const value = cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value;
    if (typeof value === 'number') {
      const min = cell.numFmt && /[,$¥€£]/.test(cell.numFmt) ? 144 : 88;
      widths[col - 1] = Math.max(widths[col - 1], min, String(Math.trunc(value)).length * 9 + 24);
    } else if (value instanceof Date) {
      widths[col - 1] = Math.max(widths[col - 1], /[hs]/i.test(cell.numFmt ?? '') ? 206 : 112);
    } else if (typeof value === 'string' && !cell.alignment?.wrapText) {
      widths[col - 1] = Math.max(widths[col - 1], Math.min(320, value.length * 8 + 24));
    }
  }));
  return {
    worksheet, totalRows, totalCols, renderedCols, frozenRows, frozenCols, pinned, blocks,
    isEmpty: !totalRows || !totalCols, widths, width: widths.reduce((sum, width) => sum + width, 56),
  };
}

function rowBlock(sheet: SheetData, row: number): number {
  if (sheet.pinned && row <= sheet.pinned.end) return -1;
  let start = 0;
  let end = sheet.blocks.length - 1;
  while (start < end) {
    const mid = (start + end) >> 1;
    if (sheet.blocks[mid].end < row) start = mid + 1;
    else end = mid;
  }
  return start;
}

function mergedCell(sheet: SheetData, pos: CellPos): MergeBounds | undefined {
  const index = rowBlock(sheet, pos.row);
  const group = index < 0 ? sheet.pinned : sheet.blocks[index];
  return group?.merges.find(m =>
    m.top <= pos.row && m.bottom >= pos.row && m.left <= pos.col && m.right >= pos.col);
}

const GridRows = React.memo(function GridRows({ sheet, block, index, measure }: {
  sheet: SheetData;
  block: SheetBlock;
  index?: number;
  measure?: (node: HTMLTableSectionElement | null) => void;
}) {
  const rows: React.ReactNode[] = [];
  const { masters, covered } = buildMergeMaps(block.merges, block.end, sheet.renderedCols);
  for (let r = block.start; r <= block.end; r++) {
    const row = sheet.worksheet.findRow(r);
    const cells: React.ReactNode[] = [];
    for (let c = 1; c <= sheet.renderedCols; c++) {
      const key = r + ':' + c;
      if (covered.has(key)) continue;
      const cell = row?.findCell(c);
      const span = masters.get(key);
      const sticky = c + (span?.colspan ?? 1) - 1 <= sheet.frozenCols;
      const style = cell ? cellStyle(cell) : {};
      if (sticky) style.left = `var(--xlsx-left-${c}, auto)`;
      // JSX keeps cell values, links and formula strings literal, including angle brackets.
      cells.push(<td key={c} data-xlsx-cell={columnLabel(c) + r}
        className={cell && isNumericLike(cell) ? 'xlsx-num' : undefined}
        data-frozen-col={sticky || undefined}
        colSpan={span?.colspan} rowSpan={span?.rowspan} style={style}>
        {cell && cellToString(cell)}
      </td>);
    }
    rows.push(<tr key={r} aria-rowindex={r + 1} data-xlsx-row={r} data-frozen-row={r <= sheet.frozenRows || undefined}
      style={r <= sheet.frozenRows ? { top: `var(--xlsx-top-${r}, auto)` } : undefined}>
      <th className="xlsx-row-header" scope="row">{r}</th>{cells}
    </tr>);
  }
  return <tbody data-index={index} ref={measure}>{rows}</tbody>;
});

function GridSpace({ height }: { height: number }) {
  return height > 0 ? <tbody aria-hidden="true"><tr style={{ height }} /></tbody> : null;
}

interface XlsxPreviewProps {
  /** Base64 编码的 XLSX 文件内容 */
  base64Content: string;
  /** 文件名 */
  fileName: string;
  /** 自定义类名 */
  className?: string;
  /** 外部控制：缩放比例（由 FileContentView 管理） */
  zoomScale?: number;
  /** 外部控制：字号比例（由 FileContentView 管理） */
  fontScale?: number;
  /** 下载完整文件回调（缺省时回退到浏览器 Blob 下载） */
  onDownload?: () => void | Promise<void>;
  /** 下载进行中状态 */
  isDownloading?: boolean;
}

interface CellPos {
  row: number;
  col: number;
}

interface CellSelection {
  anchor: CellPos;
  focus: CellPos;
}

/** 拖选范围过大时跳过逐格高亮（仅保留行列头联动），避免大范围拖选卡顿 */
const MAX_HIGHLIGHT_CELLS = 20000;

const ARROW_DELTAS: Record<string, [number, number]> = {
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
  ArrowLeft: [0, -1],
  ArrowRight: [0, 1],
};

/**
 * XLSX 表格预览组件
 * 将 Excel 文件渲染为可视化的 HTML 表格
 *
 * 性能：workbook 解析一次；按 Sheet 惰性计算布局，只有视区附近的单元格挂载，
 * 切换 Sheet / 缩放 / 字号变化不会重新解析文件。
 */
export const XlsxPreview: React.FC<XlsxPreviewProps> = ({
  base64Content,
  fileName,
  className = '',
  zoomScale = 1,
  fontScale = 1,
  onDownload,
  isDownloading = false,
}) => {
  const { t } = useTranslation(['learningHub', 'common']);
  const [localDownloading, setLocalDownloading] = useState(false);

  const handleDownloadWorkbook = async () => {
    if (isDownloading || localDownloading) return;
    if (onDownload) {
      await onDownload();
      return;
    }
    const normalized = normalizeBase64(base64Content);
    if (!normalized || typeof document === 'undefined' || typeof URL === 'undefined') return;
    setLocalDownloading(true);
    try {
      const bytes = decodeBase64ToArrayBuffer(normalized);
      const blob = new Blob([bytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const anchor = document.createElement('a');
      const objectUrl = URL.createObjectURL(blob);
      try {
        anchor.href = objectUrl;
        anchor.download = fileName || 'spreadsheet.xlsx';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
      } finally {
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
    } catch {
      showGlobalNotification('error', t('common:downloadFailed'));
    } finally {
      setLocalDownloading(false);
    }
  };
  const downloadBusy = isDownloading || localDownloading;
  const [cachedEntry, setCachedEntry] = useState<CachedWorkbook | null>(null);
  const [currentSheetIndex, setCurrentSheetIndex] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const error = errorKey ? t(errorKey) : null;
  const [selection, setSelection] = useState<CellSelection | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const decoratedRef = useRef<Element[]>([]);
  const draggingRef = useRef(false);

  // 计算缩放后的布局宽度（用于容器宽度调整）
  const scaledContainerStyle: React.CSSProperties = {
    ['--xlsx-zoom' as string]: zoomScale.toString(),
    ['--xlsx-font-scale' as string]: fontScale.toString(),
  } as React.CSSProperties;

  useEffect(() => {
    let isMounted = true;

    // 换文档时先释放旧表及其操作入口，加载或解析失败期间不能继续操作旧数据。
    draggingRef.current = false;
    setSelection(null);
    setCurrentSheetIndex(0);
    setErrorKey(null);
    // 模块级缓存命中：同一文件在会话内被重新挂载（切走再切回）时跳过解析
    const cacheKey = workbookCacheKey(base64Content);
    const cacheHit = getCachedWorkbook(cacheKey);
    if (cacheHit) {
      setCachedEntry(cacheHit);
      setIsLoading(false);
      return;
    }

    const parseXlsx = async () => {
      setIsLoading(true);
      setCachedEntry(null);

      try {
        const normalizedBase64 = normalizeBase64(base64Content);
        if (!normalizedBase64) {
          if (isMounted) {
            setErrorKey('learningHub:docPreview.emptyContent');
            setIsLoading(false);
          }
          return;
        }

        // 先让加载指示器完成绘制，再进行重解码/解析
        await waitForNextFrame();
        if (!isMounted) return;

        // 解码 Base64 为 ArrayBuffer
        const arrayBuffer = decodeBase64ToArrayBuffer(normalizedBase64);

        // 提前识别加密/旧版二进制/截断或非 Office 文件，并裁剪合法 EOCD 后的尾部冗余字节
        const { issue: containerIssue, normalizedBuffer } = inspectOfficeZipContainer(arrayBuffer);
        if (containerIssue) {
          if (isMounted) {
            setErrorKey(
              containerIssue === 'encrypted-or-legacy'
                ? 'learningHub:officePreview.encryptedOrLegacy'
                : containerIssue === 'truncated'
                  ? 'learningHub:officePreview.corruptedOrTruncated'
                  : 'learningHub:officePreview.invalidFormat'
            );
            setIsLoading(false);
          }
          return;
        }

        const entry = await readGridWorkbook(normalizedBuffer);
        if (!isMounted) return;
        setCachedWorkbook(cacheKey, entry);
        setCachedEntry(entry);
        setIsLoading(false);
      } catch (err: unknown) {
        debugLog.warn('[XlsxPreview] Failed to parse XLSX', err instanceof Error ? err.name : 'Error');
        if (isMounted) {
          const rawMessage = err instanceof Error ? err.message : '';
          setErrorKey(
            CORRUPT_XLSX_ERROR_RE.test(rawMessage)
              ? 'learningHub:officePreview.corruptedOrTruncated'
              : 'learningHub:docPreview.parseXlsxFailed',
          );
          setIsLoading(false);
        }
      }
    };

    void parseXlsx();

    return () => {
      isMounted = false;
    };
  }, [base64Content]);

  const worksheets = useMemo(() => cachedEntry?.workbook.worksheets ?? [], [cachedEntry]);
  const { query = '', setCells } = React.useContext(PreviewSearchContext) ?? {};
  const matches = useMemo(() => findWorkbookCells(worksheets, query), [worksheets, query]);
  const [cursor, setCursor] = useState({ matches, index: 0 });
  const active = useMemo(() => cursor.matches === matches ? cursor : { matches, index: 0 }, [cursor, matches]);
  const current = active.index;
  const match = matches[current];
  useLayoutEffect(() => {
    if (query && setCells && !error && match) setCurrentSheetIndex(match.sheet);
  }, [query, setCells, error, match, cursor]);
  // The reader can switch tabs without moving the search cursor.
  useLayoutEffect(() => {
    if (!query || !setCells || !cachedEntry || error) return;
    setCells({
      count: matches.length, current, sheetName: match && worksheets[currentSheetIndex]?.name,
      navigate: delta => {
        if (!matches.length) return;
        setCursor(prev => ({
          matches, index: ((prev.matches === matches ? prev.index : 0) + delta + matches.length) % matches.length,
        }));
      },
    });
    return () => setCells(null);
  }, [query, setCells, cachedEntry, error, match, matches, current, worksheets, currentSheetIndex]);
  const sheetCount = worksheets.length;

  const sheetTabs = useMemo(() => worksheets.map(worksheet => ({
    name: worksheet.name,
    isBig: (cachedEntry?.metadata.get(worksheet.name)?.lastCol ?? 0) > MAX_RENDER_COLS,
  })), [cachedEntry, worksheets]);

  const currentSheet = useMemo(() => {
    const worksheet = worksheets[currentSheetIndex];
    if (!worksheet || !cachedEntry) return null;
    const cached = cachedEntry.sheets.get(currentSheetIndex);
    if (cached) return cached;
    const meta = cachedEntry.metadata.get(worksheet.name);
    if (!meta) return null;
    const sheet = layoutSheet(worksheet, meta);
    cachedEntry.sheets.set(currentSheetIndex, sheet);
    return sheet;
  }, [cachedEntry, currentSheetIndex, worksheets]);

  const grid = useVirtualizer<HTMLDivElement, HTMLTableSectionElement>({
    count: currentSheet?.blocks.length ?? 0,
    getScrollElement: () => viewportRef.current,
    getItemKey: i => currentSheetIndex + ':' + i,
    estimateSize: i => {
      const block = currentSheet!.blocks[i];
      return (block.end - block.start + 1) * (20 * fontScale + 9) * zoomScale;
    },
    measureElement: element => element.getBoundingClientRect().height ||
      element.rows.length * (20 * fontScale + 9) * zoomScale,
    overscan: 2,
    initialRect: { width: 800, height: 640 },
  });
  const visibleBlocks = grid.getVirtualItems();
  const first = visibleBlocks[0];
  const last = visibleBlocks.at(-1);

  // Keep workbook panes attached to the actual header edges after zoom, font and pane
  // changes. If the entire frozen area won't fit, leave room for the scrolling cells.
  useLayoutEffect(() => {
    const table = contentRef.current?.querySelector('table');
    const viewport = viewportRef.current;
    const head = table?.tHead?.rows[0];
    if (!currentSheet || !table || !viewport || !head) return;
    grid.measure();
    const pinned = Array.from(table.querySelectorAll('tr[data-frozen-row]'));
    const update = () => {
      let top = head.offsetHeight;
      let left = head.cells[0].offsetWidth;
      let pinnedHeight = top;
      let pinnedWidth = left;
      for (let i = 1; i <= currentSheet.frozenCols; i++) {
        const width = head.cells[i].offsetWidth;
        const fits = (left + width) * zoomScale <= viewport.clientWidth - 100;
        table.style.setProperty('--xlsx-left-' + i, fits ? left + 'px' : 'auto');
        left += width;
        if (fits) pinnedWidth = left;
      }
      for (const row of pinned) {
        const height = (row as HTMLElement).offsetHeight;
        const fits = (top + height) * zoomScale <= viewport.clientHeight - 84;
        table.style.setProperty('--xlsx-top-' + row.getAttribute('data-xlsx-row'), fits ? top + 'px' : 'auto');
        top += height;
        if (fits) pinnedHeight = top;
      }
      table.style.setProperty('--xlsx-pinned-width', pinnedWidth + 'px');
      table.style.setProperty('--xlsx-pinned-height', pinnedHeight + 'px');
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    observer.observe(head);
    pinned.forEach(row => observer.observe(row));
    return () => observer.disconnect();
  }, [currentSheet, fontScale, grid, zoomScale]);

  const handlePrevSheet = () => {
    setCurrentSheetIndex((prev) => Math.max(0, prev - 1));
  };

  const handleNextSheet = () => {
    setCurrentSheetIndex((prev) => Math.min(sheetCount - 1, prev + 1));
  };

  // 活动 Sheet 标签滚入可见区域（多 Sheet 溢出时）
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }, [currentSheetIndex, cachedEntry]);

  // 切换 Sheet / 更换文件时：清空选区、滚动回左上角
  useEffect(() => {
    draggingRef.current = false;
    setSelection(null);
    viewportRef.current?.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [currentSheetIndex, cachedEntry]);

  // ==========================================================================
  // 单元格选区（Excel 式点击/拖选高亮）
  // ==========================================================================

  useEffect(() => {
    const endDrag = () => {
      draggingRef.current = false;
    };
    return registerEventEntries([
      { target: 'window', type: 'mouseup', listener: endDrag },
      { target: 'window', type: 'blur', listener: endDrag },
    ]);
  }, []);

  const posFromEventTarget = (target: EventTarget | null): CellPos | null => {
    if (!(target instanceof Element)) return null;
    const td = target.closest('td[data-xlsx-cell]');
    const addr = td?.getAttribute('data-xlsx-cell');
    return addr ? parseCellAddress(addr) : null;
  };

  // 不调用 preventDefault：原生文本选择（引用到聊天依赖 window.getSelection）必须保持可用
  const handleCellMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const pos = posFromEventTarget(e.target);
    if (!pos) return;
    draggingRef.current = true;
    setSelection((prev) =>
      e.shiftKey && prev ? { anchor: prev.anchor, focus: pos } : { anchor: pos, focus: pos }
    );
  };

  const handleCellMouseOver = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const pos = posFromEventTarget(e.target);
    if (!pos) return;
    setSelection((prev) => {
      if (!prev || (prev.focus.row === pos.row && prev.focus.col === pos.col)) return prev;
      return { anchor: prev.anchor, focus: pos };
    });
  };

  // 触屏至少支持单击选中单元格（拖选保持鼠标专属，避免与滚动手势冲突；
  // 部分场景合成 mousedown 不触发，这里用 pointerdown 兜底）
  const handleCellPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse') return; // 鼠标走 onMouseDown（含 Shift 扩选/拖选）
    const pos = posFromEventTarget(e.target);
    if (!pos) return;
    setSelection({ anchor: pos, focus: pos });
  };

  const selectionInfo = useMemo(() => {
    if (!selection) return null;
    const r1 = Math.min(selection.anchor.row, selection.focus.row);
    const r2 = Math.max(selection.anchor.row, selection.focus.row);
    const c1 = Math.min(selection.anchor.col, selection.focus.col);
    const c2 = Math.max(selection.anchor.col, selection.focus.col);
    const single = r1 === r2 && c1 === c2;
    const label = single
      ? `${columnLabel(c1)}${r1}`
      : `${columnLabel(c1)}${r1}:${columnLabel(c2)}${r2}`;
    return { r1, r2, c1, c2, single, label, count: (r2 - r1 + 1) * (c2 - c1 + 1) };
  }, [selection]);

  // 将选区映射为 DOM class（直接操作已渲染表格，避免重建 25 万级单元格的 HTML）
  useEffect(() => {
    const cleanup = () => {
      for (const el of decoratedRef.current) {
        el.classList.remove('xlsx-cell-active', 'xlsx-cell-in-range', 'xlsx-header-active');
      }
      decoratedRef.current = [];
    };
    cleanup();
    if (!selection || !selectionInfo) return;

    const table = contentRef.current?.querySelector('table');
    if (!table) return;
    const { r1, r2, c1, c2, count } = selectionInfo;
    const decorated: Element[] = [];

    // 列头联动高亮（cells[0] 是角格）
    const headRow = table.tHead?.rows[0];
    if (headRow) {
      for (let c = c1; c <= Math.min(c2, headRow.cells.length - 1); c++) {
        const th = headRow.cells[c];
        if (th) {
          th.classList.add('xlsx-header-active');
          decorated.push(th);
        }
      }
    }

    const bodyRows = table.querySelectorAll<HTMLTableRowElement>('tr[data-xlsx-row]');
    if (bodyRows) {
      const cellBudgetOk = count <= MAX_HIGHLIGHT_CELLS;
      for (const rowEl of bodyRows) {
        const r = Number(rowEl.dataset.xlsxRow);
        if (r < r1 || r > r2) continue;
        const rowHeader = rowEl.cells[0];
        if (rowHeader) {
          rowHeader.classList.add('xlsx-header-active');
          decorated.push(rowHeader);
        }
        if (!cellBudgetOk) continue;
        for (let i = 1; i < rowEl.cells.length; i++) {
          const td = rowEl.cells[i];
          const addr = td.getAttribute('data-xlsx-cell');
          if (!addr) continue;
          const pos = parseCellAddress(addr);
          if (!pos) continue;
          if (pos.col > c2) break;
          if (pos.col < c1) continue;
          td.classList.add('xlsx-cell-in-range');
          decorated.push(td);
          if (pos.row === selection.anchor.row && pos.col === selection.anchor.col) {
            td.classList.add('xlsx-cell-active');
          }
        }
      }
      if (!cellBudgetOk) {
        const anchorTd = table.querySelector(
          `td[data-xlsx-cell="${columnLabel(selection.anchor.col)}${selection.anchor.row}"]`
        );
        if (anchorTd) {
          anchorTd.classList.add('xlsx-cell-active');
          decorated.push(anchorTd);
        }
      }
    }

    decoratedRef.current = decorated;
    return cleanup;
  }, [selection, selectionInfo, currentSheet, first?.index, last?.index]);

  const cellElement = (pos: CellPos) =>
    contentRef.current?.querySelector<HTMLTableCellElement>(
      `td[data-xlsx-cell="${columnLabel(pos.col)}${pos.row}"]`
    );

  const scrollCellIntoView = (pos: CellPos) => {
    const element = cellElement(pos);
    if (element) {
      element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    } else if (currentSheet) {
      grid.scrollToIndex(rowBlock(currentSheet, pos.row), { align: 'center' });
    }
  };

  // Switch sheets before scrolling. Once the virtualizer mounts a distant row,
  // align its column too; subsequent manual scrolling must remain free.
  const revealed = useRef<typeof cursor>();
  useEffect(() => {
    if (!match || match.sheet !== currentSheetIndex || !currentSheet) return;
    const td = cellElement(match);
    if (td) {
      td.dataset.xlsxSearchCurrent = '';
      if (revealed.current !== active) {
        td.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        revealed.current = active;
      }
      return () => { delete td.dataset.xlsxSearchCurrent; };
    }
    if (revealed.current !== active) {
      grid.scrollToIndex(rowBlock(currentSheet, match.row), { align: 'center' });
    }
  }, [match, currentSheetIndex, currentSheet, active, grid, first?.index, last?.index]);

  // 页签焦点优先于表格选区。Ctrl+PageUp/PageDown 在两处都切换工作表。
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.altKey || isLoading || error || !sheetCount) return;
    const target = e.target as HTMLElement;
    const tablist = target.closest('[role="tablist"]');
    if (tablist || e.ctrlKey) {
      let index = currentSheetIndex;
      if (e.ctrlKey) {
        if (e.key === 'PageDown') index = Math.min(sheetCount - 1, index + 1);
        else if (e.key === 'PageUp') index = Math.max(0, index - 1);
        else return;
      } else if (e.key === 'ArrowRight') index = (index + 1) % sheetCount;
      else if (e.key === 'ArrowLeft') index = (index - 1 + sheetCount) % sheetCount;
      else if (e.key === 'Home') index = 0;
      else if (e.key === 'End') index = sheetCount - 1;
      else return;
      e.preventDefault();
      setCurrentSheetIndex(index);
      tablist?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus({ preventScroll: true });
      return;
    }
    if (target.closest('button')) return;
    if (e.key === 'Escape') {
      if (selection) {
        setSelection(null);
        e.preventDefault();
      }
      return;
    }
    const delta = ARROW_DELTAS[e.key];
    if (delta && currentSheet && !currentSheet.isEmpty) {
      // 无选区时按方向键：从 A1 建立选区（Excel 打开即选中 A1 的惯例）
      if (!selection) {
        const origin: CellPos = { row: 1, col: 1 };
        setSelection({ anchor: origin, focus: origin });
        scrollCellIntoView(origin);
        e.preventDefault();
        return;
      }
      const base = e.shiftKey ? selection.focus : selection.anchor;
      // 合并区域只渲染左上角。向右/下跳过整个跨度，从任一方向进入时定位到实际可见的主单元格。
      const merge = mergedCell(currentSheet, base);
      const row = clampNumber((delta[0] > 0 ? merge?.bottom ?? base.row : base.row) + delta[0], 1, currentSheet.totalRows);
      const col = clampNumber((delta[1] > 0 ? merge?.right ?? base.col : base.col) + delta[1], 1, currentSheet.renderedCols);
      const destination = mergedCell(currentSheet, { row, col });
      const next = destination ? { row: destination.top, col: destination.left } : { row, col };
      setSelection(e.shiftKey ? { anchor: selection.anchor, focus: next } : { anchor: next, focus: next });
      scrollCellIntoView(next);
      e.preventDefault();
      return;
    }
    const viewport = viewportRef.current;
    if (!viewport) return;
    const pageHeight = viewport.clientHeight * 0.9;
    switch (e.key) {
      case 'PageDown':
        viewport.scrollBy({ top: pageHeight, behavior: preferredScrollBehavior() });
        break;
      case 'PageUp':
        viewport.scrollBy({ top: -pageHeight, behavior: preferredScrollBehavior() });
        break;
      case 'Home':
        // Measuring newly mounted blocks adjusts the offset, cancelling smooth jumps.
        viewport.scrollTo({ top: 0, behavior: 'instant' });
        break;
      case 'End':
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const isTruncated = currentSheet && !currentSheet.isEmpty && currentSheet.totalCols > currentSheet.renderedCols;

  const compactTabs = sheetCount > 8;

  const selectionTitle = selectionInfo
    ? t('learningHub:officePreview.selectionLabel', { range: selectionInfo.label })
    : undefined;

  // 注意：出错时不整体卸载渲染容器（与 DOCX/PPTX 预览策略一致），
  // 错误以覆盖层形式展示，结构保持挂载，切换到正常文件后可直接恢复
  return (
    <div
      className={`relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden ${className}`}
      role="region"
      aria-label={fileName ? t('learningHub:docPreview.xlsxPreviewLabel', { name: fileName }) : t('learningHub:docPreview.xlsxPreviewDefault')}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      aria-busy={isLoading && !error}
    >
      {error && (
        <div
          className="absolute inset-0 z-20 flex items-center justify-center overflow-auto p-4 text-destructive bg-background"
          role="alert"
        >
          <p>{t('learningHub:docPreview.cannotPreviewDoc')}: {error}</p>
        </div>
      )}

      {isLoading && !error && (
        <div
          className="absolute inset-0 z-10 overflow-hidden bg-background p-4"
          role="status"
          aria-label={t('learningHub:officePreview.loadingWorkbook')}
        >
          {/* 表格形加载骨架 */}
          <div className="animate-pulse motion-reduce:animate-none">
            <div className="mb-1 flex gap-1">
              <div className="h-7 w-10 flex-shrink-0 rounded-sm bg-muted" />
              {Array.from({ length: 7 }).map((_, i) => (
                <div key={i} className="h-7 flex-1 rounded-sm bg-muted" />
              ))}
            </div>
            {Array.from({ length: 14 }).map((_, r) => (
              <div key={r} className="mb-1 flex gap-1">
                <div className="h-7 w-10 flex-shrink-0 rounded-sm bg-muted/70" />
                {Array.from({ length: 7 }).map((_, c) => (
                  <div key={c} className="h-7 flex-1 rounded-sm bg-muted/40" />
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 截断提示条：固定在表格上方，不随内容滚动 */}
      {isTruncated && currentSheet && (
        <div
          className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-1.5 text-xs text-warning"
          role="status"
        >
          <Warning size={14} weight="fill" className="flex-shrink-0" aria-hidden="true" />
          <span className="tabular-nums">
            {currentSheet.totalCols > currentSheet.renderedCols &&
              t('learningHub:officePreview.colsTruncatedInfo', {
                shown: currentSheet.renderedCols,
                total: currentSheet.totalCols,
              })}
          </span>
          <span className="min-w-[10rem] flex-1 text-warning/80">
            {t('learningHub:officePreview.truncatedNotice')}
          </span>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            data-testid="xlsx-truncated-download-btn"
            disabled={downloadBusy}
            onClick={() => { void handleDownloadWorkbook(); }}
            className="ml-auto shrink-0 gap-1 rounded border border-warning/35 bg-background/80 !px-2 text-xs font-medium text-foreground hover:bg-background"
          >
            <DownloadSimple size={13} aria-hidden="true" />
            <span>{t('learningHub:file.saveToDevice')}</span>
          </DsButton>
        </div>
      )}

      {/* 表格内容 */}
      <CustomScrollArea
        className="xlsx-scroll-area min-h-0 min-w-0 w-full flex-1"
        orientation="both"
        viewportRef={viewportRef}
        id={panelId}
        role={sheetCount > 1 ? 'tabpanel' : undefined}
        aria-labelledby={sheetCount > 1 ? `${panelId}-tab-${currentSheetIndex}` : undefined}
      >
        {!isLoading && !error && sheetCount === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 p-12 text-muted-foreground">
            <TableIcon size={24} aria-hidden="true" />
            <p className="text-sm">{t('learningHub:officePreview.noSheets')}</p>
          </div>
        )}
        {currentSheet && currentSheet.isEmpty && (
          <div className="flex flex-col items-center justify-center gap-2 p-12 text-muted-foreground">
            <TableIcon size={24} aria-hidden="true" />
            <p className="text-sm">{t('learningHub:officePreview.emptySheet')}</p>
          </div>
        )}
        {currentSheet && !currentSheet.isEmpty && (
          <div
            key={currentSheetIndex}
            ref={contentRef}
            className="xlsx-container xlsx-fade-in p-4"
            style={scaledContainerStyle}
            onMouseDown={handleCellMouseDown}
            onMouseOver={handleCellMouseOver}
            onPointerDown={handleCellPointerDown}
          >
            <table data-xlsx-sheet={currentSheet.worksheet.name} aria-rowcount={currentSheet.totalRows + 1}
              style={{ width: 56 + (currentSheet.width - 56) * Math.max(1, fontScale) }}>
              <colgroup>
                <col style={{ width: 56 }} />
                {currentSheet.widths.map((width, i) => <col key={i} style={{ width: width * Math.max(1, fontScale) }} />)}
              </colgroup>
              <thead><tr>
                <th className="xlsx-corner" />
                {currentSheet.widths.map((_, i) => (
                  <th key={i} className="xlsx-column-header" scope="col"
                    data-frozen-col={i < currentSheet.frozenCols || undefined}
                    style={i < currentSheet.frozenCols ? { left: `var(--xlsx-left-${i + 1}, auto)` } : undefined}>
                    {columnLabel(i + 1)}
                  </th>
                ))}
              </tr></thead>
              {currentSheet.pinned && <GridRows sheet={currentSheet} block={currentSheet.pinned} />}
              <GridSpace height={(first?.start ?? 0) / zoomScale} />
              {visibleBlocks.map(item => <GridRows key={item.key} sheet={currentSheet}
                block={currentSheet.blocks[item.index]} index={item.index} measure={grid.measureElement} />)}
              {!first && currentSheet.blocks[0] && <GridRows sheet={currentSheet} block={currentSheet.blocks[0]} />}
              <GridSpace height={(grid.getTotalSize() - (last?.end ?? 0)) / zoomScale} />
            </table>
          </div>
        )}
      </CustomScrollArea>

      {/* 底部状态条：Sheet 标签（多 Sheet 时）+ 选区信息 + 表格尺寸 */}
      {sheetCount > 0 && !error && (
        <div className="xlsx-status flex flex-shrink-0 items-center gap-1.5 border-t bg-muted/30 px-2 py-1">
          {sheetCount > 1 ? (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                onClick={handlePrevSheet}
                disabled={currentSheetIndex === 0}
                title={t('learningHub:officePreview.prevSheet')}
                aria-label={t('learningHub:officePreview.prevSheet')}
              >
                <CaretLeft size={14} />
              </DsButton>
              <div
                role="tablist"
                aria-label={t('learningHub:officePreview.sheetTabs')}
                className="xlsx-tabstrip scrollbar-none flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1"
              >
                {sheetTabs.map((tab, index) => {
                  const isActive = index === currentSheetIndex;
                  return (
                    <DsButton
                      key={`${index}-${tab.name}`}
                      ref={isActive ? activeTabRef : undefined}
                      variant="ghost"
                      size="sm"
                      id={`${panelId}-tab-${index}`}
                      role="tab"
                      tabIndex={isActive ? 0 : -1}
                      aria-controls={panelId}
                      aria-selected={isActive}
                      title={
                        tab.isBig
                          ? `${tab.name} — ${t('learningHub:officePreview.sheetTruncatedHint')}`
                          : tab.name
                      }
                      onClick={() => setCurrentSheetIndex(index)}
                      className={`flex-shrink-0 rounded-sm border py-0 text-xs transition-colors duration-150 ${
                        compactTabs ? 'max-w-[6rem] px-1.5' : 'max-w-[10rem] px-2'
                      } ${
                        isActive
                          ? 'border-border/70 bg-background font-medium text-foreground shadow-2xs'
                          : 'border-transparent text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <span className="min-w-0 truncate">{tab.name}</span>
                      {tab.isBig && (
                        <span
                          className="ml-1 inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-warning"
                          aria-hidden="true"
                        />
                      )}
                    </DsButton>
                  );
                })}
              </div>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                onClick={handleNextSheet}
                disabled={currentSheetIndex === sheetCount - 1}
                title={t('learningHub:officePreview.nextSheet')}
                aria-label={t('learningHub:officePreview.nextSheet')}
              >
                <CaretRight size={14} />
              </DsButton>
              <span
                className="flex-shrink-0 text-xs tabular-nums text-muted-foreground"
                aria-live="polite"
              >
                {currentSheetIndex + 1}/{sheetCount}
              </span>
            </>
          ) : (
            <div className="min-w-0 flex-1 px-1">
              <span
                className="inline-block max-w-full truncate rounded-sm border border-border/60 bg-background px-2 py-1 align-middle text-xs font-medium text-foreground"
                title={sheetTabs[0]?.name}
              >
                {sheetTabs[0]?.name}
              </span>
            </div>
          )}
          <div className="flex flex-shrink-0 items-center gap-3 pl-2 text-xs text-muted-foreground">
            {selectionInfo && (
              <span
                className="font-medium tabular-nums text-primary"
                role="status"
                title={selectionTitle}
                aria-label={selectionTitle}
              >
                {selectionInfo.label}
              </span>
            )}
            {/* 📱 多 Sheet 时窄屏（<sm）隐藏表格尺寸读数：把宝贵宽度让给 Sheet 标签条与选区信息 */}
            {currentSheet && !currentSheet.isEmpty && (
              <span data-xlsx-size={sheetCount > 1 || undefined} className={sheetCount > 1 ? 'tabular-nums max-sm:hidden' : 'tabular-nums'}>
                {t('learningHub:officePreview.dimensions', {
                  rows: currentSheet.totalRows,
                  cols: currentSheet.totalCols,
                })}
              </span>
            )}
          </div>
        </div>
      )}

      <style>{`
        .xlsx-status { container-type: inline-size; }
        @container (max-width: 32rem) {
          .xlsx-status [data-xlsx-size] { display: none; }
        }
        .xlsx-container {
          /* 使用 zoom 而非 transform:scale——zoom 参与布局，
             缩小后不残留空白滚动区域、放大后滚动范围完整 */
          zoom: var(--xlsx-zoom, 1);
          width: max-content;
          min-width: 100%;
        }
        @keyframes xlsx-fade-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @media (prefers-reduced-motion: no-preference) {
          .xlsx-fade-in {
            animation: xlsx-fade-in 150ms ease-out;
          }
        }
        .xlsx-container table {
          border-collapse: separate;
          border-spacing: 0;
          table-layout: fixed;
          min-width: 100%;
          font-size: calc(13px * var(--xlsx-font-scale, 1));
        }
        .xlsx-container th,
        .xlsx-container td {
          border-bottom: 1px solid hsl(var(--border));
          border-right: 1px solid hsl(var(--border));
          padding: 4px 8px;
          text-align: left;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          line-height: 1.5;
          color: hsl(var(--foreground));
        }
        .xlsx-container td {
          cursor: cell;
          scroll-margin-left: var(--xlsx-pinned-width, 0);
          scroll-margin-top: var(--xlsx-pinned-height, 0);
        }
        .xlsx-container td.xlsx-num {
          text-align: right;
          font-variant-numeric: tabular-nums;
        }
        .xlsx-container th {
          background-color: hsl(var(--muted));
          font-weight: 500;
          color: hsl(var(--muted-foreground));
          user-select: none;
        }
        .xlsx-container .xlsx-column-header {
          position: sticky;
          top: 0;
          z-index: 4;
          min-width: 4rem;
          text-align: center;
          font-size: calc(11px * var(--xlsx-font-scale, 1));
        }
        .xlsx-container .xlsx-row-header {
          position: sticky;
          left: 0;
          z-index: 2;
          min-width: 2.75rem;
          text-align: center;
          font-size: calc(11px * var(--xlsx-font-scale, 1));
        }
        .xlsx-container .xlsx-corner {
          position: sticky;
          top: 0;
          left: 0;
          z-index: 6;
          min-width: 2.75rem;
        }
        .xlsx-container tbody [data-frozen-row] {
          position: sticky;
          z-index: 3;
        }
        .xlsx-container [data-frozen-row] td,
        .xlsx-container td[data-frozen-col] {
          background-color: hsl(var(--background));
        }
        .xlsx-container td[data-frozen-col] {
          position: sticky;
          z-index: 1;
        }
        .xlsx-container .xlsx-column-header[data-frozen-col] { z-index: 5; }
        @media (hover: hover) {
          .xlsx-container tbody tr:hover td:not([style*="background"]) {
            background-color: color-mix(in srgb, hsl(var(--muted)) 35%, hsl(var(--background)));
          }
        }
        /* 选区高亮（Excel 式蓝框）：
           inset box-shadow 叠加在内联填充色之上，outline 不参与布局 */
        .xlsx-container td.xlsx-cell-in-range {
          box-shadow: inset 0 0 0 9999px hsl(var(--primary) / 0.08);
        }
        .xlsx-container td[data-xlsx-search-current] {
          outline: 2px solid hsl(var(--warning));
          outline-offset: -2px;
          background-color: hsl(var(--warning) / 35%) !important;
        }
        .xlsx-container td.xlsx-cell-active {
          outline: 2px solid hsl(var(--primary));
          outline-offset: -2px;
        }
        .xlsx-container th.xlsx-header-active {
          box-shadow: inset 0 0 0 9999px hsl(var(--primary) / 0.12);
          color: hsl(var(--primary));
        }
        /* Sheet 标签条：溢出横向滚动 + 两端渐隐，隐藏原生滚动条 */
        .xlsx-tabstrip {
          -webkit-mask-image: linear-gradient(to right, transparent 0, black 12px, black calc(100% - 12px), transparent 100%);
          mask-image: linear-gradient(to right, transparent 0, black 12px, black calc(100% - 12px), transparent 100%);
        }
      `}</style>
    </div>
  );
};

export default XlsxPreview;
