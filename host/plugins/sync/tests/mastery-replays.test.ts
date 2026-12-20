import './local-runtime-fixture.ts';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { isAutomaticProfileHistory } from '../../memory/api.ts';
import { keyOf } from '../repository/apply-shared.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import { prepareMasteryReplay } from '../repository/mastery-replays.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

let db: TestDatabase;
beforeEach(() => {
  db = openTestDatabase();
  ensureConflictTable(db);
  db.exec(`
    CREATE TABLE notes(id TEXT,title TEXT,tags TEXT,deleted_at TEXT,props TEXT);
    CREATE TABLE folders(id TEXT,title TEXT,parent_id TEXT,deleted_at TEXT);
    CREATE TABLE folder_items(item_id TEXT,item_type TEXT,folder_id TEXT,deleted_at TEXT);
    CREATE TABLE note_document_revisions(seq INTEGER PRIMARY KEY,version_id TEXT UNIQUE,note_id TEXT,
      title TEXT,source TEXT,content_md TEXT,restored_from_version_id TEXT,parent_version_id TEXT,pinned INTEGER DEFAULT 0);
    CREATE TABLE note_history_retention(id INTEGER PRIMARY KEY,max_edit_versions INTEGER);
    INSERT INTO note_history_retention VALUES(1,100);
    INSERT INTO folders VALUES ('root','记忆',NULL,NULL),('system','__system__','root',NULL);
    INSERT INTO folder_items VALUES ('p','note','system',NULL),('h','note','system',NULL);
    INSERT INTO notes VALUES ('p','__learner_profile__','["_system"]',NULL,NULL),
                             ('h','__learner_profile_history__','["_system"]',NULL,NULL);
  `);
});
afterEach(() => db.raw.close());

const date = '2026-12-19T22:00:00Z';
function profile(version: number, count: number) {
  return JSON.stringify({ version, updated_at: date, weak_points: [{
    subject: '数学', knowledge_point: '配方', error_pattern: '符号', evidence_count: count, last_seen: '2026-12-19', source: 'mastery',
  }], preferences: { explanation_style: null, language: null, pace: null, others: [] }, goals: [], recent_status: null });
}
const common = profile(1, 2);
const local = profile(2, 3);
const cloud = profile(2, 4);
const change = (table_name: string, record_id: string, data: EngineChange['data']): EngineChange => ({
  table_name, record_id, data, operation: 'Update', source_seq: 2, source_device_id: 'remote', changed_at: date,
});
const cases = [
  'legacy edit', 'manual note', 'rollback', 'restored source', 'local revision absent', 'cloud revision absent',
  'missing history revision', 'same name', 'metadata', 'future field', 'manual preference', 'history mismatch',
  'another parent', 'pending conflict', 'expired versions', 'soft delete', 'permanent delete', 'event skipped',
  'event disputed', 'different batch', 'replay',
] as const;

function apply(scenario?: typeof cases[number]) {
  const changes = [change('mastery_events', 'event', { id: 'event' })];
  const rows = db.all<{ id: string; title: string }>('SELECT id,title FROM notes');
  const remote = scenario === 'future field' ? cloud.replace('{"version"', '{"future_id":9007199254740993,"version"')
    : scenario === 'manual preference' ? cloud.replace('"pace":null', '"pace":"fast"') : cloud;
  const content = (id: string, value: string) => id === 'p' ? value : common + '\n' + value;
  const note = (id: string, title: string, side: string) => ({
    id, title, resource_id: id + side, deleted_at: null, tags: '["_system"]',
    is_favorite: side === 'cloud' && scenario === 'metadata' ? 1 : 0,
    content_md: content(id, side === 'local' || (id === 'h' && scenario === 'history mismatch') ? local : remote),
  });
  const save = (id: string, title: string, side: string, source: string, body: string) =>
    db.run(`INSERT INTO note_document_revisions
      (version_id,note_id,title,source,content_md,restored_from_version_id,parent_version_id)
      VALUES(?,?,?,?,?,?,?)`, [id + side, id, title, source, body,
      side === 'cloud' && scenario === 'restored source' ? id + 'base' : null,
      side === 'base' ? null : id + (side === 'cloud' && scenario === 'another parent' ? 'other' : 'base')]);
  const conflict = (id: string, title: string, side: string) =>
    db.run(`INSERT INTO __sync_conflicts (table_name,record_id,side,data_json,data_hash) VALUES('notes',?,?,?,?)`,
      [id, side, JSON.stringify(note(id, title, side)), side]);

  if (scenario === 'same name') db.run("UPDATE folders SET title='个人笔记' WHERE id='system'");
  if (scenario === 'expired versions') db.run('UPDATE note_history_retention SET max_edit_versions=2');
  if (scenario === 'permanent delete') changes.push({ ...change('notes', 'p', null), operation: 'Delete', hard_delete: true });
  for (const { id, title } of rows) {
    save(id, title, 'base', 'created', common);
    if (scenario !== 'local revision absent' || id !== 'p') {
      save(id, title, 'local', scenario === 'manual note' ? 'edit' : 'mastery', content(id, local));
    }
    const data = note(id, title, 'cloud');
    changes.push(change('notes', id, { ...data, deleted_at: scenario === 'soft delete' ? date : null }));
    const source = scenario === 'legacy edit' ? 'edit' : scenario === 'rollback' ? 'restore' : 'mastery';
    changes.push({ ...change('note_document_revisions', id + 'cloud', {
      version_id: id + 'cloud', note_id: id, source, content_md: data.content_md,
    }), source_seq: scenario === 'different batch' ? 1 : 2 });
  }
  const replay = prepareMasteryReplay(db, changes, isAutomaticProfileHistory);
  for (const { id, title } of rows) {
    if (!(id === 'p' && scenario === 'cloud revision absent') && !(id === 'h' && scenario === 'missing history revision')) {
      save(id, title, 'cloud', 'mastery', note(id, title, 'cloud').content_md);
    }
    conflict(id, title, 'local');
    conflict(id, title, 'cloud');
  }
  if (scenario === 'event disputed') {
    db.run("INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('mastery_events','event','local','{}')");
  }
  const resolve = () => replay?.resolve(scenario === 'pending conflict' ? 1n : 0n,
    new Set(scenario === 'event skipped' ? [] : [keyOf('mastery_events', 'event')])) ?? false;
  if (scenario === 'replay') expect(resolve()).toBe(true);
  return resolve();
}

it('archives concurrent automatic revisions only after the ledger applied and both originals survived', () => {
  expect(apply()).toBe(true);
  expect(db.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE resolution='archived_remote_revision'")).toBe(4);
  expect(db.all("SELECT content_md FROM note_document_revisions WHERE source='mastery' ORDER BY seq")).toEqual(
    [local, common + '\n' + local, cloud, common + '\n' + cloud].map(content_md => ({ content_md })));
});

it.each(cases)('does not automatically resolve a profile pair with %s', scenario => {
  expect(apply(scenario)).toBe(false);
  expect(db.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE table_name='notes' AND resolved_at IS NULL"))
    .toBe(scenario === 'replay' ? 0 : 4);
});
