import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { parseSyncChange, serializeSyncChange, type EngineChange } from '../src/change-payload.ts';
import { newBatchId, REASON_CONFLICT_RESOLVE } from '../src/history.ts';
import { lwwTimestampMillis } from '../src/lww.ts';
import { clearMatchingQuarantine, PENDING_CASCADE, quarantineChange, syncPayloadHash } from './apply-quarantine.ts';
import { applySingleChange, comparePublishedVersions, readPersistedHlcFloorMs, suppressDownloadedEcho } from './apply-record.ts';
import { orderedByDependencies, withPublishedChatTime } from './apply-order.ts';
import { changeLogMaxId } from './apply-refcounts.ts';
import { getDefaultNoteHistory, qualifySyncKey } from './apply-shared.ts';
import { hasPendingCascadeEdit } from './cascade-guard.ts';
import { type cascadeHistory, laterPublication, laterVisibility, remoteMembers, sameBeforeTrash, unsafeCascade as unsafe } from './cascade-history.ts';
import { cascadeDatabase, cascadeKey, cascadeMarker, cascadeMembers, cascadeParent, cascadeSnapshot, cascadeTable,
  noteChildTable, snapshotMemberIds, softCascade } from './cascade-members.ts';
import { bumpUpdatedAtAndLog, computeResolvedClock, ensurePendingChangeLog, timestampForColumn } from './conflict-copy.ts';
import { ensureConflictTable, saveConflictRecord } from './conflict-resolver.ts';
import { markConflictResolved, unresolvedSnapshots, unresolvedUploadKeys } from './conflicts.ts';
import { snapshotRecord } from './history.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { logicalSyncRecordKey, tableHasColumn } from './sqlite-values.ts';

const waiting = (table: string, id: string) => PENDING_CASCADE + table + ':' + id;
const changed = () => new Error('[E_SYNC_CONFLICT_CHANGED] 下级记录已变化，旧决策未执行。请刷新后重新确认。');

/** The deciding device may leave a record in trash. A peer can then
 * restore it and republish its unchanged dependencies. Sequences are
 * comparable only within a single writer. Across writers require the
 * original body on both sides, allowing only this visibility change. */
function followsDecision(chosen: EngineChange, latest: EngineChange) {
  if (chosen.source_device_id === latest.source_device_id) return chosen.source_seq! <= latest.source_seq!;
  if (chosen.database_name !== 'vfs' || comparePublishedVersions(chosen, latest) > 0
      || !isJsonObject(chosen.data) || !isJsonObject(latest.data)) return false;
  const original = softCascade(chosen.table_name, chosen.data) && latest.data.deleted_at === null
    ? { ...chosen.data, deleted_at: null } : chosen.data;
  return recordsSemanticallyEqualForSync(original, latest.data) && recordsSemanticallyEqualForSync(latest.data, original);
}

/** A writer can purge a note, download a peer's keep decision, restore
 * it and edit the body before publishing again. That edit changes the
 * resource ID. Its unchanged format still carries the exact peer decision
 * clock. Only retire the earlier purge from that same writer, never its
 * separate cleanup of the old body in the edit publication. */
function acknowledgedNoteEdit(
  owner: EngineChange, formats: readonly EngineChange[], decisions: ReadonlyMap<string, Map<string, EngineChange>>,
) {
  if (owner.operation !== 'Update' || !isJsonObject(owner.data) || owner.data.deleted_at != null) return;
  const root = cascadeKey(owner), format = logicalSyncRecordKey('note_document_formats', owner.record_id);
  const echoed = formats.find(row => row.source_device_id === owner.source_device_id && row.source_seq === owner.source_seq);
  if (!echoed || !isJsonObject(echoed.data)) return;
  for (const [stamp, chosen] of decisions.get(root) ?? []) {
    if (chosen.source_device_id === owner.source_device_id || chosen.operation !== 'Update'
        || !isJsonObject(chosen.data) || !softCascade('notes', chosen.data) || typeof chosen.data.resource_id !== 'string'
        || chosen.data.resource_id === owner.data.resource_id || comparePublishedVersions(chosen, owner) >= 0) continue;
    const old = decisions.get(format)?.get(stamp);
    const body = decisions.get(logicalSyncRecordKey('resources', chosen.data.resource_id))?.get(stamp);
    if (old && body && isJsonObject(body.data) && body.data.type === 'note'
        && echoed.data.updated_at === chosen.changed_at && dbJsonEquals(echoed.data, old.data)) return [chosen, old, body];
  }
}

/** On initial replay, the normal dependency order puts all deletes last.
 * A later explicit restoration is recognizable by the same author and
 * exact decision clock on the owner and descendants. Confirm the selected
 * values are live before ignoring an older purge of those exact rows. */
export function restoredCascadeDeletes(changes: readonly EngineChange[]) {
  const removed = new Set(changes.filter(row => row.operation === 'Delete' && row.hard_delete
    && cascadeDatabase(row.table_name)).map(cascadeKey));
  if (!removed.size) return;
  const current = new Map<string, EngineChange>();
  const decisions = new Map<string, Map<string, EngineChange>>();
  const formats = new Map<string, EngineChange[]>();
  for (const row of changes) {
    if (row.operation === 'Delete' || !row.source_device_id || !row.source_seq || !isJsonObject(row.data)
        || !cascadeTable(row.table_name) && row.table_name !== 'notes'
          && row.table_name !== 'resources' && !noteChildTable(row.table_name)) continue;
    const id = cascadeKey(row);
    const before = current.get(id);
    if (!before || comparePublishedVersions(row, before) >= 0) current.set(id, row);
    if (row.table_name === 'note_document_formats') {
      if (!formats.has(row.record_id)) formats.set(row.record_id, []);
      formats.get(row.record_id)!.push(row);
    }
    // VFS resources store the same decision instant as UTC milliseconds.
    const stamp = row.data.updated_at;
    const resourceDecision = row.table_name === 'resources' && (typeof stamp === 'bigint'
      || typeof stamp === 'number' && Number.isSafeInteger(stamp)) && BigInt(stamp) === lwwTimestampMillis(row.changed_at);
    if (stamp !== row.changed_at && !resourceDecision && row.table_name !== 'chat_v2_session_tags') continue;
    if (!decisions.has(id)) decisions.set(id, new Map());
    decisions.get(id)!.set(JSON.stringify([row.source_device_id, row.changed_at]), row);
  }
  const selected = new Map<string, EngineChange>();
  const edited = new Map<string, { owner: EngineChange; proof: EngineChange }>();
  let checked = false;
  return (tx: SqlExecutor, deletion: EngineChange) => {
    if (deletion.operation !== 'Delete') return false;
    if (!checked) {
      checked = true;
      for (const root of removed) {
        const owner = current.get(root);
        if (!owner || !isJsonObject(owner.data)
            || !softCascade(owner.table_name, owner.data)
              && (owner.data.deleted_at != null || owner.data.persist_status === 'deleted')) continue;
        const live = getRecordData(tx, owner.table_name, owner.record_id, 'id');
        if (!isJsonObject(live) || live.updated_at !== owner.data.updated_at || !recordsSemanticallyEqualForSync(live, owner.data)) continue;
        if (owner.table_name === 'notes') {
          const proof = acknowledgedNoteEdit(owner, formats.get(owner.record_id) ?? [], decisions);
          for (const row of proof ?? []) edited.set(cascadeKey(row), { owner, proof: row });
        }
        if (owner.table_name === 'todo_items' || owner.table_name === 'todo_lists') {
          // An item or empty list can stand alone. A normal move to trash
          // writes deleted_at and updated_at together. A keep decision
          // preserves the original batch or active state and has an exact
          // decision clock, unlike a normal journal entry rounded to seconds.
          for (const row of decisions.get(root)?.values() ?? []) {
            if (!followsDecision(row, owner)
                || !isJsonObject(row.data) || row.operation !== 'Update'
                || row.data.deleted_at === row.changed_at || row.data.todo_list_id !== live.todo_list_id
                || row.data.parent_id !== live.parent_id) continue;
            const prior = selected.get(root);
            if (!prior || comparePublishedVersions(row, prior) > 0) selected.set(root, row);
          }
          if (owner.table_name === 'todo_items') continue;
        }
        if (owner.operation !== 'Update') continue;
        for (const [key, member] of cascadeMembers(tx, owner.table_name, owner.record_id)) {
          if (key === root) continue;
          const row = current.get(key);
          if (!row || !isJsonObject(row.data)) continue;
          const child = getRecordData(tx, member.table_name, member.record_id, member.pk);
          if (!isJsonObject(child) || child.updated_at !== row.data.updated_at && member.table_name !== 'chat_v2_session_tags'
              || !recordsSemanticallyEqualForSync(child, row.data)) continue;
          // A subsequent explicit restore can change only the header. Keep
          // the earlier, matching decision as proof, never the later edit
          // itself. A purge after that exact decision must still apply.
          for (const [clock, earlier] of decisions.get(key) ?? []) {
            const chosen = decisions.get(root)?.get(clock);
            if (!chosen || chosen.operation !== 'Update' || !followsDecision(chosen, owner) || !followsDecision(earlier, row)
                || cascadeParent(earlier) !== cascadeParent(row)) continue;
            for (const [identity, proof] of [[root, chosen], [key, earlier]] as const) {
              const prior = selected.get(identity);
              if (!prior || comparePublishedVersions(proof, prior) > 0) selected.set(identity, proof);
            }
          }
        }
      }
    }
    const edit = edited.get(cascadeKey(deletion));
    if (edit && deletion.source_device_id === edit.owner.source_device_id && deletion.source_seq
        && deletion.source_seq < edit.owner.source_seq! && comparePublishedVersions(edit.proof, deletion) > 0) return true;
    const restored = selected.get(cascadeKey(deletion));
    return !!restored && comparePublishedVersions(restored, deletion) > 0;
  };
}

function heldRows(db: SqlExecutor, table: string, id: string) {
  if (!tableHasColumn(db, '__sync_quarantine', 'payload_hash')) return [];
  return db.all<{ payload_json: string; payload_hash: string }>(
    'SELECT payload_json,payload_hash FROM __sync_quarantine WHERE error=?1 ORDER BY id', [waiting(table, id)],
  ).map(row => {
    if (syncPayloadHash(row.payload_json) !== row.payload_hash) throw unsafe();
    return parseSyncChange(row.payload_json);
  });
}

function sameRows(previous: EngineChange[], group: EngineChange[]) {
  const versions = new Map(previous.map(row => [cascadeKey(row), serializeSyncChange(row)]));
  return previous.length === group.length && group.every(row => versions.get(cascadeKey(row)) === serializeSyncChange(row));
}

/** A missing cached body is not a user edit. Never replace a complete
 * recovery choice with a smaller one derived from a damaged local cache. */
function completeHeldGroup(
  table: string, id: string, snapshot: DbJson, group: readonly EngineChange[],
  confirmedPurge?: (child: string, record: string) => boolean,
) {
  const marker = isJsonObject(snapshot) && snapshot[cascadeMarker];
  if (!isJsonObject(marker) || !Array.isArray(marker.tables)) return false;
  const captured = snapshotMemberIds(table, snapshot);
  if (!captured) {
    // Older previews can only check that no represented table shrank.
    // A current preview with exact IDs is required before acceptance.
    return marker.members === undefined && marker.tables.every(entry => isJsonObject(entry)
      && typeof entry.count === 'number' && group.filter(row => row.table_name === entry.table_name).length >= entry.count);
  }
  const members = new Set(group.map(cascadeKey));
  // A newer verified remote group may include additional replies. Any
  // missing child needs proof of deletion and a new preview is required.
  return members.size === group.length && (confirmedPurge || members.size === captured.length + 1)
    && members.has(cascadeKey({ table_name: table, record_id: id }))
    && captured.every(([table_name, record_id]) => members.has(cascadeKey({ table_name, record_id }))
      || confirmedPurge?.(table_name, record_id));
}

function retireHeld(
  tx: SqlExecutor, table: string, id: string, sides: ReturnType<typeof unresolvedSnapshots>, held: readonly EngineChange[],
) {
  for (const row of held) if (!clearMatchingQuarantine(tx, row)) throw unsafe();
  for (const side of sides) {
    if (markConflictResolved(tx, side.id, table, id, new Date().toISOString(), 'superseded_by_edit') !== 1) throw changed();
  }
}

/** If one side explicitly undoes its own action the two sides can agree
 * again. Retire the now obsolete question, never manufacture a deletion
 * (or a resurrection) from the absence of a record. */
export function reconcileAgreedCascades(db: DatabaseHandle, incoming: readonly EngineChange[]) {
  const rebuild = new Set<string>();
  if (!tableHasColumn(db, '__sync_quarantine', 'error') || !tableHasColumn(db, '__sync_conflicts', 'resolved_at')) return rebuild;
  const pending = db.all<{ table_name: string; record_id: string }>(
    `SELECT DISTINCT table_name,record_id FROM __sync_conflicts WHERE resolved_at IS NULL
      AND table_name IN ('document_tasks','todo_lists','todo_items','chat_v2_sessions','notes')`,
  );
  for (const { table_name: table, record_id: id } of pending) {
    if (!cascadeDatabase(table)) continue;
    db.transaction(tx => {
      const sides = unresolvedSnapshots(tx, table, id);
      const local = sides.find(row => row.side === 'local');
      const cloud = sides.find(row => row.side === 'cloud');
      if (!local || !cloud || sides.length !== 2) return;
      const cloudData = parseJsonLossless(cloud.data_json);
      const localData = parseJsonLossless(local.data_json);
      const remote = isJsonObject(cloudData) && isJsonObject(cloudData[cascadeMarker]);
      const active = remote ? cloudData : localData;
      const trash = remote ? localData : cloudData;
      if (!isJsonObject(active) || !isJsonObject(active[cascadeMarker])) return;
      const through = active[cascadeMarker].through;
      const held = heldRows(tx, table, id);
      const root = held.find(row => row.table_name === table && row.record_id === id);
      if (typeof through !== 'string') return;
      const current = getRecordData(tx, table, id, 'id');
      if (remote && (!root || !completeHeldGroup(table, id, active, held))) {
        if (current !== null && !softCascade(table, current)) throw unsafe();
        rebuild.add(cascadeKey({ table_name: table, record_id: id }));
        return;
      }
      if (!root) return;
      const changedHere = tx.pluck(
        `SELECT EXISTS(SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2 AND sync_version=0
          AND operation=?3 AND id>CAST(?4 AS INTEGER))`, [table, id, current === null ? 'DELETE' : 'UPDATE', through],
      );
      const newest = laterPublication(root, incoming);
      if (newest?.operation === 'Delete' && newest.hard_delete) {
        // Only two actual purges agree. Otherwise replace the conflict
        // atomically when the new group has been verified below.
        if (current === null && tx.pluck(`SELECT EXISTS(SELECT 1 FROM __change_log WHERE table_name=?1
            AND record_id=?2 AND sync_version=0 AND operation='DELETE')`, [table, id])) {
          retireHeld(tx, table, id, sides, held);
        }
        return;
      }
      if (current === null && changedHere && localData !== null && softCascade(table, trash)) {
        // Deleting a previously held local parent removes its FK graph.
        // Read the complete cloud group before offering a new choice, even
        // when the surviving copy is already in the other device's trash.
        rebuild.add(cascadeKey(root));
        return;
      }
      const later = laterVisibility(root, incoming, trash);
      if (trash === null) {
        if (!remote && current !== null && changedHere && softCascade(table, current)
            && !softCascade(table, active)) {
          const { data } = cascadeSnapshot(tx, table, id, current, undefined, false, active);
          retireHeld(tx, table, id, sides, []);
          const base = { table_name: table, record_id: id,
            winning_device_id: local.winning_device_id, losing_device_id: local.losing_device_id };
          saveConflictRecord(tx, { ...base, side: 'Local', data });
          saveConflictRecord(tx, { ...base, side: 'Cloud', data: null });
          return;
        }
        if (remote || current !== null || !changedHere || !root.hard_delete || held.some(row => row.operation !== 'Delete')) return;
      } else {
        if (!softCascade(table, trash) || !isJsonObject(current)) return;
        const hidden = softCascade(table, current);
        if (remote) {
          if (hidden ? !later : !changedHere || later) return;
          // A local restore or the other writer moving the same conversation
          // to trash must not lose messages held behind that decision. Insert
          // missing rows only, preserving all independently edited content.
          const rows = remoteMembers(tx, root, held, trash, hidden ? undefined : through);
          for (const row of orderedByDependencies(held)) {
            const { table_name: name, record_id: key } = row;
            const pk = rows.get(cascadeKey(row))!.pk;
            if (getRecordData(tx, name, key, pk) !== null) continue;
            if (incoming.some(change => cascadeKey(change) === cascadeKey(row))) {
              if (later && name === 'todo_items' && laterVisibility(row, incoming, later.data)) continue;
              throw unsafe();
            }
            const before = changeLogMaxId(tx);
            if (before === null || hidden && name === 'todo_items' || unresolvedSnapshots(tx, name, key).length
                || tx.pluck(`SELECT EXISTS(SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2 AND operation='DELETE')`, [name, key])) throw unsafe();
            const published = withPublishedChatTime(tx, row);
            if (!applySingleChange(tx, published, pk, false, false, { deviceId: '' })) throw unsafe();
            suppressDownloadedEcho(tx, before, published, '');
          }
        } else {
          if (hidden ? !changedHere || later : !later || held.some(row => !laterVisibility(row, incoming, trash))) return;
          if (!dbJsonEquals(root.data, trash)) throw unsafe();
        }
      }
      retireHeld(tx, table, id, sides, held);
    }, { behavior: 'immediate' });
  }
  return rebuild;
}

/** The local DELETE log contains no user data. Retain the verified cloud
 * bodies in the existing conflict quarantine until the user chooses. */
export function stageRemoteCascade(
  history: NonNullable<ReturnType<typeof cascadeHistory>>, deviceId: string, changes: readonly EngineChange[], deferred: Set<string>,
) {
  const { db, database } = history;
  return db.transaction(tx => {
    let conflicts = 0;
    const keys = new Set<string>();
    for (const { owner, rows: group } of history.groups()) {
      const { table_name: table, record_id: id } = owner;
      const local = getRecordData(tx, table, id, 'id');
      if (local !== null && !softCascade(table, local)) throw unsafe();
      if (!tx.pluck(`SELECT EXISTS(SELECT 1 FROM __change_log WHERE sync_version=0 AND operation=?1 AND table_name=?2 AND record_id=?3)`,
        [local === null ? 'DELETE' : 'UPDATE', table, id])) throw unsafe();
      const rows = remoteMembers(tx, owner, group, local);
      ensureConflictTable(tx);
      const previous = heldRows(tx, table, id);
      const sides = unresolvedSnapshots(tx, table, id);
      const prior = sides.map(side => parseJsonLossless(side.data_json))
        .find(value => isJsonObject(value) && isJsonObject(value[cascadeMarker]));
      const { data } = cascadeSnapshot(tx, table, id, owner.data, rows, softCascade(table, local), prior);
      const rebuild = history.rebuild.has(cascadeKey(owner));
      if (previous.length || rebuild) {
        const old = sides.find(row => row.side === 'cloud');
        if (old && prior && dbJsonEquals(parseJsonLossless(old.data_json), prior)) {
          const baseline = previous.find(row => cascadeKey(row) === cascadeKey(owner));
          if (!completeHeldGroup(table, id, prior, group, (child, record) => local === null && !!baseline
            && history.confirmsChildPurge(baseline, cascadeKey({ table_name: child, record_id: record }))
            && getRecordData(tx, child, record, 'id') === null)) throw unsafe();
        }
        if (!old || sides.length !== 2 || !sides.some(row => row.side === 'local'
            && (rebuild || dbJsonEquals(parseJsonLossless(row.data_json), local)))
            || previous.some(row => row.operation === 'Delete')) throw unsafe();
        if (rebuild || !sameRows(previous, group) || !dbJsonEquals(parseJsonLossless(old.data_json), data)) {
          // A further rating or message supersedes the displayed choice,
          // even if the title and number of children stayed the same.
          retireHeld(tx, table, id, rebuild ? sides : [old], previous);
        }
      } else {
        const existing = unresolvedUploadKeys(tx);
        for (const key of rows.keys()) if (existing.has(key)) throw unsafe();
      }
      const base = { table_name: table, record_id: id, winning_device_id: deviceId, losing_device_id: owner.source_device_id };
      if (saveConflictRecord(tx, { ...base, side: 'Local', data: local })) conflicts++;
      if (saveConflictRecord(tx, { ...base, side: 'Cloud', data })) conflicts++;
      for (const row of group) {
        quarantineChange(tx, row, waiting(table, id));
        keys.add(cascadeKey(row));
        deferred.add(qualifySyncKey(database, cascadeKey(row)));
      }
    }
    return { conflicts, changes: changes.filter(row => (row.database_name ?? database) !== database || !keys.has(cascadeKey(row))) };
  }, { behavior: 'immediate' });
}

/** Hold a verified purge as one owner decision. No child is removed,
 * re-published or independently retried while the choice is pending. */
export function stageCascadeDecision(
  db: DatabaseHandle, deviceId: string, changes: readonly EngineChange[], root: EngineChange, deferred: Set<string>,
) {
  const { table_name: table, record_id: id } = root;
  const database = cascadeDatabase(table);
  const soft = softCascade(table, root.data);
  if (table === 'notes' && soft) return;
  if (!database || (!soft && (root.operation !== 'Delete' || !root.hard_delete)) || !root.source_device_id || !root.source_seq) return;
  // A todo_items root is selected by pendingItemRemovals before this
  // synchronous transaction. It can own an edit on a nested item only.
  const pending = (tx: SqlExecutor) => table === 'todo_items' && !soft || hasPendingCascadeEdit(tx, [root])
    || tableHasColumn(tx, '__sync_quarantine', 'error')
      && tx.pluck('SELECT EXISTS(SELECT 1 FROM __sync_quarantine WHERE error=?1)', [waiting(table, id)])
    || !soft && tableHasColumn(tx, table, table === 'chat_v2_sessions' ? 'persist_status' : 'deleted_at')
      && tableHasColumn(tx, '__change_log', 'sync_version') && softCascade(table, getRecordData(tx, table, id, 'id'))
      && tx.pluck(`SELECT EXISTS(SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2
        AND sync_version=0 AND operation='UPDATE')`, [table, id]);
  if (!pending(db)) return;
  return db.transaction(tx => {
    if (!pending(tx)) return;
    const owner = getRecordData(tx, table, id, 'id');
    if (!isJsonObject(owner) || owner.id !== id || soft && softCascade(table, owner)) return;
    ensureConflictTable(tx);
    const previous = heldRows(tx, table, id);
    const sides = previous.length ? unresolvedSnapshots(tx, table, id) : [];
    const prior = sides.map(side => parseJsonLossless(side.data_json))
      .find(value => isJsonObject(value) && isJsonObject(value[cascadeMarker]));
    const { rows, affected, data } = cascadeSnapshot(tx, table, id, owner, undefined, soft, prior);
    const belongs = (row: EngineChange) => (row.database_name ?? database) === database && affected.has(cascadeKey(row));
    let group = changes.filter(belongs);
    if (!group.length || laterPublication(root, group)) return;
    if (group.some(row => row.source_device_id !== root.source_device_id || !row.source_seq)) throw unsafe();
    if (soft) {
      if (group.some(row => row.operation !== 'Update' || (row.table_name !== table && row.table_name !== 'todo_items')
          || !sameBeforeTrash(row.table_name, getRecordData(tx, row.table_name, row.record_id, 'id'), row.data, root.data))) throw unsafe();
      group = group.filter(row => row === root || row.table_name === 'todo_items' && isJsonObject(row.data)
        && isJsonObject(root.data) && row.data.deleted_at === root.data.deleted_at);
    } else {
      // A peer may publish trash and then a purge before our first pull.
      // Only discard an intermediate row with a later purge of that exact
      // key from this author. Do not discard a separate child edit.
      const deletes = new Map<string, EngineChange>();
      for (const row of group) if (row.operation === 'Delete') {
        const key = cascadeKey(row);
        const old = deletes.get(key);
        if (!old || comparePublishedVersions(row, old) > 0) deletes.set(key, row);
      }
      for (const row of group) {
        const latest = deletes.get(cascadeKey(row));
        if (!latest || !latest.hard_delete && tableHasColumn(tx, row.table_name, 'deleted_at')
            || latest !== row && (latest.source_seq! <= row.source_seq! || comparePublishedVersions(latest, row) <= 0)) throw unsafe();
      }
      group = [...deletes.values()];
    }
    if (previous.length && sameRows(previous, group)) {
      for (const key of rows.keys()) deferred.add(qualifySyncKey(database, key));
      return changes.filter(row => !belongs(row));
    }
    if (previous.length) {
      const old = previous.find(row => row.table_name === table && row.record_id === id);
      if (!prior || !old || sides.length !== 2 || laterPublication(old, group) !== root) throw unsafe();
      retireHeld(tx, table, id, sides, previous);
    }
    const existing = unresolvedUploadKeys(tx);
    for (const key of rows.keys()) if (existing.has(key)) throw unsafe();
    const base = { table_name: table, record_id: id, winning_device_id: deviceId, losing_device_id: root.source_device_id };
    saveConflictRecord(tx, { ...base, side: 'Local', data });
    saveConflictRecord(tx, { ...base, side: 'Cloud', data: root.data });
    for (const row of group) quarantineChange(tx, row, waiting(table, id));
    for (const key of rows.keys()) deferred.add(qualifySyncKey(database, key));
    return changes.filter(row => !belongs(row));
  }, { behavior: 'immediate' });
}

/** The live local rows are still intact. An explicit keep-local reissues
 * them together, while accepting the purge archives then removes children
 * first, including review records whose tables have no SQLite FK. */
export function resolveCascadeDecision(
  db: DatabaseHandle, table: string, id: string, resolution: string, expected: readonly bigint[],
) {
  const database = cascadeDatabase(table);
  if (!database || (resolution !== 'keep_local' && resolution !== 'keep_cloud')) throw unsafe();
  const applied = db.transaction(tx => {
    const sides = unresolvedSnapshots(tx, table, id);
    const local = sides.find(row => row.side === 'local');
    const cloud = sides.find(row => row.side === 'cloud');
    if (!local || !cloud || sides.length !== 2 || expected.length !== 2 || sides.some(row => !expected.includes(row.id))) throw changed();
    const cloudData = parseJsonLossless(cloud.data_json);
    const localData = parseJsonLossless(local.data_json);
    const remote = isJsonObject(cloudData) && isJsonObject(cloudData[cascadeMarker]);
    const active = remote ? cloud : local;
    const recorded = remote ? cloudData : localData;
    const deletion = remote ? localData : cloudData;
    const soft = softCascade(table, deletion);
    const todo = table === 'todo_lists' || table === 'todo_items';
    if (!isJsonObject(recorded) || !isJsonObject(recorded[cascadeMarker]) || (!soft && deletion !== null)) throw unsafe();
    const held = heldRows(tx, table, id);
    const root = held.find(row => row.table_name === table && row.record_id === id);
    if (remote && !completeHeldGroup(table, id, recorded, held)) throw unsafe();
    if (!root || (!remote && !soft && (!root.hard_delete
        || held.some(row => row.operation !== 'Delete' || row.source_device_id !== cloud.losing_device_id)))) throw unsafe();
    const current = getRecordData(tx, table, id, 'id');
    if (remote && !dbJsonEquals(current, deletion)) throw changed();
    if (!remote && (!isJsonObject(current) || softCascade(table, current) !== softCascade(table, recorded))) throw changed();
    if (!remote && !dbJsonEquals(root.data, deletion)) throw unsafe();
    const owner = remote ? root.data : current;
    const { rows, affected, data } = cascadeSnapshot(tx, table, id, owner,
      remote ? remoteMembers(tx, root, held, current) : undefined, soft, recorded);
    if (!dbJsonEquals(data, recorded)) {
      if (!data) throw changed();
      markConflictResolved(tx, active.id, table, id, new Date().toISOString(), 'superseded_by_edit');
      saveConflictRecord(tx, { table_name: table, record_id: id, side: remote ? 'Cloud' : 'Local', data,
        winning_device_id: local.winning_device_id, losing_device_id: local.losing_device_id });
      return false;
    }
    const batch = newBatchId();
    const { now, epochMs } = computeResolvedClock(tx, table, id, [
      owner, deletion, { updated_at: readPersistedHlcFloorMs(tx) }, ...held.map(row => ({ updated_at: row.changed_at })), ...held.map(row => row.data),
    ]);
    if (remote && (resolution === 'keep_cloud' || soft)) {
      // Recreating a missing note has no local body to archive. Replay its
      // original revisions, including pins and baseline IDs, without creating
      // an extra remote_sync revision before the original rows are inserted.
      const history = table === 'notes' && current === null ? getDefaultNoteHistory() : undefined;
      const context = { deviceId: '', ...(history && { noteHistory: { ...history, snapshotNotes: undefined } }) };
      for (const row of orderedByDependencies(held)) {
        if (!isJsonObject(row.data)) throw unsafe();
        if (table === 'notes' && !affected.has(cascadeKey(row))) continue;
        const pk = rows.get(cascadeKey(row))!.pk;
        const data = { ...row.data };
        if (soft && todo && data.deleted_at != null) continue;
        if (soft && resolution === 'keep_local') {
          if (todo) data.deleted_at = now;
          else if (row.table_name === 'chat_v2_sessions') data.persist_status = 'deleted';
        }
        if (tableHasColumn(tx, row.table_name, 'updated_at')) {
          data.updated_at = timestampForColumn(tx, row.table_name, 'updated_at', now, epochMs, data.updated_at);
        }
        snapshotRecord(tx, batch, REASON_CONFLICT_RESOLVE, row.table_name, row.record_id, pk);
        if (!applySingleChange(tx, { ...row, data, changed_at: now, suppress_change_log: false,
          source_device_id: null, source_seq: null, change_log_id: null }, pk, true, false, context, true)
            && !recordsSemanticallyEqualForSync(getRecordData(tx, row.table_name, row.record_id, pk), data)) throw unsafe();
      }
      const restored = cascadeMembers(tx, table, id);
      if (rows.size !== restored.size || [...rows.keys()].some(key => !restored.has(key))) throw unsafe();
    }
    for (const row of [...affected.values()].reverse()) {
      const { table_name: name, record_id: key, pk } = row;
      if ((name !== table || key !== id) && unresolvedSnapshots(tx, name, key).length) throw unsafe();
      if (remote) {
        if (database === 'vfs' && resolution === 'keep_cloud' && !soft) {
          // The user just cancelled this unpublished purge. Sending both its
          // DELETE and the recovered body makes an older reader delete it
          // again. Retain the old journal, and only publish the new body.
          tx.run(`UPDATE __change_log SET sync_version=?1 WHERE sync_version=0
            AND table_name=?2 AND record_id=?3 AND operation='DELETE'`, [Math.floor(Date.now() / 1000), name, key]);
        }
        if (!soft) ensurePendingChangeLog(tx, name, key, resolution === 'keep_local' ? 'DELETE' : 'INSERT', now);
      } else if (resolution === 'keep_local') {
        bumpUpdatedAtAndLog(tx, name, key, now, epochMs);
      } else if (soft) {
        // Reversible deletion must preserve every addition. A list restore
        // uses this exact batch timestamp to distinguish separately trashed
        // items. A conversation retains messages and hides only the header.
        if (table === 'chat_v2_sessions' && name !== table) continue;
        const live = getRecordData(tx, name, key, pk);
        if (!isJsonObject(live)) throw changed();
        if (live.deleted_at != null) continue;
        snapshotRecord(tx, batch, REASON_CONFLICT_RESOLVE, name, key, pk);
        const data = todo ? { ...live, deleted_at: now } : { ...live, persist_status: 'deleted' };
        if (!applySingleChange(tx, { table_name: name, record_id: key, operation: 'Update',
          data: { ...data, updated_at: now }, changed_at: now, database_name: database,
          suppress_change_log: false }, pk, true, false, { deviceId: '' }, true)) throw unsafe();
      } else {
        snapshotRecord(tx, batch, REASON_CONFLICT_RESOLVE, name, key, pk);
        applySingleChange(tx, { table_name: name, record_id: key, operation: 'Delete', hard_delete: true,
          data: null, changed_at: now, database_name: database, suppress_change_log: false },
        pk, true, false, { deviceId: '' });
      }
      tx.run(`UPDATE __change_log SET changed_at=?1 WHERE sync_version=0 AND table_name=?2 AND record_id=?3
        AND (?4=0 OR operation<>'DELETE')`, [now, name, key, Number(remote && resolution === 'keep_cloud')]);
    }
    for (const row of held) clearMatchingQuarantine(tx, row);
    for (const side of sides) if (markConflictResolved(tx, side.id, table, id, now, resolution) !== 1) throw changed();
    return true;
  }, { behavior: 'immediate' });
  if (!applied) throw changed();
}
