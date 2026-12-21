import { notesLog } from '../repository/log.ts';
import { notesLocalRuntime } from './local-runtime.ts';
import * as path from '../../../platform/util/path.ts';
import { lines, trim } from './markdown.ts';

function stripBom(content: string): string {
  return content.startsWith('\ufeff') ? content.slice(1) : content;
}

/** cmd/notes.rs:59-87; WHATWG decoders share encoding_rs's encoding labels. */
export function decodeMarkdownBytes(bytes: Uint8Array): [string, string] {
  const starts = (...prefix: number[]) => prefix.every((byte, i) => bytes[i] === byte);
  if (starts(0xef, 0xbb, 0xbf)) {
    try {
      return [stripBom(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(3))), 'UTF-8 BOM'];
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      // Invalid UTF-8 with a BOM falls through to the remaining encodings.
    }
  }
  for (const [prefix, encoding, label] of [
    [[0xff, 0xfe], 'utf-16le', 'UTF-16LE'], [[0xfe, 0xff], 'utf-16be', 'UTF-16BE'],
  ] as const) {
    if (starts(...prefix)) return [stripBom(new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes.subarray(2))), label];
  }
  try {
    return [stripBom(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)), 'UTF-8'];
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // Rust attempts GBK only after strict UTF-8 fails.
  }
  try {
    return [stripBom(new TextDecoder('gbk', { fatal: true, ignoreBOM: true }).decode(bytes)), 'GBK'];
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return [stripBom(new TextDecoder('gb18030', { ignoreBOM: true }).decode(bytes)), 'GB18030'];
  }
}

import {
  MAX_PROPS, MAX_PROP_KEY_CHARS, MAX_PROP_VALUE_CHARS, PROPS_RESERVED_KEYS,
} from '../repository/props.ts';
import { charCount, rustTrim } from '../../../platform/util/portable.ts';

const NOTION_HEX_SUFFIX_RE = /^(.+?)[\s_-]+[0-9a-fA-F]{32}$/;

function stripNotionHexSuffix(stem: string): string {
  const matched = NOTION_HEX_SUFFIX_RE.exec(stem);
  if (matched === null) return stem;
  const prefix = trim(matched[1] ?? '');
  return prefix.length > 0 ? prefix : stem;
}

export function deriveMarkdownNoteTitle(rawPath: string): string {
  // Rust Path::file_stem ignores trailing separators and treats dotfiles as stems.
  const normalized = path.normalize(rawPath);
  const base = path.basename(normalized);
  const rawStem = base === '.' || base === path.parse(normalized).root ? '' : trim(path.parse(base).name);
  const candidate = stripNotionHexSuffix(rawStem);
  return candidate || `导入笔记_${new Date().toISOString().slice(0, 19).replaceAll('-', '').replace('T', '_').replaceAll(':', '')}`;
}

export type FrontmatterPropValue = string | number | boolean;

export interface ParsedMarkdownFrontmatter {
  hasFrontmatter: boolean;
  id: string | null;
  title: string | null;
  tags: string[];
  props: Record<string, FrontmatterPropValue>;
  isFavorite: boolean | null;
  folderPath: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  body: string;
}

const FRONTMATTER_SYSTEM_KEYS = new Set([
  'id', 'created', 'created_at', 'updated', 'updated_at',
  'favorite', 'is_favorite', 'folder', 'folder_path', 'aliases', 'alias',
]);

function hasControlChar(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

const SAFE_FRONTMATTER_NOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidFrontmatterNoteId(value: string): boolean {
  return !hasControlChar(value) && SAFE_FRONTMATTER_NOTE_ID_RE.test(value);
}

function isSafeFrontmatterFolderPath(value: string): boolean {
  if (value.length === 0 || charCount(value) > 1000 || hasControlChar(value)) return false;
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('//') || /^[A-Za-z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  return !segments.includes('..');
}

function unquoteYamlScalar(raw: string): { text: string; quoted: boolean } {
  const trimmed = rustTrim(raw);
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return {
      text: trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll('\\\\', '\\'),
      quoted: true,
    };
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return {
      text: trimmed.slice(1, -1).replaceAll("''", "'"),
      quoted: true,
    };
  }
  return { text: trimmed, quoted: false };
}

function parseInlineYamlArray(raw: string): string[] | null {
  const trimmed = rustTrim(raw);
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = rustTrim(trimmed.slice(1, -1));
  if (inner.length === 0) return [];
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      const parsed = unquoteYamlScalar(current).text;
      if (parsed.length > 0) items.push(parsed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlScalar(current).text;
  if (tail.length > 0) items.push(tail);
  return items;
}

function normalizeTagItem(raw: string): string | null {
  let cleaned = rustTrim(unquoteYamlScalar(raw).text);
  if (cleaned.startsWith('#') && cleaned.length > 1) cleaned = rustTrim(cleaned.slice(1));
  if (cleaned.length === 0 || charCount(cleaned) > 100 || hasControlChar(cleaned)) return null;
  return cleaned;
}

function pushUniqueTags(target: string[], seen: Set<string>, candidates: readonly string[]): void {
  for (const candidate of candidates) {
    if (target.length >= 100) break;
    const normalized = normalizeTagItem(candidate);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    target.push(normalized);
  }
}

function parseScalarPropValue(raw: string): FrontmatterPropValue | null {
  const { text, quoted } = unquoteYamlScalar(raw);
  if (!quoted) {
    const lower = text.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    if (lower === 'null' || lower === '~' || text.length === 0) return null;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) {
      const num = Number(text);
      if (Number.isFinite(num) && (!Number.isInteger(num) || Number.isSafeInteger(num))) {
        return num;
      }
    }
  }
  if (text.length === 0 || charCount(text) > MAX_PROP_VALUE_CHARS || hasControlChar(text)) return null;
  return text;
}

/**
 * Parses optional YAML frontmatter (`--- ... ---`) at the top of a Markdown file,
 * extracting `tags`, `aliases`, title/folder/favorite metadata, and valid scalar `props`
 * while stripping the frontmatter header from the returned `body`.
 */
export function parseMarkdownFrontmatter(content: string): ParsedMarkdownFrontmatter {
  const strippedBom = stripBom(content);
  const emptyResult = (): ParsedMarkdownFrontmatter => ({
    hasFrontmatter: false,
    id: null,
    title: null,
    tags: [],
    props: {},
    isFavorite: null,
    folderPath: null,
    createdAt: null,
    updatedAt: null,
    body: strippedBom,
  });

  if (!/^---[ \t]*\r?\n/.test(strippedBom)) return emptyResult();
  const rawLines = strippedBom.split(/\r?\n/);

  let endIndex = -1;
  for (let i = 1; i < rawLines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(rawLines[i] ?? '')) {
      endIndex = i;
      break;
    }
  }
  if (endIndex < 0) return emptyResult();

  // Validate that the region is genuine YAML frontmatter rather than two Markdown `<hr>` lines.
  let activeBlockKey: string | null = null;
  let hasField = false;
  for (let i = 1; i < endIndex; i += 1) {
    const rawLine = rawLines[i] ?? '';
    const trimmed = rustTrim(rawLine);
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('-')) {
      if (activeBlockKey === null) return emptyResult();
      continue;
    }
    if (/^[ \t]+/.test(rawLine) && activeBlockKey !== null) {
      const nestedColon = trimmed.indexOf(':');
      if (nestedColon <= 0) return emptyResult();
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) return emptyResult();
    const keyCandidate = rustTrim(trimmed.slice(0, colon));
    if (keyCandidate.length === 0 || hasControlChar(keyCandidate)) return emptyResult();
    hasField = true;
    const rest = rustTrim(trimmed.slice(colon + 1));
    activeBlockKey = rest.length === 0 ? keyCandidate.toLowerCase() : null;
  }
  // A Markdown heading between rules also looks like a YAML comment.
  if (!hasField) return emptyResult();

  let id: string | null = null;
  let title: string | null = null;
  let isFavorite: boolean | null = null;
  let folderPath: string | null = null;
  let createdAt: string | null = null;
  let updatedAt: string | null = null;
  const tags: string[] = [];
  const seenTags = new Set<string>();
  const aliases: string[] = [];
  const props: Record<string, FrontmatterPropValue> = {};
  const seenPropKeys = new Set<string>();

  const setProp = (rawKey: string, value: FrontmatterPropValue | null): void => {
    if (value === null) return;
    if (Object.keys(props).length >= MAX_PROPS) return;
    const trimmedKey = rustTrim(rawKey);
    if (trimmedKey.length === 0 || charCount(trimmedKey) > MAX_PROP_KEY_CHARS || hasControlChar(trimmedKey)) return;
    const lowerKey = trimmedKey.toLowerCase();
    if ((PROPS_RESERVED_KEYS as readonly string[]).includes(lowerKey)) return;
    if (seenPropKeys.has(lowerKey)) {
      for (const existingKey of Object.keys(props)) {
        if (existingKey.toLowerCase() === lowerKey) delete props[existingKey];
      }
    } else {
      seenPropKeys.add(lowerKey);
    }
    props[trimmedKey] = value;
  };

  let currentListTarget: 'tags' | 'aliases' | 'ignore' | null = null;
  for (let i = 1; i < endIndex; i += 1) {
    const rawLine = rawLines[i] ?? '';
    const trimmed = rustTrim(rawLine);
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('-')) {
      const itemRaw = rustTrim(trimmed.replace(/^-+/, ''));
      if (currentListTarget === 'tags') {
        pushUniqueTags(tags, seenTags, [itemRaw]);
      } else if (currentListTarget === 'aliases') {
        const val = unquoteYamlScalar(itemRaw).text;
        if (val.length > 0 && !hasControlChar(val)) aliases.push(val);
      }
      continue;
    }
    if (/^[ \t]+/.test(rawLine) && currentListTarget !== null) {
      // Skip nested mapping properties inside non-scalar YAML blocks (`nested_obj:\n  child: 1`).
      continue;
    }
    currentListTarget = null;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const rawKey = rustTrim(trimmed.slice(0, colon));
    const lowerKey = rawKey.toLowerCase();
    let rawValue = rustTrim(trimmed.slice(colon + 1));
    // Strip unquoted inline YAML comment ` # ...`
    if (!rawValue.startsWith('"') && !rawValue.startsWith("'")) {
      const commentIdx = rawValue.indexOf(' #');
      if (commentIdx >= 0) rawValue = rustTrim(rawValue.slice(0, commentIdx));
    }

    if (lowerKey === 'tags' || lowerKey === 'tag') {
      if (rawValue.length === 0) {
        currentListTarget = 'tags';
      } else {
        const inlineArr = parseInlineYamlArray(rawValue);
        if (inlineArr !== null) {
          pushUniqueTags(tags, seenTags, inlineArr);
        } else {
          const unquoted = unquoteYamlScalar(rawValue).text;
          const parts = unquoted.split(/[,，]/).map((item) => rustTrim(item)).filter((item) => item.length > 0);
          pushUniqueTags(tags, seenTags, parts);
        }
      }
      continue;
    }

    if (lowerKey === 'aliases' || lowerKey === 'alias') {
      if (rawValue.length === 0) {
        currentListTarget = 'aliases';
      } else {
        const inlineArr = parseInlineYamlArray(rawValue);
        const items = inlineArr ?? unquoteYamlScalar(rawValue).text.split(/[,，]/);
        for (const item of items) {
          const val = unquoteYamlScalar(item).text;
          if (val.length > 0 && !hasControlChar(val)) aliases.push(val);
        }
      }
      continue;
    }

    if (rawValue.length === 0) {
      currentListTarget = 'ignore';
      continue;
    }

    const unquoted = unquoteYamlScalar(rawValue).text;
    if (lowerKey === 'id') {
      if (isValidFrontmatterNoteId(unquoted)) id = unquoted;
      continue;
    }
    if (lowerKey === 'title') {
      if (unquoted.length > 0 && charCount(unquoted) <= 500 && !hasControlChar(unquoted)) title = unquoted;
      continue;
    }
    if (lowerKey === 'created' || lowerKey === 'created_at') {
      if (unquoted.length > 0 && !hasControlChar(unquoted)) createdAt = unquoted;
      continue;
    }
    if (lowerKey === 'updated' || lowerKey === 'updated_at') {
      if (unquoted.length > 0 && !hasControlChar(unquoted)) updatedAt = unquoted;
      continue;
    }
    if (lowerKey === 'favorite' || lowerKey === 'is_favorite' || lowerKey === 'isfavorite') {
      if (unquoted.toLowerCase() === 'true') isFavorite = true;
      else if (unquoted.toLowerCase() === 'false') isFavorite = false;
      continue;
    }
    if (lowerKey === 'folder' || lowerKey === 'folder_path') {
      if (isSafeFrontmatterFolderPath(unquoted)) folderPath = unquoted;
      continue;
    }
    if (FRONTMATTER_SYSTEM_KEYS.has(lowerKey)) continue;
    if (parseInlineYamlArray(rawValue) !== null) {
      const arr = parseInlineYamlArray(rawValue) ?? [];
      const joined = arr.join(', ');
      if (joined.length > 0 && charCount(joined) <= MAX_PROP_VALUE_CHARS && !hasControlChar(joined)) {
        setProp(rawKey, joined);
      }
      continue;
    }
    setProp(rawKey, parseScalarPropValue(rawValue));
  }

  if (aliases.length > 0) {
    const joinedAliases = [...new Set(aliases)].join(', ');
    if (joinedAliases.length > 0 && charCount(joinedAliases) <= MAX_PROP_VALUE_CHARS && !hasControlChar(joinedAliases)) {
      setProp('aliases', joinedAliases);
    }
  }

  // Compute exact byte/char slice after closing delimiter so body line endings stay lossless.
  let lineIdx = 0;
  let pos = 0;
  while (lineIdx <= endIndex && pos < strippedBom.length) {
    const nl = strippedBom.indexOf('\n', pos);
    if (nl === -1) {
      pos = strippedBom.length;
      break;
    }
    pos = nl + 1;
    lineIdx += 1;
  }
  let body = strippedBom.slice(pos);
  // Strip immediate blank separator lines right after frontmatter.
  while (body.length > 0) {
    const nl = body.indexOf('\n');
    const firstLine = nl === -1 ? body : body.slice(0, nl);
    if (rustTrim(firstLine).length !== 0) break;
    body = nl === -1 ? '' : body.slice(nl + 1);
  }

  return {
    hasFrontmatter: true,
    id,
    title,
    tags,
    props,
    isFavorite,
    folderPath,
    createdAt,
    updatedAt,
    body,
  };
}

function headingTitle(line: string): string | null {
  // Four spaces or a tab start an indented code block. Closing ATX hashes
  // require a separator, otherwise e.g. "C#" loses part of its actual name.
  if (!/^ {0,3}#[ \t]/.test(line)) return null;
  const rest = trim(line.slice(line.indexOf('#') + 1));
  const title = trim(rest.replace(/(?:^|[ \t])#+$/, ''));
  return title && !hasControlChar(title) ? title : null;
}

export function extractFirstHeading(content: string): string | null {
  for (const line of lines(content)) {
    const title = headingTitle(line);
    if (title !== null && charCount(title) <= 500) return title;
  }
  return null;
}

export function splitLeadingHeading(content: string): [string, string] | null {
  const start = content.replace(/^\ufeff*(?:[ \t]*\r?\n)*/, '');
  const lineEnd = start.indexOf('\n') === -1 ? start.length : start.indexOf('\n');
  const line = start.slice(0, lineEnd).replace(/\r+$/, '');
  const title = headingTitle(line);
  if (title === null) return null;
  let body = start.slice(lineEnd).startsWith('\n') ? start.slice(lineEnd + 1) : '';
  const nextEnd = body.indexOf('\n');
  if (nextEnd !== -1) {
    if (trim(body.slice(0, nextEnd)) === '') body = body.slice(nextEnd + 1);
  } else if (trim(body) === '') body = '';
  // Preserve a long heading with its document under the file name. If the
  // file is only a title, let the normal note-title validation report it.
  if (charCount(title) > 500 && trim(body)) return null;
  return [title, body];
}

export function isGenericNoteTitle(title: string): boolean {
  const text = trim(title);
  if (text === '' || text === '文件' || /^[0-9]+$/.test(text)) return true;
  const colon = text.indexOf(':');
  return colon !== -1 && /^[0-9]+$/.test(text.slice(colon + 1));
}

export function cleanupMaterializedImportFiles(context: string, paths: Iterable<string | null>): void {
  for (const file of paths) {
    if (file === null) continue;
    try {
      notesLocalRuntime().unlink(file);
    } catch (error) {
      notesLog.warn(`${context}: 清理临时导入文件失败 (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
