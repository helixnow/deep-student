// notes_exporter.rs: shared archive constants, error types, domain contracts,
// path-safety guards, and asset text/props remappers (zero `../src/` imports).
import { join, resolve, sep } from '../../../platform/util/path.ts';
import type { NoteFormat, NoteRevision } from '../../../../contracts/ipc/generated/L10-notes.ts';
import { isRustWhitespace, rustTrim, truncateUtf8 } from '../../../platform/util/index.ts';

export const SCHEMA_VERSION = 3;
export const MAX_IMPORT_TEXT_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_ARCHIVE_TEXT_BYTES = 256 * 1024 * 1024;
export const MAX_IMPORT_ARCHIVE_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 20_000;

export class NotesExporterError extends Error {
  readonly kind: 'validation' | 'filesystem' | 'database' | 'internal';
  constructor(kind: 'validation' | 'filesystem' | 'database' | 'internal', message: string) {
    super(message);
    this.kind = kind;
  }
}

export function validation(message: string): never {
  throw new NotesExporterError('validation', message);
}
export function filesystem(message: string): never {
  throw new NotesExporterError('filesystem', message);
}
export function database(message: string): never {
  throw new NotesExporterError('database', message);
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ------------------------------------------------------------------ archive types

export interface ManifestPreference {
  key: string;
  file: string;
  bytes: number;
}

export interface Manifest {
  schema_version: number;
  exported_at: string;
  app_version: string;
  note_count: number;
  attachment_count: number;
  version_count: number;
  preferences: ManifestPreference[];
  subjects: unknown[];
}

export interface ExportRelation {
  id: string;
  block_id: string | null;
  relation_type: string;
  resource_id: string;
  locator: unknown;
  invalidated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExportNote {
  id: string;
  title: string;
  content_md: string;
  tags: string[];
  created_at: string;
  updated_at: string;
  is_favorite: boolean;
  attachments: unknown[];
  props: unknown | null;
  format: NoteFormat | null;
  resource_id: string | null;
  relations: ExportRelation[];
}

export interface DocumentArchive {
  notes?: ExportNote[];
  revisions?: NoteRevision[];
  note_files: string[];
  revision_files: string[];
}

export interface AttachmentInternal {
  relative_path: string;
  absolute_path: string;
  inline_bytes?: Uint8Array;
}

export interface SubjectBundle {
  notes: ExportNote[];
  attachments: AttachmentInternal[];
  preferences: Map<string, unknown>;
  revisions: NoteRevision[];
}

// ------------------------------------------------------------------ pure helpers

export function slugifySubject(subject: string): string {
  let out = '';
  for (const ch of subject) {
    if (/[A-Za-z0-9]/.test(ch)) out += ch.toLowerCase();
    else if (ch === ' ' || ch === '-' || ch === '_') {
      if (!out.endsWith('_')) out += '_';
    } else if (/^[\x00-\x7f]$/.test(ch)) {
      if (!out.endsWith('_')) out += '_';
    } else out += '_';
  }
  const trimmed = out.replace(/^_+|_+$/g, '');
  return trimmed.length === 0 ? 'subject' : trimmed;
}

export function yamlQuote(value: string): string {
  if (value.length === 0) return '""';
  const needs = [':', '#', '{', '}', '[', ']', "'", '"', '&', '*', '!', '|', '>', '%', '@', '`']
    .some((token) => value.includes(token))
    || value.startsWith(' ') || value.endsWith(' ')
    || value.startsWith('-') || value.startsWith('?');
  if (!needs) return value;
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function stripYamlQuotes(value: string): string {
  const trimmed = rustTrim(value);
  if (trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll('\\\\', '\\');
  }
  return trimmed;
}

export function sanitizePrefKey(key: string): string {
  let out = '';
  for (const ch of key) out += /[A-Za-z0-9]/.test(ch) ? ch.toLowerCase() : '_';
  return out;
}

export function sanitizeFilename(name: string): string {
  let out = '';
  for (const ch of name) {
    if (/[A-Za-z0-9\-_ ]/.test(ch)) out += ch;
    else if (isRustWhitespace(ch.codePointAt(0)!)) {
      if (!out.endsWith('_')) out += '_';
    } else if (!/^[\x00-\x7f]$/.test(ch)) out += ch;
    else if (!out.endsWith('_')) out += '_';
  }
  const trimmed = out.replace(/^_+|_+$/g, '');
  // Rust truncates at a UTF-8 boundary to at most 100 *bytes*.
  return truncateUtf8(trimmed, 100);
}

export function stripNotesAssetsPrefix(path: string): string | null {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = normalized.split('/');
  if (parts[0] !== 'notes_assets' || parts.length < 2) return null;
  const rest = parts.slice(1).join('/');
  return rest.length === 0 ? null : rest;
}

export function isPathTraversal(path: string): boolean {
  const normalized = path.replaceAll('\\', '/');
  if (normalized.startsWith('/')) return true;
  if (/^[A-Za-z]:/.test(normalized)) return true;
  return normalized.split('/').includes('..');
}

export function isUnsafeArchiveRelative(path: string): boolean {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return true;
  const normalized = path.replaceAll('\\', '/');
  if (normalized.length === 0) return true;
  if (normalized.startsWith('/') || normalized.startsWith('//')) return true;
  const first = normalized.split('/')[0] ?? '';
  if (first.length >= 2 && first[1] === ':') return true;
  if (isPathTraversal(normalized)) return true;
  for (const segment of normalized.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') return true;
  }
  return false;
}

export function resolveSafePathUnder(base: string, relative: string): string | null {
  if (isUnsafeArchiveRelative(relative)) return null;
  const parts = relative.replaceAll('\\', '/').split('/').filter((part) => part.length > 0 && part !== '.');
  const resolved = resolve(base, ...parts);
  const normalizedBase = resolve(base);
  if (resolved !== normalizedBase && !resolved.startsWith(`${normalizedBase}${sep}`)) return null;
  return resolved;
}

export function resolveImportAttachmentDiskPath(
  assetsBaseDir: string,
  relativePath: string,
): string | null {
  const normalized = relativePath.replaceAll('\\', '/');
  const under = normalized.startsWith('notes_assets/') ? normalized.slice('notes_assets/'.length) : null;
  if (under === null || isUnsafeArchiveRelative(under)) return null;
  const notesRoot = join(assetsBaseDir, 'notes_assets');
  const disk = resolveSafePathUnder(notesRoot, under);
  if (disk === null || !resolve(disk).startsWith(`${resolve(assetsBaseDir)}${sep}`)) return null;
  return disk;
}

function collectStringsFromProps(props: unknown, visit: (value: string) => void): void {
  if (typeof props === 'string') {
    visit(props);
  } else if (Array.isArray(props)) {
    for (const value of props) collectStringsFromProps(value, visit);
  } else if (props !== null && typeof props === 'object') {
    for (const value of Object.values(props as Record<string, unknown>)) {
      collectStringsFromProps(value, visit);
    }
  }
}

export function extractNoteAssetPaths(content: string): Set<string> {
  const result = new Set<string>();
  for (const matched of content.matchAll(/notes_assets[/\\][^\s\)\]\[\}"'<>]+/g)) {
    const normalized = matched[0].replaceAll('\\', '/');
    if (isPathTraversal(normalized)) continue;
    const stripped = stripNotesAssetsPrefix(normalized);
    if (stripped === null) continue;
    result.add(normalized);
  }
  return result;
}

export function collectPropsAssets(props: unknown, paths: Set<string>): void {
  collectStringsFromProps(props, (text) => {
    for (const path of extractNoteAssetPaths(text)) paths.add(path);
  });
}

export function extractVfsImageUris(content: string): Set<string> {
  const result = new Set<string>();
  for (const matched of content.matchAll(/vfs:\/\/[A-Za-z0-9._-]{1,128}/gi)) {
    const uri = matched[0];
    const nextChar = content[matched.index! + uri.length] ?? '';
    if (nextChar === '/' || nextChar === '\\') continue;
    result.add(uri);
  }
  return result;
}

export function collectPropsVfsImageUris(props: unknown, uris: Set<string>): void {
  collectStringsFromProps(props, (text) => {
    for (const uri of extractVfsImageUris(text)) uris.add(uri);
  });
}

/** Collects referenced `notes_assets/...` paths (and optionally `vfs://` image URIs) across notes and revisions. */
export function collectArchiveReferencedAssets(
  notes: readonly ExportNote[],
  revisions: readonly NoteRevision[],
  options?: { readonly includeVfsUris?: boolean },
): { noteAssetPaths: Set<string>; vfsImageUris: Set<string> } {
  const includeVfsUris = options?.includeVfsUris ?? true;
  const noteAssetPaths = new Set<string>();
  const vfsImageUris = new Set<string>();
  for (const note of notes) {
    for (const path of extractNoteAssetPaths(note.content_md)) noteAssetPaths.add(path);
    collectPropsAssets(note.props, noteAssetPaths);
    if (includeVfsUris) {
      for (const uri of extractVfsImageUris(note.content_md)) vfsImageUris.add(uri);
      collectPropsVfsImageUris(note.props, vfsImageUris);
    }
  }
  for (const revision of revisions) {
    for (const path of extractNoteAssetPaths(revision.content_md)) noteAssetPaths.add(path);
    collectPropsAssets(revision.props, noteAssetPaths);
    if (includeVfsUris) {
      for (const uri of extractVfsImageUris(revision.content_md)) vfsImageUris.add(uri);
      collectPropsVfsImageUris(revision.props, vfsImageUris);
    }
    for (const ref of revision.asset_refs) {
      if (ref.kind === 'notes_asset') noteAssetPaths.add(ref.value.replaceAll('\\', '/'));
    }
  }
  return { noteAssetPaths, vfsImageUris };
}

export function remapAssetText(text: string, paths: ReadonlyMap<string, string>): string {
  const keys = [...paths.keys()].sort((a, b) => b.length - a.length);
  let result = '';
  let offset = 0;
  while (offset < text.length) {
    const remaining = text.slice(offset);
    let found: [number, string] | null = null;
    for (const key of keys) {
      const variants = [key, key.replaceAll('/', '\\'), key.replaceAll(' ', '%20')];
      for (const variant of variants) {
        if (!remaining.startsWith(variant)) continue;
        const next = remaining.slice(variant.length).charAt(0);
        if (next.length === 0 || /\s/.test(next) || ")]}\"'<>?,#".includes(next)) {
          found = [variant.length, paths.get(key) as string];
          break;
        }
      }
      if (found !== null) break;
    }
    if (found !== null) {
      result += found[1];
      offset += found[0];
    } else {
      const ch = String.fromCodePoint(remaining.codePointAt(0) as number);
      result += ch;
      offset += ch.length;
    }
  }
  return result;
}

export function remapProps(props: unknown, paths: ReadonlyMap<string, string>): unknown {
  if (typeof props === 'string') return remapAssetText(props, paths);
  if (Array.isArray(props)) return props.map((value) => remapProps(value, paths));
  if (props !== null && typeof props === 'object') {
    return Object.fromEntries(Object.entries(props as Record<string, unknown>)
      .map(([key, value]) => [key, remapProps(value, paths)]));
  }
  return props;
}
