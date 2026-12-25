// This module has no test-runner dependency. Load a copy under each source
// snapshot so its storage service, migrations and repositories travel together.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { CoordinatedDatabaseName, DatabaseHandle, StorageService } from '../../../platform/storage/api.ts';
import { DEFAULT_MIGRATIONS_DIR } from '../../../platform/storage/migration/definitions/index.ts';
import { loadSqlMigrations } from '../../../platform/storage/migration/refinery.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { resolveAssetPath, saveNoteAsset } from '../../../plugins/notes/repository/assets.ts';
import { noteRepository as notes } from '../../../plugins/notes/repository/notes.ts';
import { configureNoteResourceRepos } from '../../../plugins/notes/repository/resource-deps.ts';
import { noteRevisionRepository as revisions } from '../../../plugins/notes/repository/revisions.ts';
import { setNotesLocalRuntime } from '../../../plugins/notes/src/local-runtime.ts';
import { nodeNotesLocalRuntime } from '../../../plugins/notes/src/local-runtime.node.ts';
import type { CreateTodoItemParams } from '../../../plugins/vfs-repos/api.ts';
import { IndexStateRepo } from '../../../plugins/vfs-repos/repository/embedding-repo.ts';
import { FolderRepo } from '../../../plugins/vfs-repos/repository/folders.ts';
import { IndexUnitRepo } from '../../../plugins/vfs-repos/repository/index-units.ts';
import { MindmapRepo } from '../../../plugins/vfs-repos/repository/mindmaps.ts';
import { NoteOwnerWritesRepo } from '../../../plugins/vfs-repos/repository/note-owner-writes.ts';
import { QuestionRepo } from '../../../plugins/vfs-repos/repository/questions.ts';
import { ResourceRepo } from '../../../plugins/vfs-repos/repository/resources.ts';
import { TodoRepo } from '../../../plugins/vfs-repos/repository/todos.ts';

export const databases = ['vfs', 'mistakes', 'llm_usage', 'chat_v2'] as const;
export const privateFile = 'plugins/example.study-goal/study-goal.db';
export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const historical = { vfs: 20261027, mistakes: 20261005, llm_usage: 20260826, chat_v2: 20260910 };
export const migrations = Object.fromEntries([...databases, 'browser'].map(id => [
  id, loadSqlMigrations(join(DEFAULT_MIGRATIONS_DIR, id))
    .map(({ version, name, checksum }) => ({ version, name, checksum: String(checksum) })),
]));

export function restoreHistorical(base: string) {
  const dir = join(import.meta.dirname, '../__fixtures__/a-produced/full-backup');
  const read = (name: string) => gunzipSync(readFileSync(join(dir, name + '.gz')));
  const manifest = JSON.parse(read('manifest.json').toString());
  assert.equal(manifest.app_version, '0.11.0');
  assert.deepEqual(manifest.schema_versions, historical);
  const storage = createStorageService({ baseDir: base, dataLocalDir: base });
  try {
    for (const id of databases) {
      const path = storage.pathOf(id);
      const bytes = read(id + '.db');
      assert.equal(sha256(bytes), manifest.files.find((f: { path: string }) => f.path === id + '.db').sha256);
      assert.equal(read(id + '.db-wal').length, 0);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
  } finally { storage.shutdown(); }
}

type Course = {
  storage: StorageService;
  active: string;
  vfs: DatabaseHandle;
  mistakes: DatabaseHandle;
  todos: TodoRepo;
  maps: MindmapRepo;
  questions: QuestionRepo;
};

export async function openCourse<T>(
  base: string, mode: 'migrate' | 'seed-historical' | 'read-only', work: (course: Course) => T,
) {
  const warnings: string[] = [];
  const storage = createStorageService({
    baseDir: base, dataLocalDir: base,
    log(level, _message, fields) {
      if (level === 'warn' && fields?.latest_supported_version) warnings.push(String(fields.database));
    },
  });
  try {
    const report = mode === 'migrate' ? await storage.migrations.runAll() : null;
    if (report) assert.ok(report.success, JSON.stringify(report.databases));
    const open = (id: CoordinatedDatabaseName) => mode === 'read-only'
      ? storage.openFile(storage.pathOf(id), { profile: { readonly: true }, mustExist: true })
      : storage.database(id);
    const db = { vfs: open('vfs'), mistakes: open('mistakes'), chat_v2: open('chat_v2'), llm_usage: open('llm_usage') };
    configureNoteResourceRepos({
      resources: new ResourceRepo(), folders: new FolderRepo(), noteOwnerWrites: new NoteOwnerWritesRepo(),
      indexStates: new IndexStateRepo(), embeddingUnits: new IndexUnitRepo(),
    });
    setNotesLocalRuntime(nodeNotesLocalRuntime);
    const value = work({
      storage, active: storage.locations.activeDir, vfs: db.vfs, mistakes: db.mistakes,
      todos: new TodoRepo(), maps: new MindmapRepo(), questions: new QuestionRepo(),
    });
    const histories = Object.fromEntries(databases.map(id => {
      assert.equal(db[id].pluck('PRAGMA integrity_check'), 'ok', id);
      assert.deepEqual(db[id].all('PRAGMA foreign_key_check'), [], id);
      return [id, db[id].all('SELECT version, name, checksum FROM refinery_schema_history ORDER BY version')];
    }));
    return { value, histories, warnings, steps: report?.databases ?? [] };
  } finally {
    setNotesLocalRuntime(null);
    configureNoteResourceRepos(null);
    storage.shutdown();
  }
}

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const date = '2026-10-27T09:00:00Z';
const repeat = JSON.stringify({ freq: 'daily', interval: 2 });
const diagram = (label: string) => JSON.stringify({
  version: '1.0', meta: { createdAt: date },
  root: { id: 'root', text: '圆', children: [{ id: 'radius', text: '半径 r' }, { id: 'formula', text: label }] },
});

function studyGoal(storage: StorageService, create = false) {
  const db = storage.openFile(join(storage.locations.baseDir, privateFile), {
    profile: { readonly: !create }, mustExist: !create,
  });
  try {
    if (create) db.exec(`CREATE TABLE study_minutes(date TEXT PRIMARY KEY, minutes INTEGER NOT NULL CHECK(minutes > 0));
      INSERT INTO study_minutes VALUES ('2026-10-27',25); PRAGMA user_version=1;`);
    assert.equal(db.pluck('PRAGMA integrity_check'), 'ok');
    return { version: db.pluck('PRAGMA user_version'), days: db.all('SELECT * FROM study_minutes ORDER BY date') };
  } finally { storage.close(db); }
}

export function seedCourse({ storage, active, vfs, mistakes, todos, maps, questions }: Course) {
  studyGoal(storage, true);
  mistakes.run(`INSERT INTO mistakes(id,created_at,question_images,analysis_images,user_question,ocr_text,tags,mistake_type,status,updated_at)
    VALUES ('geometry',?1,'[]','[]','直径与半径如何换算？','d = 2r','["几何"]','math','active',?1)`, [date]);
  const note = notes.createNote({ title: '圆的周长', content: '测量半径' }, vfs);
  const asset = saveNoteAsset(active, '_global', note.id, png, 'png').relative_path;
  const body = `周长 C = 2πr\n![圆](${asset})`;
  notes.updateNote(note.id, { content: body, expectedUpdatedAt: note.updatedAt }, vfs);
  const head = revisions.list(vfs, note.id, null, 1).items[0]!;
  revisions.setPinned(vfs, note.id, head.version_id, true);
  const linked = notes.createNote({ title: '实验记录', content: `[[圆的周长]]\n![共用](${asset})` }, vfs);
  const map = maps.createMindmap(vfs, { title: '圆的性质', content: diagram('直径 d = 2r') });
  maps.updateMindmap(vfs, map.id, {
    content: diagram('周长 C = 2πr'), versionSource: 'manual', expectedUpdatedAt: map.contentUpdatedAt,
  });

  const lists = ['预习', '实验', '复习'].map(title => todos.createTodoList(vfs, { title }));
  todos.reorderTodoLists(vfs, lists.map(list => list.id).reverse());
  const tasks = lists.map(list => {
    const add = (title: string, extra: Omit<CreateTodoItemParams, 'title' | 'todoListId'> = {}) =>
      todos.createTodoItem(vfs, { todoListId: list.id, title, ...extra });
    const review = add('复习公式', {
      dueDate: '2030-05-04', dueTime: '09:00', reminder: '2030-05-04T08:45', repeatJson: repeat,
    });
    const fixed = add('量半径', { dueDate: '2030-05-01', dueTime: '14:00', reminder: '2030-05-01T13:30' });
    const done = add('读题');
    todos.toggleTodoItem(vfs, done.id, done.updatedAt);
    const order = [fixed.id, done.id, review.id];
    todos.reorderItems(vfs, list.id, order);
    return { list: list.id, order, review: review.id, fixed: fixed.id };
  });

  vfs.run(`INSERT INTO exam_sheets(id,exam_name,status,temp_id,metadata_json,preview_json,created_at,updated_at)
    VALUES ('circle','几何','completed','circle','{}','{}',?1,?1)`, [date]);
  const question = questions.createQuestion(vfs, {
    exam_id: 'circle', content: '半径为 2，直径是多少？', question_type: 'short_answer', answer: '4',
  });
  questions.submitAnswer(vfs, question.id, '2', false, false);
  const wrong = questions.insertSubmission(vfs, question.id, '2', false, 'manual', 'first');
  return { note: note.id, linked: linked.id, asset, body, map: map.id, tasks, question: question.id, wrong };
}
export type CourseIds = ReturnType<typeof seedCourse>;

export function readCourse({ storage, active, vfs, mistakes, todos, maps, questions }: Course, ids: CourseIds) {
  const history = revisions.list(vfs, ids.note, null, 20).items.map(row => revisions.get(vfs, ids.note, row.version_id));
  const map = maps.getMindmap(vfs, ids.map);
  assert.equal(vfs.pluck('SELECT resource_id FROM mindmaps WHERE id=?1', [ids.map]), map?.resourceId);
  const versions = maps.getVersions(vfs, ids.map).map(row => ({
    ...row, content: JSON.parse(maps.getVersionContent(vfs, row.versionId)!),
  }));
  assert.deepEqual(vfs.all('SELECT version_id, resource_id FROM mindmap_versions WHERE mindmap_id=?1 ORDER BY version_id', [ids.map]),
    versions.map(v => ({ version_id: v.versionId, resource_id: v.resourceId }))
      .sort((a, b) => a.version_id < b.version_id ? -1 : 1));
  const lists = todos.listTodoLists(vfs).map(({ id, title, sortOrder }) => {
    const items = todos.listItemsByList(vfs, id, true).map(item => ({
      id: item.id, title: item.title, list: item.todoListId, sort: item.sortOrder, status: item.status,
      completed: item.completedAt, repeat: item.repeatJson, due: item.dueDate, time: item.dueTime, reminder: item.reminder,
    }));
    const pending = todos.listItemsByList(vfs, id, false).map(item => item.id);
    assert.deepEqual(pending, items.filter(item => item.status === 'pending').map(item => item.id));
    const disk = vfs.all('SELECT id,sort_order FROM todo_items WHERE todo_list_id=?1 ORDER BY sort_order', [id]);
    assert.deepEqual(disk, items.map(item => ({ id: item.id, sort_order: item.sort })).sort((a, b) => a.sort_order - b.sort_order));
    return { id, title, sortOrder, items };
  });
  assert.deepEqual(vfs.all('SELECT id,sort_order FROM todo_lists ORDER BY sort_order'),
    lists.map(list => ({ id: list.id, sort_order: list.sortOrder })));
  return {
    note: notes.getNoteWithContent(ids.note, vfs), linked: notes.getNoteWithContent(ids.linked, vfs), history,
    asset: sha256(readFileSync(resolveAssetPath(active, ids.asset))),
    map, diagram: JSON.parse(maps.getMindmapContent(vfs, ids.map)!), versions,
    lists, question: questions.getQuestion(vfs, ids.question),
    mistakes: questions.listMistakes(vfs, {}, 1, 20).items.map(row => row.id),
    answers: vfs.all('SELECT id,user_answer,is_correct,question_snapshot_json FROM answer_submissions WHERE question_id=?1 ORDER BY rowid', [ids.question]),
    legacy: mistakes.one("SELECT user_question,ocr_text,tags,status FROM mistakes WHERE id='geometry'"),
    goal: studyGoal(storage),
  };
}

export function continueCourse(course: Course, ids: CourseIds) {
  const { vfs, maps, todos, questions } = course;
  notes.updateNote(ids.note, {
    content: ids.body + '\n复核：直径为 4', expectedUpdatedAt: notes.getNote(ids.note, vfs)!.updatedAt,
  }, vfs);
  maps.updateMindmap(vfs, ids.map, {
    content: diagram('面积 S = πr²'), versionSource: 'manual',
    expectedUpdatedAt: maps.getMindmap(vfs, ids.map)!.contentUpdatedAt,
  });
  const task = todos.getTodoItem(vfs, ids.tasks[0]!.review)!;
  todos.toggleTodoItem(vfs, task.id, task.updatedAt);
  questions.submitAnswer(vfs, ids.question, '4', true, false);
  questions.insertSubmission(vfs, ids.question, '4', true, 'manual', 'second');
  return readCourse(course, ids);
}
