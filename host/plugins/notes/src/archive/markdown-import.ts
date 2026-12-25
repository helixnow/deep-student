// Pure import-only Markdown frontmatter/comment parsing, archive entry
// classification, folder path derivation, and UTC timestamp comparison.
const randomUUID = () => globalThis.crypto.randomUUID();
import { parseRfc3339, toRfc3339 } from '../../../../platform/time/index.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { isUnsafeArchiveRelative } from '../../repository/export-common.ts';
import {
  deriveMarkdownNoteTitle,
  isValidFrontmatterNoteId,
  parseMarkdownFrontmatter,
  splitLeadingHeading,
  type FrontmatterPropValue,
} from '../import-markdown.ts';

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

function parseUtcEpochNanos(raw: string): bigint | null {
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
