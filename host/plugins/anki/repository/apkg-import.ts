/**
 * APKG 导入仓储（`crates/dstu-anki/src/apkg_importer_service.rs`）。
 *
 * 两块职责：
 * 1. **临时集合库（只读）**：`collection.anki2`/`anki21`/`anki21b` 解出后的
 *    models/decks/cards/notes/col 结构与卡片联表读取。为临时副本适配 schema 后，
 *    使用 query_only 读取卡片。
 * 2. **应用库（mistakes）写入**：`document_tasks`、`anki_cards` 的导入落库。
 *    FSRS 状态/日志由 L15 `review.enqueueImportedCardsInTx` 在同一事务内建档。
 *
 * 业务判断（映射、限流、换算）留在 `src/apkg-importer.ts`；SQL 只出现在本文件。
 */
import type { SqlExecutor, SqlValue } from '../../../platform/storage/api.ts';

// ------------------------------------------------------------------ 集合库内省

/**
 * The SQLite drivers do not share Anki's application-defined collation.
 * WITHOUT ROWID tables can require it even for a full scan. Adapt the
 * extracted copy's schema and keep all subsequent collection access read-only.
 */
export function prepareReadOnlyCollection(db: SqlExecutor, modernSchema: boolean): void {
  db.exec('PRAGMA trusted_schema = OFF');
  if (modernSchema) {
    const schema = db.all<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_schema
       WHERE type IN ('table', 'index') AND tbl_name IN ('notetypes', 'fields', 'decks')
         AND instr(lower(sql), 'unicase') > 0`,
    );
    const definitions = schema.flatMap(({ name, sql }) => {
      const adapted = sql.replace(/(\bCOLLATE\s+)(?:"unicase"|`unicase`|\[unicase\]|'unicase'|unicase\b)/gi, '$1BINARY');
      return adapted === sql ? [] : [{ name, adapted }];
    });
    if (definitions.length > 0) {
      db.exec('PRAGMA writable_schema = ON');
      try {
        for (const { name, adapted } of definitions) {
          db.run('UPDATE sqlite_schema SET sql = ?1 WHERE name = ?2', [adapted, name]);
        }
      } finally {
        db.exec('PRAGMA writable_schema = RESET');
      }
    }
  }
  db.exec('PRAGMA query_only = ON');
  db.exec('PRAGMA temp_store = MEMORY');
}

/** `SELECT type FROM sqlite_master WHERE name = ?1 LIMIT 1`（`validate_*_collection_schema`）。 */
export function collectionObjectType(db: SqlExecutor, name: string): string | undefined {
  return db.pluck<string>(
    'SELECT type FROM sqlite_master WHERE name = ?1 LIMIT 1',
    [name],
  );
}

export interface TableColumnRow {
  name: string;
  pk: number;
}

/** `SELECT name, pk FROM pragma_table_info(?1)`（`validate_table_columns`）。 */
export function listTableColumns(db: SqlExecutor, table: string): TableColumnRow[] {
  return db.all<TableColumnRow>('SELECT name, pk FROM pragma_table_info(?1)', [table]).map((row) => ({
    name: String(row.name),
    pk: Number(row.pk),
  }));
}

/** `SELECT name FROM pragma_table_info('cards')`（`cards_table_has_sched_columns`）。 */
export function listCardsTableColumnNames(db: SqlExecutor): string[] {
  return db
    .all<{ name: string }>("SELECT name FROM pragma_table_info('cards')")
    .map((row) => String(row.name));
}

/** `SELECT EXISTS(SELECT 1 FROM pragma_table_info('cards') WHERE name = ?1)`。 */
export function cardsTableHasColumn(db: SqlExecutor, column: string): boolean {
  return Number(
    db.pluck<number>(
      "SELECT EXISTS(SELECT 1 FROM pragma_table_info('cards') WHERE name = ?1)",
      [column],
    ) ?? 0,
  ) !== 0;
}

/** `SELECT EXISTS(SELECT 1 FROM pragma_table_info('notes') WHERE name = 'data')`。 */
export function notesTableHasDataColumn(db: SqlExecutor): boolean {
  return Number(
    db.pluck<number>(
      "SELECT EXISTS(SELECT 1 FROM pragma_table_info('notes') WHERE name = 'data')",
    ) ?? 0,
  ) !== 0;
}

/** `SELECT models, decks FROM col LIMIT 1`（legacy schema 的模型/牌组 JSON）。 */
export function readLegacyCollectionMetadata(db: SqlExecutor): { models: string; decks: string } {
  const row = db.one<{ models: string; decks: string }>('SELECT models, decks FROM col LIMIT 1');
  return { models: String(row.models), decks: String(row.decks) };
}

/** `SELECT COUNT(*) FROM cards`。 */
export function countCollectionCards(db: SqlExecutor): number {
  return Number(db.pluck<number>('SELECT COUNT(*) FROM cards') ?? 0);
}

/** 检查集合库是否存在 `revlog` 表（部分合成包仅含 col/notes/cards）。 */
export function hasRevlogTable(db: SqlExecutor): boolean {
  return collectionObjectType(db, 'revlog') === 'table';
}

export interface AnkiRevlogRow {
  id: number;
  cid: number;
  ease: number;
  ivl: number;
  lastIvl: number;
  time: number;
  type: number;
}

/** 按 `(cid, id)` 升序读取集合库 `revlog` 行，上限 `maxRows`（默认 500,000）。 */
export function listCollectionRevlogs(db: SqlExecutor, maxRows = 500_000): AnkiRevlogRow[] {
  const limit = Math.max(0, Math.trunc(maxRows));
  if (limit === 0) return [];
  return db.all<AnkiRevlogRow>(
    `SELECT id, cid, ease, ivl, lastIvl, time, type
     FROM revlog
     ORDER BY cid ASC, id ASC
     LIMIT ?1`,
    [limit],
  ).map((row) => ({
    id: Number(row.id),
    cid: Number(row.cid),
    ease: Number(row.ease),
    ivl: Number(row.ivl),
    lastIvl: Number(row.lastIvl),
    time: Number(row.time),
    type: Number(row.type),
  }));
}

/** `SELECT crt FROM col LIMIT 1`（失败/≤0 由调用方降级）。 */
export function readCollectionCrt(db: SqlExecutor): number | undefined {
  return db.pluck<number>('SELECT crt FROM col LIMIT 1');
}

/** legacy 卡片联表行（列别名避免 `notes.data` / `cards.data` 同名冲突）。 */
export interface LegacyCollectionCardRow {
  card_id: number;
  note_id: number;
  deck_id: number;
  card_ord: number;
  model_id: number;
  tags: string;
  flds: string;
  note_data: string;
  sched_type?: number | null;
  sched_queue?: number | null;
  sched_due?: number | null;
  sched_ivl?: number | null;
  sched_factor?: number | null;
  sched_reps?: number | null;
  sched_lapses?: number | null;
  card_data?: string | null;
}

export interface LegacyCardQueryShape {
  hasSchedColumns: boolean;
  hasCardData: boolean;
  hasNoteData: boolean;
}

/**
 * `SELECT c.id, c.nid, c.did, c.ord, n.mid, n.tags, n.flds, {note_data}{sched}
 *  FROM cards c JOIN notes n ON n.id = c.nid
 *  ORDER BY c.nid, c.ord, c.id`
 *
 * Rust 按列序号读取；这里逐列加别名（better-sqlite3 按列名取行）。
 * 调度列只在真实 Anki 包中存在（极简合成包静默退化）。
 */
export function iterateLegacyCollectionCards(
  db: SqlExecutor,
  shape: LegacyCardQueryShape,
): IterableIterator<LegacyCollectionCardRow> {
  const noteDataSelect = shape.hasNoteData ? 'n.data AS note_data' : "'' AS note_data";
  const schedSelect = shape.hasSchedColumns
    ? shape.hasCardData
      ? `, c.type AS sched_type, c.queue AS sched_queue, c.due AS sched_due,
         c.ivl AS sched_ivl, c.factor AS sched_factor, c.reps AS sched_reps,
         c.lapses AS sched_lapses, c.data AS card_data`
      : `, c.type AS sched_type, c.queue AS sched_queue, c.due AS sched_due,
         c.ivl AS sched_ivl, c.factor AS sched_factor, c.reps AS sched_reps,
         c.lapses AS sched_lapses`
    : '';
  const sql = `SELECT c.id AS card_id, c.nid AS note_id, c.did AS deck_id,
                      c.ord AS card_ord, n.mid AS model_id, n.tags AS tags,
                      n.flds AS flds, ${noteDataSelect}${schedSelect}
               FROM cards c
               JOIN notes n ON n.id = c.nid
               ORDER BY c.nid, c.ord, c.id`;
  return db.iterate<LegacyCollectionCardRow>(sql);
}

// ---------------------------------------------------------------- 现代 schema

// Anki indexes names with its own unicase collation. These reads only need a
// table scan and, for fields, ordering by the numeric primary key.

export interface ModernFieldRow {
  ntid: number;
  ord: number;
  name: string;
}

/** `SELECT ntid, ord, name FROM fields ORDER BY ntid, ord`。 */
export function listModernFields(db: SqlExecutor): ModernFieldRow[] {
  return db.all<{ ntid: number; ord: number; name: string }>(
    'SELECT ntid, ord, name FROM fields NOT INDEXED ORDER BY ntid, ord',
  ).map((row) => ({ ntid: Number(row.ntid), ord: Number(row.ord), name: String(row.name) }));
}

export interface ModernNotetypeRow {
  id: number;
  name: string;
  config: Uint8Array;
}

/** `SELECT id, name, config FROM notetypes`。 */
export function listModernNotetypes(db: SqlExecutor): ModernNotetypeRow[] {
  return db.all<{ id: number; name: string; config: SqlValue }>(
    'SELECT id, name, config FROM notetypes NOT INDEXED',
  ).map((row) => ({
    id: Number(row.id),
    name: String(row.name),
    config: toBytes(row.config),
  }));
}

export interface ModernDeckRow {
  id: number;
  name: string;
}

/** `SELECT id, name FROM decks`（现代 schema 的牌组 id 与名，U+001F 层级分隔由调用方转换）。 */
export function listModernDecks(db: SqlExecutor): ModernDeckRow[] {
  return db.all<{ id: number; name: string }>('SELECT id, name FROM decks NOT INDEXED').map((row) => ({
    id: Number(row.id),
    name: String(row.name),
  }));
}

/** `SELECT name FROM decks`（现代 schema 的牌组名，U+001F 层级分隔由调用方转换）。 */
export function listModernDeckNames(db: SqlExecutor): string[] {
  return db.all<{ name: string }>('SELECT name FROM decks NOT INDEXED').map((row) => String(row.name));
}

function toBytes(value: SqlValue): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return new TextEncoder().encode(value);
  return new Uint8Array(0);
}

// ------------------------------------------------------- 应用库：文档任务与卡片

export interface ApkgDocumentTaskInsert {
  id: string;
  documentId: string;
  /** `safe_source_name` 之后的展示名。 */
  originalDocumentName: string;
  optionsJson: string;
  sessionId: string | null;
  now: string;
}

/** `INSERT INTO document_tasks`（导入任务固定为单段 Completed）。 */
export function insertApkgDocumentTask(db: SqlExecutor, row: ApkgDocumentTaskInsert): void {
  db.run(
    `INSERT INTO document_tasks (
        id, document_id, original_document_name, segment_index, content_segment,
        status, created_at, updated_at, error_message, anki_generation_options_json,
        source_session_id
     ) VALUES (?1, ?2, ?3, 0, ?4, 'Completed', ?5, ?5, NULL, ?6, ?7)`,
    [
      row.id,
      row.documentId,
      row.originalDocumentName,
      'Imported from a local APKG package',
      row.now,
      row.optionsJson,
      row.sessionId,
    ],
  );
}

export interface ApkgCardInsert {
  id: string;
  taskId: string;
  front: string;
  back: string;
  text: string | null;
  tagsJson: string;
  imagesJson: string;
  cardOrderInTask: number;
  now: string;
  extraFieldsJson: string;
  templateId: string | null;
  documentId: string;
}

/** `INSERT INTO anki_cards`（`source_type='apkg_import'`、`source_id=document_id`）。 */
export function insertApkgCards(db: SqlExecutor, rows: readonly ApkgCardInsert[]): void {
  if (rows.length === 0) return;
  const values = rows.map(() => "(?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, 'apkg_import', ?)").join(', ');
  db.run(
    `INSERT INTO anki_cards (
        id, task_id, front, back, text, tags_json, images_json,
        is_error_card, error_content, card_order_in_task, created_at, updated_at,
        extra_fields_json, template_id, source_type, source_id
     ) VALUES ${values}`,
    rows.flatMap(row => [
      row.id, row.taskId, row.front, row.back, row.text, row.tagsJson, row.imagesJson,
      row.cardOrderInTask, row.now, row.now, row.extraFieldsJson, row.templateId, row.documentId,
    ]),
  );
}

export interface ExistingApkgCardFingerprint {
  documentId: string;
  modelId: string;
  noteId: string;
  cardOrd: string;
  front: string;
  back: string;
  text: string | null;
}

/**
 * 查询库内所有未删除的 `apkg_import` 存活卡片指纹，供可选去重重导使用。
 * 要求 `anki_cards.deleted_at IS NULL` 且 `document_tasks.deleted_at IS NULL`。
 */
export function listExistingApkgCardFingerprints(db: SqlExecutor): ExistingApkgCardFingerprint[] {
  return db.all<ExistingApkgCardFingerprint>(`
    SELECT dt.document_id AS documentId,
           CASE WHEN json_valid(ac.extra_fields_json)
             THEN CAST(json_extract(ac.extra_fields_json, '$.AnkiModelId') AS TEXT)
             ELSE NULL END AS modelId,
           CASE WHEN json_valid(ac.extra_fields_json)
             THEN CAST(json_extract(ac.extra_fields_json, '$.AnkiNoteId') AS TEXT)
             ELSE NULL END AS noteId,
           CASE WHEN json_valid(ac.extra_fields_json)
             THEN CAST(json_extract(ac.extra_fields_json, '$.AnkiCardOrd') AS TEXT)
             ELSE NULL END AS cardOrd,
           ac.front AS front,
           ac.back AS back,
           ac.text AS text
    FROM anki_cards ac
    INNER JOIN document_tasks dt ON dt.id = ac.task_id
    WHERE ac.source_type = 'apkg_import'
      AND ac.deleted_at IS NULL
      AND dt.deleted_at IS NULL
  `).map((row) => ({
    documentId: String(row.documentId),
    modelId: row.modelId === null || row.modelId === undefined ? '' : String(row.modelId),
    noteId: row.noteId === null || row.noteId === undefined ? '' : String(row.noteId),
    cardOrd: row.cardOrd === null || row.cardOrd === undefined ? '' : String(row.cardOrd),
    front: row.front === null || row.front === undefined ? '' : String(row.front),
    back: row.back === null || row.back === undefined ? '' : String(row.back),
    text: row.text === null || row.text === undefined ? null : String(row.text),
  }));
}
