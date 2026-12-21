/**
 * RFC 4180 flashcard CSV serializer & parser.
 * Supports UTF-8 BOM, Basic and Cloze cards, multi-line quoted cells,
 * Anki `#separator:` / `#deck:` / `#notetype:` / `#columns:` / `#tags:` header directives,
 * delimiter auto-detection (tab / comma / semicolon), and EN/ZH headers.
 */
import { clozeIndexForCard } from '../../../../contracts/anki-cloze';
import { inspectCloze } from '../cloze';

export interface CsvExportableCard {
  task_id?: string | null;
  front?: string | null;
  back?: string | null;
  text?: string | null;
  tags?: readonly string[] | null;
  fields?: Record<string, string> | null;
  extra_fields?: Record<string, string> | null;
  extraFields?: Record<string, string> | null;
  deckName?: string | null;
  deck?: string | null;
}

export interface SerializeFlashcardsToCsvOptions {
  defaultDeck?: string;
  includeBom?: boolean;
}

export interface ParsedCsvFlashcard {
  front: string;
  back: string;
  tags: string[];
  deck: string;
  noteType: 'Basic' | 'Cloze';
  /** A selected sibling (1-based), or a deliberately collapsed APKG note. */
  clozeIndex?: number | 'note';
  /** Identifies siblings in this file only. Never reuse a database key from the CSV. */
  noteGroup?: string;
}

export interface CsvImportParseResult {
  cards: ParsedCsvFlashcard[];
  skippedRows: number;
  delimiter: string;
  headerDetected: boolean;
  frontColumn: number;
  backColumn: number | null;
  unclosedQuoteLine?: number;
}

const CSV_HEADER_COLUMNS = ['Front', 'Back', 'Tags', 'Deck', 'Type'] as const;

const FRONT_HEADERS = new Set([
  'front', 'question', 'q', 'term', 'word', 'prompt', 'text',
  '正面', '问题', '题目', '题干',
]);

const BACK_HEADERS = new Set([
  'back', 'answer', 'a', 'definition', 'explanation', 'expl', 'meaning', 'translation', 'extra',
  '背面', '答案', '解析', '释义', '翻译', '译文',
]);

const TAGS_HEADERS = new Set(['tags', 'tag', '标签']);
const DECK_HEADERS = new Set(['deck', 'deckname', 'deck_name', '牌组']);
const TYPE_HEADERS = new Set(['type', 'notetype', 'note_type', 'model', '卡片类型', '类型', '笔记类型']);

function escapeCsvCell(value: string): string {
  if (!/[",\r\n]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function mergeCardFields(card: CsvExportableCard): Record<string, string> {
  return {
    ...(card.fields ?? {}),
    ...(card.extra_fields ?? {}),
    ...(card.extraFields ?? {}),
  };
}

/** Keep the five standard columns unless a full note needs its card selector. */
export function serializeFlashcardsToCsv(
  cards: readonly CsvExportableCard[],
  options: SerializeFlashcardsToCsvOptions = {},
): string {
  const rows: string[] = [CSV_HEADER_COLUMNS.join(',')];
  const selectors = new Map<number, string>();
  const noteGroups = new Map<string, number>();
  const defaultDeck = options.defaultDeck?.trim() ?? '';

  for (const card of cards) {
    const fields = mergeCardFields(card);
    const index = clozeIndexForCard(fields);
    const scoped = index !== null || fields.AnkiCardScope === 'note';
    const clozeCandidate = (scoped && fields.Text?.trim())
      || card.text?.trim() || fields.Text?.trim() || card.front?.trim() || '';
    const { indices, storageIndices } = inspectCloze(clozeCandidate);
    const isCloze = indices.length > 0;
    if (scoped && storageIndices.length > 1) {
      // Focused text may contain a blank and the other answers in clear.
      // Keep Text and the selector together, including partial selections.
      if (index !== null && storageIndices.includes(index)) {
        const source = fields._note_key || fields.AnkiNoteId;
        let group: number | undefined;
        if (source) {
          const key = JSON.stringify([card.task_id, fields.AnkiModelId, source]);
          group = noteGroups.get(key) ?? noteGroups.size + 1;
          noteGroups.set(key, group);
        }
        selectors.set(rows.length, `${index - 1},card,${group ?? ''}`);
      } else {
        selectors.set(rows.length, ',note,');
      }
    }

    const front = isCloze
      ? clozeCandidate
      : (card.front ?? fields.Front ?? card.text ?? '');
    const back = isCloze
      ? (card.back ?? fields.Extra ?? fields.Back ?? '')
      : (card.back ?? fields.Back ?? '');
    const tags = (card.tags ?? [])
      .map((tag) => tag.trim())
      .filter(Boolean)
      .join(' ');
    const deck = (card.deckName ?? card.deck ?? fields._deck ?? defaultDeck).trim();
    const noteType = isCloze ? 'Cloze' : 'Basic';

    rows.push(
      [front, back, tags, deck, noteType]
        .map((cell) => escapeCsvCell(String(cell ?? '')))
        .join(','),
    );
  }

  if (selectors.size) {
    rows[0] += ',AnkiCardOrd,AnkiCardScope,AnkiNoteGroup';
    for (let i = 1; i < rows.length; i++) rows[i] += ',' + (selectors.get(i) ?? ',,');
  }
  const csvBody = `${rows.join('\r\n')}\r\n`;
  return options.includeBom === false ? csvBody : `\uFEFF${csvBody}`;
}

interface ParsedDirectives {
  body: string;
  separator: string | null;
  tags: string;
  deck: string;
  noteType: string;
  columns: { value: string; offset: number } | null;
  guidColumn: number | null;
  tagsColumn: number | null;
  deckColumn: number | null;
  noteTypeColumn: number | null;
}

function parseSeparatorValue(raw: string): string | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'tab' || lower === '\\t' || raw === '\t') return '\t';
  if (lower === 'comma' || trimmed === ',') return ',';
  if (lower === 'semicolon' || trimmed === ';') return ';';
  if (lower === 'pipe' || trimmed === '|') return '|';
  if (lower === 'space') return ' ';
  return trimmed.length === 1 ? trimmed : null;
}

function parsePositiveColumnIndex(raw: string): number | null {
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed - 1 : null;
}

function parseLeadingDirectives(content: string): ParsedDirectives {
  let separator: string | null = null;
  let tags = '';
  let deck = '';
  let noteType = '';
  let columns: ParsedDirectives['columns'] = null;
  let guidColumn: number | null = null;
  let tagsColumn: number | null = null;
  let deckColumn: number | null = null;
  let noteTypeColumn: number | null = null;

  let cursor = 0;
  while (cursor < content.length) {
    let lineEnd = cursor;
    while (lineEnd < content.length && content[lineEnd] !== '\n' && content[lineEnd] !== '\r') {
      lineEnd += 1;
    }
    const line = content.slice(cursor, lineEnd);
    let nextCursor = lineEnd;
    if (content[nextCursor] === '\r') nextCursor += 1;
    if (content[nextCursor] === '\n') nextCursor += 1;

    const trimmed = line.trim();
    if (trimmed === '') {
      cursor = nextCursor;
      continue;
    }

    const directiveMatch = /^#([a-z0-9 _-]+):(.*)$/i.exec(line.trimStart());
    if (!directiveMatch) break;

    const key = directiveMatch[1].trim().toLowerCase();
    const rawValue = directiveMatch[2];
    if (key === 'separator') {
      separator = parseSeparatorValue(rawValue) ?? separator;
    } else if (key === 'deck') {
      deck = rawValue.trim();
    } else if (key === 'notetype' || key === 'note type') {
      noteType = rawValue.trim();
    } else if (key === 'columns') {
      columns = { value: rawValue, offset: cursor };
    } else if (key === 'tags') {
      tags += ' ' + rawValue;
    } else if (key === 'tags column') {
      tagsColumn = parsePositiveColumnIndex(rawValue);
    } else if (key === 'deck column') {
      deckColumn = parsePositiveColumnIndex(rawValue);
    } else if (key === 'notetype column') {
      noteTypeColumn = parsePositiveColumnIndex(rawValue);
    } else if (key === 'guid column') {
      guidColumn = parsePositiveColumnIndex(rawValue);
    } else if (key !== 'html') {
      // Unknown prefixes (for example "#1: Define osmosis") are card content.
      break;
    }
    cursor = nextCursor;
  }

  return {
    body: content.slice(cursor),
    separator,
    tags,
    deck,
    noteType,
    columns,
    guidColumn,
    tagsColumn,
    deckColumn,
    noteTypeColumn,
  };
}

function detectDelimiter(body: string): string {
  let inQuotes = false;
  let candidates: string[] | undefined;
  const seen = new Set<string>();

  for (let i = 0; i <= body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      if (inQuotes && body[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes && i < body.length) continue;
    if (ch === '\t' || ch === ',' || ch === ';') {
      seen.add(ch);
    } else if (seen.size && (ch === '\r' || ch === '\n' || i === body.length)) {
      // An unquoted comma can be part of a TSV or semicolon-separated answer.
      const common: string[] = (candidates ?? ['\t', ',', ';']).filter((value) => seen.has(value));
      if (!common.length) break;
      if (common.length === 1) return common[0];
      candidates = common;
      seen.clear();
    }
  }
  return candidates?.[0] ?? ',';
}

function parseDelimitedRecords(body: string, delimiter: string) {
  let quoteStart = -1;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  const pushRow = () => {
    row.push(cell);
    cell = '';
    const isBlankRow = row.length === 1 && row[0].trim() === '';
    if (!isBlankRow) {
      rows.push(row);
    }
    row = [];
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];

    if (inQuotes) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.trim() === '') {
      // Allow leading whitespace before an opening quote while still keeping unquoted mode strict.
      cell = '';
      inQuotes = true;
      quoteStart = i;
      continue;
    }

    if (ch === delimiter) {
      row.push(cell);
      cell = '';
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && body[i + 1] === '\n') {
        i += 1;
      }
      pushRow();
      continue;
    }

    cell += ch;
  }

  if (inQuotes) return { rows: [], quoteStart };
  if (cell.length > 0 || row.length > 0) {
    pushRow();
  }

  return { rows, quoteStart: -1 };
}

interface ColumnMapping {
  frontIdx: number;
  backIdx: number;
  tagsIdx: number;
  deckIdx: number;
  typeIdx: number;
  ordIdx: number;
  scopeIdx: number;
  groupIdx: number;
  isHeaderRow: boolean;
}

function resolveColumnsFromNames(
  rawNames: readonly string[],
  directives: ParsedDirectives,
  firstRowIsHeader?: boolean,
  dataWidth = rawNames.length,
): ColumnMapping {
  let frontIdx = -1;
  let backIdx = -1;
  let tagsIdx = -1;
  let deckIdx = -1;
  let typeIdx = -1;

  const names = rawNames.map((name) => name.trim().toLowerCase());
  const declared = new Set([
    directives.tagsColumn, directives.deckColumn, directives.noteTypeColumn, directives.guidColumn,
  ].filter((column): column is number => column !== null));
  // A field-only #columns list can omit the explicitly numbered metadata slots.
  if (names.length < dataWidth && names.length + declared.size === dataWidth
    && names.every((name) => FRONT_HEADERS.has(name) || BACK_HEADERS.has(name))) {
    for (const index of [...declared].sort((a, b) => a - b)) {
      if (index < dataWidth) names.splice(index, 0, '');
    }
  }
  const available = (index: number, column: number | null = null) =>
    column === null ? !declared.has(index) : index === column;
  for (let i = 0; i < names.length; i += 1) {
    const normalized = names[i];
    if (!normalized) continue;
    if (frontIdx < 0 && available(i) && FRONT_HEADERS.has(normalized)) frontIdx = i;
    else if (backIdx < 0 && available(i) && BACK_HEADERS.has(normalized)) backIdx = i;
    else if (tagsIdx < 0 && available(i, directives.tagsColumn) && TAGS_HEADERS.has(normalized)) tagsIdx = i;
    else if (deckIdx < 0 && available(i, directives.deckColumn) && DECK_HEADERS.has(normalized)) deckIdx = i;
    else if (typeIdx < 0 && available(i, directives.noteTypeColumn) && TYPE_HEADERS.has(normalized)) typeIdx = i;
  }

  const matchedCount = [frontIdx, backIdx, tagsIdx, deckIdx, typeIdx].filter((idx) => idx >= 0).length;
  // A lone match like "word,单词" is also a normal bilingual card.
  const looksLikeHeader = firstRowIsHeader ?? (matchedCount >= 2 || (frontIdx === 0 && names.length === 1));

  // Explicit metadata columns must never double as question/answer fields.
  tagsIdx = directives.tagsColumn ?? (looksLikeHeader ? tagsIdx : -1);
  deckIdx = directives.deckColumn ?? (looksLikeHeader ? deckIdx : -1);
  typeIdx = directives.noteTypeColumn ?? (looksLikeHeader ? typeIdx : -1);
  const ordIdx = looksLikeHeader ? names.findIndex((name, i) => name === 'ankicardord' && available(i)) : -1;
  const scopeIdx = looksLikeHeader ? names.findIndex((name, i) => name === 'ankicardscope' && available(i)) : -1;
  const groupIdx = looksLikeHeader ? names.findIndex((name, i) => name === 'ankinotegroup' && available(i)) : -1;
  const reserved = new Set([tagsIdx, deckIdx, typeIdx, ordIdx, scopeIdx, groupIdx, directives.guidColumn ?? -1]);
  if (!looksLikeHeader) {
    frontIdx = -1;
    backIdx = -1;
  }
  // Without a header, later records may carry optional fields missing on row one.
  const width = looksLikeHeader ? names.length : CSV_HEADER_COLUMNS.length + Number(directives.guidColumn !== null);
  const unused = Array.from({ length: width }, (_, i) => i).filter((i) =>
    !reserved.has(i) && i !== frontIdx && i !== backIdx);
  if (frontIdx < 0) frontIdx = unused.shift() ?? -1;
  if (backIdx < 0) backIdx = unused.shift() ?? -1;
  if (!looksLikeHeader) {
    if (tagsIdx < 0) tagsIdx = unused.shift() ?? -1;
    if (deckIdx < 0) deckIdx = unused.shift() ?? -1;
    if (typeIdx < 0) typeIdx = unused.shift() ?? -1;
  }
  return { frontIdx, backIdx, tagsIdx, deckIdx, typeIdx, ordIdx, scopeIdx, groupIdx, isHeaderRow: looksLikeHeader };
}

// Match the host's save order, including legacy empty siblings retained for editing.
// Only siblings with an answer belong in the initial review queue.
export function csvReviewSlots(card: ParsedCsvFlashcard): boolean[] {
  if (card.noteType !== 'Cloze' || card.clozeIndex === 'note') return [true];
  const { indices, storageIndices } = inspectCloze(card.front);
  const answered = new Set(indices);
  return card.clozeIndex === undefined
    ? storageIndices.map((index) => answered.has(index))
    : [answered.has(card.clozeIndex)];
}

export function countCsvCardsByDeck(cards: readonly ParsedCsvFlashcard[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const card of cards) {
    const count = csvReviewSlots(card).length;
    counts.set(card.deck, (counts.get(card.deck) ?? 0) + count);
  }
  return counts;
}

function parseTagsCell(raw: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    tags.push(trimmed);
  }
  return tags;
}

/** Parse UTF-8 BOM / Anki directives / RFC 4180 CSV or TSV flashcard text. */
export function parseFlashcardsFromCsv(rawContent: string, firstRowIsHeader?: boolean): CsvImportParseResult {
  const normalized = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const directives = parseLeadingDirectives(normalized);
  const delimiter = directives.separator ?? detectDelimiter(directives.body);
  const columns = directives.columns && parseDelimitedRecords(
    directives.columns.value, directives.separator ?? detectDelimiter(directives.columns.value),
  );
  const { rows: records, quoteStart } = parseDelimitedRecords(directives.body, delimiter);

  let beforeQuote: number | undefined;
  if (columns && columns.quoteStart >= 0) beforeQuote = directives.columns?.offset;
  else if (quoteStart >= 0) beforeQuote = normalized.length - directives.body.length + quoteStart;
  if (records.length === 0 || beforeQuote !== undefined) {
    return {
      cards: [], skippedRows: 0, delimiter, headerDetected: false, frontColumn: 1, backColumn: 2,
      ...(beforeQuote !== undefined ? { unclosedQuoteLine: normalized.slice(0, beforeQuote).split(/\r\n?|\n/).length } : {}),
    };
  }

  const mapping = columns?.rows[0] && !firstRowIsHeader
    ? { ...resolveColumnsFromNames(columns.rows[0], directives, true, records[0].length), isHeaderRow: false }
    : resolveColumnsFromNames(records[0], directives, firstRowIsHeader);
  const startRow = mapping.isHeaderRow ? 1 : 0;
  const cards: ParsedCsvFlashcard[] = [];
  let skippedRows = 0;

  for (let i = startRow; i < records.length; i += 1) {
    const row = records[i];
    // Accept the same ordinals as the host, using the spelling that study views mask.
    const front = (row[mapping.frontIdx] ?? '').trim()
      .replace(/\{\{[cC]0*([1-9]\d*)::([\s\S]*?)\}\}/g, '{{c$1::$2}}');
    const back = mapping.backIdx >= 0 ? (row[mapping.backIdx] ?? '').trim() : '';
    const tagsRaw = mapping.tagsIdx >= 0 ? (row[mapping.tagsIdx] ?? '') : '';
    const deck =
      (mapping.deckIdx >= 0 ? (row[mapping.deckIdx] ?? '').trim() : '') || directives.deck;
    const typeCell =
      (mapping.typeIdx >= 0 ? (row[mapping.typeIdx] ?? '').trim() : '') || directives.noteType;

    const { indices, storageIndices, empty } = inspectCloze(front);
    const isCloze = indices.length > 0;
    if (!front || (!isCloze && (!back || empty || /cloze|填空/i.test(typeCell)))) {
      skippedRows += 1;
      continue;
    }

    let clozeIndex: ParsedCsvFlashcard['clozeIndex'];
    const scope = row[mapping.scopeIdx]?.trim();
    const noteGroup = row[mapping.groupIdx]?.trim();
    const ord = row[mapping.ordIdx]?.trim();
    if (isCloze && scope === 'note') {
      clozeIndex = 'note';
    } else if (isCloze && (ord || scope === 'card')) {
      const index = clozeIndexForCard({ AnkiCardOrd: ord });
      if (index === null || !storageIndices.includes(index)) {
        skippedRows++;
        continue;
      }
      clozeIndex = index;
    }
    cards.push({
      front,
      back,
      tags: parseTagsCell(`${directives.tags} ${tagsRaw}`),
      deck,
      noteType: isCloze ? 'Cloze' : 'Basic',
      ...(clozeIndex !== undefined ? { clozeIndex } : {}),
      ...(typeof clozeIndex === 'number' && noteGroup ? { noteGroup } : {}),
    });
  }

  return {
    cards,
    skippedRows,
    delimiter,
    headerDetected: mapping.isHeaderRow,
    frontColumn: mapping.frontIdx + 1,
    backColumn: mapping.backIdx < 0 ? null : mapping.backIdx + 1,
  };
}
