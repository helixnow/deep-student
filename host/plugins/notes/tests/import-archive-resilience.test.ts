import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import paths from '../../../platform/paths/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import { configureNoteResourceRepos } from '../repository/resource-deps.ts';
import { importNotes, type ImportProgress } from '../repository/import-archive.ts';
import { noteRepository } from '../repository/notes.ts';
import { setNotesLocalRuntime } from '../src/local-runtime.ts';
import { nodeNotesLocalRuntime } from '../src/local-runtime.node.ts';
import { buildZip } from './zip-fixture.ts';

let host: Awaited<ReturnType<typeof createTestHost>>;
let owner: ReturnType<typeof createStorageService>;

beforeAll(async () => {
  setNotesLocalRuntime(nodeNotesLocalRuntime);
  host = await createTestHost();
  owner = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
  await owner.migrations.runAll();
  host.ctx.provide('storage', owner);
  await host.install(paths, vfsRepos);
  configureNoteResourceRepos(host.ctx.vfsRepo);
}, 120_000);

afterAll(async () => {
  await host.dispose();
  configureNoteResourceRepos(null);
  owner.dispose();
  setNotesLocalRuntime(null);
});

const time = '2025-03-01T00:00:00Z';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function note(id: string, content: string, relations: unknown[] = []) {
  return {
    id, title: id, resource_id: `res-${id}`, content_md: content,
    tags: [], is_favorite: false, created_at: time, updated_at: time, format: null, props: null, relations,
  };
}

function archive(notes: unknown[], revisions: unknown[] = [], assets: { name: string; bytes: Uint8Array }[] = []) {
  const files = (items: unknown[], folder: string) => items.map((item, i) => ({
    name: `_versions/${folder}/${i}.json`,
    bytes: Buffer.from(typeof item === 'string' ? item : JSON.stringify(item)),
    deflate: true,
  }));
  const current = files(notes, 'notes');
  const history = files(revisions, 'history');
  const index = { note_files: current.map(file => file.name), revision_files: history.map(file => file.name) };
  const manifest = { schema_version: 3, note_count: notes.length, version_count: revisions.length,
    attachment_count: assets.length, preferences: [] };
  return buildZip([
    { name: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest)) },
    { name: '_versions/documents.json', bytes: Buffer.from(JSON.stringify(index)) },
    ...current, ...history, ...assets,
  ]);
}

async function target(bytes: Uint8Array) {
  const root = mkdtempSync(join(host.app.dataDir, 'import-'));
  const open = () => createStorageService({ baseDir: root, dataLocalDir: root });
  let storage = open();
  await storage.migrations.runAll();
  const filePath = join(root, 'snapshot.zip');
  writeFileSync(filePath, bytes);
  const settings = createSettingsStore({ db: () => storage.database('mistakes'), secureStore: () => null, isSensitiveKey: () => false });
  const db = () => storage.database('vfs');
  return {
    db, filePath, baseDir: storage.locations.activeDir,
    run: (onProgress?: (event: ImportProgress) => void, resumeId?: string) => importNotes({
      conn: db(), filePath, baseDir: storage.locations.activeDir, settings, conflictStrategy: 'skip', onProgress, resumeId,
    }),
    reopen() { storage.dispose(); storage = open(); },
    close() { storage.dispose(); },
  };
}

function counts(conn: SqlExecutor) {
  return Object.fromEntries(['notes', 'resources', 'note_document_formats', 'note_document_revisions', 'note_learning_relations']
    .map(table => [table, conn.pluck<number>(`SELECT COUNT(*) FROM ${table}`)]));
}

it('preserves large body bytes, isolates only malformed relations and remaps a forward reference', async () => {
  const large = '  首\r\n' + 'x'.repeat(8 * 1024 * 1024 + 512 * 1024) + '尾 💡\n\n';
  const relation = { relation_type: 'source', resource_id: 'res-last', block_id: null, created_at: time, updated_at: time };
  const bytes = archive([
    note('first', 'start', [
      { ...relation, id: 'a', locator: { type: 'whole' } },
      { ...relation, id: 'b', locator_json: '{"type":' },
      { ...relation, id: 'c', locator: { type: 'page', value: '1' } },
      null,
      { ...relation, id: 'd', locator_json: '{"type":"whole"}' },
    ]),
    note('large', large), note('last', 'end'),
  ]);
  const fixture = await target(bytes);
  try {
    const result = await fixture.run();
    expect(result.note_count).toBe(3);
    expect(result.diagnostics).toEqual([
      { key: 'relation:0:1', code: 'invalid_locator', attempts: 1 },
      { key: 'relation:0:2', code: 'invalid_locator', attempts: 1 },
      { key: 'relation:0:3', code: 'invalid_relation', attempts: 1 },
    ]);
    const db = fixture.db();
    expect(counts(db)).toEqual({
      notes: 3, resources: 3, note_document_formats: 3, note_document_revisions: 3, note_learning_relations: 2,
    });
    const id = db.pluck<string>("SELECT id FROM notes WHERE title='large'")!;
    expect(digest(noteRepository.getNoteContent(id, db)!)).toBe(digest(large));
    expect(digest(db.pluck<string>('SELECT content_md FROM note_document_revisions WHERE note_id=?1', [id])!)).toBe(digest(large));
    expect(db.pluck(`SELECT COUNT(*) FROM note_learning_relations r JOIN notes n ON n.resource_id=r.resource_id
      WHERE n.title='last' AND r.invalidated_at IS NULL`)).toBe(2);
    expect(digest(readFileSync(fixture.filePath))).toBe(digest(bytes));
  } finally { fixture.close(); }
}, 120_000);

it('rejects invalid titles and tags before writing archive attachments', async () => {
  const invalid = [{ title: '   ' }, { title: 'a\nb' }, { title: 'x'.repeat(501) }, { tags: ['a\nb'] }];
  const bytes = archive(invalid.map((metadata, i) => ({
    ...note(String(i), '![image](notes_assets/orphan.png)'), ...metadata,
  })), [], [{ name: 'assets/orphan.png', bytes: Buffer.from('image') }]);
  const fixture = await target(bytes);
  try {
    const result = await fixture.run();
    expect(result).toMatchObject({ note_count: 0, skipped_count: invalid.length, attachment_count: 0 });
    expect(result.diagnostics).toEqual(invalid.map((_, i) => ({
      key: `note:${i}`, code: 'invalid_metadata', attempts: 1,
    })));
    expect(counts(fixture.db()).notes).toBe(0);
    const dir = join(fixture.baseDir, 'notes_assets');
    const entries = existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }) : [];
    expect(entries.filter(entry => entry.isFile())).toEqual([]);
    expect(digest(readFileSync(fixture.filePath))).toBe(digest(bytes));
  } finally { fixture.close(); }
}, 120_000);

it('resumes a split archive across reopens without replaying committed notes or dropping history', async () => {
  const revision = {
    ...note('last', 'end'), note_id: 'last', version_id: 'v1', parent_version_id: null, restored_from_version_id: null,
    source: 'edit', content_format: 'markdown-legacy', format_version: 1, serializer_version: 'markdown-v1', asset_refs: [],
  };
  const fixture = await target(archive([
    note('first', '![figure](notes_assets/x/a.png)'), '{"id":', { ...note('bad', 'body'), tags: [1] },
    { ...note('invalid', 'body'), format: {} }, note('last', 'end'),
  ], [revision, { ...revision, version_id: 'bad', asset_refs: [null] }],
  [{ name: 'assets/x/a.png', bytes: Buffer.from('figure') }]));
  try {
    const processed: number[] = [];
    const interrupt = (event: ImportProgress) => {
      if (event.stage !== 'importing_notes') return;
      processed.push(event.processed);
      throw new Error('interrupted');
    };
    for (let i = 1; i <= 2; i++) {
      await expect(fixture.run(interrupt)).rejects.toThrow('interrupted');
      fixture.reopen();
      expect(counts(fixture.db()).notes).toBe(i);
    }
    const summary = await fixture.run(interrupt);
    expect(processed).toEqual([1, 5]);
    expect(summary).toMatchObject({ note_count: 2, skipped_count: 3, overwritten_count: 0, attachment_count: 1 });
    const first = fixture.db().pluck<string>("SELECT id FROM notes WHERE title='first'")!;
    const reference = noteRepository.getNoteContent(first, fixture.db())!.slice('![figure]('.length, -1);
    expect(readFileSync(join(fixture.baseDir, reference), 'utf8')).toBe('figure');
    expect(summary.diagnostics).toEqual([
      { key: 'note:1', code: 'invalid_json', attempts: 1 },
      { key: 'note:2', code: 'invalid_metadata', attempts: 1 },
      { key: 'note:3', code: 'invalid_metadata', attempts: 1 },
      { key: 'revision:1', code: 'invalid_metadata', attempts: 1 },
    ]);
    expect(counts(fixture.db())).toEqual({
      notes: 2, resources: 2, note_document_formats: 2, note_document_revisions: 2, note_learning_relations: 0,
    });
    expect(fixture.db().pluck("SELECT COUNT(*) FROM note_document_revisions WHERE source='edit'")).toBe(1);
  } finally { fixture.close(); }
}, 120_000);

it('deduplicates a completed operation and distinguishes new bytes at the same path', async () => {
  const fixture = await target(archive([note('first', 'one')]));
  try {
    const receipt = await fixture.run(undefined, 'restore');
    fixture.reopen();
    expect(await fixture.run(undefined, 'restore')).toEqual(receipt);
    expect(counts(fixture.db()).notes).toBe(1);
    writeFileSync(fixture.filePath, archive([note('second', 'two')]));
    expect((await fixture.run(undefined, 'restore')).note_count).toBe(1);
    expect(counts(fixture.db()).notes).toBe(2);
  } finally { fixture.close(); }
}, 120_000);
