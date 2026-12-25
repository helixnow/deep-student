// Pure, side-effect-free academic metadata & citation parser for web learning capture.
// Supports Highwire Press (`citation_*`), Dublin Core (`DC.*`/`dcterms.*`),
// Schema.org JSON-LD, COinS (`Z3988`), DOI links, two-tier academic PDF resolution,
// and BibTeX generation with strict field clamping and SSRF-safe URL filtering.

import { isBlockedForAgent, isLoopbackHost } from './policy.ts';

export const MAX_ACADEMIC_FIELD_CHARS = 200;
const MAX_ACADEMIC_PDF_URL_CHARS = 512;
const MAX_ACADEMIC_AUTHORS = 20;

export interface MetaTagInput {
  readonly name?: string | null;
  readonly property?: string | null;
  readonly content?: string | null;
}

export interface AcademicMetadataSourceInput {
  readonly html?: string | null;
  readonly metaTags?: readonly MetaTagInput[] | null;
  readonly jsonLd?: readonly unknown[] | null;
  readonly coins?: readonly string[] | null;
  readonly url?: string | null;
  readonly fallbackTitle?: string | null;
}

export type AcademicMetadataSourceKind =
  | 'highwire'
  | 'dublin_core'
  | 'json_ld'
  | 'coins'
  | 'doi'
  | 'canonical_url';

export type AcademicEntryType = 'article' | 'inproceedings' | 'book' | 'misc';

export interface StandardAcademicMetadata {
  readonly title: string | null;
  readonly authors: readonly string[];
  readonly year: string | null;
  readonly doi: string | null;
  readonly venue: string | null;
  readonly publisher: string | null;
  readonly volume: string | null;
  readonly issue: string | null;
  readonly pages: string | null;
  readonly pdfUrl: string | null;
  readonly url: string | null;
  readonly entryType: AcademicEntryType;
  readonly sources: readonly AcademicMetadataSourceKind[];
  readonly bibtex: string | null;
}

export interface AcademicPdfResolution {
  readonly pdfUrl: string | null;
  readonly source: 'tier1' | 'tier2' | null;
  readonly inferredDoi: string | null;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += (code <= 0x1f || code === 0x7f) ? ' ' : raw[i]!;
  }
  return out;
}

export function clampAcademicField(raw: string | null | undefined, maxChars = MAX_ACADEMIC_FIELD_CHARS): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(decodeHtmlEntities(raw)).replace(/\s+/g, ' ').trim();
  if (cleaned === '') return null;
  const chars = [...cleaned];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() : cleaned;
}

export function normalizeDoi(raw: string | null | undefined): string | null {
  const cleaned = clampAcademicField(raw, 256);
  if (cleaned === null) return null;
  const stripped = cleaned
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^info:doi\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  const match = /\b(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(stripped);
  return match === null ? null : clampAcademicField(match[1]!.replace(/[.,;)\]]+$/, ''), MAX_ACADEMIC_FIELD_CHARS);
}

export function extractYear(raw: string | null | undefined): string | null {
  const cleaned = clampAcademicField(raw, 64);
  const match = cleaned === null ? null : /\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/.exec(cleaned);
  return match ? match[1]! : null;
}

function parseTagAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of attrSource.matchAll(/([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    attrs[match[1]!.toLowerCase()] = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function extractMetaTagsFromHtml(html: string): MetaTagInput[] {
  const tags: MetaTagInput[] = [];
  for (const match of html.matchAll(/<meta\b([^>]*)\/?>/gi)) {
    const attrs = parseTagAttributes(match[1]!);
    if (attrs.content !== undefined && (attrs.name !== undefined || attrs.property !== undefined)) {
      tags.push({ name: attrs.name ?? null, property: attrs.property ?? null, content: attrs.content });
    }
  }
  return tags;
}

function extractJsonLdFromHtml(html: string): unknown[] {
  const blocks: unknown[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = parseTagAttributes(match[1]!);
    if (!(attrs.type ?? '').toLowerCase().includes('ld+json')) continue;
    const raw = match[2]!.trim();
    if (raw === '') continue;
    try { blocks.push(JSON.parse(raw) as unknown); }
    catch { continue; }
  }
  return blocks;
}

function extractCoinsFromHtml(html: string): string[] {
  const results: string[] = [];
  for (const match of html.matchAll(/<span\b([^>]*)>/gi)) {
    const attrs = parseTagAttributes(match[1]!);
    if ((attrs.class ?? '').split(/\s+/).includes('Z3988') && typeof attrs.title === 'string' && attrs.title.trim() !== '') {
      results.push(attrs.title);
    }
  }
  return results;
}

function extractAlternatePdfLinksFromHtml(html: string): string[] {
  const links: string[] = [];
  for (const match of html.matchAll(/<link\b([^>]*)\/?>/gi)) {
    const attrs = parseTagAttributes(match[1]!);
    const relTokens = (attrs.rel ?? '').toLowerCase().split(/\s+/);
    const href = (attrs.href ?? '').trim();
    if (href !== '' && relTokens.includes('alternate') && (attrs.type ?? '').toLowerCase().trim() === 'application/pdf') {
      links.push(href);
    }
  }
  return links;
}

function sanitizeAcademicPdfUrl(raw: string | null | undefined, baseUrl?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(decodeHtmlEntities(raw)).trim();
  if (cleaned === '' || cleaned.length > MAX_ACADEMIC_PDF_URL_CHARS) return null;
  let parsed: URL;
  try {
    parsed = baseUrl && baseUrl.trim() !== '' ? new URL(cleaned, baseUrl) : new URL(cleaned);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  const normalized = parsed.toString();
  if (isLoopbackHost(parsed.hostname) || isBlockedForAgent(normalized)) return null;
  return normalized.length <= MAX_ACADEMIC_PDF_URL_CHARS ? normalized : null;
}

function deriveCanonicalRepositoryPdf(rawPageUrl: string | null | undefined): { pdfUrl: string; doi?: string | null } | null {
  if (typeof rawPageUrl !== 'string' || rawPageUrl.trim() === '') return null;
  let parsed: URL;
  try { parsed = new URL(rawPageUrl.trim()); }
  catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  // 1. arXiv: /abs/<id> or /html/<id> -> https://arxiv.org/pdf/<id>.pdf
  if (host === 'arxiv.org' || host === 'www.arxiv.org' || host === 'export.arxiv.org') {
    const m = /^\/(?:abs|html)\/((?:[a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?)(?:\.html|\/)?$/i.exec(pathname);
    if (m !== null) {
      const paperId = m[1]!;
      const baseId = paperId.replace(/v\d+$/i, '');
      return {
        pdfUrl: `https://arxiv.org/pdf/${paperId}.pdf`,
        doi: /^\d{4}\.\d{4,5}$/.test(baseId) ? `10.48550/arXiv.${baseId}` : null,
      };
    }
  }
  // 2. ACL Anthology: https://aclanthology.org/<paperId>/ -> https://aclanthology.org/<paperId>.pdf
  if (host === 'aclanthology.org' || host === 'www.aclanthology.org') {
    const m = /^\/((?:\d{4}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|[A-Z]\d{2}-\d{3,4}))\/?$/i.exec(pathname);
    if (m !== null && !m[1]!.toLowerCase().endsWith('.pdf')) {
      return { pdfUrl: `https://aclanthology.org/${m[1]!}.pdf` };
    }
  }
  // 3. OpenReview: https://openreview.net/forum?id=<id> -> https://openreview.net/pdf?id=<id>
  if (host === 'openreview.net' || host === 'www.openreview.net') {
    const id = parsed.searchParams.get('id')?.trim() ?? '';
    if (pathname === '/forum' && id !== '' && /^[A-Za-z0-9_-]+$/.test(id)) {
      return { pdfUrl: `https://openreview.net/pdf?id=${encodeURIComponent(id)}` };
    }
  }
  // 4. bioRxiv / medRxiv: /content/10.1101/... -> .full.pdf
  if (host === 'biorxiv.org' || host === 'www.biorxiv.org' || host === 'medrxiv.org' || host === 'www.medrxiv.org') {
    const canonicalHost = host.includes('medrxiv') ? 'www.medrxiv.org' : 'www.biorxiv.org';
    const m = /^\/content\/(10\.\d{4,9}\/[^/?#]+?)(?:\.(?:abstract|full(?:\.pdf)?|article-info|article-metrics))?\/?$/i.exec(pathname);
    if (m !== null) {
      const doiPath = m[1]!;
      return {
        pdfUrl: `https://${canonicalHost}/content/${doiPath}.full.pdf`,
        doi: normalizeDoi(doiPath.replace(/v\d+$/i, '')),
      };
    }
  }
  // 5. PubMed Central (PMC): /articles/PMC<digits>/ -> https://pmc.ncbi.nlm.nih.gov/articles/PMC<digits>/pdf/
  if (host === 'pmc.ncbi.nlm.nih.gov' || (host === 'www.ncbi.nlm.nih.gov' && pathname.startsWith('/pmc/'))) {
    const m = /\/articles\/(PMC\d+)(?:\/|$)/i.exec(pathname);
    if (m !== null) {
      return { pdfUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${m[1]!.toUpperCase()}/pdf/` };
    }
  }
  return null;
}

const PDF_META_NAMES = new Set(['citation_pdf_url', 'eprints.document_url', 'bepress_citation_pdf_url']);

function findJsonLdPdfUrl(blocks: readonly unknown[], baseUrl: string | null): string | null {
  let found: string | null = null;
  const scan = (node: unknown): void => {
    if (found !== null || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) scan(item); return; }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) for (const child of obj['@graph']) scan(child);
    for (const key of ['encoding', 'associatedMedia', 'distribution']) {
      const mediaRaw = obj[key];
      const list = Array.isArray(mediaRaw) ? mediaRaw : mediaRaw !== undefined ? [mediaRaw] : [];
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object') continue;
        const m = entry as Record<string, unknown>;
        const fmt = String(m.encodingFormat ?? m.fileFormat ?? '').toLowerCase();
        const candidateUrl = typeof m.contentUrl === 'string' ? m.contentUrl : (typeof m.url === 'string' ? m.url : null);
        if (candidateUrl !== null && (fmt === 'application/pdf' || /\.pdf(?:$|[?#])/i.test(candidateUrl))) {
          const resolved = sanitizeAcademicPdfUrl(candidateUrl, baseUrl);
          if (resolved !== null) { found = resolved; return; }
        }
      }
    }
  };
  for (const block of blocks) scan(block);
  return found;
}

/**
 * Zero-maintenance two-tier academic PDF URL resolver:
 * - Tier 1: Open meta/link/JSON-LD declarations (`citation_pdf_url`, `eprints.document_url`,
 *   `bepress_citation_pdf_url`, `<link rel="alternate" type="application/pdf">`, JSON-LD `encoding`).
 * - Tier 2: Deterministic canonical repository URL rules (arXiv, ACL Anthology, OpenReview,
 *   bioRxiv/medRxiv, PubMed Central).
 */
export function resolveAssociatedAcademicPdfUrl(input: {
  readonly pageUrl?: string | null;
  readonly metaTags?: readonly MetaTagInput[] | null;
  readonly html?: string | null;
  readonly jsonLd?: readonly unknown[] | null;
}): AcademicPdfResolution {
  const baseUrl = typeof input.pageUrl === 'string' && input.pageUrl.trim() !== '' ? input.pageUrl.trim() : null;
  const html = typeof input.html === 'string' ? input.html : '';
  const metaTags: MetaTagInput[] = [
    ...(input.metaTags ?? []),
    ...(html !== '' ? extractMetaTagsFromHtml(html) : []),
  ];

  for (const tag of metaTags) {
    if (!PDF_META_NAMES.has((tag.name ?? tag.property ?? '').trim().toLowerCase())) continue;
    const resolved = sanitizeAcademicPdfUrl(tag.content, baseUrl);
    if (resolved !== null) return { pdfUrl: resolved, source: 'tier1', inferredDoi: null };
  }
  if (html !== '') {
    for (const href of extractAlternatePdfLinksFromHtml(html)) {
      const resolved = sanitizeAcademicPdfUrl(href, baseUrl);
      if (resolved !== null) return { pdfUrl: resolved, source: 'tier1', inferredDoi: null };
    }
  }
  const jsonLdBlocks: unknown[] = [
    ...(input.jsonLd ?? []),
    ...(html !== '' ? extractJsonLdFromHtml(html) : []),
  ];
  const jsonLdPdf = findJsonLdPdfUrl(jsonLdBlocks, baseUrl);
  if (jsonLdPdf !== null) return { pdfUrl: jsonLdPdf, source: 'tier1', inferredDoi: null };

  const tier2 = deriveCanonicalRepositoryPdf(baseUrl);
  if (tier2 !== null) {
    const resolved = sanitizeAcademicPdfUrl(tier2.pdfUrl, baseUrl);
    if (resolved !== null) return { pdfUrl: resolved, source: 'tier2', inferredDoi: tier2.doi ?? null };
  }
  return { pdfUrl: null, source: null, inferredDoi: null };
}

function escapeBibtexValue(value: string): string {
  return value.replace(/[\\{}%&#_^~]/g, ch => (ch === '\\' ? '\\textbackslash{}' : `\\${ch}`));
}

function buildBibtexKey(authors: readonly string[], year: string | null, title: string | null): string {
  const firstAuthor = authors[0] ?? 'unknown';
  const lastToken = firstAuthor.includes(',')
    ? firstAuthor.split(',')[0]!
    : firstAuthor.trim().split(/\s+/).at(-1) ?? 'unknown';
  const authorSlug = lastToken.toLowerCase().replace(/[^a-z0-9]/g, '') || 'ref';
  const titleWord = (title ?? 'untitled')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .find(word => word.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'into'].includes(word))
    ?? 'work';
  return `${authorSlug}${year ?? 'nd'}${titleWord}`.slice(0, 48);
}

export function formatBibtex(meta: Omit<StandardAcademicMetadata, 'bibtex'>): string | null {
  if (meta.title === null && meta.doi === null && meta.authors.length === 0) return null;
  const key = buildBibtexKey(meta.authors, meta.year, meta.title);
  const fields: Array<[string, string]> = [];
  if (meta.title !== null) fields.push(['title', `{${escapeBibtexValue(meta.title)}}`]);
  if (meta.authors.length > 0) fields.push(['author', meta.authors.map(escapeBibtexValue).join(' and ')]);
  if (meta.year !== null) fields.push(['year', meta.year]);
  const optionalPairs: Array<[string, string | null]> = [
    [meta.entryType === 'inproceedings' ? 'booktitle' : 'journal', meta.venue],
    ['publisher', meta.publisher],
    ['volume', meta.volume],
    ['number', meta.issue],
    ['pages', meta.pages],
    ['doi', meta.doi],
    ['url', meta.url],
  ];
  for (const [field, value] of optionalPairs) {
    if (value !== null) fields.push([field, escapeBibtexValue(value)]);
  }
  return `@${meta.entryType}{${key},\n${fields.map(([k, v]) => `  ${k} = {${v}}`).join(',\n')}\n}`;
}

function createAccumulator(url: string | null | undefined) {
  return {
    sources: new Set<AcademicMetadataSourceKind>(),
    title: null as string | null,
    authors: [] as string[],
    authorKeys: new Set<string>(),
    year: null as string | null,
    doi: null as string | null,
    venue: null as string | null,
    publisher: null as string | null,
    volume: null as string | null,
    issue: null as string | null,
    firstPage: null as string | null,
    lastPage: null as string | null,
    pages: null as string | null,
    pdfUrl: null as string | null,
    url: clampAcademicField(url),
    entryType: 'misc' as AcademicEntryType,
  };
}

type Accumulator = ReturnType<typeof createAccumulator>;

function addAuthor(acc: Accumulator, raw: string | null | undefined): void {
  if (acc.authors.length >= MAX_ACADEMIC_AUTHORS) return;
  const normalized = clampAcademicField(raw);
  if (normalized === null) return;
  const key = normalized.toLowerCase();
  if (acc.authorKeys.has(key)) return;
  acc.authorKeys.add(key);
  acc.authors.push(normalized);
}

function recordDoi(acc: Accumulator, raw: string | null | undefined): void {
  const parsed = normalizeDoi(raw);
  if (parsed === null) return;
  acc.doi ??= parsed;
  acc.sources.add('doi');
}

function setEntryType(acc: Accumulator, next: AcademicEntryType, force = false): void {
  if (force || acc.entryType === 'misc') acc.entryType = next;
}

function objectNameField(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const name = (value as Record<string, unknown>).name;
  return typeof name === 'string' ? clampAcademicField(name) : null;
}

function stringOrNumberField(value: unknown): string | null {
  return typeof value === 'string' || typeof value === 'number' ? clampAcademicField(String(value)) : null;
}

function applyHighwireMetaTags(acc: Accumulator, metaTags: readonly MetaTagInput[], baseUrl?: string | null): void {
  for (const tag of metaTags) {
    const name = (tag.name ?? tag.property ?? '').trim().toLowerCase();
    if (!name.startsWith('citation_')) continue;
    const content = tag.content ?? '';
    acc.sources.add('highwire');
    switch (name) {
      case 'citation_title': acc.title ??= clampAcademicField(content); break;
      case 'citation_author': addAuthor(acc, content); break;
      case 'citation_publication_date':
      case 'citation_date':
      case 'citation_year':
      case 'citation_online_date': acc.year ??= extractYear(content); break;
      case 'citation_doi': recordDoi(acc, content); break;
      case 'citation_journal_title': acc.venue ??= clampAcademicField(content); setEntryType(acc, 'article'); break;
      case 'citation_conference_title': acc.venue ??= clampAcademicField(content); setEntryType(acc, 'inproceedings', true); break;
      case 'citation_inbook_title':
      case 'citation_book_title': acc.venue ??= clampAcademicField(content); setEntryType(acc, 'book'); break;
      case 'citation_publisher': acc.publisher ??= clampAcademicField(content); break;
      case 'citation_volume': acc.volume ??= clampAcademicField(content); break;
      case 'citation_issue': acc.issue ??= clampAcademicField(content); break;
      case 'citation_firstpage': acc.firstPage ??= clampAcademicField(content); break;
      case 'citation_lastpage': acc.lastPage ??= clampAcademicField(content); break;
      case 'citation_pdf_url': acc.pdfUrl ??= sanitizeAcademicPdfUrl(content, baseUrl); break;
      case 'citation_abstract_html_url':
      case 'citation_fulltext_html_url': acc.url ??= clampAcademicField(content); break;
    }
  }
}

function applyDublinCoreMetaTags(acc: Accumulator, metaTags: readonly MetaTagInput[]): void {
  for (const tag of metaTags) {
    const name = (tag.name ?? tag.property ?? '').trim().toLowerCase();
    if (!name.startsWith('dc.') && !name.startsWith('dcterms.')) continue;
    const content = tag.content ?? '';
    acc.sources.add('dublin_core');
    switch (name.slice(name.indexOf('.') + 1)) {
      case 'title': acc.title ??= clampAcademicField(content); break;
      case 'creator':
      case 'contributor': addAuthor(acc, content); break;
      case 'date':
      case 'issued':
      case 'created': acc.year ??= extractYear(content); break;
      case 'identifier': recordDoi(acc, content); break;
      case 'publisher': acc.publisher ??= clampAcademicField(content); break;
      case 'source':
      case 'ispartof': acc.venue ??= clampAcademicField(content); break;
      case 'type':
        if (/article|journal/i.test(content)) setEntryType(acc, 'article');
        else if (/conference|proceeding/i.test(content)) setEntryType(acc, 'inproceedings');
        else if (/book/i.test(content)) setEntryType(acc, 'book');
        break;
    }
  }
}

function applyJsonLdBlocks(acc: Accumulator, blocks: readonly unknown[]): void {
  const visitNode = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) visitNode(item); return; }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) for (const child of obj['@graph']) visitNode(child);
    const rawType = obj['@type'];
    const types = Array.isArray(rawType) ? rawType.map(String) : typeof rawType === 'string' ? [rawType] : [];
    if (!types.some(t => /ScholarlyArticle|Article|Book|Report|Thesis|CreativeWork/i.test(t))) return;

    acc.sources.add('json_ld');
    if (types.some(t => /Book/i.test(t))) setEntryType(acc, 'book');
    else if (types.some(t => /Article/i.test(t))) setEntryType(acc, 'article');

    if (typeof obj.headline === 'string') acc.title ??= clampAcademicField(obj.headline);
    if (typeof obj.name === 'string') acc.title ??= clampAcademicField(obj.name);
    if (typeof obj.datePublished === 'string') acc.year ??= extractYear(obj.datePublished);
    if (typeof obj.url === 'string') acc.url ??= clampAcademicField(obj.url);

    const rawAuthors = Array.isArray(obj.author) ? obj.author : obj.author !== undefined ? [obj.author] : [];
    for (const entry of rawAuthors) {
      if (typeof entry === 'string') {
        addAuthor(acc, entry);
      } else if (entry !== null && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.name === 'string') addAuthor(acc, rec.name);
        else if (typeof rec.givenName === 'string' || typeof rec.familyName === 'string') {
          addAuthor(acc, `${String(rec.givenName ?? '')} ${String(rec.familyName ?? '')}`);
        }
      }
    }

    const identifiers = [
      obj.identifier, obj.sameAs,
      ...(Array.isArray(obj.identifier) ? obj.identifier : []),
      ...(Array.isArray(obj.sameAs) ? obj.sameAs : []),
    ];
    for (const id of identifiers) {
      if (typeof id === 'string') recordDoi(acc, id);
      else if (id !== null && typeof id === 'object' && typeof (id as Record<string, unknown>).value === 'string') {
        recordDoi(acc, String((id as Record<string, unknown>).value));
      }
    }

    acc.publisher ??= objectNameField(obj.publisher);
    acc.venue ??= objectNameField(obj.isPartOf);
    acc.volume ??= stringOrNumberField(obj.volumeNumber);
    acc.issue ??= stringOrNumberField(obj.issueNumber);
    acc.firstPage ??= stringOrNumberField(obj.pageStart);
    acc.lastPage ??= stringOrNumberField(obj.pageEnd);
  };
  for (const block of blocks) visitNode(block);
}

function applyCoinsRecords(acc: Accumulator, coinsList: readonly string[]): void {
  for (const coin of coinsList) {
    const params = new URLSearchParams(coin);
    if (!params.has('ctx_ver') && !params.has('rft.atitle') && !params.has('rft.btitle')
      && !params.has('rft.title') && !params.has('rft_id')) {
      continue;
    }
    acc.sources.add('coins');
    acc.title ??= clampAcademicField(params.get('rft.atitle') ?? params.get('rft.btitle') ?? params.get('rft.title'));
    for (const au of params.getAll('rft.au')) addAuthor(acc, au);
    const aulast = params.get('rft.aulast');
    const aufirst = params.get('rft.aufirst');
    if (aulast !== null) addAuthor(acc, aufirst !== null ? `${aufirst} ${aulast}` : aulast);
    acc.year ??= extractYear(params.get('rft.date'));
    acc.venue ??= clampAcademicField(params.get('rft.jtitle') ?? params.get('rft.btitle'));
    acc.publisher ??= clampAcademicField(params.get('rft.pub'));
    acc.volume ??= clampAcademicField(params.get('rft.volume'));
    acc.issue ??= clampAcademicField(params.get('rft.issue'));
    acc.firstPage ??= clampAcademicField(params.get('rft.spage'));
    acc.lastPage ??= clampAcademicField(params.get('rft.epage'));
    acc.pages ??= clampAcademicField(params.get('rft.pages'));
    const genre = params.get('rft.genre') ?? '';
    if (genre === 'article') setEntryType(acc, 'article');
    else if (genre === 'proceeding' || genre === 'conference') setEntryType(acc, 'inproceedings', true);
    else if (genre === 'book') setEntryType(acc, 'book');
    for (const rftId of params.getAll('rft_id')) recordDoi(acc, rftId);
  }
}

/**
 * Single zero-private-CSS standard academic metadata parser:
 * parses Highwire Press (`citation_*`), Dublin Core (`DC.*`/`dcterms.*`),
 * Schema.org JSON-LD, COinS (`Z3988`), and DOI, clamping every string field to
 * <= 200 chars and emitting a clean BibTeX record.
 */
export function extractStandardAcademicMetadata(
  htmlOrMeta: string | AcademicMetadataSourceInput,
): StandardAcademicMetadata {
  const input: AcademicMetadataSourceInput = typeof htmlOrMeta === 'string' ? { html: htmlOrMeta } : htmlOrMeta;
  const html = typeof input.html === 'string' ? input.html : '';
  const metaTags: MetaTagInput[] = [...(input.metaTags ?? []), ...(html !== '' ? extractMetaTagsFromHtml(html) : [])];
  const jsonLdBlocks: unknown[] = [...(input.jsonLd ?? []), ...(html !== '' ? extractJsonLdFromHtml(html) : [])];
  const coinsList: string[] = [...(input.coins ?? []), ...(html !== '' ? extractCoinsFromHtml(html) : [])];
  const acc = createAccumulator(input.url);

  applyHighwireMetaTags(acc, metaTags, input.url);
  applyDublinCoreMetaTags(acc, metaTags);
  applyJsonLdBlocks(acc, jsonLdBlocks);
  applyCoinsRecords(acc, coinsList);

  if (acc.doi === null && html !== '') {
    const doiMatch = /https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(html);
    if (doiMatch !== null) recordDoi(acc, doiMatch[1]);
  }

  const resolvedPdf = resolveAssociatedAcademicPdfUrl({
    pageUrl: input.url ?? acc.url, metaTags, html, jsonLd: jsonLdBlocks,
  });
  if (acc.pdfUrl === null && resolvedPdf.pdfUrl !== null) {
    acc.pdfUrl = resolvedPdf.pdfUrl;
    if (resolvedPdf.source === 'tier2') acc.sources.add('canonical_url');
    else if (resolvedPdf.source === 'tier1' && acc.sources.size === 0) acc.sources.add('highwire');
  }
  if (acc.doi === null && resolvedPdf.inferredDoi !== null) {
    acc.doi = resolvedPdf.inferredDoi;
    acc.sources.add('doi');
  }
  if (acc.title === null && acc.sources.size > 0 && typeof input.fallbackTitle === 'string') {
    acc.title = clampAcademicField(input.fallbackTitle);
  }
  if (acc.pages === null && acc.firstPage !== null) {
    acc.pages = clampAcademicField(acc.lastPage !== null ? `${acc.firstPage}--${acc.lastPage}` : acc.firstPage);
  }

  const base: Omit<StandardAcademicMetadata, 'bibtex'> = {
    title: acc.title,
    authors: acc.authors,
    year: acc.year,
    doi: acc.doi,
    venue: acc.venue,
    publisher: acc.publisher,
    volume: acc.volume,
    issue: acc.issue,
    pages: acc.pages,
    pdfUrl: acc.pdfUrl,
    url: acc.url,
    entryType: acc.entryType,
    sources: [...acc.sources],
  };
  return { ...base, bibtex: formatBibtex(base) };
}
