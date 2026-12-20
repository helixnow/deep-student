import './local-runtime-fixture.ts';
import { describe, expect, it, vi } from 'vitest';
import { CommandError } from '../../../kernel/api.ts';
import { JsonFloat, isJsonObject, stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import type { CoordinatedDatabaseName, StorageService } from '../../../platform/storage/api.ts';
import { resolveRecordConflict, rollbackSyncSnapshotBatch } from '../src/conflict-commands.ts';
import { getRecordConflictLocalData } from '../src/sync/conflict-coordinator.ts';
import { countUnresolvedConflicts, listUnresolvedConflictRows } from '../repository/conflicts.ts';
import { projectAnswerDecisions } from '../repository/answer-decisions.ts';
import { snapshotRecordWithData } from '../repository/history.ts';
import { getRecordData } from '../repository/record-data.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

const suite = describe;

function storageFor(db: TestDatabase): StorageService {
  return {
    pathOf: (name: CoordinatedDatabaseName) => (name === 'vfs' || name === 'mistakes' ? '/tmp' : `/nonexistent/${name}.db`),
    openFile: () => db,
    close: () => undefined,
  } as unknown as StorageService;
}

function createDb(): TestDatabase {
  const db = openTestDatabase();
  db.exec(`
    CREATE TABLE __change_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        changed_at TEXT NOT NULL DEFAULT (datetime('now')),
        sync_version INTEGER DEFAULT 0
    );
    CREATE TABLE __sync_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        side TEXT NOT NULL CHECK(side IN ('local','cloud')),
        data_json TEXT NOT NULL,
        data_hash TEXT NOT NULL DEFAULT '',
        winning_device_id TEXT,
        losing_device_id TEXT,
        detected_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT,
        resolution TEXT
    );
    CREATE TABLE __sync_record_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        existed INTEGER NOT NULL CHECK(existed IN (0,1)),
        data_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        rolled_back_at TEXT
    );
    CREATE UNIQUE INDEX idx__sync_record_history_dedup
        ON __sync_record_history(batch_id, table_name, record_id);
    CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        title TEXT,
        updated_at TEXT,
        local_version INTEGER DEFAULT 0
    );
  `);
  return db;
}

function seedConflict(db: TestDatabase, local: unknown, cloud: unknown): number[] {
  const insert = db.run(
    `INSERT INTO __sync_conflicts (table_name, record_id, side, data_json)
     VALUES ('notes', 'note-1', ?1, ?2)`,
    ['local', JSON.stringify(local)],
  );
  const localId = Number(insert.lastInsertRowid);
  const cloudInsert = db.run(
    `INSERT INTO __sync_conflicts (table_name, record_id, side, data_json)
     VALUES ('notes', 'note-1', ?1, ?2)`,
    ['cloud', JSON.stringify(cloud)],
  );
  return [localId, Number(cloudInsert.lastInsertRowid)];
}

suite('learner history and numeric snapshots', () => {
  function graded() {
    const db = createDb();
    db.exec(`
      CREATE TABLE mastery_events(
        id TEXT PRIMARY KEY, outcome TEXT, signal REAL, weight REAL CHECK(weight BETWEEN 0 AND 1),
        item_id TEXT, updated_at TEXT
      );
      INSERT INTO mastery_events VALUES ('m','wrong',0,0.25,'{"value":1,"source":"1.0"}','2026-12-01T00:00:00Z');
    `);
    return db;
  }

  it('keeps SQLite numbers in the JSON wire format including exact integers', () => {
    const db = graded();
    snapshotRecordWithData(db, 'exact', 'policy_override', 'mastery_events', 'm',
      { weight: new JsonFloat(1), signal: new JsonFloat(0.25), counter: 9007199254740993n });
    expect(db.pluck('SELECT data_json FROM __sync_record_history')).toBe('{"weight":1.0,"signal":0.25,"counter":9007199254740993}');
  });

  it('rolls back a legacy float wrapper, preserves text and can undo the rollback', () => {
    const db = graded();
    const text = '{"value":1,"source":"1.0"}';
    snapshotRecordWithData(db, 'legacy', 'conflict_resolve', 'mastery_events', 'm', {
      id: 'm', outcome: 'correct', weight: { value: 1, source: '1.0' }, signal: { value: 0.75, source: '0.75' }, item_id: text,
    });
    const rebuild = vi.fn(() => { expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('correct'); });
    const rollback = rollbackSyncSnapshotBatch(storageFor(db), 'vfs', 'legacy', rebuild);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(db.one('SELECT weight,signal,item_id FROM mastery_events')).toEqual({ weight: 1, signal: 0.75, item_id: text });
    rollbackSyncSnapshotBatch(storageFor(db), 'vfs', rollback.undo_batch_id!);
    expect(db.one('SELECT weight,signal,outcome FROM mastery_events')).toEqual({ weight: 0.25, signal: 0, outcome: 'wrong' });
  });

  it('rejects inconsistent legacy numbers without marking a rollback or altering events', () => {
    const db = graded();
    snapshotRecordWithData(db, 'bad', 'conflict_resolve', 'mastery_events', 'm', {
      id: 'm', weight: { value: 1, source: '0.5' },
    });
    expect(() => rollbackSyncSnapshotBatch(storageFor(db), 'vfs', 'bad')).toThrow(/数值不一致/);
    expect(db.pluck('SELECT rolled_back_at FROM __sync_record_history')).toBeNull();
    expect(db.pluck('SELECT weight FROM mastery_events')).toBe(0.25);
  });

  it('keeps the conflict and event unchanged when recomputing mastery fails before commit', () => {
    const db = graded();
    const local = getRecordData(db, 'mastery_events', 'm', 'id');
    if (!isJsonObject(local)) throw new Error('missing event');
    const ids = [local, { ...local, outcome: 'correct', signal: new JsonFloat(1) }].map((row, i) => Number(db.run(
      "INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('mastery_events','m',?1,?2)",
      [i ? 'cloud' : 'local', stringifyJsonLossless(row)],
    ).lastInsertRowid));
    const commit = (recomputeMastery: () => void) => resolveRecordConflict(
      storageFor(db), 'vfs', 'mastery_events', 'm', 'keep_cloud', null, ids, { recomputeMastery },
    );
    expect(() => commit(() => { throw new Error('state unavailable'); })).toThrow(/state unavailable/);
    expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('wrong');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_record_history')).toBe(0);
    commit(() => { expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('correct'); });
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
  });
});

suite('one decision for a disputed answer', () => {
  const subId = 'as_1234567890';
  const eventId = 'me_qbank_' + subId;
  const at = '2026-09-15T05:02:00.000Z';
  const later = '2026-09-15T05:03:00.000Z';

  function disputed() {
    const db = createDb();
    db.exec(`
      CREATE TABLE questions(
        id TEXT PRIMARY KEY,content TEXT,attempt_count INTEGER,correct_count INTEGER,user_answer TEXT,is_correct INTEGER,
        status TEXT,last_attempt_at TEXT,updated_at TEXT,deleted_at TEXT
      );
      CREATE TABLE answer_submissions(
        id TEXT PRIMARY KEY,question_id TEXT,client_request_id TEXT,user_answer TEXT,is_correct INTEGER,
        submitted_at TEXT,updated_at TEXT,deleted_at TEXT,UNIQUE(question_id,client_request_id)
      );
      CREATE TABLE mastery_events(
        id TEXT PRIMARY KEY,source TEXT,item_id TEXT,concept_key TEXT,outcome TEXT,
        signal REAL,weight REAL,created_at TEXT,updated_at TEXT,deleted_at TEXT
      );
      INSERT INTO questions VALUES ('q','1+1',1,0,'B',0,'review','${at}','${at}',NULL);
      INSERT INTO answer_submissions VALUES ('${subId}','q','retry','B',0,'${at}',NULL,NULL);
      INSERT INTO mastery_events VALUES ('${eventId}','qbank','q','math','wrong',0.0,1.0,'${at}','${at}',NULL);
    `);
    const ids: number[] = [];
    function conflict(table: string, id: string, diff: Record<string, string | number | JsonFloat>) {
      const local = getRecordData(db, table, id, 'id');
      if (!isJsonObject(local)) throw new Error('missing ' + table);
      for (const [side, data] of [['local', local], ['cloud', { ...local, ...diff }]] as const) {
        ids.push(Number(db.run('INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES (?1,?2,?3,?4)',
          [table, id, side, stringifyJsonLossless(data)]).lastInsertRowid));
      }
    }
    conflict('questions', 'q', { correct_count: 1, user_answer: 'A', is_correct: 1, status: 'in_progress' });
    conflict('answer_submissions', subId, { user_answer: 'A', is_correct: 1 });
    conflict('mastery_events', eventId, { signal: new JsonFloat(1), outcome: 'correct' });
    const save = (resolution: string, baseline?: string, recomputeMastery?: () => void) =>
      resolveRecordConflict(storageFor(db), 'vfs', 'questions', 'q', resolution, null, ids, {
        expectedLocalDataJson: baseline, recomputeMastery,
      });
    const preview = () => {
      const rows = projectAnswerDecisions(db, listUnresolvedConflictRows(db));
      expect(rows.map(row => row.table_name)).toEqual(['questions', 'questions']);
      const data = JSON.parse(rows.find(row => row.side === 'local')!.data_json);
      expect(data.__sync_answer_decision.sort()).toEqual(ids.slice(2));
      return data.__sync_answer_activity;
    };
    return { db, ids, save, preview };
  }

  it('counts all six snapshots once and rejects older clients or an incomplete decision', () => {
    const { db, ids, preview } = disputed();
    expect(countUnresolvedConflicts(db)).toEqual({ groups: 1, rows: 6 });
    expect(preview()).toBeUndefined();
    for (const [table, id, selected] of [
      ['questions', 'q', ids.slice(0, 2)], ['questions', 'q', [...ids.slice(0, -1), 42]],
      ['mastery_events', eventId, ids.slice(-2)], ['answer_submissions', subId, ids],
    ] as const) {
      expect(() => resolveRecordConflict(storageFor(db), 'vfs', table, id, 'keep_cloud', null, selected))
        .toThrow(/E_SYNC_CONFLICT_CHANGED/);
    }
    expect(db.pluck('SELECT user_answer FROM questions')).toBe('B');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_record_history')).toBe(0);
    expect(countUnresolvedConflicts(db).rows).toBe(6);
  });

  it.each(['another writer', 'other concept', 'other request', 'unrelated content', 'different attempt count'])(
    'does not hide snapshots for %s', kind => {
      const { db } = disputed();
      if (kind === 'another writer') db.run(`INSERT INTO __sync_conflicts(table_name,record_id,side,data_json)
        SELECT table_name,record_id,side,data_json FROM __sync_conflicts WHERE table_name='mastery_events' AND side='cloud'`);
      else {
        const [table, key, value] = kind === 'other concept' ? ['mastery_events', 'concept_key', 'physics']
          : kind === 'other request' ? ['answer_submissions', 'client_request_id', 'separate']
          : kind === 'unrelated content' ? ['questions', 'content', '1+2'] : ['questions', 'attempt_count', 2];
        db.run("UPDATE __sync_conflicts SET data_json=json_set(data_json,?1,?2) WHERE table_name=?3 AND side='cloud'",
          ['$.' + key, value!, table!]);
      }
      expect(countUnresolvedConflicts(db).groups).toBe(3);
      expect(projectAnswerDecisions(db, listUnresolvedConflictRows(db))).toEqual(listUnresolvedConflictRows(db));
    });

  it('commits the grade, submission and mastery together, and restores them together', () => {
    const { db, save } = disputed();
    expect(() => save('keep_cloud', undefined, () => { throw new Error('rebuild failed'); })).toThrow(/rebuild failed/);
    expect(db.pluck('SELECT is_correct FROM answer_submissions')).toBe(0);
    expect(countUnresolvedConflicts(db).rows).toBe(6);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_record_history')).toBe(0);
    save('keep_cloud');
    expect(countUnresolvedConflicts(db).groups).toBe(0);
    expect(db.pluck('SELECT correct_count FROM questions')).toBe(1);
    expect(db.pluck('SELECT user_answer FROM answer_submissions')).toBe('A');
    expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('correct');
    const batches = db.all<{ batch_id: string }>('SELECT DISTINCT batch_id FROM __sync_record_history');
    expect(batches).toHaveLength(1);
    expect(rollbackSyncSnapshotBatch(storageFor(db), 'vfs', batches[0]!.batch_id).restored).toBe(3);
    expect(db.pluck('SELECT correct_count FROM questions')).toBe(0);
    expect(db.pluck('SELECT user_answer FROM answer_submissions')).toBe('B');
    expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('wrong');
  });

  it('rechecks activity on confirmation and changes only the old verdict after continued practice', () => {
    const { db, save, preview } = disputed();
    db.exec(`
      INSERT INTO answer_submissions VALUES ('second','q','fresh','A',1,'${later}',NULL,NULL);
      UPDATE questions SET attempt_count=2, correct_count=1,user_answer='A',is_correct=1,
        last_attempt_at='${later}',status='in_progress',updated_at='${later}';
    `);
    expect(() => save('keep_cloud')).toThrow(/E_SYNC_CONFLICT_CHANGED/);
    const first = preview();
    expect(first).toMatchObject({ mode: 'continued', attempts: 2, canUseCloud: true });
    db.run("UPDATE questions SET content='1+1=?'");
    expect(() => save('keep_cloud', first.baseline)).toThrow(/E_SYNC_CONFLICT_CHANGED/);
    save('keep_cloud', preview().baseline);
    expect(db.one('SELECT content,attempt_count,correct_count,status,last_attempt_at FROM questions')).toEqual({
      content: '1+1=?', attempt_count: 2, correct_count: 2, status: 'in_progress', last_attempt_at: later,
    });
    expect(db.pluck('SELECT COUNT(*) FROM answer_submissions WHERE is_correct=1')).toBe(2);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_record_history')).toBe(3);
  });

  it.each(['keep_local', 'keep_cloud'])('resolves a same-second reset with %s and releases the old request on undo', side => {
    const { db, save, preview } = disputed();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-19T11:04:00.100Z'));
    try {
      db.exec(`
        UPDATE questions SET status='new',attempt_count=0,correct_count=0,user_answer=NULL,is_correct=NULL,last_attempt_at=NULL;
        DELETE FROM answer_submissions;
        INSERT INTO __change_log(table_name,record_id,operation,changed_at)
          VALUES ('answer_submissions','${subId}','DELETE','2026-12-19 11:04:00');
      `);
      const activity = preview();
      expect(activity).toMatchObject({ mode: 'reset', attempts: 0, canUseCloud: true });
      save(side, activity.baseline);
      expect(countUnresolvedConflicts(db).rows).toBe(0);
      if (side === 'keep_cloud') {
        expect(db.pluck('SELECT updated_at FROM answer_submissions')).toBe('2026-12-19T11:04:01.000Z');
        expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('correct');
        const batch = db.pluck<string>('SELECT batch_id FROM __sync_record_history LIMIT 1')!;
        expect(rollbackSyncSnapshotBatch(storageFor(db), 'vfs', batch)).toMatchObject({ restored: 2, deleted: 1 });
      }
      expect(db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(0);
      expect(db.pluck('SELECT attempt_count FROM questions')).toBe(0);
      expect(db.pluck('SELECT outcome FROM mastery_events')).toBe('wrong');
    } finally { clock.mockRestore(); }
  });
});

suite('question progress across devices', () => {
  function attempted() {
    const db = createDb();
    db.exec(`
      CREATE TABLE questions (
        id TEXT PRIMARY KEY,content TEXT,user_answer TEXT,is_correct INTEGER,
        attempt_count INTEGER,correct_count INTEGER,status TEXT,last_attempt_at TEXT,updated_at TEXT
      );
      CREATE TABLE answer_submissions (
        id TEXT PRIMARY KEY,question_id TEXT,submitted_at TEXT,user_answer TEXT,
        is_correct INTEGER,client_request_id TEXT,deleted_at TEXT
      );
      INSERT INTO questions VALUES ('q','1+1=?','A',1,2,2,'mastered','2026-08-20T12:00:01Z','2026-08-20T12:00:01Z');
      INSERT INTO answer_submissions VALUES
        ('first','q','2026-08-20T12:00:00Z','A',1,'shared',NULL),
        ('here','q','2026-08-20T12:00:01Z','A',1,'local',NULL),
        ('there','q','2026-08-20T12:00:02Z','B',0,'remote',NULL),
        ('other','other','2026-08-20T12:00:03Z','D',0,'unrelated',NULL);
    `);
    const local = getRecordData(db, 'questions', 'q', 'id') as Record<string, unknown>;
    const cloud = { ...local, user_answer: 'B', is_correct: 0, correct_count: 1, status: 'review', last_attempt_at: '2026-08-20T12:00:02Z' };
    const ids = [local, cloud].map((row, i) => Number(db.run(
      "INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('questions','q',?1,?2)",
      [i ? 'cloud' : 'local', JSON.stringify(row)],
    ).lastInsertRowid));
    const read = () => getRecordConflictLocalData(storageFor(db), 'vfs', 'questions', 'q');
    const save = (preview: ReturnType<typeof read>) => resolveRecordConflict(
      storageFor(db), 'vfs', 'questions', 'q', 'merge_answers', preview.answer_merge_json!, ids,
      { expectedLocalDataJson: preview.data_json },
    );
    return { db, read, save };
  }

  it('uses the shared attempt once and retains the latest graded answer without adding submission rows', () => {
    const { db, read, save } = attempted();
    const preview = read();
    const expected = { attempt_count: 3, correct_count: 2, user_answer: 'B', is_correct: 0, status: 'review' };
    expect(JSON.parse(preview.answer_merge_json!)).toMatchObject(expected);
    save(preview);
    expect(getRecordData(db, 'questions', 'q', 'id')).toMatchObject(expected);
    expect(db.pluck("SELECT COUNT(*) FROM answer_submissions WHERE question_id='q'")).toBe(3);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
    expect(db.pluck("SELECT COUNT(*) FROM __change_log WHERE table_name='questions' AND sync_version=0")).toBeGreaterThan(0);
  });

  it('allows real per-device edit times without treating the clock as a change to the question', () => {
    const { db, read, save } = attempted();
    db.exec("UPDATE __sync_conflicts SET data_json=json_set(data_json,'$.updated_at','2026-08-20T12:00:02.123456789+00:00') WHERE side='cloud'");
    const preview = read();
    expect(preview.answer_merge_json).toBeDefined();
    save(preview);
    expect(getRecordData(db, 'questions', 'q', 'id')).toMatchObject({ attempt_count: 3, correct_count: 2, status: 'review' });
  });

  it('compares absolute times when one device stores a non-UTC offset', () => {
    const { db, read } = attempted();
    db.exec("UPDATE answer_submissions SET submitted_at='2026-08-20T20:00:01+08:00' WHERE id='here'");
    expect(JSON.parse(read().answer_merge_json!)).toMatchObject({ attempt_count: 3, user_answer: 'B' });
  });

  it.each([
    "UPDATE answer_submissions SET submitted_at='invalid' WHERE id='first'",
    "UPDATE answer_submissions SET submitted_at='2026-08-20T12:00:02Z' WHERE id='here'",
    "UPDATE answer_submissions SET client_request_id=X'3132' WHERE id='here'",
    "UPDATE answer_submissions SET is_correct=0 WHERE id='first'",
    "UPDATE answer_submissions SET client_request_id='shared' WHERE id='here'",
    "UPDATE answer_submissions SET deleted_at='2026-08-21' WHERE id='here'",
    "UPDATE answer_submissions SET is_correct=NULL WHERE id='there'",
    "UPDATE __sync_conflicts SET data_json=json_set(data_json,'$.content','另一道题') WHERE side='cloud'",
    "UPDATE __sync_conflicts SET data_json=json_set(data_json,'$.attempt_count',0,'$.correct_count',0) WHERE side='cloud'",
    "INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('answer_submissions','here','local','{}')",
  ])('invalidates a stale answer preview after %s', sql => {
    const { db, read, save } = attempted();
    const before = read();
    expect(before.answer_merge_json).toBeDefined();
    db.exec(sql);
    expect(read().answer_merge_json).toBeUndefined();
    expect(() => save(before)).toThrow(/E_SYNC_MERGE_LOCAL_UPDATED/);
    expect(db.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE table_name='questions' AND resolved_at IS NULL")).toBe(2);
    expect(getRecordData(db, 'questions', 'q', 'id')).toMatchObject({ attempt_count: 2, correct_count: 2 });
  });
});

suite('review schedule decisions', () => {
  it.each(['keep_local', 'keep_cloud'])('retains the selected FSRS clock and the rollback clock (%s)', resolution => {
    const db = createDb();
    try {
      db.exec(`
        CREATE TABLE review_plans(id TEXT PRIMARY KEY, question_id TEXT UNIQUE, updated_at TEXT,
          fsrs_plan_revision TEXT, fsrs_phase TEXT, fsrs_due_at INTEGER, total_correct INTEGER);
        INSERT INTO review_plans VALUES ('plan','q','2026-12-05T00:00:00Z','2026-12-05T00:00:00Z','learning',1796429400000,1);
      `);
      const local = db.one<Record<string, string | number>>('SELECT * FROM review_plans');
      const next = '2026-12-05T00:02:00Z';
      const cloud = { ...local, updated_at: next, fsrs_plan_revision: next, fsrs_due_at: 1796429040000, total_correct: 0 };
      const decide = (left: unknown, right: unknown) => {
        const ids = [left, right].map((value, i) => Number(db.run(`
          INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('review_plans','plan',?1,?2)`,
        [i ? 'cloud' : 'local', JSON.stringify(value)]).lastInsertRowid));
        resolveRecordConflict(storageFor(db), 'vfs', 'review_plans', 'plan', resolution, null, ids);
      };
      decide(local, cloud);
      const check = (expected: typeof local) => {
        const row = db.one<typeof local>('SELECT * FROM review_plans');
        expect(row.fsrs_due_at).toBe(expected.fsrs_due_at);
        expect(row.total_correct).toBe(expected.total_correct);
        expect(row.updated_at).not.toBe(expected.updated_at);
        expect(row.fsrs_plan_revision).toBe(row.updated_at);
      };
      check(resolution === 'keep_cloud' ? cloud : local);
      if (resolution === 'keep_cloud') {
        const batch = db.pluck<string>("SELECT batch_id FROM __sync_record_history WHERE table_name='review_plans'")!;
        rollbackSyncSnapshotBatch(storageFor(db), 'vfs', batch);
        check(local);
      }
      // An older client edited the schedule independently of its FSRS fields.
      // Republishing that edit must not reactivate the stale sub-day deadline.
      db.run("UPDATE review_plans SET fsrs_plan_revision='2026-10-03'");
      const legacy = db.one<typeof local>('SELECT * FROM review_plans');
      decide(legacy, { ...cloud, fsrs_plan_revision: '2026-10-03' });
      expect(db.pluck('SELECT fsrs_plan_revision FROM review_plans')).toBe('2026-10-03');
    } finally { db.raw.close(); }
  });
});

suite('conflict commands', () => {
  it('advances a keep-local decision past the remote clock for a non-id primary key', () => {
    const db = createDb();
    db.exec(`
      CREATE TABLE vfs_anchor_edges(edge_id TEXT PRIMARY KEY, source_label TEXT, updated_at INTEGER);
      INSERT INTO vfs_anchor_edges VALUES ('edge-1','Local',1700000000000);
    `);
    const ids = ['local', 'cloud'].map(side => Number(db.run(
      `INSERT INTO __sync_conflicts (table_name,record_id,side,data_json) VALUES ('vfs_anchor_edges','edge-1',?1,?2)`,
      [side, JSON.stringify({ edge_id: 'edge-1', source_label: side === 'local' ? 'Local' : 'Cloud',
        updated_at: side === 'local' ? 1700000000000 : 1700100000000 })],
    ).lastInsertRowid));
    resolveRecordConflict(storageFor(db), 'vfs', 'vfs_anchor_edges', 'edge-1', 'keep_local', null, ids);
    expect(db.pluck('SELECT source_label FROM vfs_anchor_edges')).toBe('Local');
    expect(db.pluck('SELECT updated_at FROM vfs_anchor_edges')).toBeGreaterThan(1700100000000);
  });

  it('resolve_record_conflict_keep_cloud_writes_business_row_and_marks_resolved', () => {
    const db = createDb();
    db.run(
      "INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'local', '2026-01-01T00:00:00Z')",
    );
    db.run(
      "INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES ('notes', 'note-1', 'UPDATE', 0)",
    );
    const ids = seedConflict(
      db,
      getRecordData(db, 'notes', 'note-1', 'id'),
      { id: 'note-1', title: 'cloud', updated_at: '2026-01-02T00:00:00Z' },
    );

    resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_cloud', null, ids);

    expect(db.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('cloud');
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL'))).toBe(0);
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM __sync_record_history'))).toBe(1);
  });

  it('resolve_record_conflict_rejects_stale_generation', () => {
    const db = createDb();
    db.run("INSERT INTO notes (id, title) VALUES ('note-1', 'local')");
    const ids = seedConflict(db, getRecordData(db, 'notes', 'note-1', 'id'), { id: 'note-1', title: 'cloud' });

    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_cloud', null, [ids[1] as number]))
      .toThrow('冲突已在后台变化，旧决策未执行；请刷新后重新确认');
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL'))).toBe(2);
  });

  it('resolve_record_conflict_rejects_unknown_database', () => {
    const db = createDb();
    expect(() => resolveRecordConflict(storageFor(db), 'unknown', 'notes', 'note-1', 'keep_cloud', null, [1]))
      .toThrow('未知数据库: unknown');
  });

  it('resolve_record_conflict_requires_expected_ids', () => {
    const db = createDb();
    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_cloud', null, []))
      .toThrow('缺少冲突版本标识，请刷新冲突列表后重试');
  });

  it('rollback_snapshot_batch_restores_snapshot_and_marks_batch', () => {
    const db = createDb();
    db.run(
      "INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'current', '2026-01-02T00:00:00Z')",
    );
    snapshotRecordWithData(db, 'batch-1', 'policy_override', 'notes', 'note-1',
      { id: 'note-1', title: 'snapshot', updated_at: '2026-01-01T00:00:00Z' });

    const outcome = rollbackSyncSnapshotBatch(storageFor(db), 'vfs', 'batch-1');
    expect(outcome.restored).toBe(1);
    expect(outcome.deleted).toBe(0);
    expect(outcome.skipped).toBe(0);
    expect(db.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('snapshot');
    expect(db.pluck<string>('SELECT rolled_back_at FROM __sync_record_history WHERE batch_id = ?1', ['batch-1']))
      .not.toBeNull();
    expect(Number(db.pluck<number>(
      "SELECT COUNT(*) FROM __sync_record_history WHERE reason = 'rollback_undo' AND batch_id = ?1",
      [outcome.undo_batch_id],
    ))).toBe(1);
  });

  it('rollback_snapshot_batch_rejects_second_rollback', () => {
    const db = createDb();
    db.run("INSERT INTO notes (id, title) VALUES ('note-1', 'current')");
    snapshotRecordWithData(db, 'batch-1', 'policy_override', 'notes', 'note-1', { id: 'note-1', title: 'snapshot' });
    rollbackSyncSnapshotBatch(storageFor(db), 'vfs', 'batch-1');
    expect(() => rollbackSyncSnapshotBatch(storageFor(db), 'vfs', 'batch-1'))
      .toThrow(/已回退过/);
  });

  it('rollback_snapshot_batch_deletes_record_missing_at_snapshot', () => {
    const db = createDb();
    db.run("INSERT INTO notes (id, title) VALUES ('note-1', 'current')");
    snapshotRecordWithData(db, 'batch-1', 'policy_override', 'notes', 'note-1', null);
    const outcome = rollbackSyncSnapshotBatch(storageFor(db), 'vfs', 'batch-1');
    expect(outcome.deleted).toBe(1);
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM notes'))).toBe(0);
  });

  it('resolve_record_conflict_keep_local_restores_recorded_local_after_cloud_overwrite', () => {
    const db = createDb();
    db.run(
      "INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'cloud', '2026-01-02T00:00:00Z')",
    );
    const cloudRow = getRecordData(db, 'notes', 'note-1', 'id');
    db.run("UPDATE notes SET title = 'local', updated_at = '2026-01-01T00:00:00Z' WHERE id = 'note-1'");
    const localRow = getRecordData(db, 'notes', 'note-1', 'id');
    db.run("UPDATE notes SET title = 'cloud', updated_at = '2026-01-02T00:00:00Z' WHERE id = 'note-1'");
    const ids = seedConflict(db, localRow, cloudRow);
    resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_local', null, ids);
    expect(db.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('local');
  });

  it.each([
    { mode: 'body edited in place', target: 'res-1', virtual: true, expected: 'NEW' },
    { mode: 'note points to a newer resource', target: 'res-2', virtual: true, expected: 'NEW' },
    { mode: 'old body only exists in the resource conflict', target: 'res-2', virtual: false, expected: 'NEW' },
    { mode: 'linked resource is missing', target: 'res-missing', virtual: false, expected: 'OLD' },
    { mode: 'cloud overwrote the local note and body', target: 'res-1', virtual: false, expected: 'OLD', overwrittenBody: 'Cloud body' },
    { mode: 'cloud metadata remains after a new local body edit', target: 'res-1', virtual: true, expected: 'NEW', overwrittenBody: 'NEW' },
    { mode: 'cloud metadata and body are recorded only in the note conflict', target: 'res-1', virtual: true, expected: 'OLD', overwrittenBody: 'Cloud body', noteOnly: true },
  ])('keep_local chooses the correct body when $mode', ({ target, virtual, expected, overwrittenBody, noteOnly }) => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT);
      INSERT INTO resources VALUES ('res-1', 'note', 'OLD'), ('res-2', 'note', 'NEW');
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    const local = getRecordData(db, 'notes', 'note-1', 'id') as Record<string, unknown>;
    const cloud = { ...local, title: 'Cloud' };
    const ids = seedConflict(db, virtual ? { ...local, content_md: 'OLD' } : local,
      noteOnly ? { ...cloud, content_md: 'Cloud body' } : cloud);
    if (!noteOnly) {
      db.run(`INSERT INTO __sync_conflicts (table_name, record_id, side, data_json)
        VALUES ('resources', 'res-1', 'local', ?1), ('resources', 'res-1', 'cloud', ?2)`,
      [JSON.stringify({ id: 'res-1', data: 'OLD' }), JSON.stringify({ id: 'res-1', data: 'Cloud body' })]);
    }
    if (overwrittenBody !== undefined) {
      db.run("UPDATE notes SET title = 'Cloud'");
      db.run("UPDATE resources SET data = ?1 WHERE id = 'res-1'", [overwrittenBody]);
    } else {
      db.run('UPDATE notes SET resource_id = ?1', [target]);
      db.run("UPDATE resources SET data = 'NEW' WHERE id = ?1", [target]);
    }

    resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_local', null, ids);

    expect(db.get("SELECT title, resource_id FROM notes WHERE id = 'note-1'")).toEqual({ title: 'Local', resource_id: target });
    expect(db.pluck('SELECT data FROM resources WHERE id = ?1', [target])).toBe(expected);
    expect(db.pluck(`SELECT operation FROM __change_log
      WHERE table_name = 'resources' AND record_id = ?1 AND sync_version = 0`, [target]))
      .toBe(target === 'res-missing' ? 'INSERT' : 'UPDATE');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
  });

  it('resolve_record_conflict_merged_requires_payload', () => {
    const db = createDb();
    db.run("INSERT INTO notes (id, title) VALUES ('note-1', 'local')");
    const ids = seedConflict(db, getRecordData(db, 'notes', 'note-1', 'id'), { id: 'note-1', title: 'cloud' });
    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'merged', null, ids))
      .toThrow("resolution='merged' 时必须提供 merged_data_json");
  });

  it('resolve_record_conflict_without_cloud_side_reports_actionable_error', () => {
    const db = createDb();
    db.run("INSERT INTO notes (id, title) VALUES ('note-1', 'local')");
    const insert = db.run(
      `INSERT INTO __sync_conflicts (table_name, record_id, side, data_json)
       VALUES ('notes', 'note-1', 'local', ?1)`,
      [JSON.stringify(getRecordData(db, 'notes', 'note-1', 'id'))],
    );
    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_cloud', null, [Number(insert.lastInsertRowid)]))
      .toThrow('找不到该冲突的 cloud side 数据');
  });

  it('rollback_snapshot_batch_unknown_database_uses_rust_error', () => {
    const db = createDb();
    expect(() => rollbackSyncSnapshotBatch(storageFor(db), 'nope', 'batch-1')).toThrow(CommandError);
    expect(() => rollbackSyncSnapshotBatch(storageFor(db), 'nope', 'batch-1')).toThrow('未知数据库: nope');
  });

  it('resolve_record_conflict_keep_both_applies_cloud_and_creates_labeled_local_copy_with_changelog', () => {
    const db = createDb();
    db.exec(`
      CREATE TABLE resources (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL DEFAULT 'note',
        source_id TEXT,
        source_table TEXT,
        storage_mode TEXT DEFAULT 'inline',
        data TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      CREATE TABLE folder_items (
        id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL,
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      );
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      ALTER TABLE notes ADD COLUMN created_at TEXT;
      ALTER TABLE notes ADD COLUMN deleted_at TEXT;
    `);
    db.run(
      "INSERT INTO resources (id, hash, type, source_id, source_table, data, created_at, updated_at) VALUES ('res-1', 'h-local', 'note', 'note-1', 'notes', 'Local Body', 1700000000000, 1700000000000)",
    );
    db.run(
      "INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES ('note-1', 'res-1', 'Linear Algebra', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    );
    db.run(
      "INSERT INTO folder_items (id, folder_id, item_type, item_id, created_at, updated_at) VALUES ('fi-1', 'folder-math', 'note', 'note-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    );
    const localNote = {
      ...(getRecordData(db, 'notes', 'note-1', 'id') as Record<string, unknown>),
      content_md: 'Local Body',
    };
    const cloudNote = {
      ...(getRecordData(db, 'notes', 'note-1', 'id') as Record<string, unknown>),
      title: 'Linear Algebra (Cloud)',
      updated_at: '2026-01-02T00:00:00Z',
      content_md: 'Cloud Body',
    };
    const ids = seedConflict(db, localNote, cloudNote);

    resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_both', null, ids);

    // Original note receives cloud title & cloud body
    expect(db.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('Linear Algebra (Cloud)');
    expect(db.pluck<string>('SELECT data FROM resources WHERE id = ?1', ['res-1'])).toBe('Cloud Body');
    expect(db.pluck<string>('SELECT typeof(updated_at) FROM resources WHERE id = ?1', ['res-1'])).toBe('integer');

    // Local copy is created with labeled title, fresh resource, folder mount, and pending INSERT changelog
    const allNotes = db.all<{ id: string; title: string; resource_id: string }>('SELECT id, title, resource_id FROM notes ORDER BY id');
    expect(allNotes).toHaveLength(2);
    const clone = allNotes.find((n) => n.id !== 'note-1')!;
    expect(clone.title).toMatch(/^Linear Algebra \(本地冲突副本 \d{4}-\d{2}-\d{2}\)$/);
    expect(clone.resource_id).not.toBe('res-1');
    expect(db.pluck<string>('SELECT data FROM resources WHERE id = ?1', [clone.resource_id])).toBe('Local Body');
    expect(db.pluck<string>('SELECT typeof(updated_at) FROM resources WHERE id = ?1', [clone.resource_id])).toBe('integer');

    // Folder mount cloned so conflict copy is visible in the same folder
    const clonedMount = db.get<{ folder_id: string }>('SELECT folder_id FROM folder_items WHERE item_id = ?1', [clone.id]);
    expect(clonedMount?.folder_id).toBe('folder-math');

    // Pending __change_log entries created for both original UPDATE and cloned INSERTs
    const pendingInserts = db.all<{ table_name: string; record_id: string }>(
      "SELECT table_name, record_id FROM __change_log WHERE operation = 'INSERT' AND sync_version = 0",
    );
    expect(pendingInserts.some((r) => r.table_name === 'notes' && r.record_id === clone.id)).toBe(true);
    expect(pendingInserts.some((r) => r.table_name === 'resources' && r.record_id === clone.resource_id)).toBe(true);
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL'))).toBe(0);
    expect(db.pluck<string>('SELECT resolution FROM __sync_conflicts LIMIT 1')).toBe('keep_both');
  });

  it('resolve_record_conflict_keep_both_handles_resources_anki_cards_questions_mistakes_and_rejects_null', () => {
    const db = createDb();
    db.exec(`
      CREATE TABLE resources (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL DEFAULT 'note',
        source_id TEXT,
        source_table TEXT,
        data TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE anki_cards (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL DEFAULT 'manual',
        source_id TEXT NOT NULL DEFAULT '',
        front TEXT NOT NULL DEFAULT '',
        back TEXT NOT NULL DEFAULT '',
        text TEXT,
        is_error_card INTEGER NOT NULL DEFAULT 0,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      );
      CREATE UNIQUE INDEX idx_anki_cards_dedup_unique ON anki_cards(
        source_type,
        source_id,
        CASE WHEN source_type='apkg_import' THEN id
             WHEN text IS NOT NULL AND length(text)>0 THEN text
             ELSE printf('%d:%s|%s', length(front), front, back) END
      ) WHERE is_error_card=0 AND deleted_at IS NULL;
      CREATE TABLE questions (
        id TEXT PRIMARY KEY,
        exam_id TEXT NOT NULL,
        source_key TEXT,
        question_label TEXT,
        content TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      );
      CREATE UNIQUE INDEX idx_questions_source_slot ON questions(exam_id, source_key) WHERE source_key IS NOT NULL;
    `);

    // 1) resources conflict linked to note (cloud already on disk -> desiredState path!)
    db.run("INSERT INTO resources (id, hash, type, source_id, source_table, data, created_at, updated_at) VALUES ('res-link', 'h-cloud', 'note', 'note-link', 'notes', 'Cloud Resource Body', 1700000000000, 1700000002000)");
    db.run("INSERT INTO notes (id, resource_id, title, updated_at) VALUES ('note-link', 'res-link', 'Body Only Conflict Note', '2026-01-02T00:00:00Z')");
    const cloudRes = getRecordData(db, 'resources', 'res-link', 'id');
    const localRes = { ...(cloudRes as Record<string, unknown>), hash: 'h-local', data: 'Local Resource Body', updated_at: 1700000001000 };
    const rLocalId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('resources', 'res-link', 'local', ?1)", [JSON.stringify(localRes)]).lastInsertRowid);
    const rCloudId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('resources', 'res-link', 'cloud', ?1)", [JSON.stringify(cloudRes)]).lastInsertRowid);
    resolveRecordConflict(storageFor(db), 'vfs', 'resources', 'res-link', 'keep_both', null, [rLocalId, rCloudId]);
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM notes'))).toBe(2);
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM resources'))).toBe(2);

    // 2) anki_cards conflict in mistakes DB (must satisfy idx_anki_cards_dedup_unique)
    db.run("INSERT INTO anki_cards (id, source_type, source_id, front, back, updated_at) VALUES ('card-1', 'manual', 'deck-1', 'What is ATP?', 'Energy currency', '2026-01-01T00:00:00Z')");
    const localCard = getRecordData(db, 'anki_cards', 'card-1', 'id');
    const cloudCard = { ...(localCard as Record<string, unknown>), back: 'Cloud Answer', updated_at: '2026-01-02T00:00:00Z' };
    const cLocalId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('anki_cards', 'card-1', 'local', ?1)", [JSON.stringify(localCard)]).lastInsertRowid);
    const cCloudId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('anki_cards', 'card-1', 'cloud', ?1)", [JSON.stringify(cloudCard)]).lastInsertRowid);
    resolveRecordConflict(storageFor(db), 'mistakes', 'anki_cards', 'card-1', 'keep_both', null, [cLocalId, cCloudId]);
    const cards = db.all<{ id: string; front: string; back: string }>('SELECT id, front, back FROM anki_cards');
    expect(cards).toHaveLength(2);
    expect(cards.find((c) => c.id === 'card-1')?.back).toBe('Cloud Answer');
    expect(cards.find((c) => c.id !== 'card-1')?.front).toContain('本地冲突副本');

    // 3) questions conflict (must clear source_key to satisfy idx_questions_source_slot)
    db.run("INSERT INTO questions (id, exam_id, source_key, question_label, content, updated_at) VALUES ('q-1', 'exam-1', 'slot-1', 'Q1', 'Local Q', '2026-01-01T00:00:00Z')");
    const localQ = getRecordData(db, 'questions', 'q-1', 'id');
    const cloudQ = { ...(localQ as Record<string, unknown>), content: 'Cloud Q', updated_at: '2026-01-02T00:00:00Z' };
    const qLocalId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('questions', 'q-1', 'local', ?1)", [JSON.stringify(localQ)]).lastInsertRowid);
    const qCloudId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('questions', 'q-1', 'cloud', ?1)", [JSON.stringify(cloudQ)]).lastInsertRowid);
    resolveRecordConflict(storageFor(db), 'vfs', 'questions', 'q-1', 'keep_both', null, [qLocalId, qCloudId]);
    expect(Number(db.pluck<number>('SELECT COUNT(*) FROM questions'))).toBe(2);

    // 4) cloud-only null delete conflict rejects keep_both cleanly
    const delId = Number(db.run("INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES ('notes', 'note-link', 'cloud', 'null')").lastInsertRowid);
    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-link', 'keep_both', null, [delId]))
      .toThrow('仅当本地与云端均存在记录内容时才支持保留两者');
  });

  it('resolve_record_conflict_keep_both_localizes_conflict_copy_title_for_en_US_and_zh_CN', () => {
    // 1) en-US via explicit options.locale -> "(Conflict copy YYYY-MM-DD)"
    const enDb = createDb();
    enDb.run("INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'Calculus Notes', '2026-01-01T00:00:00Z')");
    const enLocal = getRecordData(enDb, 'notes', 'note-1', 'id') as Record<string, unknown>;
    const enIds = seedConflict(
      enDb,
      enLocal,
      { ...enLocal, title: 'Calculus Notes (Cloud)', updated_at: '2026-01-02T00:00:00Z' },
    );
    resolveRecordConflict(storageFor(enDb), 'vfs', 'notes', 'note-1', 'keep_both', null, enIds, { locale: 'en-US' });
    const enNotes = enDb.all<{ id: string; title: string }>('SELECT id, title FROM notes');
    expect(enNotes).toHaveLength(2);
    const enClone = enNotes.find((n) => n.id !== 'note-1')!;
    expect(enClone.title).toMatch(/^Calculus Notes \(Conflict copy \d{4}-\d{2}-\d{2}\)$/);
    expect(enClone.title).not.toContain('本地冲突副本');

    // 2) en-US via settings table in DB (no options passed) -> "(Conflict copy YYYY-MM-DD)"
    const settingsDb = createDb();
    settingsDb.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
    settingsDb.run("INSERT INTO settings (key, value, updated_at) VALUES ('language', 'en-US', '2026-01-01T00:00:00Z')");
    settingsDb.run("INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'Physics Lab', '2026-01-01T00:00:00Z')");
    const settingsLocal = getRecordData(settingsDb, 'notes', 'note-1', 'id') as Record<string, unknown>;
    const settingsIds = seedConflict(
      settingsDb,
      settingsLocal,
      { ...settingsLocal, title: 'Physics Lab (Cloud)', updated_at: '2026-01-02T00:00:00Z' },
    );
    resolveRecordConflict(storageFor(settingsDb), 'vfs', 'notes', 'note-1', 'keep_both', null, settingsIds);
    const settingsClone = settingsDb.all<{ id: string; title: string }>('SELECT id, title FROM notes').find((n) => n.id !== 'note-1')!;
    expect(settingsClone.title).toMatch(/^Physics Lab \(Conflict copy \d{4}-\d{2}-\d{2}\)$/);

    // 3) zh-CN via explicit options.locale -> "(本地冲突副本 YYYY-MM-DD)"
    const zhDb = createDb();
    zhDb.run("INSERT INTO notes (id, title, updated_at) VALUES ('note-1', '高等数学', '2026-01-01T00:00:00Z')");
    const zhLocal = getRecordData(zhDb, 'notes', 'note-1', 'id') as Record<string, unknown>;
    const zhIds = seedConflict(
      zhDb,
      zhLocal,
      { ...zhLocal, title: '高等数学（云端）', updated_at: '2026-01-02T00:00:00Z' },
    );
    resolveRecordConflict(storageFor(zhDb), 'vfs', 'notes', 'note-1', 'keep_both', null, zhIds, { locale: 'zh-CN' });
    const zhClone = zhDb.all<{ id: string; title: string }>('SELECT id, title FROM notes').find((n) => n.id !== 'note-1')!;
    expect(zhClone.title).toMatch(/^高等数学 \(本地冲突副本 \d{4}-\d{2}-\d{2}\)$/);
  });

  it('keeps both after drift and requires a fresh local baseline for a manual merge', () => {
    // 1) keep_both after local record drifted post-conflict preserves live local edits in conflict copy
    const bothDb = createDb();
    bothDb.exec(`
      CREATE TABLE resources (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL DEFAULT 'note',
        source_id TEXT,
        source_table TEXT,
        data TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
    `);
    bothDb.run(
      "INSERT INTO resources (id, hash, type, source_id, source_table, data, created_at, updated_at) VALUES ('res-1', 'h-1', 'note', 'note-1', 'notes', 'Initial Local Body', 1700000000000, 1700000000000)",
    );
    bothDb.run(
      "INSERT INTO notes (id, resource_id, title, updated_at) VALUES ('note-1', 'res-1', 'Initial Title', '2026-01-01T00:00:00Z')",
    );
    const recordedLocal = {
      ...(getRecordData(bothDb, 'notes', 'note-1', 'id') as Record<string, unknown>),
      content_md: 'Initial Local Body',
    };
    const recordedCloud = {
      ...(getRecordData(bothDb, 'notes', 'note-1', 'id') as Record<string, unknown>),
      title: 'Cloud Title',
      updated_at: '2026-01-02T00:00:00Z',
      content_md: 'Cloud Body',
    };
    const bothIds = seedConflict(bothDb, recordedLocal, recordedCloud);

    // Simulate post-conflict local edit before user clicks "Keep Both"
    bothDb.run("UPDATE notes SET title = 'Edited Local Title', updated_at = '2026-01-03T00:00:00Z' WHERE id = 'note-1'");
    bothDb.run("UPDATE resources SET data = 'Edited Local Body', hash = 'h-edited', updated_at = 1700000003000 WHERE id = 'res-1'");

    expect(() =>
      resolveRecordConflict(storageFor(bothDb), 'vfs', 'notes', 'note-1', 'keep_cloud', null, bothIds),
    ).toThrow('本地记录在冲突生成后已再次变化');

    resolveRecordConflict(storageFor(bothDb), 'vfs', 'notes', 'note-1', 'keep_both', null, bothIds);
    expect(bothDb.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('Cloud Title');
    expect(bothDb.pluck<string>('SELECT data FROM resources WHERE id = ?1', ['res-1'])).toBe('Cloud Body');
    const driftedClone = bothDb
      .all<{ id: string; title: string; resource_id: string }>('SELECT id, title, resource_id FROM notes')
      .find((n) => n.id !== 'note-1')!;
    expect(driftedClone.title).toMatch(/^Edited Local Title \(本地冲突副本 \d{4}-\d{2}-\d{2}\)$/);
    expect(bothDb.pluck<string>('SELECT data FROM resources WHERE id = ?1', [driftedClone.resource_id])).toBe('Edited Local Body');

    // 2) merged after local record drifted post-conflict succeeds cleanly
    const mergedDb = createDb();
    mergedDb.run("INSERT INTO notes (id, title, updated_at) VALUES ('note-1', 'Local V1', '2026-01-01T00:00:00Z')");
    const mIds = seedConflict(
      mergedDb,
      getRecordData(mergedDb, 'notes', 'note-1', 'id'),
      { id: 'note-1', title: 'Cloud V1', updated_at: '2026-01-02T00:00:00Z' },
    );
    mergedDb.run("UPDATE notes SET title = 'Local V2', updated_at = '2026-01-03T00:00:00Z' WHERE id = 'note-1'");
    const merge = (expectedLocalDataJson?: string | null) => resolveRecordConflict(
      storageFor(mergedDb),
      'vfs',
      'notes',
      'note-1',
      'merged',
      JSON.stringify({ id: 'note-1', title: 'Manually Merged V3', updated_at: '2026-01-04T00:00:00Z' }),
      mIds,
      { expectedLocalDataJson },
    );
    const localTitle = () => mergedDb.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1']);
    expect(() => merge()).toThrow('本地记录在合并期间已更新');
    expect(() => merge(null)).toThrow('本地记录在合并期间已更新');
    expect(localTitle()).toBe('Local V2');
    const { data_json: localV2 } = getRecordConflictLocalData(storageFor(mergedDb), 'vfs', 'notes', 'note-1');
    expect(JSON.parse(localV2!)).toMatchObject({ title: 'Local V2' });
    mergedDb.run("UPDATE notes SET title = 'Local V2.5' WHERE id = 'note-1'");
    expect(() => merge(localV2)).toThrow('本地记录在合并期间已更新');
    expect(localTitle()).toBe('Local V2.5');
    mergedDb.run("UPDATE notes SET title = 'Local V2' WHERE id = 'note-1'");
    merge(localV2);
    expect(mergedDb.pluck<string>('SELECT title FROM notes WHERE id = ?1', ['note-1'])).toBe('Manually Merged V3');
  });

  it.each([
    { original: 'local body', newer: 'newer body', withBaseline: true },
    { original: '{"updated_at":"Monday"}', newer: '{"updated_at":"Tuesday"}', withBaseline: true },
    { original: 'local body', newer: 'newer body', withBaseline: false },
  ])('rejects a stale manual merge of $original (explicit baseline: $withBaseline)', ({ original, newer, withBaseline }) => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT);
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    db.run("INSERT INTO resources VALUES ('res-1', ?1)", [original]);
    const local = getRecordData(db, 'notes', 'note-1', 'id');
    const ids = seedConflict(db, local, { id: 'note-1', title: 'Cloud', content_md: 'Cloud body' });
    const { data_json: baseline } = getRecordConflictLocalData(storageFor(db), 'vfs', 'notes', 'note-1');
    expect(JSON.parse(baseline!)).toMatchObject({ content_md: original });
    db.run("UPDATE resources SET data = ?1 WHERE id = 'res-1'", [newer]);
    expect(() => resolveRecordConflict(
      storageFor(db), 'vfs', 'notes', 'note-1', 'merged', baseline, ids,
      withBaseline ? { expectedLocalDataJson: baseline } : undefined,
    )).toThrow('本地记录在合并期间已更新');
    expect(db.pluck("SELECT data FROM resources WHERE id = 'res-1'")).toBe(newer);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  });

  it('rejects stale cloud overwrite and uses the live body for a copy even when the parent row did not change', () => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT);
      INSERT INTO resources VALUES ('res-1', 'local');
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    const local = { ...(getRecordData(db, 'notes', 'note-1', 'id') as Record<string, unknown>), content_md: 'local' };
    const ids = seedConflict(db, local, { ...local, title: 'Cloud', content_md: 'remote' });
    db.run("UPDATE resources SET data = 'new edit' WHERE id = 'res-1'");
    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_cloud', null, ids))
      .toThrow('本地记录在冲突生成后已再次变化');
    resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_both', null, ids);
    expect(db.all('SELECT data FROM resources ORDER BY data')).toEqual([{ data: 'new edit' }, { data: 'remote' }]);
  });

  it('rolls back the entire decision instead of resolving a legacy conflict with a fabricated empty body', () => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT);
      INSERT INTO resources VALUES ('res-1', 'local');
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    const local = getRecordData(db, 'notes', 'note-1', 'id');
    const ids = seedConflict(db, local, { id: 'note-1', title: 'Cloud', resource_id: 'missing' });
    expect(() => resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'keep_both', null, ids))
      .toThrow('缺少冲突笔记的正文资源');
    expect(db.all('SELECT data FROM resources')).toEqual([{ data: 'local' }]);
    expect(db.all('SELECT title FROM notes')).toEqual([{ title: 'Local' }]);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  });

  it.each(['hello', 'edited Markdown'])('round-trips legacy note storage with %s as the merged body', body => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT);
      INSERT INTO resources VALUES ('res-1', '{"content_md":"hello"}');
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    const local = getRecordData(db, 'notes', 'note-1', 'id');
    const ids = seedConflict(db, local, { id: 'note-1', title: 'Cloud' });
    const { data_json: baseline } = getRecordConflictLocalData(storageFor(db), 'vfs', 'notes', 'note-1');
    const editor = JSON.parse(baseline!);
    expect(editor.content_md).toBe('hello');
    const title = body === 'hello' ? 'Local' : 'Merged';
    const merged = JSON.stringify({ ...editor, title, content_md: body });
    resolveRecordConflict(storageFor(db), 'vfs', 'notes', 'note-1', 'merged', merged, ids, { expectedLocalDataJson: baseline });
    expect(db.pluck("SELECT title FROM notes WHERE id = 'note-1'")).toBe(title);
    expect(db.pluck("SELECT data FROM resources WHERE id = 'res-1'")).toBe(JSON.stringify({ content_md: body }));
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
  });

  it.each([
    { original: '{"content_md":"example","answer":42}', newer: '{"content_md":"example","answer":43}', typed: true },
    { original: '{"content":"example","answer":42}', newer: '{"content":"example","answer":43}', typed: false },
    { original: '{"content_md":"hello"}', newer: '{ "content_md": "hello" }', typed: true },
  ])('treats $original as the entire note body and rejects byte changes before merge submission', ({ original, newer, typed }) => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT${typed ? ", type TEXT NOT NULL DEFAULT 'note'" : ''});
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    db.run("INSERT INTO resources (id, data) VALUES ('res-1', ?1)", [original]);
    const ids = seedConflict(db, getRecordData(db, 'notes', 'note-1', 'id'), { id: 'note-1', title: 'Cloud' });
    const storage = storageFor(db);
    const readBaseline = () => getRecordConflictLocalData(storage, 'vfs', 'notes', 'note-1').data_json!;
    const baseline = readBaseline();
    expect(JSON.parse(baseline).content_md).toBe(original);
    db.run("UPDATE resources SET data = ?1 WHERE id = 'res-1'", [newer]);
    const merge = (expectedLocalDataJson: string) => resolveRecordConflict(
      storage, 'vfs', 'notes', 'note-1', 'merged',
      JSON.stringify({ ...JSON.parse(expectedLocalDataJson), content_md: 'corrected plain text' }),
      ids, { expectedLocalDataJson },
    );

    expect(() => merge(baseline)).toThrow('E_SYNC_MERGE_LOCAL_UPDATED');
    expect(db.pluck("SELECT data FROM resources WHERE id = 'res-1'")).toBe(newer);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
    merge(readBaseline());
    expect(db.pluck("SELECT data FROM resources WHERE id = 'res-1'")).toBe('corrected plain text');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
  });

  it.each([false, true])('checks raw legacy wrapper bytes when the editor body still matches (preflight: %s)', duringPreflight => {
    const db = createDb();
    db.exec(`
      ALTER TABLE notes ADD COLUMN resource_id TEXT;
      CREATE TABLE resources (id TEXT PRIMARY KEY, data TEXT);
      INSERT INTO resources VALUES ('res-1', '{"content_md":"hello"}');
      INSERT INTO notes (id, title, resource_id) VALUES ('note-1', 'Local', 'res-1');
    `);
    const local = getRecordData(db, 'notes', 'note-1', 'id');
    const ids = seedConflict(db, local, { id: 'note-1', title: 'Cloud' });
    const { data_json: baseline } = getRecordConflictLocalData(storageFor(db), 'vfs', 'notes', 'note-1');
    const merged = JSON.stringify({ ...JSON.parse(baseline!), title: 'Merged', content_md: 'edited' });
    expect(JSON.parse(baseline!).content_md).toBe('hello');
    const changedResource = '{ "content_md": "hello" }';
    const edit = () => {
      db.run("UPDATE resources SET data = ?1 WHERE id = 'res-1'", [changedResource]);
    };
    if (duringPreflight) {
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementationOnce((fn, options) => {
        edit();
        return transaction(fn, options);
      });
    } else {
      edit();
    }
    expect(() => resolveRecordConflict(
      storageFor(db), 'vfs', 'notes', 'note-1', 'merged', merged, ids, { expectedLocalDataJson: baseline },
    )).toThrow('本地记录在合并期间已更新');
    expect(db.pluck("SELECT title FROM notes WHERE id = 'note-1'")).toBe('Local');
    expect(db.pluck("SELECT data FROM resources WHERE id = 'res-1'")).toBe(changedResource);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  });
});
