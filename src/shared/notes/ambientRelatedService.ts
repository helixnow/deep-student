/**
 * Obsidian Smart Connections / Reor-style zero-input ambient related notes engine.
 */

import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';

const MAX_QUERY_TERMS = 10;
const DEFAULT_MAX_RESULTS = 6;
const DEFAULT_LRU_CAPACITY = 64;
const DEFAULT_CACHE_TTL_MS = 20_000;
const DEFAULT_DSTU_CANDIDATE_CAP = 80;

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'when', 'where',
  'have', 'has', 'had', 'will', 'would', 'could', 'should', 'about', 'there',
  'their', 'which', 'while', 'using', 'used', 'note', 'notes', 'section', 'chapter',
  'http', 'https', 'www', 'com', 'true', 'false', 'null', 'undefined',
]);

const CJK_PARTICLE_SPLIT_RE =
  /[的了在是与和或及对把将由从向于而但若则即当其各该此中上下内外交并或为有被让给使求设令取证记因为所以如果那么以及或者通过关于对于其中并且而且可以需要能够我们他们它们这个那个什么如何怎么哪些多少第章节目小结定义例题证明解注]+/g;

export interface WeightedQueryTerm {
  term: string;
  weight: number;
  source: 'title' | 'heading' | 'body';
}

export interface AmbientContextInput {
  noteId?: string;
  noteTitle?: string;
  activeHeading?: string;
  markdown: string;
  extraExcludedIds?: readonly string[];
}

export interface ExtractedAmbientSignals {
  terms: WeightedQueryTerm[];
  excludedIds: Set<string>;
  excludedTitlesLower: Set<string>;
  resolvedHeading?: string;
  signature: string;
}

export interface AmbientCandidateNote {
  id: string;
  title: string;
  content: string;
  path?: string;
  courseName?: string;
  tags?: readonly string[];
  updatedAt?: number;
}

export interface HighlightedSnippetSegment {
  text: string;
  highlight: boolean;
}

export interface AmbientRelatedMatch {
  id: string;
  title: string;
  coursePath: string;
  score: number;
  matchedTerms: string[];
  snippetSegments: HighlightedSnippetSegment[];
  wikilinkMarkdown: string;
  updatedAt?: number;
}

function formatWikiLink(target: string, label?: string | null): string {
  const t = target.trim();
  const l = (label ?? '').trim();
  if (!t) return '';
  return l ? `[[${t}|${l}]]` : `[[${t}]]`;
}

function stripMarkdownLight(line: string): string {
  return line
    .replace(/^ {0,3}#{1,6}\s+/, '')
    .replace(/^ {0,3}>\s?/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]\r\n]+?)\]\]/g, (_m, inner: string) => {
      const pipe = inner.indexOf('|');
      return (pipe === -1 ? inner : inner.slice(pipe + 1)).trim();
    })
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(\*|_)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function extractOutboundTargetsOutsideCode(markdown: string): string[] {
  const strippedCode = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ');
  const targets: string[] = [];
  const wikiRe = /\[\[([^\][\r\n]+?)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = wikiRe.exec(strippedCode)) !== null) {
    const inner = match[1]!;
    const pipe = inner.indexOf('|');
    const rawTarget = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
    const baseTarget = rawTarget.split('#')[0]!.trim();
    if (baseTarget) targets.push(baseTarget);
  }
  const noteMentionRe = /\[([^\]\r\n]+)\]\(note:\/\/([^\s)?#]+)(?:\?[^\s)#]*)?(?:#([^\s)]*))?\)/g;
  while ((match = noteMentionRe.exec(strippedCode)) !== null) {
    const targetId = match[2]?.trim();
    if (targetId) targets.push(targetId);
  }
  return targets;
}

function createBoundedRunner(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active -= 1;
    const fn = queue.shift();
    if (fn) fn();
  };
  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        task().then(
          (val) => {
            next();
            resolve(val);
          },
          (err) => {
            next();
            reject(err);
          },
        );
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
}

function stripNoiseForTokenization(markdown: string): string {
  return markdown
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$\n]+\$/g, ' ')
    .replace(/https?:\/\/[^\s)]+/g, ' ');
}

function extractLastSubheading(markdown: string): string | undefined {
  const cleaned = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  let fence: string | null = null;
  let lastH2OrH3: string | undefined;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      fence = !fence ? ch : fence === ch ? null : fence;
      continue;
    }
    if (fence) continue;
    const hMatch = /^ {0,3}#{2,3}\s+(.+?)\s*#*\s*$/.exec(rawLine);
    if (hMatch) {
      const text = stripMarkdownLight(hMatch[1]!).trim();
      if (text) lastH2OrH3 = text;
    }
  }
  return lastH2OrH3;
}

function tokenizeAcademicPhrases(rawText: string): string[] {
  const tokens: string[] = [];
  if (!rawText.trim()) return tokens;

  const latinMatches = rawText.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? [];
  for (const word of latinMatches) {
    const lower = word.toLocaleLowerCase();
    if (!EN_STOPWORDS.has(lower)) {
      tokens.push(lower);
    }
  }

  const cjkRuns = rawText.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    const segments = run.split(CJK_PARTICLE_SPLIT_RE);
    for (const seg of segments) {
      const clean = seg.trim();
      if (clean.length < 2) continue;
      if (clean.length <= 4) {
        tokens.push(clean);
      } else if (clean.length <= 6) {
        tokens.push(clean);
        tokens.push(clean.slice(0, 3));
        tokens.push(clean.slice(-3));
      } else {
        tokens.push(clean.slice(0, 3));
        tokens.push(clean.slice(-3));
      }
    }
  }

  return tokens;
}

export function extractAmbientContextSignals(
  input: AmbientContextInput,
): ExtractedAmbientSignals {
  const excludedIds = new Set<string>();
  const excludedTitlesLower = new Set<string>();

  if (input.noteId?.trim()) {
    excludedIds.add(input.noteId.trim());
  }
  if (input.noteTitle?.trim()) {
    excludedTitlesLower.add(input.noteTitle.trim().toLocaleLowerCase());
  }
  for (const extraId of input.extraExcludedIds ?? []) {
    if (extraId.trim()) excludedIds.add(extraId.trim());
  }

  for (const baseTarget of extractOutboundTargetsOutsideCode(input.markdown || '')) {
    excludedIds.add(baseTarget);
    excludedTitlesLower.add(baseTarget.toLocaleLowerCase());
  }

  const resolvedHeading =
    input.activeHeading?.trim() || extractLastSubheading(input.markdown || '');

  const termMap = new Map<string, WeightedQueryTerm>();
  const upsertTerm = (term: string, weight: number, source: WeightedQueryTerm['source']) => {
    const norm = term.trim().toLocaleLowerCase();
    if (norm.length < 2) return;
    const prev = termMap.get(norm);
    if (!prev || weight > prev.weight) {
      termMap.set(norm, { term: norm, weight, source });
    }
  };

  if (input.noteTitle?.trim()) {
    for (const tok of tokenizeAcademicPhrases(input.noteTitle)) {
      upsertTerm(tok, 3.0, 'title');
    }
  }

  if (resolvedHeading) {
    for (const tok of tokenizeAcademicPhrases(resolvedHeading)) {
      upsertTerm(tok, 2.4, 'heading');
    }
  }

  const bodyClean = stripNoiseForTokenization(input.markdown || '');
  const bodyFreq = new Map<string, number>();
  for (const tok of tokenizeAcademicPhrases(bodyClean)) {
    bodyFreq.set(tok, (bodyFreq.get(tok) ?? 0) + 1);
  }

  const rankedBody = Array.from(bodyFreq.entries())
    .sort((a, b) => {
      const scoreA = a[1] * Math.min(1.6, 0.7 + a[0].length * 0.2);
      const scoreB = b[1] * Math.min(1.6, 0.7 + b[0].length * 0.2);
      return scoreB - scoreA;
    })
    .slice(0, 8);

  for (const [tok, freq] of rankedBody) {
    const weight = Math.min(1.8, 1.0 + Math.log2(freq + 1) * 0.3);
    upsertTerm(tok, weight, 'body');
  }

  const terms = Array.from(termMap.values())
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_QUERY_TERMS);

  const signature = [
    input.noteId ?? '',
    terms.map((t) => `${t.term}:${t.weight.toFixed(1)}`).join(','),
    Array.from(excludedTitlesLower).sort().join('|'),
  ].join('::');

  return {
    terms,
    excludedIds,
    excludedTitlesLower,
    ...(resolvedHeading ? { resolvedHeading } : {}),
    signature,
  };
}

function deriveCoursePath(candidate: AmbientCandidateNote): string {
  if (candidate.courseName?.trim()) return candidate.courseName.trim();
  if (!candidate.path) return '';
  const segments = candidate.path.split('/').filter(Boolean);
  if (segments.length <= 1) return '';
  return segments.slice(0, -1).join(' / ');
}

export function buildHighlightedSnippetSegments(
  rawContent: string,
  matchedTerms: readonly string[],
  maxSnippetChars = 140,
): HighlightedSnippetSegment[] {
  const cleanText = stripNoiseForTokenization(rawContent)
    .split(/\r?\n/)
    .map((line) => stripMarkdownLight(line).trim())
    .filter(Boolean)
    .join(' · ');

  if (!cleanText) {
    return [];
  }

  const lowerText = cleanText.toLocaleLowerCase();
  let firstHitIndex = -1;
  for (const term of matchedTerms) {
    const idx = lowerText.indexOf(term);
    if (idx >= 0 && (firstHitIndex === -1 || idx < firstHitIndex)) {
      firstHitIndex = idx;
    }
  }

  let windowStart = 0;
  if (firstHitIndex > 36) {
    windowStart = firstHitIndex - 28;
  }
  const windowEnd = Math.min(cleanText.length, windowStart + maxSnippetChars);
  const prefixEllipsis = windowStart > 0 ? '…' : '';
  const suffixEllipsis = windowEnd < cleanText.length ? '…' : '';
  const sliceText = `${prefixEllipsis}${cleanText.slice(windowStart, windowEnd).trim()}${suffixEllipsis}`;

  if (matchedTerms.length === 0) {
    return [{ text: sliceText, highlight: false }];
  }

  const escaped = [...matchedTerms]
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const highlightRe = new RegExp(`(${escaped.join('|')})`, 'gi');

  const segments: HighlightedSnippetSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = highlightRe.exec(sliceText)) !== null) {
    if (match.index > cursor) {
      segments.push({ text: sliceText.slice(cursor, match.index), highlight: false });
    }
    segments.push({ text: match[0], highlight: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < sliceText.length) {
    segments.push({ text: sliceText.slice(cursor), highlight: false });
  }
  return segments;
}

function countOccurrencesBounded(haystackLower: string, needleLower: string, cap = 6): number {
  let count = 0;
  let pos = 0;
  while (count < cap) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needleLower.length;
  }
  return count;
}

export function rankAmbientRelatedNotes(
  signals: ExtractedAmbientSignals,
  candidates: readonly AmbientCandidateNote[],
  limit: number = DEFAULT_MAX_RESULTS,
): AmbientRelatedMatch[] {
  if (signals.terms.length === 0 || candidates.length === 0 || limit <= 0) {
    return [];
  }

  const scored: AmbientRelatedMatch[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (!candidate.id || !candidate.title?.trim()) continue;
    if (candidate.path?.startsWith('/_trash')) continue;

    const titleTrimmed = candidate.title.trim();
    const titleLower = titleTrimmed.toLocaleLowerCase();
    if (
      signals.excludedIds.has(candidate.id) ||
      signals.excludedTitlesLower.has(titleLower)
    ) {
      continue;
    }

    const coursePath = deriveCoursePath(candidate);
    const courseLower = coursePath.toLocaleLowerCase();
    const contentLower = (candidate.content || '').toLocaleLowerCase();

    let totalScore = 0;
    const matchedTerms: string[] = [];

    for (let t = 0; t < signals.terms.length; t += 1) {
      const { term, weight } = signals.terms[t]!;
      let termScore = 0;

      if (titleLower.includes(term)) {
        termScore += weight * (titleLower === term ? 3.8 : 2.8);
      }
      if (courseLower && courseLower.includes(term)) {
        termScore += weight * 1.1;
      }
      if (contentLower) {
        const tf = countOccurrencesBounded(contentLower, term, 5);
        if (tf > 0) {
          const saturatedTf = (tf * 2.2) / (tf + 1.2);
          termScore += weight * saturatedTf;
        }
      }

      if (termScore > 0) {
        totalScore += termScore;
        matchedTerms.push(term);
      }
    }

    if (matchedTerms.length === 0) continue;

    if (matchedTerms.length >= 2) {
      totalScore *= 1 + Math.min(0.45, (matchedTerms.length - 1) * 0.15);
    }

    scored.push({
      id: candidate.id,
      title: titleTrimmed,
      coursePath,
      score: Number(totalScore.toFixed(4)),
      matchedTerms,
      snippetSegments: buildHighlightedSnippetSegments(candidate.content, matchedTerms),
      wikilinkMarkdown: formatWikiLink(titleTrimmed),
      ...(candidate.updatedAt !== undefined ? { updatedAt: candidate.updatedAt } : {}),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });

  return scored.slice(0, limit);
}

interface LruCacheEntry {
  expiresAt: number;
  results: AmbientRelatedMatch[];
  queryTerms: string[];
}

class BoundedLruCache {
  private readonly map = new Map<string, LruCacheEntry>();

  constructor(
    private readonly capacity: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string): LruCacheEntry | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  set(key: string, value: Omit<LruCacheEntry, 'expiresAt'>): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, {
      ...value,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

const defaultAmbientLruCache = new BoundedLruCache(DEFAULT_LRU_CAPACITY, DEFAULT_CACHE_TTL_MS);

export function clearAmbientRelatedCache(): void {
  defaultAmbientLruCache.clear();
}

async function loadDefaultDstuCandidates(
  signals: ExtractedAmbientSignals,
): Promise<AmbientCandidateNote[]> {
  const topTerm = signals.terms[0]?.term ?? '';
  const listRes = topTerm
    ? await notesDstuAdapter.searchNotes(topTerm, DEFAULT_DSTU_CANDIDATE_CAP)
    : await notesDstuAdapter.listNotes({ limit: DEFAULT_DSTU_CANDIDATE_CAP });

  let nodes = listRes.ok ? listRes.value : [];
  if (nodes.length < 8 && topTerm) {
    const fallbackRes = await notesDstuAdapter.listNotes({ limit: DEFAULT_DSTU_CANDIDATE_CAP });
    if (fallbackRes.ok) {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      for (const n of fallbackRes.value) {
        if (!byId.has(n.id)) byId.set(n.id, n);
      }
      nodes = Array.from(byId.values());
    }
  }

  const eligible = nodes
    .filter(
      (node) =>
        node.type === 'note' &&
        !node.path.startsWith('/_trash') &&
        !signals.excludedIds.has(node.id) &&
        !signals.excludedTitlesLower.has(node.name.trim().toLocaleLowerCase()),
    )
    .slice(0, DEFAULT_DSTU_CANDIDATE_CAP);

  const limit = createBoundedRunner(6);
  const loaded = await Promise.all(
    eligible.map((node) =>
      limit(async (): Promise<AmbientCandidateNote> => {
        const contentRes = await notesDstuAdapter.getNoteContent(node.id);
        return {
          id: node.id,
          title: node.name,
          path: node.path,
          courseName:
            typeof node.metadata?.courseName === 'string'
              ? node.metadata.courseName
              : undefined,
          content: contentRes.ok ? contentRes.value : '',
          updatedAt: node.updatedAt,
        };
      }),
    ),
  );

  return loaded;
}

export interface QueryAmbientRelatedOptions extends AmbientContextInput {
  limit?: number;
  bypassCache?: boolean;
  loadCandidates?: (
    signals: ExtractedAmbientSignals,
  ) => readonly AmbientCandidateNote[] | Promise<readonly AmbientCandidateNote[]>;
}

export interface AmbientRelatedQueryResult {
  items: AmbientRelatedMatch[];
  queryTerms: string[];
  fromCache: boolean;
}

export async function queryAmbientRelatedNotes(
  options: QueryAmbientRelatedOptions,
): Promise<AmbientRelatedQueryResult> {
  const signals = extractAmbientContextSignals(options);
  const queryTerms = signals.terms.map((item) => item.term);
  if (signals.terms.length === 0) {
    return { items: [], queryTerms: [], fromCache: false };
  }

  const limit = options.limit ?? DEFAULT_MAX_RESULTS;
  const cacheKey = `${signals.signature}::limit=${limit}::${options.loadCandidates ? 'custom' : 'dstu'}`;

  if (!options.bypassCache) {
    const cached = defaultAmbientLruCache.get(cacheKey);
    if (cached) {
      return {
        items: cached.results,
        queryTerms: cached.queryTerms,
        fromCache: true,
      };
    }
  }

  const candidates = options.loadCandidates
    ? await Promise.resolve(options.loadCandidates(signals))
    : await loadDefaultDstuCandidates(signals);

  const ranked = rankAmbientRelatedNotes(signals, candidates, limit);
  defaultAmbientLruCache.set(cacheKey, {
    results: ranked,
    queryTerms,
  });

  return {
    items: ranked,
    queryTerms,
    fromCache: false,
  };
}
