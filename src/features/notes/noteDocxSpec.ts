/**
 * 笔记 Markdown → DOCX spec（后端 `generate_docx_from_spec` 的输入）。纯函数，便于单测。
 *
 * - 标题 / 段落 / 列表 / 表格 / 代码 / 引用（→ note 段）/ 分隔线（→ pagebreak）/ 图片（→ image 块，
 *   图注取紧随其后的整段斜体，或图片 alt）；表格前的整段加粗视为表名。
 * - 图片 src 原样下发：`notes_assets/…` 由后端在应用数据目录内解析，`data:` 直接内嵌，
 *   远程图片后端不联网，退化为占位文字。
 * - 外部链接保留 `[text](https://...)` 格式交由后端渲染原生超链接；
 *   媒体与本地资源锚点（`[媒体@id:mm:ss]`、`pdfref://`、`media://` 等）转为人类可读出处文字。
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type { RootContent as Content, Root, PhrasingContent, Paragraph, List, Table, Image } from 'mdast';
import { escapeCurrencyDollarsForMath } from '@/components/crepe/crepeMarkdownSanitizer';

export type DocxTemplate = 'default' | 'handout';

export type DocxBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string; role?: 'note' | 'caption'; bold?: boolean }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; rows: string[][]; header?: boolean; caption?: string }
  | { type: 'code'; text: string }
  | { type: 'math'; text: string }
  | { type: 'image'; src?: string; data?: string; caption?: string; alt?: string }
  | { type: 'pagebreak' };

export interface DocxSpec {
  title: string;
  template?: 'handout';
  subtitle?: string;
  date?: string;
  blocks: DocxBlock[];
}

const MEDIA_ANCHOR_RE = /\[媒体@([^\]:\s]+):((?:\d+:)?\d{1,2}:\d{2})\]/g;
const PDF_ANCHOR_RE = /\[PDF@([^\]:\s]+):(\d+(?:-\d+)?)\]/g;
const FRONT_MATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;
const OPAQUE_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i;

export function stripFrontMatter(markdown: string): string {
  return markdown.replace(FRONT_MATTER_RE, '');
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

function formatLocalResourceLink(label: string, url: string): string {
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
    details.push(`来源：${sourceId}`);
  }

  if (kind === 'pdf') {
    const pageRaw = params.get('page') ?? params.get('p');
    const pageNum = pageRaw ? Number.parseInt(pageRaw, 10) : NaN;
    if (Number.isFinite(pageNum) && pageNum > 0) {
      const hasPageInLabel = /第\s*\d+\s*页|\bp\.?\s*\d+\b|\bpage\s*\d+\b/i.test(label);
      if (!hasPageInLabel) details.push(`第 ${pageNum} 页`);
    }
  } else if (kind === 'media') {
    const timeRaw = params.get('t') ?? params.get('time') ?? params.get('start');
    const ts = timeRaw ? formatSecondsAsTimestamp(timeRaw) : null;
    if (ts && !label.includes(ts)) {
      details.push(ts);
    }
  }

  if (!label) {
    const fallbackKind = kind === 'pdf' ? 'PDF' : kind === 'media' ? '媒体' : '笔记';
    return details.length > 0 ? `[${fallbackKind} ${details.join(' · ')}]` : `[${fallbackKind}来源]`;
  }
  return details.length > 0 ? `${label}（${details.join(' · ')}）` : label;
}

function cleanText(text: string): string {
  return text
    .replace(MEDIA_ANCHOR_RE, (_match, rawId: string, timestamp: string) => {
      const source = formatReadableSourceId(rawId);
      return source ? `[媒体来源：${source} ${timestamp}]` : `[媒体片段 ${timestamp}]`;
    })
    .replace(PDF_ANCHOR_RE, (_match, rawId: string, pageRange: string) => {
      const source = formatReadableSourceId(rawId);
      return source ? `[PDF来源：${source} 第 ${pageRange} 页]` : `[PDF 第 ${pageRange} 页]`;
    })
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function phrasingText(nodes: PhrasingContent[]): string {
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
        break; // 图片单独成块
      case 'html':
        out += n.value.replace(/<[^>]+>/g, '');
        break;
      case 'link': {
        const label = phrasingText(n.children).trim();
        const url = (n.url ?? '').trim();
        if (/^https?:\/\//i.test(url)) {
          out += `[${label || url}](${url})`;
        } else {
          out += formatLocalResourceLink(label, url);
        }
        break;
      }
      default:
        if ((n as { type?: string }).type === 'inlineMath' && 'value' in n && typeof (n as { value?: unknown }).value === 'string') {
          out += `$${(n as { value: string }).value}$`;
        } else if ('value' in n && typeof (n as { value?: unknown }).value === 'string') {
          out += (n as { value: string }).value;
        } else if ('children' in n) {
          out += phrasingText((n as { children: PhrasingContent[] }).children);
        }
    }
  }
  return out;
}

function nodeText(node: Content): string {
  if ('children' in node && Array.isArray(node.children)) {
    const children = node.children as Content[];
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      return phrasingText(children as PhrasingContent[]);
    }
    return children.map(nodeText).filter(Boolean).join('\n');
  }
  return 'value' in node && typeof node.value === 'string' ? node.value : '';
}

function collectImages(nodes: PhrasingContent[], out: Image[] = []): Image[] {
  for (const n of nodes) {
    if (n.type === 'image') out.push(n);
    else if ('children' in n) collectImages((n as { children: PhrasingContent[] }).children, out);
  }
  return out;
}

/** 整段只有一个强调/加粗子节点（允许首尾空白文本） */
function soleWrapped(p: Paragraph, type: 'emphasis' | 'strong'): string | null {
  const meaningful = p.children.filter((c) => !(c.type === 'text' && !c.value.trim()));
  if (meaningful.length !== 1 || meaningful[0].type !== type) return null;
  return cleanText(phrasingText(meaningful[0].children));
}

function imageBlock(img: Image): DocxBlock {
  const src = img.url ?? '';
  const alt = (img.alt ?? '').trim();
  const base = src.startsWith('data:') ? { data: src } : { src };
  return { type: 'image', ...base, ...(alt ? { alt } : {}) };
}

function listItems(list: List, depth = 0): string[] {
  const items: string[] = [];
  for (const item of list.children) {
    const parts: string[] = [];
    for (const child of item.children) {
      if (child.type === 'list') continue;
      const text = cleanText(nodeText(child));
      if (text) parts.push(text);
    }
    const checkbox = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
    if (parts.length) items.push(`${'    '.repeat(depth)}${depth > 0 ? '– ' : ''}${checkbox}${parts.join(' ')}`);
    for (const child of item.children) {
      if (child.type === 'list') items.push(...listItems(child, depth + 1));
    }
  }
  return items;
}

function tableRows(table: Table): string[][] {
  return table.children.map((row) => row.children.map((cell) => cleanText(nodeText(cell))));
}

export function markdownToDocxBlocks(markdown: string): DocxBlock[] {
  const tree = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .parse(escapeCurrencyDollarsForMath(stripFrontMatter(markdown))) as Root;
  const blocks: DocxBlock[] = [];
  const nodes = tree.children as Content[];

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    switch (node.type) {
      case 'heading': {
        const text = cleanText(nodeText(node));
        if (text) blocks.push({ type: 'heading', level: node.depth, text });
        break;
      }
      case 'paragraph': {
        const images = collectImages(node.children);
        const next = nodes[i + 1];
        // 表名：整段加粗 + 紧跟表格
        const strong = soleWrapped(node, 'strong');
        if (strong && next?.type === 'table') {
          blocks.push({ type: 'table', rows: tableRows(next), header: true, caption: strong });
          i++;
          break;
        }
        const text = cleanText(phrasingText(node.children));
        if (text) blocks.push({ type: 'paragraph', text });
        if (images.length) {
          const imgBlocks = images.map(imageBlock);
          // 图注：紧随其后的整段斜体
          const caption = next?.type === 'paragraph' ? soleWrapped(next, 'emphasis') : null;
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
        const text = cleanText(nodeText(node));
        if (text) blocks.push({ type: 'paragraph', role: 'note', text });
        break;
      }
      case 'list': {
        const items = listItems(node);
        if (items.length) blocks.push({ type: 'list', ordered: node.ordered === true, items });
        break;
      }
      case 'table':
        blocks.push({ type: 'table', rows: tableRows(node), header: true });
        break;
      case 'code':
        blocks.push({ type: 'code', text: node.value });
        break;
      case 'math':
        blocks.push({ type: 'math', text: node.value });
        break;
      case 'thematicBreak':
        blocks.push({ type: 'pagebreak' });
        break;
      case 'html': {
        const text = cleanText(node.value.replace(/<[^>]+>/g, ''));
        if (text) blocks.push({ type: 'paragraph', text });
        break;
      }
      default: {
        const text = cleanText(nodeText(node));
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
 * 组装 spec。文档标题优先用笔记标题；正文首个一级标题与之相同或归一化等价则去重。
 */
export function markdownToDocxSpec(
  markdown: string,
  opts: { title: string; template: DocxTemplate; date?: string },
): DocxSpec {
  let blocks = markdownToDocxBlocks(markdown);
  const title = opts.title.trim();
  const first = blocks[0];
  if (first?.type === 'heading' && first.level === 1 && (!title || isDuplicateLeadingHeading(first.text, title))) {
    blocks = blocks.slice(1);
  }
  const resolvedTitle = title || (first?.type === 'heading' ? first.text : '');
  if (opts.template === 'handout') {
    // 讲义版式：Markdown 一级标题被文档标题占用，正文标题整体上提一级
    const minLevel = Math.min(
      ...blocks.filter((b): b is Extract<DocxBlock, { type: 'heading' }> => b.type === 'heading').map((b) => b.level),
    );
    if (Number.isFinite(minLevel) && minLevel > 1) {
      const shift = minLevel - 1;
      blocks = blocks.map((b) => (b.type === 'heading' ? { ...b, level: b.level - shift } : b));
    }
    return { title: resolvedTitle, template: 'handout', ...(opts.date ? { date: opts.date } : {}), blocks };
  }
  return { title: resolvedTitle, blocks };
}
