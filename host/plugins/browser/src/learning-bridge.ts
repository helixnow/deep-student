// Pure api.ts cross-plugin learning-loop bridge for the next-gen agent browser:
// - saveActivePageToVfs: handle-direct visibility-cleaned Markdown + LaTeX -> VFS + vfsIndex
// - importDownloadToVfs: verified learning download (magic/ext/SHA-256) -> VFS + PDF/vector pipeline
// - extractStandardAcademicMetadata: single zero-private-CSS parser for Highwire Press,
//   Dublin Core, Schema.org JSON-LD, COinS, and DOI -> clean BibTeX.

import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  PdfProcessingService, UnitBuilderService, VfsIndexingApi,
} from '../../vfs-index/api.ts';
import type {
  VfsFile, VfsReposService, VfsResourceMetadata,
} from '../../vfs-repos/api.ts';
import { fileToDstuNode } from '../../vfs/api.ts';
import type { DownloadRuntime, LearningDocumentExtension } from './download-runtime.ts';
import {
  deriveWebpageTitle, formatWebpageFileName, yamlScalar,
} from './index-webpage.ts';
import { validateWebUrlForSave } from './index-webpage-executor.ts';
import { isBlockedForAgent, isLoopbackHost } from './policy.ts';

export const TRUST_ORIGIN_WEB_UNTRUSTED = 'web_untrusted' as const;
export const MAX_ACADEMIC_FIELD_CHARS = 200;
const MAX_ACADEMIC_PDF_URL_CHARS = 512;
const MAX_ACADEMIC_AUTHORS = 20;
const MAX_SAVE_PAGE_BYTES = 4 * 1024 * 1024;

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
  readonly entryType: 'article' | 'inproceedings' | 'book' | 'misc';
  readonly sources: readonly AcademicMetadataSourceKind[];
  readonly bibtex: string | null;
}

export interface ActivePageCapturePayload {
  readonly url: string;
  readonly title?: string | null;
  readonly markdown?: string | null;
  readonly html?: string | null;
  readonly metaTags?: readonly MetaTagInput[] | null;
  readonly savedAt?: string | null;
}

export interface BrowserLearningVfsDeps {
  connection(): SqlExecutor | null;
  blobsDir(): string | null;
  repos(): VfsReposService | null;
  unitBuilder(): UnitBuilderService | null;
  indexing(): VfsIndexingApi | null;
  pdfProcessing?(): PdfProcessingService | null;
  emit?(event: string, payload: unknown): void;
  log?(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  now?(): Date;
  dnsLookup?(hostname: string): Promise<readonly string[]>;
}

export interface SaveActivePageDeps extends BrowserLearningVfsDeps {
  /** Direct handle reader for the active browser page (zero LLM copy). */
  readActivePage?(): Promise<ActivePageCapturePayload>;
}

export interface SaveActivePageInput {
  readonly url?: string;
  readonly title?: string | null;
  readonly markdown?: string | null;
  readonly html?: string | null;
  readonly metaTags?: readonly MetaTagInput[] | null;
  readonly folderId?: string | null;
  readonly savedAt?: string | null;
  /** Explicitly opt in to user-granted loopback/local study origins (default false). */
  readonly allowLoopback?: boolean;
}

export type SaveActivePageResult =
  | {
    readonly ok: true;
    readonly resourceId: string;
    readonly fileId: string;
    readonly path: string;
    readonly indexed: boolean;
    readonly disposition: 'created' | 'restored' | 'deduplicated';
    readonly unitsCreated: number;
    readonly trustOrigin: typeof TRUST_ORIGIN_WEB_UNTRUSTED;
    readonly academicMetadata: StandardAcademicMetadata | null;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
  };

export interface ImportDownloadDeps extends BrowserLearningVfsDeps {
  downloads: Pick<DownloadRuntime, 'readVerifiedDownloadBytes'>;
}

export interface ImportDownloadInput {
  readonly downloadId: string;
  readonly folderId?: string | null;
  readonly browserSessionId?: string;
  readonly chatSessionId?: string;
  readonly title?: string | null;
}

export type ImportDownloadResult =
  | {
    readonly ok: true;
    readonly resourceId: string;
    readonly fileId: string;
    readonly path: string;
    readonly filename: string;
    readonly extension: LearningDocumentExtension;
    readonly mimeType: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly indexed: boolean;
    readonly pipelineTriggered: boolean;
    readonly disposition: 'created' | 'restored' | 'deduplicated';
    readonly trustOrigin: typeof TRUST_ORIGIN_WEB_UNTRUSTED;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
  };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256Hex(data: string | Uint8Array): string {
  return sha256HexSync(data);
}

function decodeHtmlEntities(input: string): string {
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

function clampAcademicField(raw: string | null | undefined, maxChars = MAX_ACADEMIC_FIELD_CHARS): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(decodeHtmlEntities(raw))
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return null;
  const chars = [...cleaned];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() : cleaned;
}

function normalizeDoi(raw: string | null | undefined): string | null {
  const cleaned = clampAcademicField(raw, 256);
  if (cleaned === null) return null;
  const stripped = cleaned
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^info:doi\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  const match = /\b(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(stripped);
  if (match === null) return null;
  const doi = match[1]!.replace(/[.,;)\]]+$/, '');
  return clampAcademicField(doi, MAX_ACADEMIC_FIELD_CHARS);
}

function extractYear(raw: string | null | undefined): string | null {
  const cleaned = clampAcademicField(raw, 64);
  if (cleaned === null) return null;
  const match = /\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/.exec(cleaned);
  return match ? match[1]! : null;
}

function parseTagAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrSource)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function extractMetaTagsFromHtml(html: string): MetaTagInput[] {
  const tags: MetaTagInput[] = [];
  const metaRegex = /<meta\b([^>]*)\/?>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaRegex.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[1]!);
    if (attrs.content !== undefined && (attrs.name !== undefined || attrs.property !== undefined)) {
      tags.push({
        name: attrs.name ?? null,
        property: attrs.property ?? null,
        content: attrs.content,
      });
    }
  }
  return tags;
}

function extractJsonLdFromHtml(html: string): unknown[] {
  const blocks: unknown[] = [];
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[1]!);
    const type = (attrs.type ?? '').toLowerCase();
    if (!type.includes('ld+json')) continue;
    const raw = match[2]!.trim();
    if (raw === '') continue;
    try {
      blocks.push(JSON.parse(raw) as unknown);
    } catch {
      continue;
    }
  }
  return blocks;
}

function extractCoinsFromHtml(html: string): string[] {
  const results: string[] = [];
  const spanRegex = /<span\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = spanRegex.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[1]!);
    const cls = (attrs.class ?? '').split(/\s+/);
    if (cls.includes('Z3988') && typeof attrs.title === 'string' && attrs.title.trim() !== '') {
      results.push(attrs.title);
    }
  }
  return results;
}

function extractAlternatePdfLinksFromHtml(html: string): string[] {
  const links: string[] = [];
  const linkRegex = /<link\b([^>]*)\/?>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[1]!);
    const relTokens = (attrs.rel ?? '').toLowerCase().split(/\s+/);
    const typeVal = (attrs.type ?? '').toLowerCase().trim();
    const href = (attrs.href ?? '').trim();
    if (href !== '' && relTokens.includes('alternate') && typeVal === 'application/pdf') {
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
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const normalized = parsed.toString();
  if (isLoopbackHost(parsed.hostname) || isBlockedForAgent(normalized)) return null;
  return normalized.length <= MAX_ACADEMIC_PDF_URL_CHARS ? normalized : null;
}

function deriveCanonicalRepositoryPdf(rawPageUrl: string | null | undefined): {
  pdfUrl: string;
  doi?: string | null;
} | null {
  if (typeof rawPageUrl !== 'string' || rawPageUrl.trim() === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(rawPageUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  // 1. arXiv: /abs/<id> or /html/<id> -> https://arxiv.org/pdf/<id>.pdf
  if (host === 'arxiv.org' || host === 'www.arxiv.org' || host === 'export.arxiv.org') {
    const arxivMatch = /^\/(?:abs|html)\/((?:[a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?)(?:\.html|\/)?$/i.exec(pathname);
    if (arxivMatch !== null) {
      const paperId = arxivMatch[1]!;
      const baseId = paperId.replace(/v\d+$/i, '');
      const inferredDoi = /^\d{4}\.\d{4,5}$/.test(baseId) ? `10.48550/arXiv.${baseId}` : null;
      return {
        pdfUrl: `https://arxiv.org/pdf/${paperId}.pdf`,
        doi: inferredDoi,
      };
    }
  }

  // 2. ACL Anthology: https://aclanthology.org/<paperId>/ -> https://aclanthology.org/<paperId>.pdf
  if (host === 'aclanthology.org' || host === 'www.aclanthology.org') {
    const aclMatch = /^\/((?:\d{4}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|[A-Z]\d{2}-\d{3,4}))\/?$/i.exec(pathname);
    if (aclMatch !== null && !aclMatch[1]!.toLowerCase().endsWith('.pdf')) {
      return {
        pdfUrl: `https://aclanthology.org/${aclMatch[1]!}.pdf`,
      };
    }
  }

  // 3. OpenReview: https://openreview.net/forum?id=<id> -> https://openreview.net/pdf?id=<id>
  if (host === 'openreview.net' || host === 'www.openreview.net') {
    const id = parsed.searchParams.get('id')?.trim() ?? '';
    if (pathname === '/forum' && id !== '' && /^[A-Za-z0-9_-]+$/.test(id)) {
      return {
        pdfUrl: `https://openreview.net/pdf?id=${encodeURIComponent(id)}`,
      };
    }
  }

  // 4. bioRxiv / medRxiv: /content/10.1101/... -> .full.pdf
  if (
    host === 'biorxiv.org'
    || host === 'www.biorxiv.org'
    || host === 'medrxiv.org'
    || host === 'www.medrxiv.org'
  ) {
    const canonicalHost = host.includes('medrxiv') ? 'www.medrxiv.org' : 'www.biorxiv.org';
    const rxivMatch = /^\/content\/(10\.\d{4,9}\/[^/?#]+?)(?:\.(?:abstract|full(?:\.pdf)?|article-info|article-metrics))?\/?$/i.exec(pathname);
    if (rxivMatch !== null) {
      const doiPath = rxivMatch[1]!;
      const baseDoi = doiPath.replace(/v\d+$/i, '');
      return {
        pdfUrl: `https://${canonicalHost}/content/${doiPath}.full.pdf`,
        doi: normalizeDoi(baseDoi),
      };
    }
  }

  // 5. PubMed Central (PMC): /articles/PMC<digits>/ -> https://pmc.ncbi.nlm.nih.gov/articles/PMC<digits>/pdf/
  if (host === 'pmc.ncbi.nlm.nih.gov' || (host === 'www.ncbi.nlm.nih.gov' && pathname.startsWith('/pmc/'))) {
    const pmcMatch = /\/articles\/(PMC\d+)(?:\/|$)/i.exec(pathname);
    if (pmcMatch !== null) {
      const pmcId = pmcMatch[1]!.toUpperCase();
      return {
        pdfUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcId}/pdf/`,
      };
    }
  }

  return null;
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
}): { pdfUrl: string | null; source: 'tier1' | 'tier2' | null; inferredDoi: string | null } {
  const baseUrl = typeof input.pageUrl === 'string' && input.pageUrl.trim() !== '' ? input.pageUrl.trim() : null;
  const html = typeof input.html === 'string' ? input.html : '';
  const metaTags: MetaTagInput[] = [
    ...(input.metaTags ?? []),
    ...(html !== '' ? extractMetaTagsFromHtml(html) : []),
  ];

  // Tier 1a: <meta name="citation_pdf_url" | "eprints.document_url" | "bepress_citation_pdf_url">
  for (const tag of metaTags) {
    const name = (tag.name ?? tag.property ?? '').trim().toLowerCase();
    if (
      name === 'citation_pdf_url'
      || name === 'eprints.document_url'
      || name === 'bepress_citation_pdf_url'
    ) {
      const resolved = sanitizeAcademicPdfUrl(tag.content, baseUrl);
      if (resolved !== null) {
        return { pdfUrl: resolved, source: 'tier1', inferredDoi: null };
      }
    }
  }

  // Tier 1b: <link rel="alternate" type="application/pdf" href="...">
  if (html !== '') {
    for (const href of extractAlternatePdfLinksFromHtml(html)) {
      const resolved = sanitizeAcademicPdfUrl(href, baseUrl);
      if (resolved !== null) {
        return { pdfUrl: resolved, source: 'tier1', inferredDoi: null };
      }
    }
  }

  // Tier 1c: Schema.org JSON-LD encoding / associatedMedia / distribution
  const jsonLdBlocks: unknown[] = [
    ...(input.jsonLd ?? []),
    ...(html !== '' ? extractJsonLdFromHtml(html) : []),
  ];
  let jsonLdPdf: string | null = null;
  const scanJsonLdMedia = (node: unknown): void => {
    if (jsonLdPdf !== null || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) scanJsonLdMedia(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) {
      for (const child of obj['@graph']) scanJsonLdMedia(child);
    }
    for (const key of ['encoding', 'associatedMedia', 'distribution']) {
      const mediaRaw = obj[key];
      const list = Array.isArray(mediaRaw) ? mediaRaw : mediaRaw !== undefined ? [mediaRaw] : [];
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object') continue;
        const m = entry as Record<string, unknown>;
        const fmt = String(m.encodingFormat ?? m.fileFormat ?? '').toLowerCase();
        const candidateUrl = typeof m.contentUrl === 'string'
          ? m.contentUrl
          : (typeof m.url === 'string' ? m.url : null);
        if (candidateUrl !== null && (fmt === 'application/pdf' || /\.pdf(?:$|[?#])/i.test(candidateUrl))) {
          const resolved = sanitizeAcademicPdfUrl(candidateUrl, baseUrl);
          if (resolved !== null) {
            jsonLdPdf = resolved;
            return;
          }
        }
      }
    }
  };
  for (const block of jsonLdBlocks) scanJsonLdMedia(block);
  if (jsonLdPdf !== null) {
    return { pdfUrl: jsonLdPdf, source: 'tier1', inferredDoi: null };
  }

  // Tier 2: Canonical academic repository URL rules
  const tier2 = deriveCanonicalRepositoryPdf(baseUrl);
  if (tier2 !== null) {
    const resolved = sanitizeAcademicPdfUrl(tier2.pdfUrl, baseUrl);
    if (resolved !== null) {
      return {
        pdfUrl: resolved,
        source: 'tier2',
        inferredDoi: tier2.doi ?? null,
      };
    }
  }

  return { pdfUrl: null, source: null, inferredDoi: null };
}

function escapeBibtexValue(value: string): string {
  return value
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([{}%&#_^~])/g, '\\$1');
}

function buildBibtexKey(
  authors: readonly string[],
  year: string | null,
  title: string | null,
): string {
  const firstAuthor = authors[0] ?? 'unknown';
  const lastToken = firstAuthor.includes(',')
    ? firstAuthor.split(',')[0]!
    : firstAuthor.trim().split(/\s+/).at(-1) ?? 'unknown';
  const authorSlug = lastToken.toLowerCase().replace(/[^a-z0-9]/g, '') || 'ref';
  const yearSlug = year ?? 'nd';
  const titleWord = (title ?? 'untitled')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .find(word => word.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'into'].includes(word))
    ?? 'work';
  return `${authorSlug}${yearSlug}${titleWord}`.slice(0, 48);
}

function formatBibtex(meta: Omit<StandardAcademicMetadata, 'bibtex'>): string | null {
  if (meta.title === null && meta.doi === null && meta.authors.length === 0) return null;
  const key = buildBibtexKey(meta.authors, meta.year, meta.title);
  const fields: Array<[string, string]> = [];
  if (meta.title !== null) fields.push(['title', `{${escapeBibtexValue(meta.title)}}`]);
  if (meta.authors.length > 0) {
    fields.push(['author', meta.authors.map(escapeBibtexValue).join(' and ')]);
  }
  if (meta.year !== null) fields.push(['year', meta.year]);
  if (meta.venue !== null) {
    const venueField = meta.entryType === 'inproceedings' ? 'booktitle' : 'journal';
    fields.push([venueField, escapeBibtexValue(meta.venue)]);
  }
  if (meta.publisher !== null) fields.push(['publisher', escapeBibtexValue(meta.publisher)]);
  if (meta.volume !== null) fields.push(['volume', escapeBibtexValue(meta.volume)]);
  if (meta.issue !== null) fields.push(['number', escapeBibtexValue(meta.issue)]);
  if (meta.pages !== null) fields.push(['pages', escapeBibtexValue(meta.pages)]);
  if (meta.doi !== null) fields.push(['doi', escapeBibtexValue(meta.doi)]);
  if (meta.url !== null) fields.push(['url', escapeBibtexValue(meta.url)]);
  const body = fields.map(([k, v]) => `  ${k} = {${v}}`).join(',\n');
  return `@${meta.entryType}{${key},\n${body}\n}`;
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
  const input: AcademicMetadataSourceInput = typeof htmlOrMeta === 'string'
    ? { html: htmlOrMeta }
    : htmlOrMeta;
  const html = typeof input.html === 'string' ? input.html : '';
  const metaTags: MetaTagInput[] = [
    ...(input.metaTags ?? []),
    ...(html !== '' ? extractMetaTagsFromHtml(html) : []),
  ];
  const jsonLdBlocks: unknown[] = [
    ...(input.jsonLd ?? []),
    ...(html !== '' ? extractJsonLdFromHtml(html) : []),
  ];
  const coinsList: string[] = [
    ...(input.coins ?? []),
    ...(html !== '' ? extractCoinsFromHtml(html) : []),
  ];

  const sources = new Set<AcademicMetadataSourceKind>();
  let title: string | null = null;
  const authors: string[] = [];
  const authorSet = new Set<string>();
  let year: string | null = null;
  let doi: string | null = null;
  let venue: string | null = null;
  let publisher: string | null = null;
  let volume: string | null = null;
  let issue: string | null = null;
  let firstPage: string | null = null;
  let lastPage: string | null = null;
  let pages: string | null = null;
  let pdfUrl: string | null = null;
  let url: string | null = clampAcademicField(input.url);
  let entryType: 'article' | 'inproceedings' | 'book' | 'misc' = 'misc';

  const addAuthor = (raw: string | null | undefined): void => {
    if (authors.length >= MAX_ACADEMIC_AUTHORS) return;
    const normalized = clampAcademicField(raw);
    if (normalized === null) return;
    const key = normalized.toLowerCase();
    if (authorSet.has(key)) return;
    authorSet.add(key);
    authors.push(normalized);
  };

  // 1. Highwire Press <meta name="citation_*">
  for (const tag of metaTags) {
    const name = (tag.name ?? tag.property ?? '').trim().toLowerCase();
    const content = tag.content ?? '';
    if (!name.startsWith('citation_')) continue;
    sources.add('highwire');
    switch (name) {
      case 'citation_title': title ??= clampAcademicField(content); break;
      case 'citation_author': addAuthor(content); break;
      case 'citation_publication_date':
      case 'citation_date':
      case 'citation_year':
      case 'citation_online_date':
        year ??= extractYear(content);
        break;
      case 'citation_doi':
        doi ??= normalizeDoi(content);
        if (doi !== null) sources.add('doi');
        break;
      case 'citation_journal_title':
        venue ??= clampAcademicField(content);
        if (entryType === 'misc') entryType = 'article';
        break;
      case 'citation_conference_title':
        venue ??= clampAcademicField(content);
        entryType = 'inproceedings';
        break;
      case 'citation_inbook_title':
      case 'citation_book_title':
        venue ??= clampAcademicField(content);
        if (entryType === 'misc') entryType = 'book';
        break;
      case 'citation_publisher': publisher ??= clampAcademicField(content); break;
      case 'citation_volume': volume ??= clampAcademicField(content); break;
      case 'citation_issue': issue ??= clampAcademicField(content); break;
      case 'citation_firstpage': firstPage ??= clampAcademicField(content); break;
      case 'citation_lastpage': lastPage ??= clampAcademicField(content); break;
      case 'citation_pdf_url': pdfUrl ??= sanitizeAcademicPdfUrl(content, input.url); break;
      case 'citation_abstract_html_url':
      case 'citation_fulltext_html_url':
        url ??= clampAcademicField(content);
        break;
    }
  }

  // 2. Dublin Core <meta name="DC.*"> / <meta name="dcterms.*">
  for (const tag of metaTags) {
    const name = (tag.name ?? tag.property ?? '').trim().toLowerCase();
    const content = tag.content ?? '';
    if (!name.startsWith('dc.') && !name.startsWith('dcterms.')) continue;
    sources.add('dublin_core');
    const suffix = name.slice(name.indexOf('.') + 1);
    switch (suffix) {
      case 'title': title ??= clampAcademicField(content); break;
      case 'creator':
      case 'contributor':
        addAuthor(content);
        break;
      case 'date':
      case 'issued':
      case 'created':
        year ??= extractYear(content);
        break;
      case 'identifier': {
        const parsedDoi = normalizeDoi(content);
        if (parsedDoi !== null) {
          doi ??= parsedDoi;
          sources.add('doi');
        }
        break;
      }
      case 'publisher': publisher ??= clampAcademicField(content); break;
      case 'source':
      case 'ispartof':
        venue ??= clampAcademicField(content);
        break;
      case 'type':
        if (/article|journal/i.test(content) && entryType === 'misc') entryType = 'article';
        else if (/conference|proceeding/i.test(content) && entryType === 'misc') entryType = 'inproceedings';
        else if (/book/i.test(content) && entryType === 'misc') entryType = 'book';
        break;
    }
  }

  // 3. Schema.org JSON-LD
  const visitJsonLdNode = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visitJsonLdNode(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) {
      for (const child of obj['@graph']) visitJsonLdNode(child);
    }
    const rawType = obj['@type'];
    const types = Array.isArray(rawType) ? rawType.map(String) : typeof rawType === 'string' ? [rawType] : [];
    const isScholarly = types.some(t => /ScholarlyArticle|Article|Book|Report|Thesis|CreativeWork/i.test(t));
    if (!isScholarly) return;
    sources.add('json_ld');
    if (types.some(t => /Book/i.test(t)) && entryType === 'misc') entryType = 'book';
    else if (types.some(t => /Article/i.test(t)) && entryType === 'misc') entryType = 'article';

    if (typeof obj.headline === 'string') title ??= clampAcademicField(obj.headline);
    if (typeof obj.name === 'string') title ??= clampAcademicField(obj.name);
    if (typeof obj.datePublished === 'string') year ??= extractYear(obj.datePublished);
    if (typeof obj.url === 'string') url ??= clampAcademicField(obj.url);

    const rawAuthors = Array.isArray(obj.author) ? obj.author : obj.author !== undefined ? [obj.author] : [];
    for (const entry of rawAuthors) {
      if (typeof entry === 'string') addAuthor(entry);
      else if (entry !== null && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.name === 'string') addAuthor(rec.name);
        else if (typeof rec.givenName === 'string' || typeof rec.familyName === 'string') {
          addAuthor(`${String(rec.givenName ?? '')} ${String(rec.familyName ?? '')}`);
        }
      }
    }

    const identifiers = [
      obj.identifier,
      obj.sameAs,
      ...(Array.isArray(obj.identifier) ? obj.identifier : []),
      ...(Array.isArray(obj.sameAs) ? obj.sameAs : []),
    ];
    for (const id of identifiers) {
      if (typeof id === 'string') {
        const parsedDoi = normalizeDoi(id);
        if (parsedDoi !== null) {
          doi ??= parsedDoi;
          sources.add('doi');
        }
      } else if (id !== null && typeof id === 'object' && typeof (id as Record<string, unknown>).value === 'string') {
        const parsedDoi = normalizeDoi(String((id as Record<string, unknown>).value));
        if (parsedDoi !== null) {
          doi ??= parsedDoi;
          sources.add('doi');
        }
      }
    }

    if (obj.publisher !== null && typeof obj.publisher === 'object'
      && typeof (obj.publisher as Record<string, unknown>).name === 'string') {
      publisher ??= clampAcademicField(String((obj.publisher as Record<string, unknown>).name));
    }
    if (obj.isPartOf !== null && typeof obj.isPartOf === 'object'
      && typeof (obj.isPartOf as Record<string, unknown>).name === 'string') {
      venue ??= clampAcademicField(String((obj.isPartOf as Record<string, unknown>).name));
    }
    if (typeof obj.volumeNumber === 'string' || typeof obj.volumeNumber === 'number') {
      volume ??= clampAcademicField(String(obj.volumeNumber));
    }
    if (typeof obj.issueNumber === 'string' || typeof obj.issueNumber === 'number') {
      issue ??= clampAcademicField(String(obj.issueNumber));
    }
    if (typeof obj.pageStart === 'string' || typeof obj.pageStart === 'number') {
      firstPage ??= clampAcademicField(String(obj.pageStart));
    }
    if (typeof obj.pageEnd === 'string' || typeof obj.pageEnd === 'number') {
      lastPage ??= clampAcademicField(String(obj.pageEnd));
    }
  };
  for (const block of jsonLdBlocks) visitJsonLdNode(block);

  // 4. COinS (OpenURL Z39.88)
  for (const coin of coinsList) {
    const params = new URLSearchParams(coin);
    if (!params.has('ctx_ver') && !params.has('rft.atitle') && !params.has('rft.btitle')
      && !params.has('rft.title') && !params.has('rft_id')) {
      continue;
    }
    sources.add('coins');
    title ??= clampAcademicField(params.get('rft.atitle') ?? params.get('rft.btitle') ?? params.get('rft.title'));
    for (const au of params.getAll('rft.au')) addAuthor(au);
    const aulast = params.get('rft.aulast');
    const aufirst = params.get('rft.aufirst');
    if (aulast !== null) addAuthor(aufirst !== null ? `${aufirst} ${aulast}` : aulast);
    year ??= extractYear(params.get('rft.date'));
    venue ??= clampAcademicField(params.get('rft.jtitle') ?? params.get('rft.btitle'));
    publisher ??= clampAcademicField(params.get('rft.pub'));
    volume ??= clampAcademicField(params.get('rft.volume'));
    issue ??= clampAcademicField(params.get('rft.issue'));
    firstPage ??= clampAcademicField(params.get('rft.spage'));
    lastPage ??= clampAcademicField(params.get('rft.epage'));
    pages ??= clampAcademicField(params.get('rft.pages'));
    const genre = params.get('rft.genre') ?? '';
    if (genre === 'article' && entryType === 'misc') entryType = 'article';
    else if (genre === 'proceeding' || genre === 'conference') entryType = 'inproceedings';
    else if (genre === 'book' && entryType === 'misc') entryType = 'book';
    for (const rftId of params.getAll('rft_id')) {
      const parsedDoi = normalizeDoi(rftId);
      if (parsedDoi !== null) {
        doi ??= parsedDoi;
        sources.add('doi');
      }
    }
  }

  // 5. Fallback DOI scan from explicit doi meta or doi.org anchor in HTML
  if (doi === null && html !== '') {
    const doiMatch = /https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(html);
    if (doiMatch !== null) {
      doi = normalizeDoi(doiMatch[1]);
      if (doi !== null) sources.add('doi');
    }
  }

  // 6. Two-tier associated PDF direct-link resolution (Tier-1 open tags/JSON-LD + Tier-2 canonical repo rules)
  const resolvedPdf = resolveAssociatedAcademicPdfUrl({
    pageUrl: input.url ?? url,
    metaTags,
    html,
    jsonLd: jsonLdBlocks,
  });
  if (pdfUrl === null && resolvedPdf.pdfUrl !== null) {
    pdfUrl = resolvedPdf.pdfUrl;
    if (resolvedPdf.source === 'tier2') {
      sources.add('canonical_url');
    } else if (resolvedPdf.source === 'tier1' && sources.size === 0) {
      sources.add('highwire');
    }
  }
  if (doi === null && resolvedPdf.inferredDoi !== null) {
    doi = resolvedPdf.inferredDoi;
    sources.add('doi');
  }
  if (title === null && sources.size > 0 && typeof input.fallbackTitle === 'string') {
    title = clampAcademicField(input.fallbackTitle);
  }

  if (pages === null && firstPage !== null) {
    pages = clampAcademicField(lastPage !== null ? `${firstPage}--${lastPage}` : firstPage);
  }

  const base: Omit<StandardAcademicMetadata, 'bibtex'> = {
    title,
    authors,
    year,
    doi,
    venue,
    publisher,
    volume,
    issue,
    pages,
    pdfUrl,
    url,
    entryType,
    sources: [...sources],
  };
  return {
    ...base,
    bibtex: formatBibtex(base),
  };
}

const HTML5_VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img',
  'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const HIDDEN_STYLE_PATTERNS: readonly RegExp[] = [
  /display\s*:\s*none\b/i,
  /visibility\s*:\s*(?:hidden|collapse)\b/i,
  /opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$)/i,
  /font-size\s*:\s*0(?:px|em|rem|%)?(?:\s*;|\s*$)/i,
  /clip-path\s*:\s*inset\(\s*100%\s*\)/i,
  /text-indent\s*:\s*-\d{3,}px/i,
];

function isHiddenAttributeList(attrText: string): boolean {
  const attrTokenRegex = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrTokenRegex.exec(attrText)) !== null) {
    const key = match[1]!.toLowerCase();
    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    const decodedVal = decodeHtmlEntities(rawVal);

    if (key === 'hidden') {
      if (!hasValue) return true;
      if (decodedVal.trim().toLowerCase() !== 'false') return true;
    } else if (key === 'aria-hidden') {
      if (decodedVal.trim().toLowerCase() === 'true') return true;
    } else if (key === 'style') {
      if (HIDDEN_STYLE_PATTERNS.some(pattern => pattern.test(decodedVal))) return true;
      const zeroW = /\bwidth\s*:\s*0(?:px)?(?:\s*;|\s*$)/i.test(decodedVal);
      const zeroH = /\bheight\s*:\s*0(?:px)?(?:\s*;|\s*$)/i.test(decodedVal);
      if (zeroW && zeroH) return true;
    }
  }
  return false;
}

function stripHiddenHtmlBlocks(html: string): string {
  const out = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  // Stack-aware removal of any element whose opening tag carries hidden
  // computed-style / aria-hidden / hidden attributes (handles arbitrary nesting).
  const openTagRegex = /<([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let result = '';
  let cursor = 0;

  while (cursor < out.length) {
    openTagRegex.lastIndex = cursor;
    const match = openTagRegex.exec(out);
    if (match === null) {
      result += out.slice(cursor);
      break;
    }
    const tagName = match[1]!;
    const attrs = match[2] ?? '';
    const matchStart = match.index;
    const matchEnd = openTagRegex.lastIndex;

    if (!isHiddenAttributeList(attrs)) {
      result += out.slice(cursor, matchEnd);
      cursor = matchEnd;
      continue;
    }

    result += out.slice(cursor, matchStart);
    const lowerTagName = tagName.toLowerCase();
    if (attrs.trimEnd().endsWith('/') || HTML5_VOID_ELEMENTS.has(lowerTagName)) {
      cursor = matchEnd;
      continue;
    }

    // Scan forward for the matching closing tag of the same non-void tagName.
    const nestedRegex = new RegExp(`<(\\/?)${tagName}\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, 'gi');
    nestedRegex.lastIndex = matchEnd;
    let depth = 1;
    let scanEnd = out.length;
    let nestedMatch: RegExpExecArray | null;
    while ((nestedMatch = nestedRegex.exec(out)) !== null) {
      if (nestedMatch[1] === '/') {
        depth -= 1;
        if (depth === 0) {
          scanEnd = nestedRegex.lastIndex;
          break;
        }
      } else if (!nestedMatch[0].endsWith('/>')) {
        depth += 1;
      }
    }
    cursor = scanEnd;
  }

  return result;
}

function formatTableCellMath(rawTex: string): string {
  const collapsed = rawTex
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed === '') return '';
  const escapedPipes = collapsed
    .replace(/\\\|(?=[a-zA-Z])/g, '\\Vert ')
    .replace(/\\\|/g, '\\Vert')
    .replace(/\|(?=[a-zA-Z])/g, '\\vert ')
    .replace(/\|/g, '\\vert');
  return `$${escapedPipes}$`;
}

/**
 * Cleans HTML or Markdown by removing hidden/invisible DOM nodes
 * while preserving fenced code blocks, GFM tables, and KaTeX/MathJax LaTeX formulas.
 */
export function sanitizeVisibleMarkdown(input: {
  readonly html?: string | null;
  readonly markdown?: string | null;
}): string {
  if (typeof input.html === 'string' && input.html.trim() !== '') {
    // 1. Strip hidden/invisible elements FIRST (with per-attribute entity checks)
    // so untrusted pages cannot smuggle hidden text inside <pre><code> or data-tex placeholders.
    let cleaned = stripHiddenHtmlBlocks(input.html);

    // 2. Stash real fenced <pre><code> blocks before math/table extraction so literal code
    // is never mutated by math or table placeholder expansion.
    const codePlaceholders: string[] = [];
    cleaned = cleaned.replace(
      /<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi,
      (_, attrs: string, body: string) => {
        const langMatch = /class\s*=\s*["'][^"']*language-([a-zA-Z0-9_+-]+)/i.exec(attrs);
        const lang = langMatch ? langMatch[1]! : '';
        const idx = codePlaceholders.length;
        codePlaceholders.push(`\n\`\`\`${lang}\n${decodeHtmlEntities(body).replace(/\n+$/, '')}\n\`\`\`\n`);
        return `@@DS_CODE_${idx}@@`;
      },
    );

    // 3. Preserve MathJax/KaTeX LaTeX annotations (MathML <annotation> is not aria-hidden).
    const mathEntries: Array<{ tex: string; display: boolean }> = [];
    const stashMath = (tex: string, display: boolean): string => {
      const idx = mathEntries.length;
      const trimmed = decodeHtmlEntities(tex).trim();
      mathEntries.push({ tex: trimmed, display });
      return `@@DS_MATH_${idx}@@`;
    };

    cleaned = cleaned.replace(
      /<span\b[^>]*class\s*=\s*["'][^"']*katex-display[^"']*["'][^>]*>[\s\S]*?<annotation\b[^>]*encoding\s*=\s*["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>[\s\S]*?<\/span>/gi,
      (_, tex: string) => stashMath(tex, true),
    );
    cleaned = cleaned.replace(
      /<math\b([^>]*)>[\s\S]*?<annotation\b[^>]*encoding\s*=\s*["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>[\s\S]*?<\/math>/gi,
      (_, attrs: string, tex: string) => stashMath(tex, /display\s*=\s*["']block["']/i.test(attrs)),
    );
    cleaned = cleaned.replace(
      /<math\b([^>]*\balttext\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*)>[\s\S]*?<\/math>/gi,
      (_, attrs: string, dq: string | undefined, sq: string | undefined) => (
        stashMath(dq ?? sq ?? '', /display\s*=\s*["']block["']/i.test(attrs))
      ),
    );
    cleaned = cleaned.replace(
      /<([a-zA-Z0-9-]+)\b[^>]*\b(?:data-tex|data-latex)\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>[\s\S]*?<\/\1>/gi,
      (_, _tag: string, dq: string | undefined, sq: string | undefined) => stashMath(dq ?? sq ?? '', false),
    );

    // 4. Preserve GFM tables separately from code blocks, expanding cell math inline with
    // pipe (`|` -> `\vert`) and newline folding so Markdown table cells stay intact.
    const tablePlaceholders: string[] = [];
    cleaned = cleaned.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner: string) => {
      const rows: string[][] = [];
      const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
      let rowMatch: RegExpExecArray | null;
      while ((rowMatch = rowRegex.exec(tableInner)) !== null) {
        const cells: string[] = [];
        const cellRegex = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
        let cellMatch: RegExpExecArray | null;
        while ((cellMatch = cellRegex.exec(rowMatch[1]!)) !== null) {
          const baseCellText = decodeHtmlEntities(cellMatch[1]!.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
            .replace(/\s+/g, ' ')
            .replace(/\|/g, '\\|')
            .trim();
          const cellWithMath = baseCellText.replace(/@@DS_MATH_(\d+)@@/g, (full, idxStr: string) => {
            const entry = mathEntries[Number(idxStr)];
            return entry ? formatTableCellMath(entry.tex) : full;
          });
          cells.push(cellWithMath);
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length === 0) return tableInner;
      const colCount = Math.max(...rows.map(r => r.length));
      const pad = (r: string[]): string[] => Array.from({ length: colCount }, (__, idx) => r[idx] ?? '');
      const header = `| ${pad(rows[0]!).join(' | ')} |`;
      const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
      const bodyRows = rows.slice(1).map(r => `| ${pad(r).join(' | ')} |`);
      const idx = tablePlaceholders.length;
      tablePlaceholders.push(`\n${[header, sep, ...bodyRows].join('\n')}\n`);
      return `@@DS_TABLE_${idx}@@`;
    });

    // 5. Convert semantic HTML blocks to Markdown.
    cleaned = cleaned
      .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, body: string) => (
        `\n${'#'.repeat(Number(level))} ${body.replace(/<[^>]+>/g, '').trim()}\n`
      ))
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, body: string) => `\`${decodeHtmlEntities(body)}\``)
      .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs: string, body: string) => {
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const href = hrefMatch ? decodeHtmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? '') : '';
        const text = body.replace(/<[^>]+>/g, '').trim();
        if (href !== '' && /^https?:\/\//i.test(href) && text !== '') return `[${text}](${href})`;
        return text;
      })
      .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, body: string) => `\n- ${body.replace(/<[^>]+>/g, '').trim()}`)
      .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, body: string) => (
        `\n> ${body.replace(/<[^>]+>/g, '').trim()}\n`
      ))
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|section|article|tr|ul|ol|table)>/gi, '\n\n')
      .replace(/<[^>]+>/g, '');

    cleaned = decodeHtmlEntities(cleaned);
    for (let i = 0; i < tablePlaceholders.length; i += 1) {
      const value = tablePlaceholders[i]!;
      cleaned = cleaned.replaceAll(`@@DS_TABLE_${i}@@`, () => value);
    }
    for (let i = 0; i < mathEntries.length; i += 1) {
      const entry = mathEntries[i]!;
      const rendered = entry.display ? `\n$$\n${entry.tex}\n$$\n` : `$${entry.tex}$`;
      cleaned = cleaned.replaceAll(`@@DS_MATH_${i}@@`, () => rendered);
    }
    for (let i = 0; i < codePlaceholders.length; i += 1) {
      const value = codePlaceholders[i]!;
      cleaned = cleaned.replaceAll(`@@DS_CODE_${i}@@`, () => value);
    }
    return cleaned.replace(/\n{3,}/g, '\n\n').trim();
  }

  const rawMarkdown = input.markdown ?? '';
  // Preserve fenced code blocks while stripping hidden inline HTML / comments.
  const fencedBlocks: string[] = [];
  let sanitized = rawMarkdown.replace(/```[\s\S]*?```/g, block => {
    const idx = fencedBlocks.length;
    fencedBlocks.push(block);
    return `@@DS_FENCE_${idx}@@`;
  });
  sanitized = stripHiddenHtmlBlocks(sanitized);
  for (let i = 0; i < fencedBlocks.length; i += 1) {
    const value = fencedBlocks[i]!;
    sanitized = sanitized.replaceAll(`@@DS_FENCE_${i}@@`, () => value);
  }
  return sanitized.replace(/\n{3,}/g, '\n\n').trim();
}

function formatLearningWebpageMarkdown(
  title: string,
  url: string,
  content: string,
): string {
  const safeHeading = [...title]
    .map(ch => (/\p{Cc}/u.test(ch) ? ' ' : ch))
    .join('')
    .trim();
  return [
    '---',
    `title: ${yamlScalar(title)}`,
    `source: ${yamlScalar(url)}`,
    `trust_origin: ${yamlScalar(TRUST_ORIGIN_WEB_UNTRUSTED)}`,
    '---',
    '',
    `# ${safeHeading}`,
    '',
    `Source: <${url}>`,
    '',
    content.trim(),
    '',
  ].join('\n');
}

function extractExistingResourceMetadata(
  repos: VfsReposService,
  conn: SqlExecutor,
  resourceId: string,
  log?: BrowserLearningVfsDeps['log'],
  tag = 'learning_bridge',
): { currentObj: Record<string, unknown> | null; existingExtra: Record<string, unknown> | null } {
  const currentRes = typeof repos.resources.getResource === 'function'
    ? repos.resources.getResource(conn, resourceId)
    : null;
  const rawMeta = currentRes !== null
    ? ((currentRes as unknown as { metadataJson?: unknown; metadata?: unknown }).metadataJson
      ?? (currentRes as unknown as { metadata?: unknown }).metadata)
    : null;
  let currentObj: Record<string, unknown> | null = null;
  if (typeof rawMeta === 'string') {
    try {
      currentObj = JSON.parse(rawMeta) as Record<string, unknown>;
    } catch (parseErr) {
      log?.('debug', `[${tag}] existing metadata parse skipped: ${errorMessage(parseErr)}`);
    }
  } else if (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    currentObj = rawMeta as Record<string, unknown>;
  }
  const existingExtra = currentObj?.extra !== null && typeof currentObj?.extra === 'object' && !Array.isArray(currentObj?.extra)
    ? (currentObj.extra as Record<string, unknown>)
    : null;
  return { currentObj, existingExtra };
}

function tryResolveZeroWriteDedupe(
  conn: SqlExecutor,
  repos: VfsReposService,
  existing: VfsFile | null,
  folderId: string | null,
  requireNonEmptyUnits: boolean,
  log?: BrowserLearningVfsDeps['log'],
  tag = 'learning_bridge',
): { resourceId: string; unitsCount: number; alreadyIndexedOrQueued: boolean } | null {
  if (
    existing === null
    || existing.status !== 'active'
    || existing.resourceId == null
    || existing.blobHash == null
  ) {
    return null;
  }
  if (typeof repos.folders.getFolderItemByItemId === 'function') {
    const folderItem = repos.folders.getFolderItemByItemId(conn, 'file', existing.id);
    if (folderItem === null || (folderItem.folderId ?? null) !== folderId) {
      return null;
    }
  }
  const { existingExtra } = extractExistingResourceMetadata(repos, conn, existing.resourceId, log, tag);
  if (existingExtra?.trust_origin !== TRUST_ORIGIN_WEB_UNTRUSTED) {
    return null;
  }
  let unitsCount = 0;
  if (typeof repos.embeddingUnits?.getByResource === 'function') {
    const existingUnits = repos.embeddingUnits.getByResource(conn, existing.resourceId);
    unitsCount = existingUnits.length;
    if (requireNonEmptyUnits && unitsCount === 0) {
      return null;
    }
  }
  let alreadyIndexedOrQueued = false;
  if (typeof repos.indexStates?.getIndexState === 'function') {
    const idxState = repos.indexStates.getIndexState(conn, existing.resourceId);
    alreadyIndexedOrQueued = idxState !== null
      && (idxState.state === 'indexed' || idxState.state === 'indexing' || idxState.state === 'pending');
  }
  return {
    resourceId: existing.resourceId,
    unitsCount,
    alreadyIndexedOrQueued,
  };
}

function runAtomicVfsWrite<T>(
  conn: SqlExecutor,
  savepointName: string,
  work: (txConn: SqlExecutor) => T,
  log?: BrowserLearningVfsDeps['log'],
  tag = 'learning_bridge',
): { result: T; usedSqlTransaction: boolean } {
  const handle = conn as Partial<DatabaseHandle>;
  if (typeof handle.transaction === 'function' && conn.inTransaction !== true) {
    const result = handle.transaction(tx => work(tx), { behavior: 'immediate' });
    return { result, usedSqlTransaction: true };
  }
  if (typeof conn.exec === 'function') {
    conn.exec(`SAVEPOINT ${savepointName}`);
    try {
      const result = work(conn);
      conn.exec(`RELEASE SAVEPOINT ${savepointName}`);
      return { result, usedSqlTransaction: true };
    } catch (error) {
      try {
        conn.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      } catch (rbErr) {
        log?.('debug', `[${tag}] savepoint rollback failed: ${errorMessage(rbErr)}`);
      }
      try {
        conn.exec(`RELEASE SAVEPOINT ${savepointName}`);
      } catch (relErr) {
        log?.('debug', `[${tag}] savepoint release failed: ${errorMessage(relErr)}`);
      }
      throw error;
    }
  }
  return { result: work(conn), usedSqlTransaction: false };
}

function enqueueVectorIndex(
  deps: BrowserLearningVfsDeps,
  resourceId: string,
  folderId: string | null,
  tag: string,
): boolean {
  const indexing = deps.indexing();
  if (indexing === null) return false;
  try {
    indexing.markResourcePending(resourceId);
    void indexing.indexResource(resourceId, folderId).catch(error => {
      deps.log?.('warn', `[${tag}] async indexResource(${resourceId}) failed: ${errorMessage(error)}`);
    });
    return true;
  } catch (error) {
    deps.log?.('warn', `[${tag}] enqueue vector index failed: ${errorMessage(error)}`);
    return false;
  }
}

function emitDstuChange(
  deps: BrowserLearningVfsDeps,
  file: VfsFile,
  disposition: 'created' | 'restored' | 'deduplicated',
  tag: string,
): string {
  const node = fileToDstuNode(file);
  const event = {
    type: disposition === 'created' ? 'created' : disposition === 'restored' ? 'restored' : 'updated',
    path: node.path,
    node,
  };
  if (deps.emit) {
    for (const eventName of [`dstu:change:${node.path}`, 'dstu:change']) {
      try { deps.emit(eventName, event); }
      catch (error) {
        deps.log?.('warn', `[${tag}] emit ${eventName} failed: ${errorMessage(error)}`);
      }
    }
  }
  return node.path;
}

/**
 * Handle-direct bridge: writes the active page's computed-style visibility-cleaned
 * Markdown (preserving LaTeX & code blocks) + `trust_origin: 'web_untrusted'`
 * directly into the current study space VFS and enqueues `vfsIndex` vectorization.
 */
export async function saveActivePageToVfs(
  deps: SaveActivePageDeps,
  input: SaveActivePageInput = {},
): Promise<SaveActivePageResult> {
  const conn = deps.connection();
  const repos = deps.repos();
  const blobsDir = deps.blobsDir();
  const unitBuilder = deps.unitBuilder();
  if (conn === null || repos === null || blobsDir === null || unitBuilder === null) {
    return { ok: false, code: 'DEPENDENCY_UNAVAILABLE', error: 'VFS dependencies are unavailable.' };
  }

  let capture: ActivePageCapturePayload | null = null;
  if (input.url === undefined || (input.markdown === undefined && input.html === undefined)) {
    if (!deps.readActivePage) {
      return {
        ok: false,
        code: 'ACTIVE_PAGE_UNAVAILABLE',
        error: 'No active page handle or page content was provided.',
      };
    }
    try {
      capture = await deps.readActivePage();
    } catch (error) {
      return {
        ok: false,
        code: 'ACTIVE_PAGE_READ_FAILED',
        error: `Failed to read active page: ${errorMessage(error)}`,
      };
    }
  }

  const url = (input.url ?? capture?.url ?? '').trim();
  if (url === '') {
    return { ok: false, code: 'INVALID_ARGUMENT', error: 'Active page URL is empty.' };
  }

  if (input.allowLoopback !== true) {
    try {
      await validateWebUrlForSave(url, deps.dnsLookup);
    } catch (error) {
      return {
        ok: false,
        code: 'URL_BLOCKED',
        error: typeof error === 'string' ? error : errorMessage(error),
      };
    }
  } else {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, code: 'INVALID_ARGUMENT', error: 'URL must use http or https.' };
      }
    } catch (error) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: errorMessage(error) };
    }
  }

  const html = input.html ?? capture?.html ?? null;
  const rawMarkdown = input.markdown ?? capture?.markdown ?? null;
  const visibleContent = sanitizeVisibleMarkdown({ html, markdown: rawMarkdown });
  if (visibleContent === '') {
    return { ok: false, code: 'EMPTY_CONTENT', error: 'No visible page content remained after sanitization.' };
  }

  const metaTags = input.metaTags ?? capture?.metaTags ?? null;
  const fallbackTitle = (input.title ?? capture?.title ?? '').trim() || null;
  const parsedAcademic = extractStandardAcademicMetadata({
    html,
    metaTags,
    url,
    fallbackTitle,
  });
  const academicMetadata = parsedAcademic.sources.length > 0
    ? parsedAcademic
    : null;

  const titleCandidate = (input.title ?? capture?.title ?? academicMetadata?.title ?? '').trim();
  const title = titleCandidate !== '' ? titleCandidate : deriveWebpageTitle(url);
  const savedAt = input.savedAt ?? capture?.savedAt ?? (deps.now?.() ?? new Date()).toISOString();
  const folderId = input.folderId ?? null;

  if (folderId !== null && !repos.folders.folderExists(conn, folderId)) {
    return { ok: false, code: 'FOLDER_NOT_FOUND', error: `Folder '${folderId}' was not found.` };
  }

  const markdown = formatLearningWebpageMarkdown(title, url, visibleContent);
  const markdownBytes = new TextEncoder().encode(markdown);
  const byteLength = markdownBytes.byteLength;
  if (byteLength > MAX_SAVE_PAGE_BYTES) {
    return {
      ok: false,
      code: 'CONTENT_TOO_LARGE',
      error: `Archived Markdown exceeds ${MAX_SAVE_PAGE_BYTES} bytes.`,
    };
  }

  const sha256 = sha256Hex(markdownBytes);
  const existing = repos.files.getBySha256(conn, sha256);
  const fastDedupe = tryResolveZeroWriteDedupe(
    conn,
    repos,
    existing,
    folderId,
    true,
    deps.log,
    'browser_save_page',
  );
  if (fastDedupe !== null && existing !== null) {
    const indexed = fastDedupe.alreadyIndexedOrQueued
      ? deps.indexing() !== null
      : enqueueVectorIndex(deps, fastDedupe.resourceId, folderId, 'browser_save_page');
    const path = fileToDstuNode(existing).path;
    return {
      ok: true,
      resourceId: fastDedupe.resourceId,
      fileId: existing.id,
      path,
      indexed,
      disposition: 'deduplicated',
      unitsCreated: fastDedupe.unitsCount,
      trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED,
      academicMetadata,
    };
  }

  const disposition: 'created' | 'restored' | 'deduplicated' = existing === null
    ? 'created'
    : existing.status === 'active' ? 'deduplicated' : 'restored';
  const needsBlob = existing === null || existing.blobHash === null;
  const blobExistedBefore = typeof repos.blobs.blobExists === 'function'
    ? repos.blobs.blobExists(conn, sha256)
    : !needsBlob;

  const metadata: VfsResourceMetadata = {
    name: title,
    title,
    mimeType: 'text/markdown',
    size: byteLength,
    source: url,
    extra: {
      sourceUrl: url,
      savedAt,
      archivedBy: 'browser_save_page',
      trust_origin: TRUST_ORIGIN_WEB_UNTRUSTED,
      ...(academicMetadata !== null ? {
        doi: academicMetadata.doi,
        bibtex: academicMetadata.bibtex,
        ...(academicMetadata.pdfUrl !== null ? { pdfUrl: academicMetadata.pdfUrl } : {}),
      } : {}),
    },
  };

  let writtenBlobHash: string | null = null;
  let pendingCreatedFile: VfsFile | null = null;
  const hasSqlTxCapability = (typeof (conn as Partial<DatabaseHandle>).transaction === 'function' && conn.inTransaction !== true)
    || typeof conn.exec === 'function';

  let committed: { file: VfsFile; resourceId: string; unitsCreated: number };
  try {
    const { result } = runAtomicVfsWrite(conn, 'browser_save_page_tx', txConn => {
      let blobHash = existing?.blobHash ?? null;
      if (needsBlob) {
        const blob = repos.blobs.storeBlob(
          txConn, blobsDir, markdownBytes, 'text/markdown; charset=utf-8', 'md',
        );
        blobHash = blob.hash;
        writtenBlobHash = blob.hash;
      }

      const [created] = repos.files.createFileWithDocDataInFolderOutcome(
        txConn, sha256, formatWebpageFileName(title), byteLength,
        'document', 'text/markdown', blobHash, null, folderId, null, markdown, null,
      );
      pendingCreatedFile = created;

      const resourceId = created.resourceId ?? null;
      if (resourceId === null) {
        throw new Error('Saved file has no VFS resource ID.');
      }

      if (disposition !== 'deduplicated') {
        repos.resources.updateResourceMetadataWithConn(txConn, resourceId, JSON.stringify(metadata), Date.now());
      } else {
        const { currentObj, existingExtra } = extractExistingResourceMetadata(
          repos, txConn, resourceId, deps.log, 'browser_save_page',
        );
        if (existingExtra?.trust_origin !== TRUST_ORIGIN_WEB_UNTRUSTED) {
          const nextExtra = (metadata.extra ?? {}) as Record<string, unknown>;
          const merged = {
            ...(currentObj ?? metadata),
            extra: { ...(existingExtra ?? {}), ...nextExtra },
          };
          repos.resources.updateResourceMetadataWithConn(txConn, resourceId, JSON.stringify(merged), Date.now());
        }
      }

      const units = unitBuilder.syncResourceUnits({
        resourceId,
        resourceType: 'file',
        data: null,
        ocrText: null,
        ocrPagesJson: null,
        blobHash,
        pageCount: null,
        extractedText: markdown,
        previewJson: null,
      });
      return { file: created, resourceId, unitsCreated: units.length };
    }, deps.log, 'browser_save_page');
    committed = result;
  } catch (error) {
    deps.log?.('warn', `[browser_save_page] atomic VFS write failed, rolling back: ${errorMessage(error)}`);
    if (hasSqlTxCapability) {
      if (!blobExistedBefore && writtenBlobHash !== null && typeof repos.blobs.removeUnregisteredBlobFile === 'function') {
        try {
          repos.blobs.removeUnregisteredBlobFile(conn, blobsDir, writtenBlobHash);
        } catch (cleanupErr) {
          deps.log?.('warn', `[browser_save_page] orphan blob cleanup failed: ${errorMessage(cleanupErr)}`);
        }
      }
    } else if (pendingCreatedFile !== null) {
      const fileToRollback: VfsFile = pendingCreatedFile;
      try {
        if (disposition === 'created') {
          if (typeof repos.files.purgeFile === 'function') {
            repos.files.purgeFile(conn, blobsDir, fileToRollback.id);
          } else {
            repos.files.deleteFile?.(conn, fileToRollback.id);
            if (needsBlob && writtenBlobHash !== null) {
              repos.blobs.decrementRef(conn, writtenBlobHash);
              repos.blobs.cleanupBlob(conn, blobsDir, writtenBlobHash);
            }
          }
        } else if (disposition === 'restored' && typeof repos.files.deleteFile === 'function') {
          repos.files.deleteFile(conn, fileToRollback.id);
        }
      } catch (rollbackError) {
        deps.log?.('warn', `[browser_save_page] compensating rollback failed for ${fileToRollback.id}: ${errorMessage(rollbackError)}`);
      }
    } else if (!hasSqlTxCapability && needsBlob && writtenBlobHash !== null) {
      try {
        repos.blobs.decrementRef(conn, writtenBlobHash);
        repos.blobs.cleanupBlob(conn, blobsDir, writtenBlobHash);
      } catch (cleanupError) {
        deps.log?.('warn', `[browser_save_page] blob cleanup failed: ${errorMessage(cleanupError)}`);
      }
    }
    return { ok: false, code: 'VFS_WRITE_FAILED', error: errorMessage(error) };
  }

  const indexed = enqueueVectorIndex(deps, committed.resourceId, folderId, 'browser_save_page');
  const path = emitDstuChange(deps, committed.file, disposition, 'browser_save_page');

  return {
    ok: true,
    resourceId: committed.resourceId,
    fileId: committed.file.id,
    path,
    indexed,
    disposition,
    unitsCreated: committed.unitsCreated,
    trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED,
    academicMetadata,
  };
}

/**
 * Verifies a browser download by `downloadId` (extension allowlist, magic bytes,
 * executable rejection, SHA-256 checksum), imports it into VFS with
 * `trust_origin: 'web_untrusted'`, and triggers PDF parsing / `vfsIndex` vectorization.
 */
export async function importDownloadToVfs(
  deps: ImportDownloadDeps,
  input: ImportDownloadInput,
): Promise<ImportDownloadResult> {
  const conn = deps.connection();
  const repos = deps.repos();
  const blobsDir = deps.blobsDir();
  const unitBuilder = deps.unitBuilder();
  if (conn === null || repos === null || blobsDir === null || unitBuilder === null) {
    return { ok: false, code: 'DEPENDENCY_UNAVAILABLE', error: 'VFS dependencies are unavailable.' };
  }

  const folderId = input.folderId ?? null;
  if (folderId !== null && !repos.folders.folderExists(conn, folderId)) {
    return { ok: false, code: 'FOLDER_NOT_FOUND', error: `Folder '${folderId}' was not found.` };
  }

  const verified = await deps.downloads.readVerifiedDownloadBytes(input.downloadId, {
    browserSessionId: input.browserSessionId,
    chatSessionId: input.chatSessionId,
  });
  if (!verified.ok) {
    return { ok: false, code: verified.code, error: verified.error };
  }

  const isUtf8TextDoc = verified.extension === '.md'
    || verified.extension === '.csv'
    || verified.extension === '.ipynb';
  const extractedText = isUtf8TextDoc
    ? new TextDecoder('utf-8').decode(verified.bytes)
    : null;

  const existing = repos.files.getBySha256(conn, verified.sha256);
  const fastDedupe = tryResolveZeroWriteDedupe(
    conn,
    repos,
    existing,
    folderId,
    extractedText !== null && extractedText.trim() !== '',
    deps.log,
    'browser_import_download',
  );
  if (fastDedupe !== null && existing !== null) {
    const indexed = fastDedupe.alreadyIndexedOrQueued
      ? deps.indexing() !== null
      : enqueueVectorIndex(deps, fastDedupe.resourceId, folderId, 'browser_import_download');
    const path = fileToDstuNode(existing).path;
    return {
      ok: true,
      resourceId: fastDedupe.resourceId,
      fileId: existing.id,
      path,
      filename: verified.filename,
      extension: verified.extension,
      mimeType: verified.mimeType,
      sha256: verified.sha256,
      sizeBytes: verified.sizeBytes,
      indexed,
      pipelineTriggered: false,
      disposition: 'deduplicated',
      trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED,
    };
  }

  const importDisposition: 'created' | 'restored' | 'deduplicated' = existing === null
    ? 'created'
    : existing.status === 'active' ? 'deduplicated' : 'restored';
  const needsBlob = existing === null || existing.blobHash === null;
  const blobExistedBefore = typeof repos.blobs.blobExists === 'function'
    ? repos.blobs.blobExists(conn, verified.sha256)
    : !needsBlob;

  const savedAt = (deps.now?.() ?? new Date()).toISOString();
  const title = (input.title ?? '').trim() || verified.filename;
  const metadata: VfsResourceMetadata = {
    name: verified.filename,
    title,
    mimeType: verified.mimeType,
    size: verified.sizeBytes,
    source: verified.url,
    extra: {
      sourceUrl: verified.url,
      downloadId: verified.downloadId,
      sha256: verified.sha256,
      savedAt,
      archivedBy: 'browser_import_download',
      trust_origin: TRUST_ORIGIN_WEB_UNTRUSTED,
    },
  };

  let writtenBlobHash: string | null = null;
  let pendingCreatedFile: VfsFile | null = null;
  const hasSqlTxCapability = (typeof (conn as Partial<DatabaseHandle>).transaction === 'function' && conn.inTransaction !== true)
    || typeof conn.exec === 'function';

  let committed: { file: VfsFile; resourceId: string };
  try {
    const { result } = runAtomicVfsWrite(conn, 'browser_import_download_tx', txConn => {
      let blobHash = existing?.blobHash ?? null;
      if (needsBlob) {
        const extNoDot = verified.extension.slice(1);
        const blob = repos.blobs.storeBlob(txConn, blobsDir, verified.bytes, verified.mimeType, extNoDot);
        blobHash = blob.hash;
        writtenBlobHash = blob.hash;
      }

      const [created] = repos.files.createFileWithDocDataInFolderOutcome(
        txConn,
        verified.sha256,
        verified.filename,
        verified.sizeBytes,
        verified.fileType,
        verified.mimeType,
        blobHash,
        null,
        folderId,
        null,
        extractedText,
        null,
      );
      pendingCreatedFile = created;

      const resourceId = created.resourceId ?? null;
      if (resourceId === null) {
        throw new Error('Imported file has no VFS resource ID.');
      }

      if (importDisposition !== 'deduplicated') {
        repos.resources.updateResourceMetadataWithConn(txConn, resourceId, JSON.stringify(metadata), Date.now());
      } else {
        const { currentObj, existingExtra } = extractExistingResourceMetadata(
          repos, txConn, resourceId, deps.log, 'browser_import_download',
        );
        if (existingExtra?.trust_origin !== TRUST_ORIGIN_WEB_UNTRUSTED) {
          const nextExtra = (metadata.extra ?? {}) as Record<string, unknown>;
          const merged = {
            ...(currentObj ?? metadata),
            extra: { ...(existingExtra ?? {}), ...nextExtra },
          };
          repos.resources.updateResourceMetadataWithConn(txConn, resourceId, JSON.stringify(merged), Date.now());
        }
      }

      unitBuilder.syncResourceUnits({
        resourceId,
        resourceType: 'file',
        data: null,
        ocrText: null,
        ocrPagesJson: null,
        blobHash,
        pageCount: null,
        extractedText,
        previewJson: null,
      });

      return { file: created, resourceId };
    }, deps.log, 'browser_import_download');
    committed = result;
  } catch (error) {
    deps.log?.('warn', `[browser_import_download] atomic VFS write failed, rolling back: ${errorMessage(error)}`);
    if (hasSqlTxCapability) {
      if (!blobExistedBefore && writtenBlobHash !== null && typeof repos.blobs.removeUnregisteredBlobFile === 'function') {
        try {
          repos.blobs.removeUnregisteredBlobFile(conn, blobsDir, writtenBlobHash);
        } catch (cleanupErr) {
          deps.log?.('warn', `[browser_import_download] orphan blob cleanup failed: ${errorMessage(cleanupErr)}`);
        }
      }
    } else if (pendingCreatedFile !== null) {
      const fileToRollback: VfsFile = pendingCreatedFile;
      try {
        if (importDisposition === 'created') {
          if (typeof repos.files.purgeFile === 'function') {
            repos.files.purgeFile(conn, blobsDir, fileToRollback.id);
          } else {
            repos.files.deleteFile?.(conn, fileToRollback.id);
            if (needsBlob && writtenBlobHash !== null) {
              repos.blobs.decrementRef(conn, writtenBlobHash);
              repos.blobs.cleanupBlob(conn, blobsDir, writtenBlobHash);
            }
          }
        } else if (importDisposition === 'restored' && typeof repos.files.deleteFile === 'function') {
          repos.files.deleteFile(conn, fileToRollback.id);
        }
      } catch (rollbackError) {
        deps.log?.('warn', `[browser_import_download] compensating rollback failed for ${fileToRollback.id}: ${errorMessage(rollbackError)}`);
      }
    } else if (!hasSqlTxCapability && needsBlob && writtenBlobHash !== null) {
      try {
        repos.blobs.decrementRef(conn, writtenBlobHash);
        repos.blobs.cleanupBlob(conn, blobsDir, writtenBlobHash);
      } catch (cleanupError) {
        deps.log?.('warn', `[browser_import_download] blob cleanup failed: ${errorMessage(cleanupError)}`);
      }
    }
    return { ok: false, code: 'VFS_WRITE_FAILED', error: errorMessage(error) };
  }

  const file = committed.file;
  const resourceId = committed.resourceId;
  let pipelineTriggered = false;
  if (verified.extension === '.pdf') {
    const pdfProcessing = deps.pdfProcessing?.() ?? null;
    if (pdfProcessing !== null) {
      pipelineTriggered = true;
      void pdfProcessing.startPipeline(file.id).catch(error => {
        deps.log?.('warn', `[browser_import_download] pdf startPipeline(${file.id}) failed: ${errorMessage(error)}`);
      });
    }
  }

  const indexed = enqueueVectorIndex(deps, resourceId, folderId, 'browser_import_download');
  const disposition = importDisposition;
  const path = emitDstuChange(deps, file, disposition, 'browser_import_download');

  return {
    ok: true,
    resourceId,
    fileId: file.id,
    path,
    filename: verified.filename,
    extension: verified.extension,
    mimeType: verified.mimeType,
    sha256: verified.sha256,
    sizeBytes: verified.sizeBytes,
    indexed,
    pipelineTriggered,
    disposition,
    trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED,
  };
}
