/**
 * Small, UI-independent helpers for compatible wiki links.
 *
 * A target first resolves to a note ID (exact, case-sensitive — autocomplete
 * writes IDs verbatim). If no ID matches, a trimmed, case-insensitive title
 * match is used so `[[calculus]]` still resolves to the note titled
 * "Calculus" while the original casing is preserved for display. Titles that
 * collide case-insensitively resolve to the lexicographically smallest note
 * ID so every caller gets the same graph.
 */

import type { StoredOutgoingLink } from '@/shared/notes/wikilinkLocations';
import { parseNoteLinks, type WikiLink } from '@/shared/notes/wikilinkParser';
import { createWikiPathResolver, isAutocompleteNoteId, stripMarkdownExt } from '@/shared/notes/wikilinkPaths';

export {
  markdownCodeRanges,
  parseNoteLinks,
  parseNoteMentions,
  parseWikiLinks,
  type MarkdownTextRange,
  type WikiLink,
} from '@/shared/notes/wikilinkParser';

export interface WikiLinkNoteReference {
  id: string;
  title: string;
  path?: string;
  aliases?: readonly string[] | string;
  metadata?: Record<string, unknown>;
}

export interface WikiLinkNoteContent extends WikiLinkNoteReference {
  content: string;
}

/** A note ID to title/content map, suitable for building a link graph. */
export type WikiLinkNoteContentMap =
  | ReadonlyMap<string, Omit<WikiLinkNoteContent, 'id'>>
  | Readonly<Record<string, Omit<WikiLinkNoteContent, 'id'>>>;

export type WikiLinkMatchKind = 'id' | 'title' | 'path' | 'alias' | null;

export interface WikiLinkTargetResolution {
  target: string;
  noteId: string | null;
  matchedBy: WikiLinkMatchKind;
  /** True when several note titles matched and the stable first ID was used. */
  ambiguous: boolean;
  /** All matching IDs in deterministic order. */
  candidateIds: readonly string[];
}

export interface ResolvedWikiLink extends WikiLink {
  resolution: WikiLinkTargetResolution;
}

export interface WikiLinkRelationship {
  sourceId: string;
  targetId: string;
  link: WikiLink;
  resolution: WikiLinkTargetResolution;
}

export interface UnresolvedWikiLink {
  sourceId: string;
  link: WikiLink;
  resolution: WikiLinkTargetResolution;
}

export interface WikiLinkRelationships {
  /** Each supplied note ID is present, even when it has no outbound links. */
  outboundByNoteId: Readonly<Record<string, readonly WikiLinkRelationship[]>>;
  /** Each supplied note ID is present, even when nothing links to it. */
  inboundByNoteId: Readonly<Record<string, readonly WikiLinkRelationship[]>>;
  unresolved: readonly UnresolvedWikiLink[];
}

export interface WikiLinkIndex {
  resolve(target: string): WikiLinkTargetResolution;
}

const compareIds = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

/** Shared title normalization: trim + case fold, aligned with autocomplete. */
export function normalizeWikiLinkTitle(title: string): string {
  return title.trim().toLocaleLowerCase();
}

/**
 * Parses aliases from a comma/semicolon-separated string, a JSON array string,
 * or an array of strings. Preserves order while deduplicating case-insensitively.
 */
export function parseNoteAliases(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          items = parsed;
        } else {
          items = trimmed.split(/[,;，；\r\n]+/);
        }
      } catch {
        items = trimmed.split(/[,;，；\r\n]+/);
      }
    } else {
      items = trimmed.split(/[,;，；\r\n]+/);
    }
  } else {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const value = String(item).trim();
    if (!value) continue;
    const key = normalizeWikiLinkTitle(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

/** Extracts normalized display aliases from `note.aliases` or `note.metadata?.props?.aliases`. */
export function extractNoteAliases(note: Partial<WikiLinkNoteReference> | null | undefined): string[] {
  if (!note) return [];
  if (note.aliases !== undefined) {
    return parseNoteAliases(note.aliases);
  }
  const metadata = note.metadata;
  if (!metadata || typeof metadata !== 'object') return [];
  const props = metadata.props;
  if (!props || typeof props !== 'object') return parseNoteAliases(metadata.aliases ?? metadata.alias);
  const aliases = Object.entries(props)
    .filter(([key]) => /^alias(es)?$/i.test(key))
    .flatMap(([, value]) => parseNoteAliases(value));
  return parseNoteAliases(aliases);
}

export function buildBacklinkCandidateQueries(note: WikiLinkNoteReference): string[] {
  const targets = new Set([note.id, note.title.trim()].filter(Boolean));
  const queries = new Set<string>();
  for (const target of targets) {
    // `parseWikiLinks` trims the target, so candidate discovery must include
    // the equivalent common space-padded forms. Keep these literals narrow:
    // a broad `[[${target}` prefix would also pull `[[Chapter 10]]` while
    // looking for `[[Chapter 1]]` and could exhaust the bounded candidate set.
    queries.add(`[[${target}]]`);
    queries.add(`[[${target}|`);
    queries.add(`[[${target}#`);
    queries.add(`[[${target} `);
    queries.add(`[[ ${target}]]`);
    queries.add(`[[ ${target}|`);
    queries.add(`[[ ${target}#`);
    queries.add(`[[ ${target} `);
    queries.add(`【【${target}`);
  }
  // A path-qualified link has no "[[Title" substring. Validate each
  // candidate against the full index before treating it as a backlink.
  const title = note.title.trim();
  if (title) {
    queries.add('/' + title);
    queries.add('\\' + title);
    queries.add('[[' + title + '.');
  }
  for (const alias of extractNoteAliases(note)) {
    queries.add('[[' + alias);
    queries.add('【【' + alias);
  }
  // One ID lookup discovers both note://id mentions and ds-block://note/id#...
  // links. resolveNoteLink checks the actual destination in every candidate.
  queries.add(note.id);
  return [...queries];
}

interface PrecomputedNoteSearchMeta {
  rawTitle: string;
  lowerTitle: string;
  rawAliasesRef: unknown;
  lowerAliases: readonly string[];
}

const noteSearchMetaCache = new WeakMap<object, PrecomputedNoteSearchMeta>();
const noteTitleCountsCache = new WeakMap<readonly object[], ReadonlyMap<string, number>>();

function rawAliasToken(note: Partial<WikiLinkNoteReference>): unknown {
  if (note.aliases !== undefined) return note.aliases;
  return note.metadata?.props ?? note.metadata?.aliases ?? note.metadata?.alias;
}

export function primeNoteSearchMeta(note: Partial<WikiLinkNoteReference> & { title: string }): PrecomputedNoteSearchMeta {
  const rawTitle = typeof note.title === 'string' ? note.title : '';
  const aliasToken = rawAliasToken(note);
  const existing = noteSearchMetaCache.get(note);
  if (existing && existing.rawTitle === rawTitle && existing.rawAliasesRef === aliasToken) {
    return existing;
  }
  const computed: PrecomputedNoteSearchMeta = {
    rawTitle,
    lowerTitle: normalizeWikiLinkTitle(rawTitle),
    rawAliasesRef: aliasToken,
    lowerAliases: extractNoteAliases(note).map((alias) => normalizeWikiLinkTitle(alias)),
  };
  noteSearchMetaCache.set(note, computed);
  return computed;
}

export function getNoteLowerTitle(note: { title: string }): string {
  return primeNoteSearchMeta(note).lowerTitle;
}

export function getNoteLowerAliases(note: Partial<WikiLinkNoteReference> & { title: string }): readonly string[] {
  return primeNoteSearchMeta(note).lowerAliases;
}

export function setPrecomputedTitleCounts(
  notes: readonly object[],
  counts: ReadonlyMap<string, number>,
): void {
  noteTitleCountsCache.set(notes, counts);
}

export function getPrecomputedTitleCounts(
  notes: readonly { title: string }[],
): ReadonlyMap<string, number> {
  const cached = noteTitleCountsCache.get(notes);
  if (cached) return cached;
  const counts = new Map<string, number>();
  for (const note of notes) {
    if (typeof note?.title !== 'string') continue;
    const key = getNoteLowerTitle(note);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  noteTitleCountsCache.set(notes, counts);
  return counts;
}

/** 常见 CJK 标点 → ASCII 等价（NFKC 覆盖不到的部分），锚点比较用。 */
const HEADING_PUNCTUATION_MAP: Readonly<Record<string, string>> = {
  '，': ',',
  '。': '.',
  '、': ',',
  '「': '"',
  '」': '"',
  '『': '"',
  '』': '"',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '—': '-',
  '－': '-',
  '～': '~',
  '·': '.',
};

/**
 * Heading anchor normalization shared by `[[Note#Heading]]` completion and
 * heading navigation（headingTargetBridge 消费方应使用同一规则做匹配）：
 * NFKC 折叠全角字符 → 常见中文标点归一 → 大小写折叠 → 去除全部空白
 * （同一笔记内标题去空白后撞车的概率可忽略，换来的是最大宽容度）。
 * 这样 `[[笔记#第一章：绪论]]` 与文档里的 `# 第一章: 绪 论` 仍能互相命中。
 */
export function normalizeWikiLinkHeading(heading: string): string {
  let text = heading.trim();
  try {
    text = text.normalize('NFKC');
  } catch {
    // 非法 surrogate 等极端输入：跳过 Unicode 归一，仍走后续规则
  }
  let mapped = '';
  for (const char of text) {
    mapped += HEADING_PUNCTUATION_MAP[char] ?? char;
  }
  return mapped.toLocaleLowerCase().replace(/\s+/g, '');
}

/** True when two heading anchors refer to the same heading after normalization. */
export function wikiLinkHeadingsEqual(left: string, right: string): boolean {
  return normalizeWikiLinkHeading(left) === normalizeWikiLinkHeading(right);
}

/**
 * Builds a reusable resolver with strict priority:
 * `id` > qualified path (`[[Folder/Title]]`) > title > alias, matching the saved graph.
 */
export function createWikiLinkIndex(notes: Iterable<WikiLinkNoteReference>): WikiLinkIndex {
  const notesById = new Map<string, WikiLinkNoteReference>();
  for (const note of notes) {
    if (!note || typeof note.id !== 'string' || typeof note.title !== 'string' || !note.id) continue;
    notesById.set(note.id, note);
  }

  const sortedIds = Array.from(notesById.keys()).sort(compareIds);
  const titleToIds = new Map<string, string[]>();
  const aliasToIds = new Map<string, string[]>();
  const resolvePathQualified = createWikiPathResolver(sortedIds.map((id) => notesById.get(id)!));

  const pushUnique = (map: Map<string, string[]>, key: string, id: string) => {
    if (!key) return;
    const list = map.get(key);
    if (!list) {
      map.set(key, [id]);
      return;
    }
    if (list[list.length - 1] !== id && !list.includes(id)) {
      list.push(id);
    }
  };

  for (const id of sortedIds) {
    const note = notesById.get(id)!;
    const meta = primeNoteSearchMeta(note);
    if (meta.lowerTitle) {
      pushUnique(titleToIds, meta.lowerTitle, id);
    }
    for (const lowerAlias of meta.lowerAliases) {
      pushUnique(aliasToIds, lowerAlias, id);
    }
  }

  return {
    resolve(target: string): WikiLinkTargetResolution {
      const normalizedTarget = target.trim();
      if (!normalizedTarget || (isAutocompleteNoteId(normalizedTarget) && !notesById.has(normalizedTarget))) {
        return {
          target: normalizedTarget,
          noteId: null,
          matchedBy: null,
          ambiguous: false,
          candidateIds: [],
        };
      }

      if (notesById.has(normalizedTarget)) {
        return {
          target: normalizedTarget,
          noteId: normalizedTarget,
          matchedBy: 'id',
          ambiguous: false,
          candidateIds: [normalizedTarget],
        };
      }

      const pathCandidates = resolvePathQualified(normalizedTarget);
      if (pathCandidates.length > 0) {
        return {
          target: normalizedTarget,
          noteId: pathCandidates[0]!,
          matchedBy: 'path',
          ambiguous: pathCandidates.length > 1,
          candidateIds: pathCandidates.slice(),
        };
      }

      const targetKey = normalizeWikiLinkTitle(normalizedTarget);
      const titleCandidates = titleToIds.get(targetKey) ?? titleToIds.get(stripMarkdownExt(targetKey));
      if (titleCandidates && titleCandidates.length > 0) {
        return {
          target: normalizedTarget,
          noteId: titleCandidates[0]!,
          matchedBy: 'title',
          ambiguous: titleCandidates.length > 1,
          candidateIds: titleCandidates.slice(),
        };
      }

      const aliasCandidates = aliasToIds.get(targetKey);
      if (aliasCandidates && aliasCandidates.length > 0) {
        return {
          target: normalizedTarget,
          noteId: aliasCandidates[0]!,
          matchedBy: 'alias',
          ambiguous: aliasCandidates.length > 1,
          candidateIds: aliasCandidates.slice(),
        };
      }

      return {
        target: normalizedTarget,
        noteId: null,
        matchedBy: null,
        ambiguous: false,
        candidateIds: [],
      };
    },
  };
}

/** Explicit URI destinations must never fall back to a matching title. */
export function isNoteReference(link: WikiLink): boolean {
  return link.raw.startsWith('<ds-block://') || link.target.startsWith('note://') || (link.raw.startsWith('[') && !link.raw.startsWith('[['));
}

export function resolveNoteLink(
  index: WikiLinkIndex,
  link: WikiLink,
  stored?: StoredOutgoingLink,
): WikiLinkTargetResolution {
  const explicit = isNoteReference(link);
  const target = link.target.replace(/^note:\/\//, '');
  const local = index.resolve(target);
  if (stored && (stored.linkType === 'noteref') === explicit
    && (stored.alias ?? '') === (link.label ?? '') && (stored.heading ?? '') === (link.heading ?? '')
    && (!(explicit || isAutocompleteNoteId(target)) || (stored.targetId ?? stored.targetTitle) === target)) {
    const noteId = stored.resolved ? stored.targetId : null;
    return { target, noteId, matchedBy: noteId ? 'id' : null, ambiguous: false, candidateIds: noteId ? [noteId] : [] };
  }
  if (explicit && local.matchedBy !== 'id') {
    return { target, noteId: null, matchedBy: null, ambiguous: false, candidateIds: [] };
  }
  return local;
}

/** Resolves every parseable wiki link in a Markdown document. */
export function resolveWikiLinks(
  markdown: string,
  notes: Iterable<WikiLinkNoteReference>
): ResolvedWikiLink[] {
  const index = createWikiLinkIndex(notes);
  return parseNoteLinks(markdown).map((link) => ({
    ...link,
    resolution: resolveNoteLink(index, link),
  }));
}

function noteContentsFromMap(noteContents: WikiLinkNoteContentMap): WikiLinkNoteContent[] {
  const entries = noteContents instanceof Map
    ? Array.from(noteContents.entries())
    : Object.entries(noteContents);

  return entries
    .filter((entry): entry is [string, Omit<WikiLinkNoteContent, 'id'>] => {
      const [id, value] = entry;
      return Boolean(
        id
        && value
        && typeof value.title === 'string'
        && typeof value.content === 'string'
      );
    })
    .map(([id, value]) => ({
      id,
      title: value.title,
      content: value.content,
      ...(value.path ? { path: value.path } : {}),
      ...(value.aliases !== undefined ? { aliases: value.aliases } : {}),
      ...(value.metadata ? { metadata: value.metadata } : {}),
    }))
    .sort((left, right) => compareIds(left.id, right.id));
}

/**
 * Finds every outbound and inbound relationship in a supplied note-content
 * map. Repeated links are preserved so consumers can show occurrence counts.
 */
export function getWikiLinkRelationships(noteContents: WikiLinkNoteContentMap): WikiLinkRelationships {
  const notes = noteContentsFromMap(noteContents);
  const index = createWikiLinkIndex(notes);
  const outboundByNoteId: Record<string, WikiLinkRelationship[]> = Object.create(null);
  const inboundByNoteId: Record<string, WikiLinkRelationship[]> = Object.create(null);
  const unresolved: UnresolvedWikiLink[] = [];

  for (const note of notes) {
    outboundByNoteId[note.id] = [];
    inboundByNoteId[note.id] = [];
  }

  for (const note of notes) {
    for (const link of parseNoteLinks(note.content)) {
      const resolution = resolveNoteLink(index, link);
      if (!resolution.noteId) {
        unresolved.push({ sourceId: note.id, link, resolution });
        continue;
      }

      const relationship: WikiLinkRelationship = {
        sourceId: note.id,
        targetId: resolution.noteId,
        link,
        resolution,
      };
      outboundByNoteId[note.id].push(relationship);
      inboundByNoteId[resolution.noteId].push(relationship);
    }
  }

  return { outboundByNoteId, inboundByNoteId, unresolved };
}
