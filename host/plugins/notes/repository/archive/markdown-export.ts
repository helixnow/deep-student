// Pure export-only Markdown layout stripping, note rendering, README
// formatting, and VFS image extension whitelisting for archive export.
import { fromMarkdown } from 'mdast-util-from-markdown';
import { civilTime, nowEpochNanos, ymd } from '../../../../platform/time/index.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { marker, roots } from '../../src/structure.ts';
import {
  sanitizeFilename,
  yamlQuote,
  type ExportNote,
} from '../export-common.ts';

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

export const LARGE_MARKDOWN_AST_THRESHOLD_CHARS = 256 * 1024;

export function hasNoteStructureTokens(content: string): boolean {
  return content.includes('<!-- ds:')
    || content.includes(':::ds-columns')
    || content.includes(':::column')
    || content.includes(':::end-column')
    || content.includes(':::end-ds-columns');
}

function isColumnWrapperLine(trimmed: string): boolean {
  return trimmed.startsWith(':::ds-columns{')
    || trimmed === ':::column'
    || trimmed === ':::end-column'
    || trimmed === ':::end-ds-columns';
}

function updateFenceState(trimmedStart: string, fenceChar: string | null, fenceLen: number): {
  fenceChar: string | null;
  fenceLen: number;
  toggled: boolean;
} {
  const ch = trimmedStart[0];
  if (ch !== '`' && ch !== '~') return { fenceChar, fenceLen, toggled: false };
  let count = 0;
  while (count < trimmedStart.length && trimmedStart[count] === ch) count += 1;
  if (count < 3) return { fenceChar, fenceLen, toggled: false };
  if (fenceChar === null) {
    if (ch === '`' && trimmedStart.slice(count).includes('`')) return { fenceChar, fenceLen, toggled: false };
    return { fenceChar: ch, fenceLen: count, toggled: true };
  }
  if (fenceChar === ch && count >= fenceLen && trimmedStart.slice(count).trim().length === 0) {
    return { fenceChar: null, fenceLen: 0, toggled: true };
  }
  return { fenceChar, fenceLen, toggled: false };
}

export function scanLargeMarkdownFormat(content: string): { stable: boolean; columns: boolean } {
  let stable = false;
  let columns = false;
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let offset = 0;
  while (offset < content.length) {
    const nl = content.indexOf('\n', offset);
    const end = nl === -1 ? content.length : nl;
    const rawLine = content.slice(offset, end).replace(/\r$/, '');
    offset = nl === -1 ? content.length : nl + 1;
    const trimmedStart = rawLine.trimStart();
    const fence = updateFenceState(trimmedStart, fenceChar, fenceLen);
    fenceChar = fence.fenceChar;
    fenceLen = fence.fenceLen;
    if (fence.toggled || fenceChar !== null) continue;
    if (trimmedStart.startsWith('>')) continue;
    const trimmed = trimmedStart.trimEnd();
    if (marker(trimmed) !== null) stable = true;
    else if (trimmed === ':::ds-columns{version=1 layout=equal}' || trimmed === ':::ds-columns{version=1 layout=cornell}') {
      columns = true;
    }
  }
  return { stable, columns };
}

function plainMarkdownForExport(content: string): string {
  if (!hasNoteStructureTokens(content)) return content;
  if (content.length <= LARGE_MARKDOWN_AST_THRESHOLD_CHARS) return plainMarkdown(content);
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let offset = 0;
  while (offset < content.length) {
    const nl = content.indexOf('\n', offset);
    const nextOffset = nl === -1 ? content.length : nl + 1;
    const rawSegment = content.slice(offset, nextOffset);
    offset = nextOffset;
    const lineNoEol = rawSegment.replace(/[\r\n]+$/, '');
    const trimmedStart = lineNoEol.trimStart();
    const fence = updateFenceState(trimmedStart, fenceChar, fenceLen);
    fenceChar = fence.fenceChar;
    fenceLen = fence.fenceLen;
    if (!fence.toggled && fenceChar === null && !trimmedStart.startsWith('>')) {
      const trimmed = trimmedStart.trimEnd();
      if (marker(trimmed) !== null || isColumnWrapperLine(trimmed)) continue;
    }
    kept.push(rawSegment);
  }
  return kept.join('');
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
  out += plainMarkdownForExport(note.content_md);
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

const EXPORTABLE_VFS_IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

const EXPORTABLE_VFS_IMAGE_EXTS = new Set([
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
