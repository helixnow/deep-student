/**
 * 笔记 Markdown → 无损富文本 DOCX spec（后端 `notes_export_docx` 的输入）。纯函数，便于单测。
 *
 * - 完整保留段落、标题、列表、表格单元格与 Callout 内的行内格式：
 *   加粗、斜体、删除线、行内代码、荧光高亮（`==...==`）、外部超链接、双链（`[[...]]`）与行内/独立公式。
 * - 支持 Obsidian / GitHub 风格 `> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]` Callout 语义块与分栏容器解包。
 * - 本地资源锚点（`[媒体@id:mm:ss]`、`pdfref://`、`media://`、`noteref://`、`ds-anchor://`）按当前语言本地化为可读出处。
 * - `handout` 模板输出 `layout: 'cornell'`（康奈尔双栏线索/笔记 + 底部复盘总结框）。
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type {
  Blockquote,
  RootContent as Content,
  Image,
  List,
  Paragraph,
  PhrasingContent,
  Root,
  Table,
} from 'mdast';
import i18n from '@/i18n';
import { escapeCurrencyDollarsForMath } from '@/components/crepe/crepeMarkdownSanitizer';

export type DocxTemplate = 'default' | 'handout';
export type DocxCalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export interface DocxInlineRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  highlight?: boolean;
  link?: string;
  wikilink?: string;
  math?: boolean;
  break?: boolean;
}

export interface DocxRichListItem {
  text: string;
  depth: number;
  ordered: boolean;
  index?: number;
  checked?: boolean | null;
  runs?: DocxInlineRun[];
}

export interface DocxRichTableCell {
  text: string;
  runs?: DocxInlineRun[];
}

export interface DocxLocalizedLabels {
  cornellCuesHeader: string;
  cornellNotesHeader: string;
  cornellSummaryHeader: string;
  cornellSummaryPrompt: string;
  pageFooterTemplate: string;
  calloutTitles: Record<DocxCalloutKind, string>;
}

export type DocxBlock =
  | { type: 'heading'; level: number; text: string; runs?: DocxInlineRun[] }
  | { type: 'paragraph'; text: string; role?: 'note' | 'caption'; bold?: boolean; runs?: DocxInlineRun[] }
  | { type: 'callout'; calloutType: DocxCalloutKind; title: string; text: string; runs?: DocxInlineRun[] }
  | { type: 'list'; ordered: boolean; items: string[]; richItems?: DocxRichListItem[] }
  | { type: 'table'; rows: string[][]; richRows?: DocxRichTableCell[][]; header?: boolean; caption?: string }
  | { type: 'code'; text: string; lang?: string }
  | { type: 'math'; text: string }
  | { type: 'image'; src?: string; data?: string; caption?: string; alt?: string }
  | { type: 'pagebreak' };

export interface DocxSpec {
  formatVersion?: 2;
  layout?: 'standard' | 'cornell';
  locale?: string;
  labels?: DocxLocalizedLabels;
  title: string;
  template?: 'handout';
  subtitle?: string;
  date?: string;
  blocks: DocxBlock[];
}

export interface MarkdownToDocxOptions {
  locale?: string;
}

const MEDIA_ANCHOR_RE = /\[媒体@([^\]:\s]+):((?:\d+:)?\d{1,2}:\d{2})\]/g;
const PDF_ANCHOR_RE = /\[PDF@([^\]:\s]+):(\d+(?:-\d+)?)\]/g;
const FRONT_MATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;
const COLUMN_FENCE_LINE_RE = /^[ \t]*:::(?:ds-columns|columns|column(?:\s+[^\r\n]*)?)?[ \t]*$/gm;
const OPAQUE_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i;
const CALLOUT_MARKER_RE = /^\[!([a-zA-Z_-]+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/;
const INLINE_TOKEN_SPLIT_RE = /(\[\[[^\]\n]+\]\]|==|<mark>|<\/mark>)/gi;
const WIKILINK_PARSE_RE = /^\[\[([^\]|\n#]+)(?:#([^\]|\n]+))?(?:\|([^\]\n]+))?\]\]$/;

const CALLOUT_KIND_ALIASES: Readonly<Record<string, DocxCalloutKind>> = {
  note: 'note',
  info: 'note',
  todo: 'note',
  abstract: 'note',
  summary: 'note',
  tldr: 'note',
  quote: 'note',
  cite: 'note',
  tip: 'tip',
  hint: 'tip',
  success: 'tip',
  check: 'tip',
  done: 'tip',
  important: 'important',
  example: 'important',
  question: 'important',
  help: 'important',
  faq: 'important',
  warning: 'warning',
  attention: 'warning',
  caution: 'caution',
  danger: 'caution',
  failure: 'caution',
  fail: 'caution',
  missing: 'caution',
  error: 'caution',
  bug: 'caution',
};

interface ActiveMarks {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  highlight?: boolean;
  link?: string;
}

interface HighlightTracker {
  active: boolean;
  remainingPairs: number;
}

function resolveLocale(explicitLocale?: string): string {
  const raw = explicitLocale ?? i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN';
  return raw.trim() || 'zh-CN';
}

function isEnglishLocale(locale: string): boolean {
  return locale.toLowerCase().startsWith('en');
}

function translateDocxKey(
  locale: string,
  key: string,
  fallbackZh: string,
  fallbackEn: string,
  vars?: Record<string, string | number>,
): string {
  const fallback = isEnglishLocale(locale) ? fallbackEn : fallbackZh;
  const fullKey = `notes:docxExport.${key}`;
  if (i18n.isInitialized && i18n.exists(fullKey, { lng: locale, fallbackLng: false })) {
    return String(i18n.t(fullKey, { ...(vars ?? {}), lng: locale, fallbackLng: false }));
  }
  if (!vars) return fallback;
  return fallback.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => (k in vars ? String(vars[k]) : `{{${k}}}`));
}

export function getDocxLocalizedLabels(locale?: string): DocxLocalizedLabels {
  const resolved = resolveLocale(locale);
  return {
    cornellCuesHeader: translateDocxKey(resolved, 'cornell_cues_header', '线索与疑问', 'Cues & Questions'),
    cornellNotesHeader: translateDocxKey(resolved, 'cornell_notes_header', '课堂与精读笔记', 'Lecture & Study Notes'),
    cornellSummaryHeader: translateDocxKey(resolved, 'cornell_summary_header', '核心总结与复盘', 'Key Summary & Review'),
    cornellSummaryPrompt: translateDocxKey(
      resolved,
      'cornell_summary_prompt',
      '用自己的话概括本节主线、易错边界与待巩固问题：',
      'Summarize the core takeaways, edge cases, and open questions in your own words:',
    ),
    pageFooterTemplate: translateDocxKey(resolved, 'page_footer', '第 {{current}} 页', 'Page {{current}}', {
      current: '{{current}}',
    }),
    calloutTitles: {
      note: translateDocxKey(resolved, 'callout_note', '提示', 'Note'),
      tip: translateDocxKey(resolved, 'callout_tip', '技巧', 'Tip'),
      important: translateDocxKey(resolved, 'callout_important', '重点', 'Important'),
      warning: translateDocxKey(resolved, 'callout_warning', '注意', 'Warning'),
      caution: translateDocxKey(resolved, 'callout_caution', '警示', 'Caution'),
    },
  };
}

export function stripFrontMatter(markdown: string): string {
  return markdown.replace(FRONT_MATTER_RE, '');
}

/** 移除多列指令围栏行（代码块内部除外），避免导出 Word 残留 `:::ds-columns` 标记 */
function unwrapColumnDirectivesOutsideCodeFences(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let inCodeFence = false;
  const out: string[] = [];
  for (const line of lines) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) {
      inCodeFence = !inCodeFence;
      out.push(line);
      continue;
    }
    if (!inCodeFence && COLUMN_FENCE_LINE_RE.test(line)) {
      COLUMN_FENCE_LINE_RE.lastIndex = 0;
      out.push('');
      continue;
    }
    COLUMN_FENCE_LINE_RE.lastIndex = 0;
    out.push(line);
  }
  return out.join('\n');
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function formatReadableSourceId(rawId: string): string | null {
  const decoded = safeDecode(rawId).replace(/^\/+|\/+$/g, '').trim();
  if (!decoded || OPAQUE_ID_RE.test(decoded)) return null;
  return decoded;
}

function formatSecondsAsTimestamp(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^(?:\d+:)?\d{1,2}:\d{2}$/.test(trimmed)) return trimmed;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

function parseQueryAndHashParams(url: string): URLSearchParams {
  const params = new URLSearchParams();
  const queryStart = url.indexOf('?');
  const hashStart = url.indexOf('#');
  if (queryStart >= 0) {
    const queryEnd = hashStart > queryStart ? hashStart : url.length;
    const qp = new URLSearchParams(url.slice(queryStart + 1, queryEnd));
    qp.forEach((v, k) => params.set(k, v));
  }
  if (hashStart >= 0) {
    const hash = url.slice(hashStart + 1);
    if (hash.includes('=')) {
      const hp = new URLSearchParams(hash);
      hp.forEach((v, k) => { if (!params.has(k)) params.set(k, v); });
    }
  }
  return params;
}

function extractLocalLinkPath(url: string, protocol: string): string {
  const withoutProto = url.slice(protocol.length);
  const cutIdx = withoutProto.search(/[?#]/);
  return (cutIdx >= 0 ? withoutProto.slice(0, cutIdx) : withoutProto).replace(/^\/+/, '');
}

function formatLocalResourceLink(label: string, url: string, locale: string): string {
  const lower = url.toLowerCase();
  const params = parseQueryAndHashParams(url);

  let kind: 'pdf' | 'media' | 'note' | null = null;
  let rawId = '';
  if (lower.startsWith('pdfref://')) {
    kind = 'pdf';
    rawId = extractLocalLinkPath(url, 'pdfref://');
  } else if (lower.startsWith('media://')) {
    kind = 'media';
    rawId = extractLocalLinkPath(url, 'media://');
  } else if (lower.startsWith('noteref://')) {
    kind = 'note';
    rawId = extractLocalLinkPath(url, 'noteref://');
  } else if (lower.startsWith('ds-anchor://')) {
    const rest = extractLocalLinkPath(url, 'ds-anchor://');
    const parts = rest.split('/').filter(Boolean);
    const kindIdx = parts[0] === 'v1' ? 1 : 0;
    const anchorKind = parts[kindIdx]?.toLowerCase();
    rawId = parts.slice(kindIdx + 1).join('/');
    if (anchorKind === 'pdf') kind = 'pdf';
    else if (anchorKind === 'media' || anchorKind === 'audio' || anchorKind === 'video') kind = 'media';
    else if (anchorKind === 'note') kind = 'note';
  }

  if (!kind) return label || url;

  const sourceId = formatReadableSourceId(rawId);
  const details: string[] = [];

  if (sourceId && !label.includes(sourceId)) {
    details.push(translateDocxKey(locale, 'source_prefix', '来源：{{source}}', 'Source: {{source}}', { source: sourceId }));
  }

  if (kind === 'pdf') {
    const pageRaw = params.get('page') ?? params.get('p');
    const pageNum = pageRaw ? Number.parseInt(pageRaw, 10) : NaN;
    if (Number.isFinite(pageNum) && pageNum > 0) {
      const hasPageInLabel = /第\s*\d+\s*页|\bp\.?\s*\d+\b|\bpage\s*\d+\b/i.test(label);
      if (!hasPageInLabel) {
        details.push(translateDocxKey(locale, 'pdf_page', '第 {{page}} 页', 'p. {{page}}', { page: pageNum }));
      }
    }
  } else if (kind === 'media') {
    const timeRaw = params.get('t') ?? params.get('time') ?? params.get('start');
    const ts = timeRaw ? formatSecondsAsTimestamp(timeRaw) : null;
    if (ts && !label.includes(ts)) {
      details.push(ts);
    }
  }

  const isEn = isEnglishLocale(locale);
  if (!label) {
    const fallbackKind = kind === 'pdf'
      ? translateDocxKey(locale, 'fallback_pdf', 'PDF', 'PDF')
      : kind === 'media'
        ? translateDocxKey(locale, 'fallback_media', '媒体', 'Media')
        : translateDocxKey(locale, 'fallback_note', '笔记', 'Note');
    return details.length > 0
      ? `[${fallbackKind} ${details.join(' · ')}]`
      : translateDocxKey(locale, 'fallback_source_only', '[{{kind}}来源]', '[{{kind}} source]', { kind: fallbackKind });
  }
  if (details.length === 0) return label;
  return isEn ? `${label} (${details.join(' · ')})` : `${label}（${details.join(' · ')}）`;
}

function replaceInlineResourceAnchors(text: string, locale: string): string {
  return text
    .replace(MEDIA_ANCHOR_RE, (_match, rawId: string, timestamp: string) => {
      const source = formatReadableSourceId(rawId);
      return source
        ? translateDocxKey(
            locale,
            'media_source',
            '[媒体来源：{{source}} {{timestamp}}]',
            '[Media source: {{source}} {{timestamp}}]',
            { source, timestamp },
          )
        : translateDocxKey(locale, 'media_clip', '[媒体片段 {{timestamp}}]', '[Media clip {{timestamp}}]', { timestamp });
    })
    .replace(PDF_ANCHOR_RE, (_match, rawId: string, pageRange: string) => {
      const source = formatReadableSourceId(rawId);
      return source
        ? translateDocxKey(
            locale,
            'pdf_source',
            '[PDF来源：{{source}} 第 {{pageRange}} 页]',
            '[PDF source: {{source}} p. {{pageRange}}]',
            { source, pageRange },
          )
        : translateDocxKey(locale, 'pdf_pages', '[PDF 第 {{pageRange}} 页]', '[PDF p. {{pageRange}}]', { pageRange });
    });
}

function stripWikilinkAndHighlightSyntax(text: string): string {
  return text
    .replace(/\[\[([^\]|\n#]+)(?:#([^\]|\n]+))?(?:\|([^\]\n]+))?\]\]/g, (_m, target: string, heading?: string, alias?: string) => {
      if (alias && alias.trim()) return alias.trim();
      if (heading && heading.trim()) return `${target.trim()} › ${heading.trim()}`;
      return target.trim();
    })
    .replace(/==([^\n=](?:[^\n]*?[^\n=])?)==/g, '$1')
    .replace(/<\/?mark>/gi, '');
}

function cleanText(text: string, locale: string): string {
  return stripWikilinkAndHighlightSyntax(replaceInlineResourceAnchors(text, locale))
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function phrasingText(nodes: PhrasingContent[], locale: string): string {
  let out = '';
  for (const n of nodes) {
    switch (n.type) {
      case 'text':
      case 'inlineCode':
        out += n.value;
        break;
      case 'break':
        out += '\n';
        break;
      case 'image':
        break;
      case 'html':
        out += n.value;
        break;
      case 'link': {
        const label = phrasingText(n.children, locale).trim();
        const url = (n.url ?? '').trim();
        if (/^https?:\/\//i.test(url)) {
          out += `[${label || url}](${url})`;
        } else {
          out += formatLocalResourceLink(label, url, locale);
        }
        break;
      }
      default:
        if ((n as { type?: string }).type === 'inlineMath' && 'value' in n && typeof (n as { value?: unknown }).value === 'string') {
          out += `$${(n as { value: string }).value}$`;
        } else if ('value' in n && typeof (n as { value?: unknown }).value === 'string') {
          out += (n as { value: string }).value;
        } else if ('children' in n) {
          out += phrasingText((n as { children: PhrasingContent[] }).children, locale);
        }
    }
  }
  return out.replace(/<(?!\/?mark\b)[^>]+>/gi, '');
}

function nodeText(node: Content, locale: string): string {
  if ('children' in node && Array.isArray(node.children)) {
    const children = node.children as Content[];
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      return phrasingText(children as PhrasingContent[], locale);
    }
    return children.map((child) => nodeText(child, locale)).filter(Boolean).join('\n');
  }
  return 'value' in node && typeof node.value === 'string' ? node.value : '';
}

function countDoubleEqualMarkers(nodes: PhrasingContent[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.type === 'text') {
      const withoutWikilinks = node.value.replace(/\[\[[^\]\n]+\]\]/g, '');
      const matches = withoutWikilinks.match(/==/g);
      if (matches) count += matches.length;
    } else if (node.type !== 'inlineCode' && (node as { type?: string }).type !== 'inlineMath' && 'children' in node) {
      count += countDoubleEqualMarkers((node as { children: PhrasingContent[] }).children);
    }
  }
  return count;
}

function buildTextRun(text: string, marks: ActiveMarks, extra?: Partial<DocxInlineRun>): DocxInlineRun {
  const run: DocxInlineRun = { text };
  if (marks.bold) run.bold = true;
  if (marks.italic) run.italic = true;
  if (marks.strike) run.strike = true;
  if (marks.highlight) run.highlight = true;
  if (marks.link) run.link = marks.link;
  if (extra) Object.assign(run, extra);
  return run;
}

function tokenizePlainSegment(
  rawText: string,
  marks: ActiveMarks,
  tracker: HighlightTracker,
  locale: string,
  out: DocxInlineRun[],
): void {
  const localized = replaceInlineResourceAnchors(rawText, locale);
  const parts = localized.split(INLINE_TOKEN_SPLIT_RE);
  for (const part of parts) {
    if (!part) continue;
    if (part === '==') {
      if (tracker.active) {
        tracker.active = false;
        continue;
      }
      if (tracker.remainingPairs > 0) {
        tracker.remainingPairs -= 1;
        tracker.active = true;
        continue;
      }
      out.push(buildTextRun('==', { ...marks, highlight: marks.highlight || tracker.active }));
      continue;
    }
    const lowerPart = part.toLowerCase();
    if (lowerPart === '<mark>') {
      tracker.active = true;
      continue;
    }
    if (lowerPart === '</mark>') {
      tracker.active = false;
      continue;
    }
    const wlMatch = WIKILINK_PARSE_RE.exec(part);
    if (wlMatch) {
      const rawTarget = wlMatch[1].trim();
      const rawHeading = wlMatch[2]?.trim();
      const rawAlias = wlMatch[3]?.trim();
      const fullTarget = rawHeading ? `${rawTarget}#${rawHeading}` : rawTarget;
      const label = rawAlias || (rawHeading ? `${rawTarget} › ${rawHeading}` : rawTarget);
      out.push(
        buildTextRun(label, { ...marks, highlight: marks.highlight || tracker.active }, { wikilink: fullTarget }),
      );
      continue;
    }
    out.push(buildTextRun(part, { ...marks, highlight: marks.highlight || tracker.active }));
  }
}

function collectPhrasingRuns(
  nodes: PhrasingContent[],
  marks: ActiveMarks,
  tracker: HighlightTracker,
  locale: string,
  out: DocxInlineRun[],
): void {
  for (const n of nodes) {
    switch (n.type) {
      case 'text':
        tokenizePlainSegment(n.value, marks, tracker, locale, out);
        break;
      case 'strong':
        collectPhrasingRuns(n.children, { ...marks, bold: true }, tracker, locale, out);
        break;
      case 'emphasis':
        collectPhrasingRuns(n.children, { ...marks, italic: true }, tracker, locale, out);
        break;
      case 'delete':
        collectPhrasingRuns(n.children, { ...marks, strike: true }, tracker, locale, out);
        break;
      case 'inlineCode':
        if (n.value) {
          out.push(
            buildTextRun(n.value, { ...marks, highlight: marks.highlight || tracker.active }, { code: true }),
          );
        }
        break;
      case 'break':
        out.push({ text: '\n', break: true });
        break;
      case 'image':
        break;
      case 'html': {
        const lower = n.value.trim().toLowerCase();
        if (lower === '<mark>') {
          tracker.active = true;
        } else if (lower === '</mark>') {
          tracker.active = false;
        } else if (/^<br\s*\/?>$/i.test(lower)) {
          out.push({ text: '\n', break: true });
        } else {
          const stripped = n.value.replace(/<[^>]+>/g, '');
          if (stripped) tokenizePlainSegment(stripped, marks, tracker, locale, out);
        }
        break;
      }
      case 'link': {
        const url = (n.url ?? '').trim();
        if (/^https?:\/\//i.test(url)) {
          const beforeLen = out.length;
          collectPhrasingRuns(n.children, { ...marks, link: url }, tracker, locale, out);
          if (out.length === beforeLen) {
            out.push(buildTextRun(url, { ...marks, highlight: marks.highlight || tracker.active, link: url }));
          }
        } else {
          const label = cleanText(phrasingText(n.children, locale), locale);
          const formatted = formatLocalResourceLink(label, url, locale);
          if (formatted) {
            out.push(buildTextRun(formatted, { ...marks, highlight: marks.highlight || tracker.active }));
          }
        }
        break;
      }
      default: {
        const typed = n as { type?: string; value?: unknown; children?: PhrasingContent[] };
        if (typed.type === 'inlineMath' && typeof typed.value === 'string') {
          out.push({ text: typed.value, math: true });
        } else if (typeof typed.value === 'string') {
          tokenizePlainSegment(typed.value, marks, tracker, locale, out);
        } else if (Array.isArray(typed.children)) {
          collectPhrasingRuns(typed.children, marks, tracker, locale, out);
        }
      }
    }
  }
}

function mergeAndTrimRuns(runs: DocxInlineRun[]): DocxInlineRun[] {
  const merged: DocxInlineRun[] = [];
  for (const run of runs) {
    if (!run.break && !run.math && run.text === '') continue;
    const prev = merged[merged.length - 1];
    if (
      prev
      && !prev.break
      && !run.break
      && !prev.math
      && !run.math
      && prev.bold === run.bold
      && prev.italic === run.italic
      && prev.strike === run.strike
      && prev.code === run.code
      && prev.highlight === run.highlight
      && prev.link === run.link
      && prev.wikilink === run.wikilink
    ) {
      prev.text += run.text;
    } else {
      merged.push({ ...run });
    }
  }
  while (merged.length > 0 && !merged[0].math && !merged[0].code && !merged[0].break) {
    const trimmed = merged[0].text.replace(/^[ \t\r\n]+/, '');
    if (trimmed === '') merged.shift();
    else {
      merged[0].text = trimmed;
      break;
    }
  }
  while (merged.length > 0) {
    const last = merged[merged.length - 1];
    if (last.math || last.code || last.break) break;
    const trimmed = last.text.replace(/[ \t\r\n]+$/, '');
    if (trimmed === '') merged.pop();
    else {
      last.text = trimmed;
      break;
    }
  }
  return merged;
}

function needsExplicitRuns(runs: DocxInlineRun[]): boolean {
  return runs.some(
    (r) =>
      Boolean(
        r.bold
        || r.italic
        || r.strike
        || r.code
        || r.highlight
        || r.link
        || r.wikilink
        || r.math
        || r.break
        // Without runs the Word writer reparses literal dollar signs as math delimiters.
        || r.text.includes('$'),
      ),
  );
}

function extractPhrasingRichRuns(nodes: PhrasingContent[], locale: string): DocxInlineRun[] | undefined {
  const totalHighlightMarkers = countDoubleEqualMarkers(nodes);
  const tracker: HighlightTracker = {
    active: false,
    remainingPairs: Math.floor(totalHighlightMarkers / 2),
  };
  const raw: DocxInlineRun[] = [];
  collectPhrasingRuns(nodes, {}, tracker, locale, raw);
  const cleaned = mergeAndTrimRuns(raw);
  return needsExplicitRuns(cleaned) ? cleaned : undefined;
}

function collectBlockRuns(children: Content[], locale: string, combined: DocxInlineRun[]): void {
  for (const child of children) {
    if (child.type === 'blockquote') {
      collectBlockRuns(child.children, locale, combined);
    } else if (child.type === 'paragraph' || child.type === 'heading') {
      if (combined.length > 0) combined.push({ text: '\n', break: true });
      const totalMarkers = countDoubleEqualMarkers(child.children as PhrasingContent[]);
      const tracker: HighlightTracker = { active: false, remainingPairs: Math.floor(totalMarkers / 2) };
      collectPhrasingRuns(child.children as PhrasingContent[], {}, tracker, locale, combined);
    } else if (child.type === 'code') {
      for (const line of child.value.split(/\r?\n/)) {
        if (combined.length > 0) combined.push({ text: '\n', break: true });
        combined.push({ text: line, code: true });
      }
    } else if (child.type === 'math') {
      if (combined.length > 0) combined.push({ text: '\n', break: true });
      combined.push({ text: child.value, math: true });
    } else {
      const fallbackText = cleanText(nodeText(child, locale), locale);
      if (fallbackText) {
        if (combined.length > 0) combined.push({ text: '\n', break: true });
        combined.push({ text: fallbackText });
      }
    }
  }
}

function extractBlockContainerRuns(children: Content[], locale: string): DocxInlineRun[] | undefined {
  const combined: DocxInlineRun[] = [];
  collectBlockRuns(children, locale, combined);
  const cleaned = mergeAndTrimRuns(combined);
  return needsExplicitRuns(cleaned) ? cleaned : undefined;
}

function collectImages(nodes: PhrasingContent[], out: Image[] = []): Image[] {
  for (const n of nodes) {
    if (n.type === 'image') out.push(n);
    else if ('children' in n) collectImages((n as { children: PhrasingContent[] }).children, out);
  }
  return out;
}

/** 整段只有一个强调/加粗子节点（允许首尾空白文本） */
function soleWrapped(p: Paragraph, type: 'emphasis' | 'strong', locale: string): string | null {
  const meaningful = p.children.filter((c) => !(c.type === 'text' && !c.value.trim()));
  if (meaningful.length !== 1 || meaningful[0].type !== type) return null;
  return cleanText(phrasingText(meaningful[0].children, locale), locale);
}

function imageBlock(img: Image): DocxBlock {
  const src = img.url ?? '';
  const alt = (img.alt ?? '').trim();
  const base = src.startsWith('data:') ? { data: src } : { src };
  return { type: 'image', ...base, ...(alt ? { alt } : {}) };
}

function collectListData(
  list: List,
  locale: string,
  depth = 0,
): { items: string[]; richItems: DocxRichListItem[]; hasRichMeta: boolean } {
  const items: string[] = [];
  const richItems: DocxRichListItem[] = [];
  let hasRichMeta = depth > 0;
  let itemIdx = (typeof list.start === 'number' && list.start > 0 ? list.start : 1);

  for (const item of list.children) {
    const body = item.children.filter((child) => child.type !== 'list');
    const parts = body.map((child) => cleanText(nodeText(child, locale), locale)).filter(Boolean);
    const checkbox = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
    if (item.checked === true || item.checked === false) hasRichMeta = true;
    if (parts.length) {
      const plainBody = parts.join(' ');
      items.push(`${'    '.repeat(depth)}${depth > 0 ? '– ' : ''}${checkbox}${plainBody}`);
      const runs = extractBlockContainerRuns(body, locale);
      if (runs) hasRichMeta = true;
      richItems.push({
        text: plainBody,
        depth,
        ordered: list.ordered === true,
        ...(list.ordered === true ? { index: itemIdx } : {}),
        ...(item.checked === true || item.checked === false ? { checked: item.checked } : {}),
        ...(runs ? { runs } : {}),
      });
      itemIdx += 1;
    }
    for (const child of item.children) {
      if (child.type === 'list') {
        const sub = collectListData(child, locale, depth + 1);
        items.push(...sub.items);
        richItems.push(...sub.richItems);
        if (sub.hasRichMeta) hasRichMeta = true;
      }
    }
  }
  return { items, richItems, hasRichMeta };
}

function extractTableData(
  table: Table,
  locale: string,
): { rows: string[][]; richRows?: DocxRichTableCell[][] } {
  let anyRichCell = false;
  const rows: string[][] = [];
  const richRows: DocxRichTableCell[][] = [];

  for (const row of table.children) {
    const plainRow: string[] = [];
    const richRow: DocxRichTableCell[] = [];
    for (const cell of row.children) {
      const text = cleanText(nodeText(cell, locale), locale);
      const runs = extractPhrasingRichRuns(cell.children as PhrasingContent[], locale);
      if (runs) anyRichCell = true;
      plainRow.push(text);
      richRow.push(runs ? { text, runs } : { text });
    }
    rows.push(plainRow);
    richRows.push(richRow);
  }
  return anyRichCell ? { rows, richRows } : { rows };
}

function parseCalloutBlockquote(node: Blockquote, locale: string, labels: DocxLocalizedLabels): DocxBlock | null {
  const firstChild = node.children[0];
  if (!firstChild || firstChild.type !== 'paragraph' || firstChild.children.length === 0) return null;
  const firstTextNode = firstChild.children[0];
  if (firstTextNode.type !== 'text') return null;

  const markerMatch = CALLOUT_MARKER_RE.exec(firstTextNode.value);
  if (!markerMatch) return null;

  const rawKind = markerMatch[1].toLowerCase();
  const calloutType: DocxCalloutKind = CALLOUT_KIND_ALIASES[rawKind] ?? 'note';
  const inlineFirstTitle = (markerMatch[3] ?? '').trim();
  const remainderAfterNewline = markerMatch[4] ?? '';

  let customTitle = inlineFirstTitle;
  const clonedFirstChildren: PhrasingContent[] = [];

  if (remainderAfterNewline) {
    clonedFirstChildren.push({ type: 'text', value: remainderAfterNewline });
    clonedFirstChildren.push(...firstChild.children.slice(1));
  } else {
    // 若首行还有同行的后续节点但无换行，检查是否存在 break 分隔标题与正文
    const restAfterMarker = firstChild.children.slice(1);
    const breakIdx = restAfterMarker.findIndex(
      (c) => c.type === 'break' || (c.type === 'text' && c.value.includes('\n')),
    );
    if (breakIdx >= 0) {
      const titleTail = cleanText(phrasingText(restAfterMarker.slice(0, breakIdx), locale), locale);
      if (titleTail) customTitle = customTitle ? `${customTitle} ${titleTail}` : titleTail;
      const breakNode = restAfterMarker[breakIdx];
      if (breakNode.type === 'text') {
        const nlPos = breakNode.value.indexOf('\n');
        const afterNl = breakNode.value.slice(nlPos + 1);
        if (afterNl) clonedFirstChildren.push({ type: 'text', value: afterNl });
      }
      clonedFirstChildren.push(...restAfterMarker.slice(breakIdx + 1));
    } else if (restAfterMarker.length > 0) {
      const extraTitle = cleanText(phrasingText(restAfterMarker, locale), locale);
      if (extraTitle) customTitle = customTitle ? `${customTitle} ${extraTitle}` : extraTitle;
    }
  }

  const bodyChildren: Content[] = [];
  if (clonedFirstChildren.length > 0) {
    bodyChildren.push({ type: 'paragraph', children: clonedFirstChildren });
  }
  bodyChildren.push(...node.children.slice(1));

  const title = customTitle ? stripWikilinkAndHighlightSyntax(customTitle) : labels.calloutTitles[calloutType];
  const bodyText = bodyChildren
    .map((child) => cleanText(nodeText(child, locale), locale))
    .filter(Boolean)
    .join('\n');
  const runs = extractBlockContainerRuns(bodyChildren, locale);

  return {
    type: 'callout',
    calloutType,
    title,
    text: bodyText,
    ...(runs ? { runs } : {}),
  };
}

export function markdownToDocxBlocks(markdown: string, options?: MarkdownToDocxOptions): DocxBlock[] {
  const locale = resolveLocale(options?.locale);
  const labels = getDocxLocalizedLabels(locale);
  const preprocessed = escapeCurrencyDollarsForMath(
    unwrapColumnDirectivesOutsideCodeFences(stripFrontMatter(markdown)),
  );
  const tree = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .parse(preprocessed) as Root;
  const blocks: DocxBlock[] = [];
  const nodes = tree.children as Content[];

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    switch (node.type) {
      case 'heading': {
        const text = cleanText(nodeText(node, locale), locale);
        if (text) {
          const runs = extractPhrasingRichRuns(node.children, locale);
          blocks.push({ type: 'heading', level: node.depth, text, ...(runs ? { runs } : {}) });
        }
        break;
      }
      case 'paragraph': {
        const images = collectImages(node.children);
        const next = nodes[i + 1];
        // 表名：整段加粗 + 紧跟表格
        const strong = soleWrapped(node, 'strong', locale);
        if (strong && next?.type === 'table') {
          const tableData = extractTableData(next, locale);
          blocks.push({ type: 'table', ...tableData, header: true, caption: strong });
          i++;
          break;
        }
        const text = cleanText(phrasingText(node.children, locale), locale);
        if (text) {
          const runs = extractPhrasingRichRuns(node.children, locale);
          blocks.push({ type: 'paragraph', text, ...(runs ? { runs } : {}) });
        }
        if (images.length) {
          const imgBlocks = images.map(imageBlock);
          // 图注：紧随其后的整段斜体
          const caption = next?.type === 'paragraph' ? soleWrapped(next, 'emphasis', locale) : null;
          if (caption) {
            const last = imgBlocks[imgBlocks.length - 1] as Extract<DocxBlock, { type: 'image' }>;
            last.caption = caption;
            i++;
          }
          blocks.push(...imgBlocks);
        }
        break;
      }
      case 'blockquote': {
        const callout = parseCalloutBlockquote(node, locale, labels);
        if (callout) {
          blocks.push(callout);
          break;
        }
        const text = cleanText(nodeText(node, locale), locale);
        if (text) {
          const runs = extractBlockContainerRuns(node.children as Content[], locale);
          blocks.push({ type: 'paragraph', role: 'note', text, ...(runs ? { runs } : {}) });
        }
        break;
      }
      case 'list': {
        const { items, richItems, hasRichMeta } = collectListData(node, locale);
        if (items.length) {
          blocks.push({
            type: 'list',
            ordered: node.ordered === true,
            items,
            ...(hasRichMeta ? { richItems } : {}),
          });
        }
        break;
      }
      case 'table': {
        const tableData = extractTableData(node, locale);
        blocks.push({ type: 'table', ...tableData, header: true });
        break;
      }
      case 'code': {
        const lang = (node.lang ?? '').trim();
        blocks.push({ type: 'code', text: node.value, ...(lang ? { lang } : {}) });
        break;
      }
      case 'math':
        blocks.push({ type: 'math', text: node.value });
        break;
      case 'thematicBreak':
        blocks.push({ type: 'pagebreak' });
        break;
      case 'html': {
        const text = cleanText(node.value.replace(/<[^>]+>/g, ''), locale);
        if (text) blocks.push({ type: 'paragraph', text });
        break;
      }
      default: {
        const text = cleanText(nodeText(node, locale), locale);
        if (text) blocks.push({ type: 'paragraph', text });
      }
    }
  }
  return blocks;
}

function normalizeTitleForDedup(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s()（）[\]【】《》_—–\-－|｜:：·]+/g, '')
    .replace(/版本?$/, '');
}

function isDuplicateLeadingHeading(headingText: string, docTitle: string): boolean {
  if (headingText === docTitle) return true;
  const normHeading = normalizeTitleForDedup(headingText);
  const normTitle = normalizeTitleForDedup(docTitle);
  if (!normHeading || !normTitle) return false;
  if (normHeading === normTitle) return true;
  const [shorter, longer] = normHeading.length <= normTitle.length
    ? [normHeading, normTitle]
    : [normTitle, normHeading];
  if (shorter.length < 4 || !longer.startsWith(shorter)) return false;
  return longer.length - shorter.length <= Math.max(4, Math.ceil(shorter.length * 0.45));
}

/**
 * 组装无损富文本 DOCX spec。文档标题优先用笔记标题；正文首个一级标题与之相同或归一化等价则去重。
 */
export function markdownToDocxSpec(
  markdown: string,
  opts: { title: string; template: DocxTemplate; date?: string; subtitle?: string; locale?: string },
): DocxSpec {
  const locale = resolveLocale(opts.locale);
  const labels = getDocxLocalizedLabels(locale);
  let blocks = markdownToDocxBlocks(markdown, { locale });
  const title = opts.title.trim();
  const first = blocks[0];
  if (first?.type === 'heading' && first.level === 1 && (!title || isDuplicateLeadingHeading(first.text, title))) {
    blocks = blocks.slice(1);
  }
  const resolvedTitle = title || (first?.type === 'heading' ? first.text : '');
  if (opts.template === 'handout') {
    // 康奈尔讲义版式：Markdown 一级标题被文档主标题占用，正文节标题整体上提一级作为左栏线索锚点
    const minLevel = Math.min(
      ...blocks.filter((b): b is Extract<DocxBlock, { type: 'heading' }> => b.type === 'heading').map((b) => b.level),
    );
    if (Number.isFinite(minLevel) && minLevel > 1) {
      const shift = minLevel - 1;
      blocks = blocks.map((b) => (b.type === 'heading' ? { ...b, level: b.level - shift } : b));
    }
    return {
      formatVersion: 2,
      layout: 'cornell',
      locale,
      labels,
      title: resolvedTitle,
      template: 'handout',
      ...(opts.subtitle ? { subtitle: opts.subtitle } : {}),
      ...(opts.date ? { date: opts.date } : {}),
      blocks,
    };
  }
  return {
    formatVersion: 2,
    layout: 'standard',
    locale,
    labels,
    title: resolvedTitle,
    ...(opts.subtitle ? { subtitle: opts.subtitle } : {}),
    ...(opts.date ? { date: opts.date } : {}),
    blocks,
  };
}
