import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import type { LlmStreamingService } from '../../llm/api.ts';
// boundary-allow cross-plugin-impl: exercise real Anki generation and save commands through the test host.
import anki from '../../anki/index.ts';
// boundary-allow cross-plugin-impl: install the VFS plugin to resolve persisted sync aliases.
import vfsRepos from '../../vfs-repos/index.ts';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import review from '../index.ts';
import { DailySprintService } from '../src/dailySprintService.ts';
import { FsrsReviewService } from '../src/review.ts';
import * as repo from '../repository/exam-sprint.ts';
import { mistakesFixture } from './storage.ts';

const fixtures: ReturnType<typeof mistakesFixture>[] = [];
const hosts: Awaited<ReturnType<typeof createTestHost>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.dispose();
  for (const fixture of fixtures.splice(0)) fixture.dispose();
});

function setup() {
  const fixture = mistakesFixture();
  fixtures.push(fixture);
  const vfs = fixture.storage.database('vfs');
  for (const name of ['V20260130__init.sql', 'V20260131__add_change_log.sql', 'V20261111__study_space_profiles_and_mounts.sql']) {
    vfs.exec(readFileSync(`resources/app/migrations/vfs/${name}`, 'utf8'));
  }
  return { ...fixture, vfs };
}

function seedSources(vfs: ReturnType<typeof setup>['vfs']) {
  vfs.exec(`INSERT INTO resources (id, hash, type, created_at, updated_at) VALUES
      ('r_note', 'note', 'note', 0, 0), ('r_map', 'map', 'mindmap', 0, 0),
      ('r_book', 'book', 'file', 0, 0), ('r_exam', 'exam', 'exam', 0, 0);
    INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at) VALUES
      ('book', 'r_book', 'book', 'Text', 1, 'textbook', 'application/pdf', 0, 0),
      ('lecture', NULL, 'lecture', 'Audio', 1, 'audio', 'audio/mpeg', 0, 0);
    INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES ('note_1', 'r_note', 'Note', 0, 0);
    INSERT INTO mindmaps (id, resource_id, title, created_at, updated_at) VALUES ('map', 'r_map', 'Map', 0, 0);
    INSERT INTO exam_sheets (id, resource_id, status, temp_id, metadata_json, preview_json, created_at, updated_at)
      VALUES ('exam', 'r_exam', 'completed', 'temp', '{}', '{}', 0, 0);`);
}

function seedCard(db: ReturnType<typeof mistakesFixture>['db'], id: string, sourceId: string) {
  db.run(`INSERT INTO document_tasks (id, document_id, original_document_name, segment_index,
    content_segment, status, anki_generation_options_json) VALUES (?1, ?2, 'Notes', 0, '', 'Completed', '{}')`, [`task_${id}`, sourceId]);
  db.run(`INSERT INTO anki_cards (id, task_id, front, back, source_type, source_id)
    VALUES (?1, ?2, ?4, 'Answer', 'note', ?3)`, [id, `task_${id}`, sourceId, `Prompt ${id}`]);
  return new FsrsReviewService(db).enqueueCards([id]).states[0]!.id;
}

describe('Sprint SQL against migration schemas', () => {
  it('plays Basic and Cloze cards from generation and local save with their exact source links', async () => {
    const { db, storage, vfs } = setup();
    seedSources(vfs);
    const config = {
      id: 'test', model: 'test', enabled: true, modelAdapter: 'openai', apiKey: '', maxOutputTokens: 4096,
      apiProtocol: 'openai_chat', providerType: 'openai', baseUrl: 'https://example.test/v1',
      temperature: 0.3, maxTokensLimit: null, supportsReasoning: false, extraBody: null,
    };
    let front = '';
    const llmStreaming: LlmStreamingService = {
      async singleShotCompletion(_config, _body, _key, _id, _context, _options, onDelta) {
        const content = JSON.stringify({ front, back: 'Answer', tags: [] });
        onDelta?.(content);
        return { content, reasoningBytes: 0, finishReason: 'stop', usage: null, mode: 'stream',
          attempts: 1, interrupted: null, aborted: false };
      },
    };
    const host = await createTestHost({ plugins: [review, anki], provide: {
      storage, paths: { appDataDir: dirname(db.path), os: { temp: tmpdir() } },
      llmStreaming, llm: {
        getApiConfigs: async () => [config], getModelAssignments: async () => ({ anki_card_model_config_id: config.id }),
        getModel2Config: async () => config, decryptApiKey: async () => '',
      },
    } });
    hosts.push(host);
    const pdf = 'ds-anchor://v1/pdf/book?page=7&rect=0.1,0.2,0.3,0.4&crop=fig%202';
    const media = 'ds-anchor://v1/media/lecture?t=12000&end=15000';
    const node = 'ds-anchor://v1/mindmap/map?node=leaf';
    const ids: string[] = [];
    for (const note_type of ['Basic', 'Cloze']) {
      const cloze = note_type === 'Cloze';
      front = cloze ? 'AI {{c1::cloze}}' : 'AI Basic';
      const options = {
        note_type, deck_name: 'Review', max_cards_per_mistake: 5, enable_images: false,
        segment_overlap_size: 200, fsrs_feedback: false, template_fields: ['front', 'back'],
        field_extraction_rules: Object.fromEntries(['front', 'back'].map(key => [key,
          { field_type: 'Text', is_required: true, description: key }])),
        source_ref: cloze ? { kind: 'note', id: 'note_1', title: 'Notes' }
          : { kind: 'resource', id: 'book', anchorUri: pdf, page: 7, quote: 'selected' },
      };
      const doc = await host.invoke<string>('start_enhanced_document_processing', {
        documentContent: 'Generate a study card from the selected text.', originalDocumentName: 'Lesson', options,
      });
      await vi.waitFor(() => expect(db.pluck('SELECT status FROM document_tasks WHERE document_id = ?1', [doc]),
        JSON.stringify(host.eventsNamed('anki_generation_event')))
        .toBe('Completed'), { timeout: 5000 });
      ids.push(db.one<{ id: string }>(`SELECT ac.id FROM anki_cards ac JOIN document_tasks dt ON ac.task_id = dt.id
        WHERE dt.document_id = ?1 AND ac.is_error_card = 0`, [doc]).id);

      const saved = await host.invoke<{ savedIds: string[] }>('save_anki_cards', { request: {
        document_id: 'local-' + note_type, options,
        cards: [{ id: null, front: cloze ? 'Local {{c1::cloze}}' : 'Local Basic', back: 'Answer',
          text: cloze ? 'Local {{c1::cloze}}' : null, tags: [], images: [], template_id: null,
          fields: { _source_anchor: cloze ? node : media, SourceAnchorUri: pdf } }],
      } });
      expect(saved.savedIds).toHaveLength(1);
      ids.push(saved.savedIds[0]!);
    }
    vfs.run(`INSERT INTO vfs_anchor_edges (edge_id, source_kind, source_resource_id, source_sub_id, source_anchor_uri,
      target_kind, target_resource_id, target_anchor_uri, created_at, updated_at)
      VALUES ('edge', 'flashcard', ?1, '', 'ds-anchor://v1/flashcard/card', 'note', 'other', 'ds-anchor://v1/note/other', 0, 0)`, [ids[1]!]);
    new FsrsReviewService(db).enqueueCards(ids);
    const plan = await new DailySprintService(host.ctx).buildDailySprintPlan({ spaceId: null, enableAiVariants: false });
    const cards = plan.items.filter(item => item.kind === 'fsrs_card');
    const card = (index: number) => cards.find(item => item.ankiCardId === ids[index]);
    expect(card(0)).toMatchObject({ cardFormat: 'qa', sourceAnchor: { anchorUri: pdf, page: 7, quote: 'selected' } });
    expect(card(1)).toMatchObject({ cardFormat: 'qa', sourceAnchor: { anchorUri: media, startMs: 12000 } });
    expect(card(2)).toMatchObject({ cardFormat: 'cloze', sourceAnchor: { kind: 'note', resourceId: 'note_1' } });
    expect(card(3)).toMatchObject({ cardFormat: 'cloze', sourceAnchor: { anchorUri: node, nodeId: 'leaf' } });
  });

  it('uses only unambiguous live VFS entities for untyped references and preserves legacy URI strings', async () => {
    const { db, storage, vfs } = setup();
    vfs.exec(`CREATE TABLE __sync_id_aliases(table_name TEXT, remote_id TEXT, canonical_id TEXT);
      INSERT INTO __sync_id_aliases VALUES ('resources','remote','res_book'), ('files','old_book','book');
      INSERT INTO resources (id, hash, type, source_id, created_at, updated_at)
        VALUES ('res_book', 'hash1', 'file', 'old_book', 0, 0), ('res_note', 'hash2', 'note', 'note', 0, 0),
          ('ambiguous', 'hash3', 'file', NULL, 0, 0);
      INSERT INTO resources (id, hash, type, created_at, updated_at) VALUES ('res_n', 'hash4', 'note', 0, 0);
      INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES
        ('note', 'res_note', 'Note', 0, 0), ('n', 'res_n', 'N', 0, 0);
      INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, created_at, updated_at, deleted_at) VALUES
        ('old', NULL, 'old', 'old', 1, 'attachment', 'application/pdf', 0, 0, NULL),
        ('f', NULL, 'f', 'f', 1, 'document', 'application/pdf', 0, 0, NULL),
        ('book', NULL, '1', 'book', 1, 'document', 'application/pdf', 0, 0, NULL),
        ('tb_office', NULL, '2', 'book.pdf', 1, 'document', 'application/msword', 0, 0, NULL),
        ('att_epub', NULL, '3', 'book.pdf', 1, 'document', 'application/epub+zip', 0, 0, NULL),
        ('deleted', NULL, '4', 'book.pdf', 1, 'document', 'application/pdf', 0, 0, 1),
        ('audio', NULL, '5', 'sound', 1, 'audio', 'audio/mpeg', 0, 0, NULL),
        ('generic', NULL, '6', 'book.pdf', 1, 'document', NULL, 0, 0, NULL),
        ('a', 'ambiguous', '7', 'a', 1, 'document', 'application/pdf', 0, 0, NULL),
        ('b', 'ambiguous', '8', 'b', 1, 'document', 'application/pdf', 0, 0, NULL);`);
    const legacy = 'ds-anchor://v1/pdf/old?page=11&rect=0,0,0.5,0.5';
    const missing = ['tb_office', 'att_epub', 'deleted', 'generic', 'tb_missing', 'att_missing', 'ambiguous'];
    const refs: Record<string, unknown> = {
      legacy, remote: { kind: 'resource', id: 'remote', page: 9, quote: 'excerpt' },
      note: { kind: 'resource', source_id: 'res_note' }, audio: { kind: 'resource', resourceId: 'audio', startMs: 521 },
      conflict: { kind: 'resource', id: 'book', anchorUri: 'ds-anchor://v1/pdf/other?page=2' },
      mixed: { kind: 'resource', id: 'book', resourceId: 'audio' },
      alias: { kind: 'resource', id: 'remote', anchorUri: 'ds-anchor://v1/pdf/book?page=7' },
      cue: { kind: 'resource', id: 'audio', startMs: 0 },
      upper: null, lower: null,
      ...Object.fromEntries(missing.map(id => [id, { kind: 'resource', id, title: 'book.pdf', page: 4 }])),
    };
    for (const [id, source_ref] of Object.entries(refs)) {
      seedCard(db, id, 'tb_unknown');
      db.run('UPDATE anki_cards SET source_type = ?1 WHERE id = ?2', ['document', id]);
      db.run('UPDATE document_tasks SET anki_generation_options_json = ?1 WHERE id = ?2',
        [JSON.stringify({ source_ref }), 'task_' + id]);
    }
    db.exec(`UPDATE anki_cards SET back = '[媒体@other:00:01] [媒体@audio:00:19]' WHERE id = 'cue';
      UPDATE anki_cards SET extra_fields_json = '{"SourceAnchorUri":"ds-anchor://v1/note/n?block=b"}' WHERE id = 'upper';
      UPDATE anki_cards SET extra_fields_json = '{"_source_anchor":"invalid","source_anchor_uri":"ds-anchor://v1/pdf/f?page=2"}'
        WHERE id = 'lower';`);
    const host = await createTestHost({ plugins: [review, vfsRepos], provide: {
      storage, paths: { appDataDir: dirname(db.path), os: { temp: tmpdir() }, dataSpaceDeviceId: async () => 'device' },
    } });
    hosts.push(host);
    const plan = await new DailySprintService(host.ctx).buildDailySprintPlan({ spaceId: null, enableAiVariants: false, sprintBudgetMinutesOverride: 60 });
    const anchors = new Map(plan.items.filter(item => item.kind === 'fsrs_card').map(item => [item.ankiCardId, item.sourceAnchor]));
    expect(anchors.get('legacy')).toMatchObject({ anchorUri: legacy, resourceId: 'old', page: 11 });
    expect(anchors.get('remote')).toMatchObject({ resourceId: 'book', kind: 'pdf', page: 9, quote: 'excerpt' });
    expect(anchors.get('note')).toMatchObject({ resourceId: 'note', kind: 'note' });
    expect(anchors.get('audio')).toMatchObject({ resourceId: 'audio', kind: 'media', startMs: 521, page: null });
    expect(anchors.get('alias')).toMatchObject({ resourceId: 'book', anchorUri: 'ds-anchor://v1/pdf/book?page=7' });
    expect(anchors.get('cue')).toMatchObject({ resourceId: 'audio', startMs: 19000 });
    expect(anchors.get('upper')).toMatchObject({ kind: 'note', blockId: 'b' });
    expect(anchors.get('lower')).toMatchObject({ kind: 'pdf', page: 2 });
    for (const id of [...missing, 'conflict', 'mixed']) expect(anchors.get(id), id).toBeNull();
  });

  it('retains explicit card links only when VFS is unavailable or the target is live', async () => {
    const { db, storage } = setup();
    seedCard(db, 'offline', 'missing');
    const uri = 'ds-anchor://v1/pdf/book?page=8';
    db.run("UPDATE anki_cards SET extra_fields_json = ?1 WHERE id = 'offline'", [JSON.stringify({ _source_anchor: uri })]);
    const host = await createTestHost({ plugins: [review], provide: { storage } });
    hosts.push(host);
    const service = new DailySprintService(host.ctx);
    const request = { spaceId: null, enableAiVariants: false };
    expect((await service.buildDailySprintPlan(request)).items[0]?.sourceAnchor).toBeNull();
    const database = storage.database.bind(storage);
    vi.spyOn(storage, 'database').mockImplementation(name => {
      if (name === 'vfs') throw new Error('VFS unavailable');
      return database(name);
    });
    expect((await service.buildDailySprintPlan(request)).items[0]).toMatchObject({
      sourceAnchor: { anchorUri: uri, page: 8 }, fields: { _source_anchor: uri },
    });
  });

  it('checks parent tombstones on every direct entity lookup and requires PDF MIME for legacy types', () => {
    const { vfs } = setup();
    seedSources(vfs);
    const read = (id: string) => repo.readSprintEntity(vfs, id, undefined, vi.fn());
    for (const type of ['textbook', 'attachment']) {
      for (const mime of ['application/octet-stream', 'application/epub+zip', 'application/msword', null, 'application/pdf']) {
        vfs.run("UPDATE files SET type = ?1, mime_type = ?2, file_name = 'text.pdf' WHERE id = 'book'", [type, mime]);
        expect(read('book')).toEqual(mime === 'application/pdf' ? { id: 'book', kind: 'pdf' } : null);
      }
    }
    const ids = ['book', 'map', 'note_1', 'exam'];
    for (const id of ids) expect(read(id)?.id).toBe(id);
    vfs.exec('UPDATE resources SET deleted_at = 1');
    for (const id of ids) expect(read(id)).toBeNull();
    expect(read('lecture')).toEqual({ kind: 'media', id: 'lecture' });
  });

  it('projects only live canonical links across card fields, edges, task refs and origins', async () => {
    const { db, vfs, storage } = setup();
    seedSources(vfs);
    vfs.exec(`CREATE TABLE __sync_id_aliases(table_name TEXT, remote_id TEXT, canonical_id TEXT);
      INSERT INTO __sync_id_aliases VALUES ('files','remote','book'), ('files','sound','lecture'),
        ('notes','memo','note_1'), ('mindmaps','diagram','map'), ('exam_sheets','test','exam');
      INSERT INTO files (id, sha256, file_name, size, type, mime_type, created_at, updated_at)
        VALUES ('word', 'word', 'word.pdf', 1, 'document', 'application/msword', 0, 0);`);
    const pdf = 'ds-anchor://v1/pdf/remote?page=4&rect=0,0,0.5,0.5&quote=A%20B&label=Text';
    const canonical = pdf.replace('remote', 'book');
    const media = 'ds-anchor://v1/media/sound?t=900&end=1800';
    const note = 'ds-anchor://v1/note/memo?block=b&heading=Title';
    const bad = 'ds-anchor://v1/pdf/word?page=2';
    const secondary = JSON.stringify([bad, media, { kind: 'note', resourceId: 'memo', anchorUri: note },
      { kind: 'mindmap', resourceId: 'diagram', nodeId: 'leaf' }, { kind: 'pdf', resourceId: 'lecture', page: 2 }]);
    const lists = ['SourceAnchors', 'source_anchors', 'Anchors', 'anchors', 'AnchorsJson', '_source_anchors_extra'];
    const fields = {
      _source_anchor: pdf, SourceAnchorUri: bad, source_anchor_uri: 'ds-anchor://v1/note/book',
      ...Object.fromEntries(lists.map(key => [key, secondary])),
      Excerpts: JSON.stringify([{ text: 'keep', anchorUri: bad }, { anchor: pdf, anchorUri: note }]),
    };
    const refs: Record<string, unknown> = {
      fields: null, legacy: null, edge: null, reverse: null, mismatch: null, scalar: media,
      structured: { kind: 'pdf', id: 'book', anchorUri: pdf },
      exam: 'ds-anchor://v1/qbank/test?q=Q1', node: 'ds-anchor://v1/mindmap/diagram?node=leaf',
      badScalar: bad, badRef: { kind: 'pdf', id: 'word', anchorUri: bad },
      duplicate: 'ds-anchor://v1/pdf/book?page=2&page=5', reversed: media + '&startMs=1000',
      fallback: bad, origin: null,
    };
    for (const [id, source_ref] of Object.entries(refs)) {
      seedCard(db, id, ['origin', 'fallback'].includes(id) ? 'memo' : 'missing');
      db.run('UPDATE document_tasks SET anki_generation_options_json = ?1 WHERE id = ?2',
        [JSON.stringify({ source_ref }), 'task_' + id]);
    }
    db.run("UPDATE anki_cards SET extra_fields_json = ?1 WHERE id = 'fields'", [JSON.stringify(fields)]);
    db.run("UPDATE anki_cards SET extra_fields_json = ?1 WHERE id = 'legacy'",
      [JSON.stringify({ _source_anchor: bad, SourceAnchorUri: note, source_anchor_uri: pdf })]);
    for (const [id, target, uri] of [['edge', 'book', pdf], ['reverse', 'remote', canonical],
      ['mismatch', 'lecture', pdf], ['legacy', 'book', pdf]] as const) {
      vfs.run(`INSERT INTO vfs_anchor_edges (edge_id, source_kind, source_resource_id, source_sub_id, source_anchor_uri,
        target_kind, target_resource_id, target_anchor_uri, created_at, updated_at)
        VALUES (?1, 'flashcard', ?1, '', 'ds-anchor://v1/flashcard/card', 'pdf', ?2, ?3, 0, 0)`, [id, target, uri]);
    }
    const host = await createTestHost({ plugins: [review, vfsRepos], provide: {
      storage, paths: { appDataDir: dirname(db.path), os: { temp: tmpdir() }, dataSpaceDeviceId: async () => 'device' },
    } });
    hosts.push(host);
    const sprint = new DailySprintService(host.ctx);
    async function build() {
      const plan = await sprint.buildDailySprintPlan({ spaceId: null, enableAiVariants: false, sprintBudgetMinutesOverride: 60 });
      return new Map(plan.items.filter(item => item.kind === 'fsrs_card').map(item => [item.ankiCardId, item]));
    }
    const cards = await build();
    for (const id of ['fields', 'edge', 'reverse', 'structured']) {
      expect(cards.get(id)?.sourceAnchor, id).toMatchObject({ resourceId: 'book', anchorUri: canonical });
    }
    const projected = cards.get('fields')!.fields;
    expect(projected._source_anchor).toBe(canonical);
    expect(projected.SourceAnchorUri).toBeUndefined();
    expect(projected.source_anchor_uri).toBeUndefined();
    const liveNote = note.replace('memo', 'note_1');
    const liveMedia = media.replace('sound', 'lecture');
    for (const key of lists) expect(JSON.parse(projected[key]!)).toEqual([
      liveMedia, { kind: 'note', resourceId: 'note_1', anchorUri: liveNote },
      { kind: 'mindmap', resourceId: 'map', nodeId: 'leaf' },
    ]);
    expect(JSON.parse(projected.Excerpts!)).toEqual([{ text: 'keep' }, { anchor: canonical, anchorUri: liveNote }]);
    expect(cards.get('legacy')?.fields).toMatchObject({ SourceAnchorUri: liveNote, source_anchor_uri: canonical });
    expect(cards.get('legacy')?.fields._source_anchor).toBeUndefined();
    expect(cards.get('legacy')?.sourceAnchor?.anchorUri).toBe(liveNote);
    expect(cards.get('scalar')?.sourceAnchor?.anchorUri).toBe(liveMedia);
    expect(cards.get('exam')?.sourceAnchor?.anchorUri).toBe('ds-anchor://v1/qbank/exam?q=Q1');
    expect(cards.get('node')?.sourceAnchor?.anchorUri).toBe('ds-anchor://v1/mindmap/map?node=leaf');
    for (const id of ['badScalar', 'badRef', 'duplicate', 'reversed', 'mismatch']) {
      expect(cards.get(id)?.sourceAnchor, id).toBeNull();
    }
    for (const id of ['origin', 'fallback']) expect(cards.get(id)?.sourceAnchor?.resourceId).toBe('note_1');
    vfs.exec('UPDATE resources SET deleted_at = 1; UPDATE files SET deleted_at = 1 WHERE id = \'lecture\';');
    const after = await build();
    for (const id of Object.keys(refs)) expect(after.get(id)?.sourceAnchor, id).toBeNull();
    for (const key of [...lists, '_source_anchor']) expect(after.get('fields')?.fields[key]).toBeUndefined();
    expect(JSON.parse(after.get('fields')!.fields.Excerpts!)).toEqual([{ text: 'keep' }, {}]);
  });

  it('expands canonical subfolders, nested/cyclic mounts and resource aliases without leaking a missing scope', () => {
    const { vfs } = setup();
    for (const [id, parent] of [['root', null], ['child', 'root'], ['shared', null], ['nested', null]] as const) {
      vfs.run('INSERT INTO folders (id, parent_id, title, created_at, updated_at) VALUES (?1, ?2, ?1, 0, 0)', [id, parent]);
    }
    for (const [id, target, type, item] of [
      ['m1', 'child', 'folder', 'shared'], ['m2', 'shared', 'folder', 'nested'],
      ['m3', 'nested', 'folder', 'root'], ['m4', 'nested', 'exam', 'exam_1'],
    ]) {
      vfs.run(`INSERT INTO vfs_space_mounts (id, space_id, target_folder_id, item_type, item_id)
        VALUES (?1, 'space', ?2, ?3, ?4)`, [id!, target!, type!, item!]);
    }
    vfs.run(`INSERT INTO folder_items (id, folder_id, item_type, item_id, created_at)
      VALUES ('fi', 'nested', 'note', 'note_1', 0)`);
    vfs.run(`INSERT INTO resources (id, hash, type, source_id, created_at, updated_at)
      VALUES ('res_1', 'hash_1', 'note', 'note_1', 0, 0)`);
    const scope = repo.readFolderResourceIds(vfs, 'root')!;
    expect([...scope.folderIds].sort()).toEqual(['child', 'nested', 'root', 'shared']);
    expect([...scope.itemIds].sort()).toEqual(['exam_1', 'note_1', 'res_1']);
    expect(repo.readFolderResourceIds(null, 'root')!.itemIds.size).toBe(0);
    expect(repo.readFolderResourceIds(vfs, 'empty')!.itemIds.size).toBe(0);
  });

  it('hydrates real Anki columns, handles empty IDs and keeps unscoped and buried cards out of a space', async () => {
    const { db, storage, vfs } = setup();
    const visible = seedCard(db, 'card_in', 'note_in');
    seedCard(db, 'card_out', 'note_out');
    const buried = seedCard(db, 'card_buried', 'note_in');
    db.run('UPDATE fsrs_card_states SET buried_until_ms = ?1 WHERE id = ?2', [Date.now() + 86400000, buried]);
    vfs.run(`INSERT INTO folders (id, title, created_at, updated_at) VALUES ('root', 'Space', 0, 0)`);
    vfs.run(`INSERT INTO folder_items (id, folder_id, item_type, item_id, created_at)
      VALUES ('fi', 'root', 'note', 'note_in', 0)`);
    const host = await createTestHost({ plugins: [review], provide: { storage } });
    hosts.push(host);
    const sprint = new DailySprintService(host.ctx);
    const result = await sprint.buildDailySprintPlan({ spaceId: 'space', rootFolderId: 'root', enableAiVariants: false });
    expect(result.items.map((item) => item.sprintItemId)).toEqual([`fsrs:${visible}`]);
    expect(result.readinessBefore.totalActiveItems).toBe(2);
    expect((await sprint.buildDailySprintPlan({ spaceId: 'empty', rootFolderId: 'missing' })).items).toEqual([]);
    expect(repo.readAnkiCardsForSprint(db, [])).toEqual(new Map());
    expect(repo.readAnkiCardsForSprint(db, [' ', ''])).toEqual(new Map());
    expect(repo.readAnkiCardsForSprint(db, ['card_in']).get('card_in')?.front).toBe('Prompt card_in');
  });

  it('does not treat an empty folder scope as all mistakes or mindmaps and pages past large global backlogs', async () => {
    const { storage } = setup();
    let offsets: number[] = [];
    const repos = {
      reviewPlans: { listDueReviews: (_db: unknown, filter: { offset: number }) => {
        offsets.push(filter.offset);
        return filter.offset === 0
          ? { plans: [{ id: 'p1', exam_id: 'outside', question_id: 'q1' }], has_more: true }
          : { plans: [], has_more: false };
      } },
      mindmaps: { listMindmaps: () => [{ id: 'mm_out', resourceId: 'res_out' }],
        getMindmapContent: () => { throw new Error('Out-of-scope content must not be loaded'); } },
    } as unknown as VfsReposService;
    const host = await createTestHost({ plugins: [review], provide: { storage, vfsRepo: repos } });
    hosts.push(host);
    const plan = await new DailySprintService(host.ctx).buildDailySprintPlan({ spaceId: 'empty', rootFolderId: 'missing' });
    expect(offsets).toEqual([0, 1]);
    expect(plan.readinessBefore.totalActiveItems).toBe(0);
  });

  it('commits compressed intervals and logs together, uses milliseconds, and replays an operation once', () => {
    const { db } = setup();
    const stateId = seedCard(db, 'rated', 'note');
    db.run(`UPDATE fsrs_card_states SET state = 2, reps = 4, stability = 30, difficulty = 5,
      last_review_ms = ?1 WHERE id = ?2`, [Date.now() - 86400000 * 30, stateId]);
    const svc = new FsrsReviewService(db);
    const options = { operationId: 'sprint:session:card', desiredRetention: 0.94, compressInterval: () => 2 };
    const rated = svc.rateWithMasteryBias(stateId, 4, 14000, null, null, options);
    expect(rated.scheduledDays).toBe(2);
    expect(rated.dueMs).toBe(rated.cardState.lastReviewMs! + 2 * 86400000);
    const logged = db.get<{ due: number; days: number }>(
      'SELECT due_after_ms AS due, scheduled_days AS days FROM fsrs_review_logs WHERE id = ?1', [rated.logId]);
    expect(logged).toEqual({ due: rated.dueMs, days: 2 });
    expect(rated.cardState.desiredRetention).toBe(0.94);
    expect(svc.rateWithMasteryBias(stateId, 4, 14000, null, null, options).cardState.reps).toBe(5);
    const before = svc.getCardState(stateId);
    db.exec(`CREATE TRIGGER fail_sprint_log BEFORE INSERT ON fsrs_review_logs BEGIN SELECT RAISE(ABORT, 'log failed'); END`);
    expect(() => svc.rateWithMasteryBias(stateId, 3, 14000, null, null,
      { ...options, operationId: 'sprint:other:card' })).toThrow();
    expect(svc.getCardState(stateId)).toEqual(before);
  });

  it('ranks occlusions without reading playback data and resolves sources only for the final sprint', async () => {
    const { db, vfs, storage } = setup();
    seedSources(vfs);
    seedCard(db, 'template', 'note');
    db.exec(`UPDATE fsrs_card_states SET suspended = 1;
      WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 40)
      INSERT INTO anki_cards (id, task_id, front, back, text, extra_fields_json, source_type, source_id)
      SELECT printf('oc_%02d', x), 'task_template', 'Question ' || x, 'Answer ' || x, 'Hint',
        '{"Masks":"[1]","Image":"diagram.png","Back":"Custom"}', 'note', 'note_' || x FROM n;
      INSERT INTO fsrs_card_states (id, anki_card_id, state, due_ms, reps, stability, difficulty, created_at, updated_at)
      SELECT 'state_' || id, id, 2, 0, 1, 5, 4, '2026-01-01', '2026-01-01'
      FROM anki_cards WHERE id != 'template';`);
    vfs.exec(`INSERT INTO vfs_anchor_edges (
      edge_id, source_kind, source_resource_id, source_sub_id, source_anchor_uri,
      target_kind, target_resource_id, target_page, target_anchor_uri, created_at, updated_at
    ) VALUES
      ('main', 'flashcard', 'oc_01', '', 'ds-anchor://v1/flashcard/oc_01',
        'pdf', 'book', 17, 'ds-anchor://v1/pdf/book?page=17', 0, 0),
      ('sub', 'flashcard', 'oc_01', 'part', 'ds-anchor://v1/flashcard/oc_01?block=part',
        'note', 'other', NULL, 'ds-anchor://v1/note/other', 0, 5);`);
    const host = await createTestHost({ plugins: [review], provide: { storage } });
    hosts.push(host);
    const service = new DailySprintService(host.ctx);
    const anchors = vi.spyOn(repo, 'readOutboundAnchorForSource');
    const hydrate = vi.spyOn(repo, 'readAnkiCardsForSprint');
    const request = { spaceId: null, sprintBudgetMinutesOverride: 5, enableAiVariants: false };
    const readiness = service.getExamReadiness(request);
    expect(readiness).toMatchObject({
      totalActiveItems: 40, selectedSprintCount: 16, estimatedSprintSeconds: 288, deferredBacklogCount: 24,
    });
    expect(hydrate).not.toHaveBeenCalled();
    expect(anchors).not.toHaveBeenCalled();
    const plan = await service.buildDailySprintPlan(request);
    expect(plan.readinessBefore).toEqual({ ...readiness, computedAtMs: expect.any(Number) });
    expect(hydrate).toHaveBeenCalledTimes(1);
    expect(hydrate.mock.calls[0]?.[1]).toHaveLength(16);
    expect(anchors).toHaveBeenCalledTimes(16);
    expect(plan.items[0]).toMatchObject({
      ankiCardId: 'oc_01', cardFormat: 'image_occlusion', front: 'Question 1', back: 'Answer 1',
      fields: { Front: 'Question 1', Back: 'Custom', Text: 'Hint', Image: 'diagram.png' },
      sourceAnchor: { kind: 'pdf', resourceId: 'book', page: 17 },
    });
  });

  it('does not truncate the active population before applying Study Space filters', () => {
    const { db } = setup();
    seedCard(db, 'base', 'note');
    db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2501)
      INSERT INTO anki_cards (id, task_id, front, back, source_type, source_id)
      SELECT 'extra_' || x, 'task_base', 'Question ' || x, 'Answer', 'note', 'note' FROM n;
      INSERT INTO fsrs_card_states (id, anki_card_id, due_ms, created_at, updated_at)
      SELECT 'state_' || id, id, 0, '2026-01-01', '2026-01-01' FROM anki_cards WHERE id != 'base';`);
    expect([...repo.iterateActiveFsrsSprintRows(db)]).toHaveLength(2502);
  });

  it('strips unverified secondary alias query params and structured aliasResourceId while keeping valid VFS aliases', async () => {
    const { db, vfs, storage } = setup();
    seedSources(vfs);
    vfs.exec(`INSERT INTO resources (id, hash, type, created_at, updated_at) VALUES
        ('r_note_b', 'note_b', 'note', 0, 0),
        ('r_dead_pdf', 'dead_pdf', 'file', 0, 0);
      UPDATE resources SET deleted_at = 1 WHERE id = 'r_dead_pdf';
      INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES ('note_b', 'r_note_b', 'Secret B', 0, 0);
      INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, status, deleted_at, created_at, updated_at) VALUES
        ('dead_pdf', 'r_dead_pdf', 'dead_pdf', 'Dead.pdf', 1, 'pdf', 'application/pdf', 'deleted', 1, 0, 0);`);
    seedCard(db, 'c_cross', 'note_1');
    db.run(`UPDATE anki_cards SET extra_fields_json = ?1 WHERE id = 'c_cross'`, [JSON.stringify({
      _source_anchor: 'ds-anchor://v1/note/note_1?block=b1&alias=note_b',
      SourceAnchors: JSON.stringify([
        { kind: 'note', resourceId: 'note_1', aliasResourceId: 'note_b' },
        { kind: 'note', resourceId: 'note_1', aliasResourceId: 'r_note' },
        'ds-anchor://v1/note/note_1??alias=note_b&blockId=b',
        'ds-anchor://v1/note/note_1?alias=note_b&?alias=note_b',
        'ds-anchor://v1/pdf/book??alias=dead_pdf&page=2',
        'ds-anchor://v1/pdf/book?page=3&alias=dead_pdf',
        'ds-anchor://v1/pdf/book?page=4&alias=r_book',
      ]),
    })]);
    const host = await createTestHost({ plugins: [review], provide: { storage } });
    hosts.push(host);
    const service = new DailySprintService(host.ctx);
    const plan = await service.buildDailySprintPlan({ spaceId: null, sprintBudgetMinutesOverride: 5, enableAiVariants: false });
    const card = plan.items.find(item => item.kind === 'fsrs_card' && item.ankiCardId === 'c_cross');
    expect(card?.kind).toBe('fsrs_card');
    if (card?.kind === 'fsrs_card') {
      expect(card.sourceAnchor?.anchorUri).toBe('ds-anchor://v1/note/note_1?block=b1');
      expect(card.fields._source_anchor).toBe('ds-anchor://v1/note/note_1?block=b1');
      const extras = JSON.parse(card.fields.SourceAnchors!) as unknown[];
      expect(extras).toEqual([
        { kind: 'note', resourceId: 'note_1' },
        { kind: 'note', resourceId: 'note_1', aliasResourceId: 'r_note' },
        'ds-anchor://v1/pdf/book?page=3',
        'ds-anchor://v1/pdf/book?page=4&alias=r_book',
      ]);
    }
  });

  it('keeps rebuilt URIs within the 2048-byte limit when stripping an invalid alias from a near-limit PDF link', async () => {
    const { db, vfs, storage } = setup();
    seedSources(vfs);
    vfs.exec(`INSERT INTO resources (id, hash, type, deleted_at, created_at, updated_at) VALUES ('r_dead2', 'd2', 'file', 1, 0, 0);
      INSERT INTO files (id, resource_id, sha256, file_name, size, type, mime_type, status, deleted_at, created_at, updated_at)
        VALUES ('dead_pdf', 'r_dead2', 'd2', 'Dead.pdf', 1, 'pdf', 'application/pdf', 'deleted', 1, 0, 0);`);
    // Build a near-2048-byte URI matching serializeSemanticAnchor (raw rect commas + encodeURIComponent Chinese quote + punctuation).
    const longQuote = encodeURIComponent("定理(1)!'*:" + '中'.repeat(210));
    const nearLimitUri = `ds-anchor://v1/pdf/book?page=4&rect=0.1,0.2,0.3,0.4&quote=${longQuote}&alias=dead_pdf`;
    expect(Buffer.byteLength(nearLimitUri, 'utf8')).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(nearLimitUri, 'utf8')).toBeGreaterThan(1950);
    seedCard(db, 'c_budget', 'book');
    db.run(`UPDATE anki_cards SET extra_fields_json = ?1 WHERE id = 'c_budget'`, [JSON.stringify({
      _source_anchor: nearLimitUri,
    })]);
    const host = await createTestHost({ plugins: [review], provide: { storage } });
    hosts.push(host);
    const service = new DailySprintService(host.ctx);
    const plan = await service.buildDailySprintPlan({ spaceId: null, sprintBudgetMinutesOverride: 5, enableAiVariants: false });
    const card = plan.items.find(item => item.kind === 'fsrs_card' && item.ankiCardId === 'c_budget');
    expect(card?.kind).toBe('fsrs_card');
    if (card?.kind === 'fsrs_card') {
      const rebuilt = card.sourceAnchor?.anchorUri ?? '';
      expect(rebuilt).toContain('ds-anchor://v1/pdf/book?page=4&rect=0.1,0.2,0.3,0.4&quote=');
      expect(rebuilt).not.toContain('alias=');
      expect(Buffer.byteLength(rebuilt, 'utf8')).toBeLessThanOrEqual(2048);
    }
  });
});
