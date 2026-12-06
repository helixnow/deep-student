/**
 * Paper save / citation formatting pure layer — TS mirror of
 * `src-tauri/src/chat_v2/tools/paper_save_executor.rs`.
 *
 * PDF download, VFS storage and OCR stay out of scope; filename sanitization
 * and the three citation formats are deterministic and ported here.
 */
import { ensureLocalizedError } from './tool-errors.ts';

export const PAPER_SAVE_TOOLS = ['paper_save', 'cite_format'] as const;
export const CITE_FORMATS = ['bibtex', 'gbt7714', 'apa'] as const;

export type PaperSensitivity = 'low' | 'medium';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Rust `strip_tool_namespace` (builtin-/mcp_ prefixes). */
export function stripToolNamespace(toolName: string): string {
  if (toolName.startsWith('builtin-')) return toolName.slice('builtin-'.length);
  if (toolName.startsWith('mcp_')) return toolName.slice('mcp_'.length);
  return toolName;
}

export function paperSaveCanHandle(toolName: string): boolean {
  const stripped = stripToolNamespace(toolName);
  return stripped === 'paper_save' || stripped === 'cite_format';
}

export function paperSaveSensitivity(toolName: string): PaperSensitivity {
  return stripToolNamespace(toolName) === 'cite_format' ? 'low' : 'medium';
}

/** Rust `localized_paper_failure`. */
export function localizedPaperFailure(error: string): string {
  return ensureLocalizedError(error, 'PAPER_OPERATION_FAILED', 'chat.tools.paper.error',
    '论文工具操作失败', 'The paper operation failed.');
}

/** Rust `sanitize_filename` (illegal/control chars -> `_`, 100-char cap). */
export function sanitizeFilename(name: string): string {
  const mapped = Array.from(name).map(char => {
    if ('/\\:*?"<>|'.includes(char)) return '_';
    const code = char.codePointAt(0)!;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? '_' : char;
  });
  return mapped.slice(0, 100).join('');
}

export function extractAuthorsList(paper: unknown): string[] {
  if (!isRecord(paper)) return [];
  const authors = paper['authors'];
  if (Array.isArray(authors)) {
    return authors.filter((author): author is string => typeof author === 'string');
  }
  if (typeof authors === 'string') return authors.split(', ');
  return [];
}

function stringField(paper: unknown, key: string, fallback: string): string {
  const value = isRecord(paper) ? paper[key] : undefined;
  return typeof value === 'string' ? value : fallback;
}

function yearField(paper: unknown): number {
  const value = isRecord(paper) ? paper['year'] : undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

const PREPRINT_VENUE_RE = /\b(arxiv|biorxiv|medrxiv|chemrxiv|ssrn|preprint|openreview)\b/i;
const ARXIV_DOI_RE = /^10\.48550\/arxiv\.(.+)$/i;
const JOURNAL_VENUE_RE =
  /\b(journal|transactions|letters|magazine|record|review|nature|science|cell|lancet|nejm|bmj|pnas|proceedings\s+of\s+the\s+national\s+academy|proceedings\s+of\s+the\s+ieee|ieee\s+micro|acm\s+sigmod\s+record|pacmpl|pacm\s*pl)\b/i;
const CONFERENCE_VENUE_RE =
  /\b(proceedings|conference|symposium|workshop|neurips|nips|icml|iclr|ijcai|aaai|acl|emnlp|naacl|eacl|coling|cvpr|iccv|eccv|wacv|kdd|sigir|cikm|www|chi|uist|cscw|osdi|sosp|eurosys|asplos|sigmod|vldb|usenix|ccs|ndss|popl|pldi|oopsla|icfp|cav|icse|fse|ase|isca|micro|hpca|sigcomm|nsdi|infocom|mobicom|podc|stoc|focs|soda|siggraph|crypto|eurocrypt|miccai|icra|iros|rss|corl|colt|aistats|uai|wsdm|recsys|icassp|interspeech)\b/i;

type CitationKind = 'preprint' | 'conference' | 'journal';

function normalizeDoi(raw: string): string {
  return raw.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
}

function inferCitationKind(paper: unknown, venue: string, doi: string): CitationKind {
  const rawType = (stringField(paper, 'type', '') || stringField(paper, 'doc_type', '') || stringField(paper, 'publication_type', '')).toLowerCase();
  const source = stringField(paper, 'source', '').toLowerCase();
  const arxivId = (stringField(paper, 'arxiv_id', '') || stringField(paper, 'arxivId', '')).trim();
  const normalizedDoi = normalizeDoi(doi);
  if (rawType.includes('preprint') || rawType === 'misc' || rawType === 'posted-content') return 'preprint';
  if (rawType.includes('proceeding') || rawType.includes('conference') || rawType === 'inproceedings') return 'conference';
  if (rawType.includes('journal')) return 'journal';
  if (venue !== '' && !JOURNAL_VENUE_RE.test(venue) && CONFERENCE_VENUE_RE.test(venue)) return 'conference';
  if (
    PREPRINT_VENUE_RE.test(venue)
    || ((venue === '' || PREPRINT_VENUE_RE.test(venue)) && ARXIV_DOI_RE.test(normalizedDoi))
    || (venue === '' && (source === 'arxiv' || arxivId !== ''))
  ) {
    return 'preprint';
  }
  if (rawType === 'article') return 'journal';
  return 'journal';
}

function extractArxivEprint(paper: unknown, doi: string): string {
  const explicit = (stringField(paper, 'arxiv_id', '') || stringField(paper, 'arxivId', '')).trim();
  if (explicit !== '') return explicit.replace(/^arxiv:/i, '').trim();
  const match = ARXIV_DOI_RE.exec(normalizeDoi(doi));
  return match?.[1] ?? '';
}

/** Rust `format_bibtex` (extended with conference & preprint entry types). */
export function formatBibtex(paper: unknown): string {
  const title = stringField(paper, 'title', 'Untitled');
  const year = yearField(paper);
  const doi = stringField(paper, 'doi', '');
  const venue = stringField(paper, 'venue', '');
  const authors = extractAuthorsList(paper);
  const authorStr = authors.join(' and ');

  const firstAuthor = authors[0] ?? 'unknown';
  const parts = firstAuthor.trim().split(/\s+/).filter(Boolean);
  const lastName = parts.at(-1) ?? 'unknown';
  const clean = Array.from(lastName)
    .filter(char => /[\p{L}\p{N}]/u.test(char)).join('').toLowerCase();
  const citeKey = `${clean}${year}`;
  const kind = inferCitationKind(paper, venue, doi);
  const entryType = kind === 'conference' ? 'inproceedings' : kind === 'preprint' ? 'misc' : 'article';

  let bib = `@${entryType}{${citeKey},\n`;
  bib += `  title = {${title}},\n`;
  if (authorStr !== '') bib += `  author = {${authorStr}},\n`;
  if (year > 0) bib += `  year = {${year}},\n`;
  if (kind === 'conference') {
    if (venue !== '') bib += `  booktitle = {${venue}},\n`;
  } else if (kind === 'preprint') {
    const eprint = extractArxivEprint(paper, doi);
    if (eprint !== '') {
      bib += `  eprint = {${eprint}},\n`;
      bib += '  archivePrefix = {arXiv},\n';
    } else if (venue !== '') {
      bib += `  howpublished = {${venue}},\n`;
    }
  } else if (venue !== '') {
    bib += `  journal = {${venue}},\n`;
  }
  if (doi !== '') bib += `  doi = {${doi}},\n`;
  bib += '}';
  return bib;
}

/** Rust `format_gbt7714` (extended with conference [C]// & preprint [EB/OL]). */
export function formatGbt7714(paper: unknown): string {
  const title = stringField(paper, 'title', 'Untitled');
  const year = yearField(paper);
  const doi = stringField(paper, 'doi', '');
  const venue = stringField(paper, 'venue', '');
  const authors = extractAuthorsList(paper);
  const authorStr = authors.length > 3
    ? `${authors.slice(0, 3).join(', ')}, 等`
    : authors.join(', ');
  const kind = inferCitationKind(paper, venue, doi);

  const yearPart = year > 0 ? String(year) : '';
  let citation = '';
  if (authorStr !== '') citation += `${authorStr}. `;
  citation += title;
  if (kind === 'conference') {
    const tail = [venue, yearPart].filter(Boolean).join(', ');
    citation += `[C]//${tail}.`;
  } else if (kind === 'preprint') {
    const eprint = extractArxivEprint(paper, doi);
    const sourcePart = eprint !== '' ? `arXiv:${eprint}` : venue;
    const tail = [sourcePart, yearPart].filter(Boolean).join(', ');
    citation += tail ? `[EB/OL]. ${tail}.` : '[EB/OL].';
  } else {
    const tail = [venue, yearPart].filter(Boolean).join(', ');
    citation += tail ? `[J]. ${tail}.` : '[J].';
  }
  if (doi !== '') citation += ` DOI: ${doi}.`;
  return citation;
}

function apaAuthor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const last = parts.at(-1)!;
    const initials = parts.slice(0, -1)
      .map(part => `${Array.from(part)[0] ?? '?'}.`).join(' ');
    return `${last}, ${initials}`;
  }
  return name;
}

/** Rust `format_apa`. */
export function formatApa(paper: unknown): string {
  const title = stringField(paper, 'title', 'Untitled');
  const year = yearField(paper);
  const doi = stringField(paper, 'doi', '');
  const venue = stringField(paper, 'venue', '');
  const apaAuthors = extractAuthorsList(paper).map(apaAuthor);

  let authorStr: string;
  if (apaAuthors.length > 7) {
    authorStr = `${apaAuthors.slice(0, 6).join(', ')}, ... ${apaAuthors.at(-1)}`;
  } else if (apaAuthors.length === 2) {
    authorStr = `${apaAuthors[0]}, & ${apaAuthors[1]}`;
  } else if (apaAuthors.length > 2) {
    const last = apaAuthors.at(-1)!;
    const rest = apaAuthors.slice(0, -1).join(', ');
    authorStr = `${rest}, & ${last}`;
  } else {
    authorStr = apaAuthors.join(', ');
  }

  let citation = '';
  if (authorStr !== '') citation += `${authorStr} `;
  if (year > 0) citation += `(${year}). `;
  citation += title;
  citation += '.';
  if (venue !== '') citation += ` *${venue}*.`;
  if (doi !== '') {
    const cleanDoi = doi.startsWith('https://doi.org/') ? doi.slice('https://doi.org/'.length) : doi;
    citation += ` https://doi.org/${cleanDoi}`;
  }
  return citation;
}

export function formatCitation(paper: unknown, format: string): string {
  if (format === 'bibtex') return formatBibtex(paper);
  if (format === 'gbt7714') return formatGbt7714(paper);
  if (format === 'apa') return formatApa(paper);
  throw new Error(`Unsupported format: '${format}'. Use 'bibtex', 'gbt7714', or 'apa'.`);
}
