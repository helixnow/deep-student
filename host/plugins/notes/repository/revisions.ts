// note_revision_repo.rs: local full-document history and immutable restore identities.
const randomUUID = () => globalThis.crypto.randomUUID();
import type {
  NoteFormat, NoteHistoryCurrent, NoteRevision, NoteRevisionSummary,
} from '../../../../contracts/ipc/generated/L10-notes.ts';
import { defineQuery, type SqlExecutor } from '../../../platform/storage/api.ts';
import type { ExactNoteHistoryPage, NoteHistorySequence } from '../api.ts';
import { conflict, invalid, NoteDatabaseError } from './errors.ts';
import { decodeJson, decodeJsonExact, NoteSerializationError } from './json.ts';
import { noteTransaction } from './transaction.ts';
import { noteFormatRepository } from './format.ts';
import { noteRepository } from './notes.ts';
import { noteResourceRepos, vfsRepoCall } from './resource-deps.ts';
import { blocks, marker, roots } from '../src/structure.ts';
import { now, nowEpochNanos, parseRfc3339, toRfc3339Opts } from '../../../platform/time/index.ts';
import { rustTrim, takeChars } from '../../../platform/util/index.ts';
import { JsonReader, JsonSyntaxError } from '../../../platform/util/api.ts';

import { documentAssetRefs, extractAssetRefs, type NoteAssetRef } from '../src/asset-references.ts';
export { extractAssetRefs, type NoteAssetRef } from '../src/asset-references.ts';

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]));
}

/** A historical writer may have emitted an empty or partial asset index.
 * The immutable Markdown and transfer undo bodies remain authoritative too.
 * Stream candidate rows so a long revision timeline does not accumulate in JS. */
function* historyAssetPaths(conn: SqlExecutor): Generator<string> {
  const rows = conn.iterate<{ refs: string; body: string; props: string | null; target: string | null }>(
    `SELECT asset_refs_json AS refs, content_md AS body, props_json AS props, NULL AS target
       FROM note_document_revisions
      WHERE INSTR(asset_refs_json, 'notes_assets') OR INSTR(asset_refs_json, '\\u')
         OR INSTR(content_md, 'notes_assets') OR INSTR(props_json, 'notes_assets')
      UNION ALL
     SELECT asset_refs_json, source_before, NULL, target_before FROM note_transfer_operations
      WHERE INSTR(asset_refs_json, 'notes_assets') OR INSTR(asset_refs_json, '\\u')
         OR INSTR(source_before, 'notes_assets') OR INSTR(target_before, 'notes_assets')`);
  for (const row of rows) {
    const legacyAliases = new Set<string>();
    const props: unknown = row.props?.includes('notes_assets') ? decodeJson(row.props) : null;
    if (props || row.body.includes('notes_assets')) {
      for (const ref of documentAssetRefs(row.body, props, legacyAliases)) if (ref.kind === 'notes_asset') yield ref.value;
    }
    if (row.target?.includes('notes_assets')) {
      for (const ref of extractAssetRefs(row.target, legacyAliases)) if (ref.kind === 'notes_asset') yield ref.value;
    }
    // Keep index-only references. Discard only duplicate URL/prefix forms
    // derived from the *same* quoted target by the previous parser. A path
    // independently present in the document has already been yielded above.
    for (const ref of decodeAssetRefs(row.refs)) {
      if (ref.kind === 'notes_asset' && !legacyAliases.has(ref.value)) yield ref.value;
    }
  }
}

interface RevisionRow {
  version_id: string;
  note_id: string;
  parent_version_id: string | null;
  restored_from_version_id: string | null;
  title: string;
  source: string;
  created_at: string;
  pinned: number | bigint | boolean;
  content_bytes: number | bigint;
  content_md: string;
  tags_json: string;
  props_json: string | null;
  asset_refs_json: string;
  content_format: string;
  format_version: number;
  serializer_version: string;
}

function summary(row: Pick<RevisionRow, keyof NoteRevisionSummary>): NoteRevisionSummary {
  return {
    version_id: row.version_id,
    note_id: row.note_id,
    parent_version_id: row.parent_version_id,
    restored_from_version_id: row.restored_from_version_id,
    title: row.title,
    source: row.source,
    created_at: row.created_at,
    pinned: Boolean(row.pinned),
    // SQLite's BLOB length limit is below 2^31; unlike seq, this is exact as number.
    content_bytes: Number(row.content_bytes),
  };
}

const SUMMARY_COLUMNS = 'version_id, note_id, parent_version_id, restored_from_version_id, title, source, created_at, pinned, length(CAST(content_md AS BLOB)) AS content_bytes';
const HISTORY_PAGE = defineQuery<readonly [string, NoteHistorySequence | null, number, number], RevisionRow & { seq: bigint }>(
  `SELECT seq, ${SUMMARY_COLUMNS} FROM note_document_revisions
   WHERE note_id=?1 AND (?2 IS NULL OR seq < ?2) AND (?4=0 OR pinned=1)
   ORDER BY seq DESC LIMIT ?3`,
  { name: 'notes.history.page', options: { safeIntegers: true } },
);
const HISTORY_MAX_SEQUENCE = defineQuery<readonly [string], { seq: bigint }>(
  'SELECT MAX(seq) AS seq FROM note_document_revisions WHERE note_id=?1',
  { name: 'notes.history.max-sequence', options: { safeIntegers: true } },
);

type HistoryLink = Pick<RevisionRow, 'version_id' | 'parent_version_id' | 'pinned'> & { seq: bigint };
const HISTORY_LINKS = defineQuery<readonly [string], HistoryLink>(
  'SELECT seq, version_id, parent_version_id, pinned FROM note_document_revisions WHERE note_id=?1 ORDER BY seq ASC',
  { name: 'notes.history.links', options: { safeIntegers: true } },
);

// A physical sequence alone cannot describe which ancestors were already shown.
// Keep IDs only for histories with missing or late parents. Never reuse a
// continuation across database connections, notes or pin filters.
type HistoryPosition = { ceiling: bigint; shown: Set<string>; replay?: Set<string> };
const historyPositions = new WeakMap<SqlExecutor, Map<string, HistoryPosition>>();
function historyChanged(): never {
  throw new NoteDatabaseError('笔记历史分页已失效，请刷新后从第一页重新查看。');
}

function orderedHistory(conn: SqlExecutor, noteId: string, ceiling?: bigint) {
  if (ceiling === undefined && !conn.pluck(`SELECT 1 FROM note_document_revisions child
    LEFT JOIN note_document_revisions parent ON parent.version_id=child.parent_version_id AND parent.note_id=child.note_id
    WHERE child.note_id=?1 AND child.parent_version_id IS NOT NULL
      AND (parent.seq IS NULL OR parent.seq>child.seq) LIMIT 1`, [noteId])) return;
  const links = conn.all(HISTORY_LINKS, [noteId]);
  // Walk arrivals oldest first, inserting missing ancestors just before
  // their first child. A late parent must not promote an old branch past
  // unrelated recent edits. Removing each ID once also bounds cycles.
  const remaining = new Map(links.map(row => [row.version_id, row]));
  const ordered: HistoryLink[] = [];
  for (const row of links) {
    // Follow newly arrived parents of existing revisions, but leave unrelated
    // new edits for a fresh first page.
    if (ceiling !== undefined && row.seq > ceiling) break;
    const chain: HistoryLink[] = [];
    let current: HistoryLink | undefined = row;
    while (current && remaining.delete(current.version_id)) {
      chain.push(current);
      current = current.parent_version_id === null ? undefined : remaining.get(current.parent_version_id);
    }
    while (chain.length) ordered.push(chain.pop()!);
  }
  ordered.reverse();
  return { ordered, links };
}

function historyPage(conn: SqlExecutor, noteId: string, cursor: NoteHistorySequence | null, limit: number, pinnedOnly: boolean) {
  const key = (seq: NoteHistorySequence) => JSON.stringify([noteId, pinnedOnly, String(seq)]);
  const positions = historyPositions.get(conn);
  const position = cursor === null ? undefined : positions?.get(key(cursor));
  const history = orderedHistory(conn, noteId, position?.ceiling);
  if (!history) {
    if (cursor !== null && !conn.pluck('SELECT 1 FROM note_document_revisions WHERE note_id=?1 AND seq=?2', [noteId, cursor])) {
      historyChanged();
    }
    return conn.all(HISTORY_PAGE, [noteId, cursor, limit, pinnedOnly ? 1 : 0]);
  }
  if (cursor !== null && !position) historyChanged();
  const { ordered, links } = history;
  const page: HistoryLink[] = [];
  // A retry must start with the same IDs even if a previously missing
  // parent has arrived. The following cursor can still deliver that parent.
  if (position?.replay) {
    const byId = new Map(ordered.map(row => [row.version_id, row]));
    for (const id of position.replay) {
      const row = byId.get(id);
      if (!row || (pinnedOnly && !row.pinned)) historyChanged();
      page.push(row);
      if (page.length === limit) break;
    }
  }
  for (const row of ordered) {
    if (page.length === limit) break;
    if (position?.shown.has(row.version_id) || position?.replay?.has(row.version_id) || (pinnedOnly && !row.pinned)) continue;
    page.push(row);
  }
  const rows = conn.all<RevisionRow>(`SELECT ${SUMMARY_COLUMNS} FROM json_each(?2) page
    JOIN note_document_revisions ON version_id=page.value WHERE note_id=?1 ORDER BY page.key`,
  [noteId, JSON.stringify(page.map(row => row.version_id))]).map((row, i) => ({ ...row, seq: page[i]!.seq }));
  if (rows.length !== page.length) historyChanged();
  const displayed = page.slice(0, limit - 1).map(row => row.version_id);
  if (page.length === limit) {
    const next = key(page[limit - 2]!.seq);
    const shown = new Set(position?.shown);
    for (const id of displayed) shown.add(id);
    const cache = positions ?? new Map<string, HistoryPosition>();
    const previous = cache.get(next);
    const ceiling = position?.ceiling ?? links[links.length - 1]!.seq;
    // Two readers can reach the same physical row after unrelated new
    // edits. Share it only if both have exactly the same remaining rows.
    if (previous && !previous.replay
      && (previous.shown.size !== shown.size || [...shown].some(id => !previous.shown.has(id)))) {
      const tail = (list: HistoryLink[], seen: Set<string>) =>
        list.filter(row => !seen.has(row.version_id) && (!pinnedOnly || row.pinned));
      const a = tail(orderedHistory(conn, noteId, previous.ceiling)!.ordered, previous.shown);
      const b = tail(ordered, shown);
      if (a.length !== b.length || a.some((row, i) => row.version_id !== b[i]!.version_id)) historyChanged();
    }
    cache.delete(next);
    // Prefer spent positions. Many short, active histories can share
    // the same ID budget as 32 full pages without evicting each other.
    if (cache.size >= 32) {
      const spent = [...cache].find(([, p]) => p.replay || p === position);
      if (spent) cache.delete(spent[0]);
      else if ([...cache.values()].reduce((n, p) => n + p.shown.size, 0) >= 32 * 100) {
        cache.delete(cache.keys().next().value!);
      }
    }
    cache.set(next, { ceiling, shown });
    historyPositions.set(conn, cache);
  }
  if (position && (!position.replay || position.replay.size < displayed.length)) position.replay = new Set(displayed);
  return rows;
}

/** serde_json's type description used by its `invalid type:` messages. */
function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'sequence';
  switch (typeof value) {
    case 'string': return `string ${JSON.stringify(value)}`;
    case 'number':
      return Number.isInteger(value) ? `integer \`${value}\`` : `floating point \`${value}\``;
    case 'boolean': return `boolean \`${value}\``;
    case 'object': return 'map';
    default: return 'unit';
  }
}

function invalidType(value: unknown, expected: string): never {
  throw new NoteSerializationError(`invalid type: ${jsonType(value)}, expected ${expected}`);
}

/** serde_json::from_str::<Vec<String>>. */
function decodeStringArray(text: string): string[] {
  try {
    const reader = new JsonReader(text);
    reader.beginArray();
    const values: string[] = [];
    while (reader.nextItem()) values.push(reader.readString());
    reader.end();
    return values;
  } catch (error) {
    if (error instanceof JsonSyntaxError) throw new NoteSerializationError(error.message);
    throw error;
  }
}

/** serde_json::from_str::<Vec<NoteAssetRef>> (deny_unknown_fields is off). */
function decodeAssetRefs(text: string): NoteAssetRef[] {
  const parsed = decodeJson(text);
  if (!Array.isArray(parsed)) invalidType(parsed, 'a sequence');
  return parsed.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      invalidType(item, 'struct NoteAssetRef');
    }
    const record = item as Record<string, unknown>;
    const kind = record.kind;
    const value = record.value;
    if (typeof kind !== 'string') invalidType(kind === undefined ? null : kind, 'a string');
    if (typeof value !== 'string') invalidType(value === undefined ? null : value, 'a string');
    return { kind, value };
  });
}

/** NoteRevision with serde `Option<Value>` props under arbitrary_precision: `undefined` is
 * SQL NULL (None); JSON `null` text stays Some(Null). Numbers are raw atoms (IPC only via getExact). */
type ExactRevision = Omit<NoteRevision, 'props'> & { props: unknown };

function missing(versionId: string): never {
  // VfsError::NotFound Display; note_storage maps it to AppError::database.
  throw new NoteDatabaseError(`Note revision (missing or pruned) not found: ${versionId}`);
}

function appliesRetention(source: string): boolean {
  return source === 'edit' || source === 'mastery' || source === 'metadata';
}

export const noteRevisionRepository = {
  transaction<T>(conn: SqlExecutor, work: () => T): T {
    return noteTransaction(conn, work);
  },

  snapshot(conn: SqlExecutor, noteId: string, source: string): string {
    if (appliesRetention(source) && !conn.inTransaction) {
      return this.transaction(conn, () => this.snapshotRestored(conn, noteId, source, null));
    }
    return this.snapshotRestored(conn, noteId, source, null);
  },

  snapshotRestored(conn: SqlExecutor, noteId: string, source: string, restoredFrom: string | null): string {
    const note = noteRepository.getNoteIncludingDeleted(noteId, conn, true);
    if (note === null) missing(noteId);
    const props = note.props === null ? undefined : note.props;
    const resource = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.readResourceDataByIdWithConn(conn, note.resourceId),
    );
    if (resource === null) throw new NoteDatabaseError(`Resource not found: ${note.resourceId}`);
    const content = resource.data;
    const format = noteFormatRepository.get(conn, noteId);
    // The displayed head can have a smaller local seq than a late ancestor.
    const history = orderedHistory(conn, noteId);
    const latest = conn.get<{ version_id: string; parent_version_id: string | null; edit_bucket: number; created_at: string }>(
      `SELECT version_id, parent_version_id, edit_bucket, created_at FROM note_document_revisions
       WHERE note_id=?1 AND (?2 IS NULL OR version_id=?2) ORDER BY seq DESC LIMIT 1`,
      [noteId, history?.ordered[0]?.version_id ?? null]);
    if (latest !== undefined) {
      const previous = this.read(conn, noteId, latest.version_id, true);
      if (previous.content_md === content
        && previous.title === note.title
        && deepEqual(previous.tags, note.tags)
        && deepEqual(previous.props, props)
        && previous.content_format === format.content_format
        && previous.format_version === format.format_version
        && previous.serializer_version === format.serializer_version
        && restoredFrom === null) {
        return latest.version_id;
      }
    }
    const id = `nrev_${randomUUID().replace(/-/g, '')}`;
    // One chrono `Utc::now()` sample feeds both the bucket and created_at.
    const instant = now();
    const policy = this.getRetention(conn);
    const bucket = policy.edit_bucket_seconds === 0
      ? -1 : Math.floor(instant.millis / 1000 / policy.edit_bucket_seconds);
    conn.run(`INSERT INTO note_document_revisions
       (version_id, note_id, parent_version_id, title, content_md, tags_json, props_json,
         asset_refs_json, source, created_at, edit_bucket, content_format, format_version, serializer_version, restored_from_version_id)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)`, [
      id, noteId, latest?.version_id ?? null, note.title, content, JSON.stringify(note.tags),
      props === undefined ? null : JSON.stringify(props),
      JSON.stringify(documentAssetRefs(content, props)), source, toRfc3339Opts(instant.epochNanos, 'Nanos', true), bucket,
      format.content_format, format.format_version, format.serializer_version, restoredFrom,
    ]);
    if (appliesRetention(source)) {
      let coalescedParent: string | null = null;
      if (source !== 'metadata' && latest !== undefined) {
        const policyUpdated = conn.one<{ updated_at: string }>('SELECT updated_at FROM note_history_retention WHERE id=1').updated_at;
        const previousCreated = parseRfc3339(latest.created_at);
        const policyChangedAt = parseRfc3339(policyUpdated);
        const samePolicy = policyUpdated.length === 0
          || (previousCreated !== null && policyChangedAt !== null
            && previousCreated.epochNanos >= policyChangedAt.epochNanos);
        if (policy.edit_bucket_seconds > 0 && latest.edit_bucket === bucket && samePolicy) {
          // Coalescing an automatic refresh must never erase a manual edit.
          const removed = conn.run("DELETE FROM note_document_revisions WHERE version_id=?1 AND source=?2 AND pinned=0 AND version_id NOT IN (SELECT baseline_version_id FROM note_document_formats WHERE baseline_version_id IS NOT NULL)", [latest.version_id, source]);
          // Reparent only coalesced manual edits. A shared mastery parent
          // is evidence of independent refreshes during conflict resolution.
          if (source === 'edit' && removed.changes === 1) coalescedParent = latest.parent_version_id;
        }
      }
      if (policy.max_edit_versions !== null) {
        // Rank the whole graph before filtering by budget, including paths
        // through protected versions. A coalesced parent no longer joins.
        const from = history
          ? 'json_each(?3) AS ranked JOIN note_document_revisions ON version_id=ranked.value'
          : 'note_document_revisions';
        const order = history ? 'ranked.key' : 'seq DESC';
        const params = [noteId, policy.max_edit_versions];
        if (history) params.push(JSON.stringify([id, ...history.ordered.map(row => row.version_id)]));
        for (const group of ["source IN ('edit','mastery')", "source='metadata'"]) {
          conn.run(`DELETE FROM note_document_revisions WHERE note_id=?1 AND ${group} AND pinned=0
             AND seq NOT IN (SELECT seq FROM ${from} WHERE note_id=?1 AND ${group} AND pinned=0
               AND version_id NOT IN (SELECT baseline_version_id FROM note_document_formats WHERE baseline_version_id IS NOT NULL)
               ORDER BY ${order} LIMIT ?2)
             AND version_id NOT IN (SELECT baseline_version_id FROM note_document_formats WHERE baseline_version_id IS NOT NULL)`,
          params);
        }
      }
      if (latest !== undefined) {
        // Recheck after both quotas. A pruned or foreign ancestor cannot
        // become the new parent, and no existing revision is rewritten.
        conn.run(`UPDATE note_document_revisions SET parent_version_id=(
            SELECT version_id FROM note_document_revisions
            WHERE note_id=?3 AND version_id=?4 AND version_id<>?1
              AND parent_version_id IS NOT ?2 AND parent_version_id IS NOT version_id)
          WHERE version_id=?1 AND parent_version_id=?2
            AND NOT EXISTS (SELECT 1 FROM note_document_revisions WHERE version_id=?2)`,
        [id, latest.version_id, noteId, coalescedParent]);
      }
      this.discardUnpublishedHistoryLogs(conn);
    }
    return id;
  },

  discardUnpublishedHistoryLogs(conn: SqlExecutor): void {
    conn.run("DELETE FROM __change_log WHERE table_name='note_document_revisions' AND operation IN ('INSERT','UPDATE') AND COALESCE(sync_version,0)=0 AND NOT EXISTS(SELECT 1 FROM note_document_revisions r WHERE r.version_id=__change_log.record_id)", []);
  },

  list(conn: SqlExecutor, noteId: string, cursor: NoteHistorySequence | null, limit: number): ExactNoteHistoryPage {
    return this.listFiltered(conn, noteId, cursor, limit, false);
  },

  listFiltered(conn: SqlExecutor, noteId: string, cursor: NoteHistorySequence | null, requestedLimit: number, pinnedOnly: boolean): ExactNoteHistoryPage {
    const limit = Math.min(100, Math.max(1, requestedLimit));
    const rows = historyPage(conn, noteId, cursor, limit + 1, pinnedOnly);
    const seq = rows.length > limit ? rows[limit - 1]!.seq : null;
    const nextCursor = seq !== null && seq >= BigInt(Number.MIN_SAFE_INTEGER) && seq <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(seq) : seq;
    return { items: rows.slice(0, limit).map(summary), next_cursor: nextCursor };
  },

  get(conn: SqlExecutor, noteId: string, versionId: string): NoteRevision {
    return this.read(conn, noteId, versionId, false);
  },

  /** notes_history_get IPC output: props keep arbitrary_precision number text as raw atoms;
   * None and Some(Null) both serialize as `null`. */
  getExact(conn: SqlExecutor, noteId: string, versionId: string): NoteRevision {
    const revision = this.read(conn, noteId, versionId, true);
    return revision.props === undefined ? { ...revision, props: null } : revision;
  },

  read(conn: SqlExecutor, noteId: string, versionId: string, exactProps: boolean): ExactRevision {
    const row = conn.get<RevisionRow>(
      `SELECT ${SUMMARY_COLUMNS}, content_md, tags_json, props_json, asset_refs_json,
       content_format, format_version, serializer_version
       FROM note_document_revisions WHERE note_id=?1 AND version_id=?2`, [noteId, versionId]);
    if (row === undefined) missing(versionId);
    return {
      ...summary(row),
      content_md: row.content_md,
      tags: decodeStringArray(row.tags_json),
      props: row.props_json === null ? (exactProps ? undefined : null)
        : exactProps ? decodeJsonExact(row.props_json) : decodeJson(row.props_json),
      asset_refs: decodeAssetRefs(row.asset_refs_json),
      content_format: row.content_format,
      format_version: row.format_version,
      serializer_version: row.serializer_version,
    };
  },

  setPinned(conn: SqlExecutor, noteId: string, versionId: string, pinned: boolean): NoteRevisionSummary {
    return this.transaction(conn, () => {
      const revision = this.get(conn, noteId, versionId);
      if (revision.pinned !== pinned) {
        conn.run('UPDATE note_document_revisions SET pinned=?1 WHERE note_id=?2 AND version_id=?3', [pinned, noteId, versionId]);
      }
      return { ...summary(revision), pinned };
    });
  },

  getAndPin(conn: SqlExecutor, noteId: string, versionId: string): NoteRevision {
    return this.readAndPin(conn, noteId, versionId, false);
  },

  readAndPin(conn: SqlExecutor, noteId: string, versionId: string, exactProps: boolean): ExactRevision {
    return this.transaction(conn, () => {
      const revision = this.read(conn, noteId, versionId, exactProps);
      if (!revision.pinned) {
        conn.run('UPDATE note_document_revisions SET pinned=1 WHERE version_id=?1', [versionId]);
      }
      return { ...revision, pinned: true };
    });
  },

  restoreCopy(conn: SqlExecutor, noteId: string, versionId: string) {
    return this.restoreSelectionCopy(conn, noteId, versionId, null);
  },

  restoreSelectionCopy(conn: SqlExecutor, noteId: string, versionId: string, selection: { start_line: number; end_line: number } | null) {
    return this.transaction(conn, () => {
      const revision = this.readAndPin(conn, noteId, versionId, true);
      noteFormatRepository.ensureSupported({
        note_id: noteId, content_format: revision.content_format, format_version: revision.format_version,
        serializer_version: revision.serializer_version, baseline_version_id: null,
      });
      const content = this.selectedContent(revision, selection);
      const currentId = this.snapshot(conn, noteId, 'before_restore');
      conn.run('UPDATE note_document_revisions SET pinned=1 WHERE version_id=?1 AND pinned=0', [currentId]);
      const base = takeChars(revision.title, 450);
      const title = noteRepository.generateUniqueNoteTitle(conn, `${base}（历史副本）`, null);
      const note = noteRepository.createNoteInFolder({ title, content, tags: revision.tags }, null, conn);
      noteFormatRepository.insert(conn, {
        note_id: note.id, content_format: revision.content_format,
        format_version: revision.format_version, serializer_version: revision.serializer_version,
        baseline_version_id: null,
      });
      const withProps = revision.props === undefined ? note
        : this.exactNote(conn, noteRepository.updateNoteMetadata(note.id, { props: revision.props }, conn));
      conn.run('DELETE FROM note_document_revisions WHERE note_id=?1', [note.id]);
      this.discardUnpublishedHistoryLogs(conn);
      this.snapshotRestored(conn, note.id, 'restore_copy', versionId);
      return withProps;
    });
  },

  /** Restore returns VfsNote serialized with the arbitrary_precision props text it just stored. */
  exactNote(conn: SqlExecutor, note: import('../api.ts').VfsNote): import('../api.ts').VfsNote {
    const exact = noteRepository.getNoteIncludingDeleted(note.id, conn, true);
    if (exact === null) missing(note.id);
    return exact;
  },

  selectedContent(revision: Pick<NoteRevision, 'note_id' | 'content_md' | 'content_format' | 'format_version' | 'serializer_version'>, selection: { start_line: number; end_line: number } | null): string {
    const format = {
      note_id: revision.note_id, content_format: revision.content_format,
      format_version: revision.format_version, serializer_version: revision.serializer_version,
      baseline_version_id: null,
    };
    noteFormatRepository.ensureSupported(format);
    const detected = noteFormatRepository.detect(revision.note_id, revision.content_md);
    if (detected.content_format !== format.content_format && rustTrim(revision.content_md).length > 0) {
      invalid('History body does not match its format envelope');
    }
    if (format.content_format === 'markdown-blocks') blocks(revision.content_md);
    if (noteFormatRepository.requiredCapabilities(detected).length > 0
      && noteFormatRepository.requiredCapabilities(format).length === 0) {
      invalid('History format lacks required columns capability');
    }
    if (selection === null) return revision.content_md;
    const content = revision.content_md;
    const starts = [0];
    for (let index = 0; index < content.length; index += 1) {
      if (content.charCodeAt(index) === 10) starts.push(index + 1);
    }
    if (!Number.isInteger(selection.start_line) || !Number.isInteger(selection.end_line)
      || selection.start_line < 1 || selection.end_line < selection.start_line || selection.end_line > starts.length) {
      invalid('History line selection is out of range');
    }
    const start = starts[selection.start_line - 1]!;
    let end = selection.end_line < starts.length ? starts[selection.end_line]! - 1 : content.length;
    if (end < content.length && content[end - 1] === '\r') end--;
    if (start === 0 && end === content.length) return content;

    const spans: Array<[number, number]> = [];
    let pendingMarker: number | null = null;
    let covered = 0;
    for (const root of roots(content)) {
      if (rustTrim(content.slice(covered, root.start)).length > 0) {
        invalid('Select the full document when it contains reference definitions');
      }
      covered = root.end;
      const raw = content.slice(root.start, root.end);
      if (marker(raw) !== null) {
        pendingMarker = root.start;
        continue;
      }
      const effectiveEnd = root.start + raw.replace(/[\n\r]+$/, '').length;
      spans.push([pendingMarker ?? root.start, effectiveEnd]);
      pendingMarker = null;
    }
    if (pendingMarker !== null || rustTrim(content.slice(covered)).length > 0) {
      invalid('Incomplete history structure');
    }
    if (spans.some(([spanStart, spanEnd]) => (start > spanStart && start < spanEnd) || (end > spanStart && end < spanEnd))) {
      invalid('Select complete root blocks; the range cuts a Markdown or columns structure');
    }
    const selected = content.slice(start, end);
    noteFormatRepository.detect(format.note_id, selected);
    if (format.content_format === 'markdown-blocks') blocks(selected);
    return selected;
  },

  current(conn: SqlExecutor, noteId: string): NoteHistoryCurrent {
    const noteRow = conn.get<{ resource_id: string; updated_at: string; title: string }>(
      'SELECT resource_id, updated_at, title FROM notes WHERE id=?1 AND deleted_at IS NULL',
      [noteId],
    );
    if (noteRow === undefined) invalid('Current note missing or deleted');
    const resource = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.readResourceDataByIdWithConn(conn, noteRow.resource_id),
    );
    if (resource === null) invalid('Current note missing or deleted');
    return { content_md: resource.data, updated_at: noteRow.updated_at, title: noteRow.title };
  },

  setRetention(conn: SqlExecutor, policy: { edit_bucket_seconds: number; max_edit_versions: number | null }): { edit_bucket_seconds: number; max_edit_versions: number | null } {
    let next = { ...policy };
    if (next.max_edit_versions === 0) next = { ...next, max_edit_versions: null };
    if (next.edit_bucket_seconds < 0 || next.edit_bucket_seconds > 86400
      || (next.max_edit_versions !== null && (next.max_edit_versions < 1 || next.max_edit_versions > 100000))) {
      invalid('Retention interval must be 0..86400; version budget must be null or 1..100000');
    }
    conn.run(`UPDATE note_history_retention SET edit_bucket_seconds=?1, max_edit_versions=?2, updated_at=?3
      WHERE id=1`, [next.edit_bucket_seconds, next.max_edit_versions, toRfc3339Opts(nowEpochNanos(), 'Nanos', true)]);
    return next;
  },

  restoreCurrent(conn: SqlExecutor, noteId: string, versionId: string, expected: string, selection: { start_line: number; end_line: number } | null): import('../api.ts').VfsNote {
    return this.transaction(conn, () => {
      const live = this.current(conn, noteId);
      if (live.updated_at !== expected) conflict('notes.conflict');
      const currentFormat = noteFormatRepository.get(conn, noteId);
      noteFormatRepository.ensureSupported(currentFormat);
      noteFormatRepository.detect(noteId, live.content_md);
      const revision = this.readAndPin(conn, noteId, versionId, true);
      const content = this.selectedContent(revision, selection);
      const before = this.snapshot(conn, noteId, 'before_restore');
      this.setPinned(conn, noteId, before, true);
      const beforeSeq = conn.one(HISTORY_MAX_SEQUENCE, [noteId]).seq;
      const format = {
        note_id: noteId, content_format: revision.content_format,
        format_version: revision.format_version, serializer_version: revision.serializer_version,
        baseline_version_id: currentFormat.baseline_version_id,
      };
      const note = noteRepository.updateNoteWithFormat(conn, noteId, {
        content, title: revision.title, tags: revision.tags, expectedUpdatedAt: expected,
      }, format);
      // The outer transaction already snapshots the complete restore. A
      // transient metadata snapshot would evict a real version under quota.
      const withProps = this.exactNote(conn, noteRepository.updateNoteMetadataUncommitted(conn, noteId, {
        props: revision.props === undefined ? {} : revision.props, expectedUpdatedAt: note.updatedAt,
      }));
      conn.run('DELETE FROM note_document_revisions WHERE note_id=?1 AND seq>?2', [noteId, beforeSeq]);
      this.discardUnpublishedHistoryLogs(conn);
      this.snapshotRestored(conn, noteId, 'restore_current', versionId);
      return withProps;
    });
  },

  retainedAssetPaths(conn: SqlExecutor): Set<string> {
    const paths = new Set<string>();
    const assetResourceIds = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.findResourceIdsByDataLikeWithConn(conn, '%notes_assets%'),
    );
    const candidateNotes = conn.all<{ resource_id: string; props: string | null }>(
      'SELECT resource_id, props FROM notes',
    ).filter((row) => assetResourceIds.has(row.resource_id) || (row.props !== null && row.props.includes('notes_assets')));
    if (candidateNotes.length > 0) {
      const noteDataMap = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
          conn,
          candidateNotes.filter((row) => assetResourceIds.has(row.resource_id)).map((row) => row.resource_id),
        ),
      );
      for (const row of candidateNotes) {
        const props: unknown = row.props === null ? null : decodeJson(row.props);
        for (const ref of documentAssetRefs(noteDataMap.get(row.resource_id) ?? '', props)) {
          if (ref.kind === 'notes_asset') paths.add(ref.value);
        }
      }
    }
    for (const path of historyAssetPaths(conn)) paths.add(path);
    const relResourceIds = conn.all<{ resource_id: string }>(
      'SELECT DISTINCT resource_id FROM note_learning_relations',
    ).map((row) => row.resource_id).filter((id) => assetResourceIds.has(id));
    if (relResourceIds.length > 0) {
      const relDataMap = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(conn, relResourceIds),
      );
      for (const data of relDataMap.values()) {
        for (const ref of extractAssetRefs(data)) {
          if (ref.kind === 'notes_asset') paths.add(ref.value);
        }
      }
    }
    return paths;
  },

  assetIsReferenced(conn: SqlExecutor, relativePath: string): boolean {
    const path = relativePath.replace(/\\/g, '/').replace(/^active\//, '').replace(/^\.\//, '');
    if (!path.startsWith('notes_assets/')) return false;
    for (const retained of historyAssetPaths(conn)) if (retained === path) return true;
    const assetResourceIds = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.findResourceIdsByDataLikeWithConn(conn, '%notes_assets%'),
    );
    const candidateNotes = conn.all<{ resource_id: string; props: string | null }>(
      'SELECT resource_id, props FROM notes',
    ).filter((row) => assetResourceIds.has(row.resource_id) || (row.props !== null && row.props.includes('notes_assets')));
    if (candidateNotes.length > 0) {
      const noteDataMap = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
          conn,
          candidateNotes.filter((row) => assetResourceIds.has(row.resource_id)).map((row) => row.resource_id),
        ),
      );
      for (const row of candidateNotes) {
        const props: unknown = row.props === null ? null : decodeJson(row.props);
        if (documentAssetRefs(noteDataMap.get(row.resource_id) ?? '', props).some((ref) => ref.kind === 'notes_asset' && ref.value === path)) {
          return true;
        }
      }
    }
    const relResourceIds = conn.all<{ resource_id: string }>(
      'SELECT DISTINCT resource_id FROM note_learning_relations',
    ).map((row) => row.resource_id).filter((id) => assetResourceIds.has(id));
    if (relResourceIds.length > 0) {
      const relDataMap = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(conn, relResourceIds),
      );
      for (const data of relDataMap.values()) {
        if (extractAssetRefs(data).some((ref) => ref.kind === 'notes_asset' && ref.value === path)) {
          return true;
        }
      }
    }
    return false;
  },

  filterRetainedAssetPaths(conn: SqlExecutor, candidates: readonly string[]): Set<string> {
    const normalized = new Set<string>();
    for (const candidate of candidates) {
      const path = candidate.replace(/\\/g, '/').replace(/^active\//, '').replace(/^\.\//, '');
      if (path.startsWith('notes_assets/')) normalized.add(path);
    }
    if (normalized.size === 0) return new Set();
    if (normalized.size === 1) {
      const retained = new Set<string>();
      for (const path of normalized) {
        if (this.assetIsReferenced(conn, path)) retained.add(path);
      }
      return retained;
    }
    const allRetained = this.retainedAssetPaths(conn);
    const retained = new Set<string>();
    for (const path of normalized) {
      if (allRetained.has(path)) retained.add(path);
    }
    return retained;
  },

  getRetention(conn: SqlExecutor): { edit_bucket_seconds: number; max_edit_versions: number | null } {
    const row = conn.one<{ edit_bucket_seconds: number; max_edit_versions: number | null }>(
      'SELECT edit_bucket_seconds, max_edit_versions FROM note_history_retention WHERE id=1');
    return { edit_bucket_seconds: Number(row.edit_bucket_seconds), max_edit_versions: row.max_edit_versions === null ? null : Number(row.max_edit_versions) };
  },
};
