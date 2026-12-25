// Pure Markdown archive parsing, frontmatter/comment extraction, layout stripping,
// export rendering, README formatting, entry classification, and timestamp comparison.
const randomUUID = () => globalThis.crypto.randomUUID();
import { fromMarkdown } from 'mdast-util-from-markdown';
import { civilTime, nowEpochNanos, parseRfc3339, toRfc3339, ymd } from '../../../../platform/time/index.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import {
  isUnsafeArchiveRelative,
  sanitizeFilename,
  yamlQuote,
  type ExportNote,
} from '../../repository/export-common.ts';
import {
  deriveMarkdownNoteTitle,
  isValidFrontmatterNoteId,
  parseMarkdownFrontmatter,
  splitLeadingHeading,
  type FrontmatterPropValue,
} from '../import-markdown.ts';
import { marker, roots } from '../structure.ts';

export interface ParsedMarkdown {
  id: string;
  explicit_id?: string | null;
  title: string;
  tags: string[];
  props?: Record<string, FrontmatterPropValue>;
  has_explicit_title?: boolean;
  created_at: string;
  updated_at: string;
  is_favorite: boolean;
  folder_path: string | null;
  body: string;
}

export function parseMarkdownExport(content: string): ParsedMarkdown {
  const fm = parseMarkdownFrontmatter(content);
  if (fm.hasFrontmatter) {
    const explicitId = fm.id !== null && isValidFrontmatterNoteId(fm.id) ? fm.id : null;
    const id = explicitId ?? randomUUID();
    const createdAt = fm.createdAt !== null && fm.createdAt.length > 0 ? fm.createdAt : toRfc3339();
    const updatedAt = fm.updatedAt !== null && fm.updatedAt.length > 0 ? fm.updatedAt : createdAt;
    const hasExplicitTitle = fm.title !== null && rustTrim(fm.title).length > 0;
    const title = hasExplicitTitle ? (fm.title as string) : '未命名笔记';
    return {
      id,
      explicit_id: explicitId,
      title,
      tags: fm.tags,
      ...(Object.keys(fm.props).length > 0 ? { props: fm.props } : {}),
      has_explicit_title: hasExplicitTitle,
      created_at: createdAt,
      updated_at: updatedAt,
      is_favorite: fm.isFavorite === true,
      folder_path: fm.folderPath,
      body: rustTrim(fm.body),
    };
  }

  const raw = content.startsWith('\ufeff') ? content.slice(1) : content;
  let rawId = '';
  let createdAt = '';
  let updatedAt = '';
  let isFavorite = false;
  let tags: string[] = [];
  let title = '未命名笔记';
  let hasExplicitTitle = false;
  const folderPath: string | null = null;
  const lines = raw.split(/\r?\n/);
  let contentStart = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = rustTrim(lines[index] as string);
    const strip = (prefix: string) => trimmed.startsWith(prefix)
      ? rustTrim(trimmed.slice(prefix.length).replace(/-->$/, '')) : '';
    if (trimmed.startsWith('<!-- Note ID:')) rawId = strip('<!-- Note ID:');
    else if (trimmed.startsWith('<!-- Created:')) createdAt = strip('<!-- Created:');
    else if (trimmed.startsWith('<!-- Updated:')) updatedAt = strip('<!-- Updated:');
    else if (trimmed.startsWith('<!-- Favorite:')) isFavorite = strip('<!-- Favorite:') === 'true';
    else if (trimmed.startsWith('<!-- Tags:')) {
      tags = strip('<!-- Tags:').split(',').map((tag) => rustTrim(tag)).filter((tag) => tag.length > 0);
    } else if (trimmed.startsWith('# ') && !trimmed.startsWith('<!--')) {
      title = trimmed.slice(2);
      hasExplicitTitle = rustTrim(title).length > 0;
      contentStart = index;
      break;
    } else if (trimmed.length > 0) {
      contentStart = index;
      break;
    }
  }
  const explicitId = rawId.length > 0 && isValidFrontmatterNoteId(rawId) ? rawId : null;
  const id = explicitId ?? randomUUID();
  if (createdAt.length === 0) createdAt = toRfc3339();
  if (updatedAt.length === 0) updatedAt = createdAt;
  const body = rustTrim(lines.slice(contentStart).join('\n'));
  return {
    id,
    explicit_id: explicitId,
    title,
    tags,
    has_explicit_title: hasExplicitTitle,
    created_at: createdAt,
    updated_at: updatedAt,
    is_favorite: isFavorite,
    folder_path: folderPath,
    body,
  };
}

export function resolveImportedMarkdownTitleAndBody(
  entryName: string,
  parsed: ParsedMarkdown,
  hasManifest: boolean,
): { title: string; body: string } {
  let body = parsed.body;
  let title = parsed.title;
  if (!hasManifest) {
    if (parsed.has_explicit_title) {
      const leading = splitLeadingHeading(body);
      if (leading !== null && leading[0] === title) {
        body = leading[1];
      }
    } else {
      title = deriveMarkdownNoteTitle(entryName);
    }
  } else if (!parsed.has_explicit_title) {
    title = deriveMarkdownNoteTitle(entryName);
  }
  return { title, body };
}

/** Remove layout wrappers only from validated root containers. */
export function plainMarkdown(content: string): string {
  const removals: Array<[number, number]> = [];
  for (const root of roots(content)) {
    const text = content.slice(root.start, root.end);
    if (marker(text) !== null) {
      removals.push([root.start, root.end]);
      continue;
    }
    if (!root.columns) continue;
    const tree = fromMarkdown(text) as unknown as {
      children: Array<{ type: string; position?: { start: { offset?: number }; end: { offset?: number } } }>;
    };
    for (const node of tree.children) {
      if (node.type !== 'paragraph' || node.position === undefined) continue;
      const start = node.position.start.offset;
      const end = node.position.end.offset;
      if (start === undefined || end === undefined) continue;
      const line = text.slice(start, end).replace(/[\n\r]+$/, '');
      if (line.startsWith(':::ds-columns{')
        || line === ':::column' || line === ':::end-column' || line === ':::end-ds-columns') {
        removals.push([root.start + start, root.start + end]);
      }
    }
  }
  let result = content;
  for (const [start, end] of removals.sort((a, b) => b[0] - a[0])) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

export function parseUtcEpochNanos(raw: string): bigint | null {
  const trimmed = rustTrim(raw);
  if (trimmed.length === 0) return null;
  const rfc = parseRfc3339(trimmed);
  if (rfc !== null) return rfc.epochNanos;
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) return BigInt(Math.trunc(ms)) * 1_000_000n;
  return null;
}

export function isIncomingNotNewer(incomingUpdatedAt: string, existingUpdatedAt: string): boolean {
  const incomingNanos = parseUtcEpochNanos(incomingUpdatedAt);
  const existingNanos = parseUtcEpochNanos(existingUpdatedAt);
  if (incomingNanos !== null && existingNanos !== null) {
    return incomingNanos <= existingNanos;
  }
  if (incomingNanos === null && existingNanos !== null) {
    return true;
  }
  return incomingUpdatedAt <= existingUpdatedAt;
}

export function isSkippedArchiveSystemEntry(entryName: string): boolean {
  const normalized = entryName.replaceAll('\\', '/');
  if (isUnsafeArchiveRelative(normalized)) return true;
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith('.')) return true;
    if (segment === '__MACOSX' || segment === '_versions' || segment === '_preferences') return true;
  }
  return false;
}

export function isImportableMarkdownEntry(entryName: string, hasManifest: boolean): boolean {
  if (isSkippedArchiveSystemEntry(entryName)) return false;
  const normalized = entryName.replaceAll('\\', '/');
  if (hasManifest && normalized === 'README.md') return false;
  const lower = normalized.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

export function deriveArchiveEntryFolderPath(
  entryName: string,
  stripLeadingNotesDir: boolean,
): string | null {
  const normalized = entryName.replaceAll('\\', '/');
  const segments = normalized.split('/').filter((seg) => seg.length > 0);
  if (segments.length <= 1) return null;
  const folderSegments = stripLeadingNotesDir && segments[0] === 'notes'
    ? segments.slice(1, -1)
    : segments.slice(0, -1);
  return folderSegments.length > 0 ? folderSegments.join('/') : null;
}

export function buildMarkdownPath(
  folderPath: string | undefined,
  safeTitle: string,
  id: string,
): string {
  const segments = ['notes'];
  if (folderPath !== undefined && folderPath.length > 0) {
    for (const segment of folderPath.split('/')) {
      const safe = sanitizeFilename(segment);
      if (safe.length > 0) segments.push(safe);
    }
  }
  segments.push(safeTitle.length === 0 ? `${id}.md` : `${safeTitle}_${id}.md`);
  return segments.join('/');
}

export function renderMarkdownNote(note: ExportNote, folderPath: string | undefined): string {
  let out = '---\n';
  out += `id: ${note.id}\n`;
  out += `title: ${yamlQuote(note.title)}\n`;
  out += `created: ${note.created_at}\n`;
  out += `updated: ${note.updated_at}\n`;
  if (note.is_favorite) out += 'favorite: true\n';
  if (folderPath !== undefined) out += `folder: ${yamlQuote(folderPath)}\n`;
  if (note.tags.length > 0) {
    out += 'tags:\n';
    for (const tag of note.tags) out += `  - ${yamlQuote(tag)}\n`;
  }
  out += '---\n\n';
  out += plainMarkdown(note.content_md);
  return out;
}

export function buildExportReadme(
  noteCount: number,
  attachmentCount: number,
  singleTitle: string | null,
): string {
  const exportedAt = civilTime(nowEpochNanos(), false);
  const two = (value: number): string => String(value).padStart(2, '0');
  const exportedAtText = `${ymd(exportedAt)} ${two(exportedAt.hour)}:${two(exportedAt.minute)}:${two(exportedAt.second)}`;
  if (singleTitle === null) {
    return `# 笔记导出\n\n导出时间：${exportedAtText}\n导出格式：统一 ZIP 格式（Markdown + 元数据）\n`
      + `笔记数量：${noteCount}\n附件数量：${attachmentCount}\n\n`
      + '## 目录结构\n\n- `notes/` 目录：`.md` 笔记文件（YAML frontmatter + 正文）\n'
      + '- `_preferences/` 目录：偏好设置（可选）\n'
      + '- `_versions/documents.json`：完整文档与所选版本历史\n'
      + '- `assets/` 目录：附件文件（笔记正文中的 `notes_assets/<x>` 对应归档内 `assets/<x>`）\n\n'
      + '## 跨软件兼容性\n\n本备份格式兼容常见 Markdown 编辑器。\n'
      + '解压后即可查看笔记内容。\n以下划线 `_` 开头的目录为应用专用元数据，可安全忽略。\n';
  }
  return `# 笔记导出\n\n导出时间：${exportedAtText}\n导出格式：统一 ZIP 格式（单条笔记）\n`
    + `笔记标题：${singleTitle}\n附件数量：${attachmentCount}\n\n`
    + '## 目录结构\n\n- `notes/` 目录：笔记文件\n'
    + '- `_versions/documents.json`：完整文档与所选版本历史\n'
    + '- `assets/` 目录：附件文件（笔记正文中的 `notes_assets/<x>` 对应归档内 `assets/<x>`）\n\n'
    + '## 跨软件兼容性\n\n本备份格式兼容常见 Markdown 编辑器。\n';
}

export const EXPORTABLE_VFS_IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

export const EXPORTABLE_VFS_IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif',
]);

export const MAX_VFS_EXPORT_IMAGE_BYTES = 50 * 1024 * 1024;

export function inferWhitelistedVfsImageExt(
  fileNameOrRel: string,
  mimeType: string | null,
): string | null {
  const normalizedMime = typeof mimeType === 'string' ? rustTrim(mimeType).toLowerCase() : '';
  if (EXPORTABLE_VFS_IMAGE_EXT_BY_MIME[normalizedMime] !== undefined) {
    return EXPORTABLE_VFS_IMAGE_EXT_BY_MIME[normalizedMime]!;
  }
  const clean = fileNameOrRel.replaceAll('\\', '/');
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return null;
  const ext = clean.slice(dot + 1).toLowerCase();
  return EXPORTABLE_VFS_IMAGE_EXTS.has(ext) ? ext : null;
}
