/**
 * Run with vitest.host.config.ts or node --test on Node 24+.
 * For the full matrix set DS_COURSE_COMPAT_ROOT to a directory containing
 * core/, pilot/, plus4/ and plus5/ source snapshots with this same fixture at
 * host/e2e/data-compat/__tests__/legacy-course-fixtures.ts in each snapshot.
 * Each uses its own host code, contracts and resources/app/migrations.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStorageService } from '../../platform/storage/service.ts';
import { inspectDesktopCourse } from '../../plugins/storage/src/course-compat-guard.ts';
import * as local from './__tests__/legacy-course-fixtures.ts';

type Runtime = typeof local;
type Snapshot = ReturnType<typeof local.readCourse>;
type CourseIds = local.CourseIds;
const { databases, historical, sha256 } = local;
const matrix = process.env.DS_COURSE_COMPAT_ROOT;
const register: (name: string, options: { timeout: number }, run: () => Promise<void>) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test;

function scenario(name: string, run: (root: string) => Promise<void>) {
  register(name, { timeout: 300_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'course-compat-'));
    try { await run(root); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
}

function heads(runtime: Runtime) {
  const head = (id: string) => runtime.migrations[id]!.at(-1)!.version;
  return { vfs: head('vfs'), mistakes: head('mistakes'), chat_v2: head('chat_v2'), llm_usage: head('llm_usage') };
}

function inspect(base: string, runtime: Runtime) {
  const storage = createStorageService({ baseDir: base, dataLocalDir: base });
  try { return inspectDesktopCourse(storage, heads(runtime)); }
  finally { storage.shutdown(); }
}

// Copy only after shutdown. Keep the four database files, shared asset and
// private plugin database together, including any SQLite sidecars.
function copy(source: string, target: string) {
  cpSync(source, target, { recursive: true, force: false, errorOnExist: true });
  return target;
}

function hashes(base: string, ids?: CourseIds) {
  const slot = 'slots/slotA/';
  const files = databases.map(id => slot + (id === 'vfs' ? 'databases/vfs.db' : id + '.db'));
  if (ids) files.push(local.privateFile, slot + ids.asset);
  return Object.fromEntries(files.map(file => [file, sha256(readFileSync(join(base, file)))]));
}

function checkSeed(snapshot: Snapshot, ids: CourseIds) {
  assert.equal(snapshot.note?.[1], ids.body);
  assert.equal(snapshot.linked?.[1], `[[圆的周长]]\n![共用](${ids.asset})`);
  assert.equal(snapshot.asset, '431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460');
  assert.deepEqual(snapshot.history.map(r => r.content_md), [ids.body, '测量半径']);
  const [head, first] = snapshot.history;
  assert.equal(head!.parent_version_id, first!.version_id);
  assert.equal(first!.parent_version_id, null);
  assert.equal(head!.pinned, true);
  assert.deepEqual(head!.asset_refs, [{ kind: 'notes_asset', value: ids.asset }]);
  assert.equal(snapshot.map?.title, '圆的性质');
  assert.deepEqual(snapshot.diagram.root.children.map((node: { text: string }) => node.text), ['半径 r', '周长 C = 2πr']);
  assert.equal(snapshot.versions.length, 1);
  assert.equal(snapshot.versions[0]!.content.root.children[1].text, '直径 d = 2r');
  assert.deepEqual(snapshot.lists.map(l => [l.title, l.sortOrder]), [['复习', 0], ['实验', 1], ['预习', 2]]);
  for (const { list, order } of ids.tasks) {
    const items = snapshot.lists.find(row => row.id === list)!.items;
    assert.deepEqual(items.map(i => [i.id, i.sort, i.status]), [
      [order[0], 0, 'pending'], [order[2], 2, 'pending'], [order[1], 1, 'completed'],
    ]);
    assert.ok(items[2]!.completed);
    assert.equal(items[0]!.reminder, '2030-05-01T13:30');
    assert.deepEqual(JSON.parse(items[1]!.repeat!), { freq: 'daily', interval: 2 });
    assert.equal(items[1]!.reminder, '2030-05-04T08:45');
  }
  assert.equal(snapshot.question?.answer, '4');
  assert.deepEqual(snapshot.mistakes, [ids.question]);
  assert.deepEqual(snapshot.answers.map(a => [a.id, a.user_answer, a.is_correct]), [[ids.wrong, '2', 0]]);
  assert.equal(snapshot.legacy.user_question, '直径与半径如何换算？');
  assert.deepEqual(snapshot.goal, { version: 1, days: [{ date: '2026-10-27', minutes: 25 }] });
}

function checkContinuation(before: Snapshot, after: Snapshot, ids: CourseIds) {
  assert.equal(after.note?.[1], ids.body + '\n复核：直径为 4');
  assert.equal(after.history[0]!.parent_version_id, before.history[0]!.version_id);
  assert.deepEqual(after.history.slice(1), before.history);
  assert.equal(after.diagram.root.children[1].text, '面积 S = πr²');
  assert.deepEqual(after.versions.find(v => v.versionId === before.versions[0]!.versionId), before.versions[0]);
  const { list, review } = ids.tasks[0]!;
  const items = after.lists.find(l => l.id === list)!.items;
  assert.ok(items.find(item => item.id === review && item.status === 'completed')?.completed);
  const next = items.filter(item => item.repeat && item.status === 'pending');
  assert.deepEqual(next.map(item => [item.due, item.reminder]), [['2030-05-06', '2030-05-06T08:45']]);
  assert.equal(after.question?.attempt_count, 2);
  assert.equal(after.question?.is_correct, true);
  assert.deepEqual(after.mistakes, []);
  assert.deepEqual(after.answers[0], before.answers[0]);
  assert.deepEqual(after.answers.map(a => a.user_answer), ['2', '4']);
  for (const key of ['asset', 'linked', 'goal', 'legacy'] as const) assert.deepEqual(after[key], before[key]);
}

function checkMigration(
  result: Awaited<ReturnType<Runtime['openCourse']>>, from: typeof historical, target: Runtime,
) {
  assert.equal(result.steps.length, databases.length);
  for (const id of databases) {
    const step = result.steps.find(row => row.id === id)!;
    const expected = target.migrations[id]!;
    assert.equal(step.fromVersion, from[id], id);
    assert.equal(step.toVersion, heads(target)[id], id);
    assert.equal(step.appliedCount, expected.filter(m => m.version > from[id]).length, id);
    assert.deepEqual(result.histories[id], expected, id);
  }
  console.info('course migrations', result.steps.map(s => [s.id, s.fromVersion, s.toVersion, s.appliedCount]));
}

scenario('0.11.0 empty backup upgrades all four histories and leaves a byte-identical fallback', async root => {
  const base = join(root, 'active');
  local.restoreHistorical(base);
  const digest = hashes(base);
  const backup = copy(base, join(root, 'backup'));
  const empty = ({ vfs, mistakes }: Parameters<typeof local.readCourse>[0]) => {
    for (const table of ['notes', 'note_document_revisions', 'mindmaps', 'mindmap_versions', 'todo_lists', 'todo_items', 'questions']) {
      assert.equal(vfs.pluck('SELECT COUNT(*) FROM ' + table), 0, table);
    }
    assert.equal(mistakes.pluck('SELECT COUNT(*) FROM mistakes'), 0);
  };
  const original = await local.openCourse(base, 'read-only', empty);
  for (const id of databases) assert.equal(original.histories[id]!.at(-1)!.version, historical[id]);
  assert.equal(inspect(base, local).mode, 'migrate');
  checkMigration(await local.openCourse(base, 'migrate', empty), historical, local);
  assert.deepEqual(hashes(backup), digest);
  const restored = await local.openCourse(backup, 'read-only', empty);
  assert.deepEqual(restored.histories, original.histories);
  assert.deepEqual(hashes(backup), digest);
});

async function read(runtime: Runtime, base: string, ids: CourseIds, mode: 'migrate' | 'read-only') {
  return runtime.openCourse(base, mode, course => runtime.readCourse(course, ids));
}

async function exercise(
  root: string, source: Runtime, target: Runtime, original: string, ids: CourseIds, before: Snapshot,
  relativeReminder = false,
) {
  const active = copy(original, join(root, 'active'));
  const digest = hashes(active, ids);
  const backup = copy(active, join(root, 'backup'));
  assert.equal(inspect(active, target).mode, 'migrate');
  const upgraded = await read(target, active, ids, 'migrate');
  checkMigration(upgraded, heads(source), target);
  assert.deepEqual(upgraded.value, before);
  const saved = await target.openCourse(active, 'migrate', course => {
    if (relativeReminder) {
      // The 154-SQL writer supports relative reminders. Earlier readers see
      // only the derived clock, even when the 153-SQL schema has both columns.
      const { vfs, todos } = course;
      const task = todos.getTodoItem(vfs, ids.tasks[0]!.fixed)!;
      const change = { dueTime: '14:00', reminderOffsetMinutes: 60, expectedUpdatedAt: task.updatedAt };
      todos.updateTodoItem(vfs, task.id, change);
      assert.deepEqual(vfs.one('SELECT reminder, reminder_intent FROM todo_items WHERE id=?1', [task.id]),
        { reminder: '2030-05-01T13:00', reminder_intent: 'relative:60' });
    }
    return target.continueCourse(course, ids);
  });
  checkContinuation(before, saved.value, ids);
  const cold = await read(target, active, ids, 'migrate');
  checkMigration(cold, heads(target), target);
  assert.deepEqual(cold.value, saved.value);
  assert.equal(hashes(active, ids)[local.privateFile], digest[local.privateFile]);

  const newer = databases.filter(id => heads(target)[id] > heads(source)[id]);
  if (newer.length) {
    const savedDigest = hashes(active, ids);
    const guard = inspect(active, source);
    assert.equal(guard.mode, 'read-only');
    assert.deepEqual(guard.newer.map(row => row.database), newer);
    assert.match(guard.message!, /独立副本/);
    assert.deepEqual((await read(source, active, ids, 'read-only')).value, saved.value);
    assert.deepEqual(hashes(active, ids), savedDigest);
    // Characterize the unguarded legacy startup on a disposable copy only.
    const clone = copy(active, join(root, 'legacy-open'));
    const legacy = await read(source, clone, ids, 'migrate');
    assert.deepEqual(legacy.warnings, newer);
    assert.deepEqual(legacy.histories, cold.histories);
    assert.deepEqual(legacy.value, saved.value);
    if (relativeReminder) {
      const reminder = legacy.value.lists.flatMap(l => l.items).find(i => i.id === ids.tasks[0]!.fixed);
      assert.equal(reminder?.reminder, '2030-05-01T13:00');
      const intent = await target.openCourse(clone, 'read-only', ({ vfs }) =>
        vfs.pluck('SELECT reminder_intent FROM todo_items WHERE id=?1', [ids.tasks[0]!.fixed]));
      assert.equal(intent.value, 'relative:60');
    }
    console.info('older reader', guard, 'startup warnings', legacy.warnings);
  }

  assert.deepEqual(hashes(backup, ids), digest);
  const rollback = copy(backup, join(root, 'rollback'));
  const recovered = await read(source, rollback, ids, 'migrate');
  checkMigration(recovered, heads(source), source);
  assert.deepEqual(recovered.value, before);
  await source.openCourse(rollback, 'migrate', ({ vfs, todos }) => {
    const task = todos.getTodoItem(vfs, ids.tasks[0]!.fixed)!;
    todos.updateTodoItem(vfs, task.id, { title: '回退后量半径', expectedUpdatedAt: task.updatedAt });
  });
  const edited = (await read(source, rollback, ids, 'read-only')).value;
  assert.equal(edited.lists.flatMap(l => l.items).find(i => i.id === ids.tasks[0]!.fixed)?.title, '回退后量半径');
  assert.deepEqual((await read(target, active, ids, 'read-only')).value, saved.value);
  assert.deepEqual(hashes(backup, ids), digest);
  console.info('course preserved', { png: before.asset, revisions: saved.value.history.length,
    lists: before.lists.length, attempts: saved.value.answers.length, fallback: digest });
}

scenario('synthetic course on the 0.11.0 schema survives upgrade, continued edits, cold opens and rollback', async root => {
  const base = join(root, 'historical');
  local.restoreHistorical(base);
  const { value: ids } = await local.openCourse(base, 'seed-historical', local.seedCourse);
  const before = await read(local, base, ids, 'read-only');
  checkSeed(before.value, ids);
  const digest = hashes(base, ids);
  const current = copy(base, join(root, 'current'));
  const upgraded = await read(local, current, ids, 'migrate');
  checkMigration(upgraded, historical, local);
  assert.deepEqual(upgraded.value, before.value);
  await exercise(join(root, 'same-version'), local, local, current, ids, before.value);
  assert.deepEqual(hashes(base, ids), digest);
  assert.deepEqual(await read(local, base, ids, 'read-only'), before);
});

if (matrix) {
  const variants = { core: 149, pilot: 149, plus4: 153, plus5: 154 };
  const load = async (name: keyof typeof variants): Promise<Runtime> => {
    const fixture = resolve(matrix, name, 'host/e2e/data-compat/__tests__/legacy-course-fixtures.ts');
    const runtime: Runtime = await import(/* @vite-ignore */ pathToFileURL(fixture).href);
    assert.equal(Object.values(runtime.migrations).flat().length, variants[name]);
    assert.deepEqual(heads(runtime), {
      ...heads(local), vfs: variants[name] > 149 ? 20261228 : 20261224,
      mistakes: variants[name] === 154 ? 20261225 : 20261219,
    });
    return runtime;
  };
  for (const name of ['core', 'pilot', 'plus4', 'plus5'] as const) {
    scenario(`149 SQL → ${name} (${variants[name]} SQL) → independent 149 SQL fallback`, async root => {
      assert.equal(Object.values(local.migrations).flat().length, 149);
      const target = await load(name);
      const base = join(root, 'main');
      const { value: ids } = await local.openCourse(base, 'migrate', local.seedCourse);
      const before = (await read(local, base, ids, 'read-only')).value;
      checkSeed(before, ids);
      await exercise(root, local, target, base, ids, before, name === 'plus5');
      if (name === 'plus4') {
        const intermediate = copy(base, join(root, 'intermediate'));
        const migrated = await read(target, intermediate, ids, 'migrate');
        assert.deepEqual(migrated.value, before);
        await exercise(join(root, 'incremental'), target, await load('plus5'), intermediate, ids, before, true);
      }
    });
  }
}
