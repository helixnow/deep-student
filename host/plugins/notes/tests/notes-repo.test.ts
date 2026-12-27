import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { visibleNoteUnderscores } from '../../../../contracts/markdown-code.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { configureNotesRepository, extractNoteLinks, makeSearchSnippet, noteRepository } from '../repository/notes.ts';
import { malformedPropsTotal, propVectors } from '../repository/props.ts';
import { NoteDocumentError } from '../repository/errors.ts';
import { configureNotesLogger } from '../repository/log.ts';
import { backfillNoteLinksAtStartup } from '../src/note-links-backfill.ts';
import type { VfsNote } from '../api.ts';
import paths from '../../../platform/paths/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../index.ts';

type Host = Awaited<ReturnType<typeof createTestHost>>;
type Storage = ReturnType<typeof createStorageService>;

let host: Host;
let storage: Storage;

// One migrated database per file: repeated WAL migrations dominate the external
// volume and made per-test temp databases flaky. Each test starts from empty tables.
beforeAll(async () => {
  host = await createTestHost();
  storage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
  await storage.migrations.runAll();
  host.ctx.provide('storage', storage);
  host.ctx.provide('settings', createSettingsStore({
    db: () => storage.database('mistakes'), secureStore: () => null, isSensitiveKey: () => false,
  }));
  // R5 N4: the real L11 vfsRepo service, wired by the production notes plugin,
  // instead of a test copy of L11's resource/index SQL.
  await host.install(paths, vfsRepos, notes);
}, 120000);

afterAll(async () => {
  configureNotesRepository(null);
  await host.dispose();
  storage.dispose();
});

beforeEach(() => {
  const database = storage.database('vfs');
  database.exec(`PRAGMA foreign_keys=OFF;
    DELETE FROM vfs_anchor_edges;
    DELETE FROM note_document_revisions;
    DELETE FROM note_document_formats;
    DELETE FROM note_state;
    DELETE FROM note_learning_relations;
    DELETE FROM note_transfer_operations;
    DELETE FROM note_review_save_receipts;
    DELETE FROM note_review_save_operations;
    DELETE FROM note_links;
    DELETE FROM note_tags;
    DELETE FROM note_editor_lease_acks;
    DELETE FROM note_editor_write_grants;
    DELETE FROM note_editor_lease_notes;
    DELETE FROM note_editor_leases;
    DELETE FROM note_editor_participants;
    DELETE FROM folder_items;
    DELETE FROM folders;
    DELETE FROM notes;
    DELETE FROM vfs_index_segments;
    DELETE FROM vfs_index_units;
    DELETE FROM __lance_orphan_queue;
    DELETE FROM __change_log;
    DELETE FROM vfs_indexing_config;
    DELETE FROM resources;
    PRAGMA foreign_keys=ON;
    INSERT INTO notes_fts(notes_fts) VALUES('delete-all');`);
}, 30000);

function withNotes(run: (_host: Host, storage: Storage) => Promise<void> | void): Promise<void> | void {
  return run(host, storage);
}

function db(storage: Storage) {
  return storage.database('vfs');
}

function create(storage: Storage, title: string, content: string, tags: string[] = []): VfsNote {
  return noteRepository.createNote({ title, content, tags }, db(storage));
}

function createSimple(storage: Storage, title: string, content: string): VfsNote {
  return create(storage, title, content);
}

function countNoteResources(storage: Storage): number {
  return Number(db(storage).get<{ count: number }>("SELECT COUNT(*) AS count FROM resources WHERE type='note'")?.count ?? 0);
}

describe('note_repo', () => {
  it('test_create_note', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '测试笔记', '# 测试内容\n\n这是一个测试笔记。', ['测试', '数学']);
      expect(note.id).not.toBe('');
      expect(note.title).toBe('测试笔记');
      expect(note.tags).toEqual(['测试', '数学']);
      expect(note.isFavorite).toBe(false);
    });
  });

  it('test_get_note_content', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '测试笔记', '# 测试内容');
      expect(noteRepository.getNoteContent(note.id, db(storage))).toBe('# 测试内容');
    });
  });

  it('test_update_note_changes_resource_on_content_change', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '原始标题', '原始内容', ['v1']);
      const original = note.resourceId;
      const updated = noteRepository.updateNote(note.id, {
        content: '新内容', title: '新标题', tags: ['v2'],
      }, db(storage));
      expect(updated.resourceId).not.toBe(original);
      expect(updated.title).toBe('新标题');
      expect(updated.tags).toEqual(['v2']);
      expect(noteRepository.getNoteContent(note.id, db(storage))).toBe('新内容');
    });
  });

  it('test_update_note_keeps_resource_when_content_unchanged', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '标题', '内容');
      const updated = noteRepository.updateNote(note.id, { title: '新标题' }, db(storage));
      expect(updated.resourceId).toBe(note.resourceId);
      expect(updated.title).toBe('新标题');
      expect(noteRepository.getNoteContent(note.id, db(storage))).toBe('内容');
    });
  });

  it('test_soft_delete_and_restore', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '测试笔记', '内容');
      noteRepository.deleteNote(note.id, db(storage));
      expect(noteRepository.getNote(note.id, db(storage))).toBeNull();
      expect(noteRepository.getNoteIncludingDeleted(note.id, db(storage))?.deletedAt).not.toBeNull();
      noteRepository.restoreNote(note.id, db(storage));
      expect(noteRepository.getNote(note.id, db(storage))?.deletedAt).toBeNull();
    });
  });

  it('test_list_all_notes', async () => {
    await withNotes((_host, storage) => {
      create(storage, '数学笔记', '数学内容');
      create(storage, '物理笔记', '物理内容');
      expect(noteRepository.listNotes(null, 10, 0, db(storage))).toHaveLength(2);
    });
  });

  it('test_update_note_reclaims_old_resources', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '演进笔记', 'v1');
      for (const content of ['v2', 'v3', 'v4', 'v5']) {
        noteRepository.updateNote(note.id, { content }, db(storage));
      }
      expect(countNoteResources(storage)).toBe(1);
    });
  });

  it('test_search_notes_fts_and_like_fallback', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, 'Calculus Notes', 'The derivative measures instantaneous change. 微积分基础。');
      create(storage, 'Unrelated', 'nothing to see here');
      const hits = noteRepository.searchNotesWithSnippets('derivative', 10, db(storage));
      expect(hits).toHaveLength(1);
      expect(hits[0]![0].id).toBe(note.id);
      expect(hits[0]![1]).toContain('derivative');
      const chinese = noteRepository.searchNotesWithSnippets('微积分', 10, db(storage));
      expect(chinese).toHaveLength(1);
      expect(chinese[0]![0].id).toBe(note.id);
      expect(noteRepository.searchNotesWithSnippets('微积', 10, db(storage))).toHaveLength(1);
      const listed = noteRepository.listNotes('derivative', 10, 0, db(storage));
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe(note.id);
    });
  });

  it('short <3 char LIKE fallback ranks title matches ahead of newer body-only matches', async () => {
    await withNotes((_host, storage) => {
      const conn = db(storage);
      const titleHit = create(storage, 'AI Summary', 'unrelated content', ['study']);
      // Force bodyHit to have a strictly newer updated_at than titleHit.
      const bodyHit = create(storage, 'Unrelated Title', 'mentions AI later', ['study']);
      conn.run('UPDATE notes SET updated_at=?1 WHERE id=?2', ['2026-01-01T00:00:00.000Z', titleHit.id]);
      conn.run('UPDATE notes SET updated_at=?1 WHERE id=?2', ['2026-12-31T00:00:00.000Z', bodyHit.id]);

      expect(noteRepository.searchNotesWithSnippets('AI', 10, conn).map(([n]) => n.id))
        .toEqual([titleHit.id, bodyHit.id]);
      expect(noteRepository.listNotes('AI', 10, 0, conn).map(n => n.id))
        .toEqual([titleHit.id, bodyHit.id]);
      expect(noteRepository.searchNotesByTags('AI', ['study'], 10, conn).map(([n]) => n.id))
        .toEqual([titleHit.id, bodyHit.id]);
    });
  });

  it('test_fts_index_follows_soft_delete_and_restore', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, 'Quantum', 'superposition entanglement');
      noteRepository.deleteNote(note.id, db(storage));
      expect(noteRepository.searchNotesWithSnippets('entanglement', 10, db(storage))).toHaveLength(0);
      noteRepository.restoreNote(note.id, db(storage));
      expect(noteRepository.searchNotesWithSnippets('entanglement', 10, db(storage))).toHaveLength(1);
    });
  });

  it('test_fts_index_follows_content_update', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, 'Draft', 'original wording');
      noteRepository.updateNote(note.id, { content: 'revised phrasing' }, db(storage));
      expect(noteRepository.searchNotesWithSnippets('revised', 10, db(storage))).toHaveLength(1);
      expect(noteRepository.searchNotesWithSnippets('original wording', 10, db(storage))).toHaveLength(0);
    });
  });

  it('test_list_tags_uses_normalized_table', async () => {
    await withNotes((_host, storage) => {
      for (let index = 0; index < 3; index += 1) create(storage, `math ${index}`, 'x', ['数学']);
      const physics = create(storage, 'physics', 'y', ['物理', ' 数学 ']);
      const tags = noteRepository.listTags(10, db(storage));
      expect(tags[0]).toBe('数学');
      expect(tags).toContain('物理');
      noteRepository.deleteNote(physics.id, db(storage));
      expect(noteRepository.listTags(10, db(storage))).not.toContain('物理');
    });
  });

  it('test_purge_note_removes_all_owned_resources', async () => {
    await withNotes((_host, storage) => {
      const note = create(storage, '购物清单', '牛奶');
      noteRepository.updateNote(note.id, { content: '牛奶+面包' }, db(storage));
      noteRepository.purgeNote(note.id, db(storage));
      expect(countNoteResources(storage)).toBe(0);
    });
  });

  it('test_extract_note_links_syntax_matrix', () => {
    const content = '前言 [[目标笔记]] 中段 [[Target#Section|别名]]\n还有 [标签](note://note_abc123) 与空锚点 [[#local]] 结尾';
    const links = extractNoteLinks(content);
    expect(links).toHaveLength(3);
    expect(links[0]!.raw_target).toBe('目标笔记');
    expect(links[0]!.kind).toBe('wikilink');
    expect(links[0]!.heading).toBeNull();
    expect(links[0]!.alias).toBeNull();
    expect(links[1]!.raw_target).toBe('Target');
    expect(links[1]!.heading).toBe('Section');
    expect(links[1]!.alias).toBe('别名');
    expect(links[2]!.raw_target).toBe('note_abc123');
    expect(links[2]!.kind).toBe('noteref');
    expect(links[0]!.position).toBeLessThan(links[1]!.position);
    expect(links[1]!.position).toBeLessThan(links[2]!.position);
  });

  it('test_extract_note_links_skips_code_regions', () => {
    const content = '正文 [[真实链接]]\n```rust\nlet a = "[[代码里的假链接]]"; // note://note_fake1\n```\n行内 `[[行内代码假链接]]` 与 `note://note_fake2` 之后\n又一个 [[结尾链接]] 和 note://note_real9';
    expect(extractNoteLinks(content).map((link) => link.raw_target)).toEqual(['真实链接', '结尾链接', 'note_real9']);
    const unclosed = '开头 [[可见]]\n```\n[[被吞的]] note://note_x\n';
    expect(extractNoteLinks(unclosed).map((link) => link.raw_target)).toEqual(['可见']);
    const tilde = '~~~\n[[假]]\n~~~\n[[真]]';
    expect(extractNoteLinks(tilde).map((link) => link.raw_target)).toEqual(['真']);
    const dangling = '一个 ` 反引号 [[仍是链接]]';
    expect(extractNoteLinks(dangling).map((link) => link.raw_target)).toEqual(['仍是链接']);
  });

  it('keeps nested and indented code literal without excluding list or paragraph continuations', () => {
    const link = '[hello](ds-block://note/note_abc#blk_test) a\\_b';
    const code = [
      '    ' + link, '\t' + link,
      '> ~~~\n> ' + link + '\n> ~~~', '> ```\n> ' + link + '\n> ```',
      '`first\n' + link + '\nlast`',
      '- list\n\n      ' + link,
    ];
    for (const example of code) {
      const prefix = '中文📗\n\n' + example + '\n\n后文 ';
      expect(extractNoteLinks(prefix + link)).toEqual([
        { kind: 'noteref', alias: 'hello', raw_target: 'note_abc', heading: '^blk_test', position: Buffer.byteLength(prefix) },
      ]);
      expect(visibleNoteUnderscores(prefix + link)).toBe(prefix + link.replace('\\_', '_'));
    }
    for (const prefix of ['段落\n    ', '- 列表\n    ']) {
      expect(extractNoteLinks(prefix + link)).toMatchObject([{ position: Buffer.byteLength(prefix) }]);
      expect(visibleNoteUnderscores(prefix + link)).toBe(prefix + link.replace('\\_', '_'));
    }
  });

  it('indexes only real block links using rendered labels and UTF-8 offsets', () => {
    const url = 'ds-block://note/note_abc#blk_test';
    const prefix = '<!-- [示例](' + url + ') -->\n\n📗 见 ';
    const first = '[证据\\[1\\]](' + url + ' "title")';
    const second = '[**证据**](' + url + ')';
    expect(extractNoteLinks(prefix + first + ' 与 ' + second)).toMatchObject([
      { alias: '证据[1]', position: Buffer.byteLength(prefix) },
      { alias: '证据', position: Buffer.byteLength(prefix + first + ' 与 ') },
    ]);
  });

  it('test_make_search_snippet_utf8_boundaries', () => {
    const body = `${'汉'.repeat(300)}目标关键词${'字'.repeat(300)}`;
    const snippet = makeSearchSnippet(body, '目标关键词', 40)!;
    expect(snippet).toContain('目标关键词');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect([...snippet].length).toBeLessThanOrEqual(42);
    expect(makeSearchSnippet('短正文 emoji 🎯 结尾', '🎯', 160)).toBe('短正文 emoji 🎯 结尾');
    const truncated = makeSearchSnippet('a'.repeat(500), '不存在', 10)!;
    expect(truncated.endsWith('…')).toBe(true);
    expect(truncated.startsWith('…')).toBe(false);
  });

  it('test_title_and_tags_validation', async () => {
    await withNotes((_host, storage) => {
      expect(() => create(storage, '长'.repeat(501), 'x')).toThrow(NoteDocumentError);
      expect(() => create(storage, '第一行\n第二行', 'x')).toThrow(NoteDocumentError);
      expect(create(storage, 'a\tb', 'x').title).toBe('a\tb');
      expect(() => create(storage, '正常标题', 'x', ['t'.repeat(101)])).toThrow(NoteDocumentError);
    });
  });

  it('test_note_links_resolution_backlinks_and_unresolved', async () => {
    await withNotes((_host, storage) => {
      const target = createSimple(storage, '微积分基础', '目标正文');
      const sourceContent = `先看 [[微积分基础]]，再看 [[note://占位]] 之外的 note://${target.id}，最后 [[尚未创建的笔记]]`;
      const source = createSimple(storage, '复习计划', sourceContent);
      noteRepository.replaceNoteLinksFromContent(source.id, sourceContent, db(storage));
      const outgoing = noteRepository.outgoingLinksFor(source.id, db(storage));
      expect(outgoing.length).toBeGreaterThanOrEqual(3);
      const resolved = outgoing.filter((link) => link.resolved);
      expect(resolved).toHaveLength(2);
      expect(resolved.every((link) => link.targetId === target.id)).toBe(true);
      const backlinks = noteRepository.backlinksFor(target.id, db(storage));
      expect(backlinks).toHaveLength(2);
      expect(backlinks.every((link) => link.sourceId === source.id)).toBe(true);
      expect(noteRepository.unresolvedLinks(50, db(storage)).some((link) => link.sourceId === source.id && link.targetTitle === '尚未创建的笔记')).toBe(true);
      const late = createSimple(storage, '尚未创建的笔记', 'later');
      expect(noteRepository.outgoingLinksFor(source.id, db(storage)).some((link) => link.targetId === late.id)).toBe(true);
    });
  });

  it('keeps block links in the graph across source edits, target renames and rebuilds', async () => {
    await withNotes((_host, storage) => {
      const conn = db(storage);
      const target = createSimple(storage, 'Observation', 'body');
      const link = `[数据](ds-block://note/${target.id}#blk_section)`;
      const prefix = '📎 来源：';
      const body = [prefix + link, '`' + link + '`', '\\' + link, '!' + link,
        '[invalid](ds-block://note/bad#_invalid)', '```', link, '```'].join('\n');
      const source = createSimple(storage, 'Draft', '');
      noteRepository.updateNote(source.id, { content: body }, conn);
      noteRepository.updateNote(target.id, { title: 'Edited observation' }, conn);
      const verify = () => {
        const row = { alias: '数据', position: Buffer.byteLength(prefix), heading: '^blk_section' };
        expect(noteRepository.outgoingLinksFor(source.id, conn)).toMatchObject([
          { ...row, targetId: target.id, targetTitle: 'Edited observation', resolved: true, linkType: 'noteref' },
        ]);
        expect(noteRepository.backlinksFor(target.id, conn)).toMatchObject([{ ...row, sourceId: source.id }]);
      };
      verify();
      noteRepository.rebuildNoteLinks(1);
      verify();
      noteRepository.purgeNote(target.id, conn);
      createSimple(storage, target.id, 'collision');
      expect(noteRepository.outgoingLinksFor(source.id, conn)).toMatchObject([{ targetId: null, resolved: false }]);
    });
  });

  it('test_note_links_purge_target_downgrades_to_unresolved', async () => {
    await withNotes((_host, storage) => {
      const target = createSimple(storage, 'Quantum', 'body');
      const source = createSimple(storage, 'Index', 'see [[Quantum]]');
      noteRepository.replaceNoteLinksFromContent(source.id, 'see [[Quantum]]', db(storage));
      noteRepository.purgeNote(target.id, db(storage));
      const outgoing = noteRepository.outgoingLinksFor(source.id, db(storage));
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0]!.resolved).toBe(false);
      expect(outgoing[0]!.targetId).toBeNull();
      noteRepository.purgeNote(source.id, db(storage));
      expect(Number(db(storage).get<{ count: number }>('SELECT COUNT(*) AS count FROM note_links WHERE source_id=?1', [source.id])?.count)).toBe(0);
    });
  });

  it('keeps purged note IDs unresolved while a title link finds the replacement in either arrival order', async () => {
    await withNotes((_host, storage) => {
      const conn = db(storage);
      const original = createSimple(storage, '古文', '原文');
      const source = createSimple(storage, '学习单', `直达 note://${original.id} 与 [[古文]]`);
      noteRepository.purgeNote(original.id, conn);
      const replacement = createSimple(storage, '古文', '新建');
      const sameIdTitle = createSimple(storage, original.id, '与原 ID 同名');
      const uriTitle = createSimple(storage, `note://${original.id}`, '与原 URI 同名');
      const verify = () => {
        expect(noteRepository.outgoingLinksFor(source.id, conn)).toMatchObject([
          { linkType: 'noteref', targetId: null, targetTitle: original.id, resolved: false },
          { linkType: 'wikilink', targetId: replacement.id, resolved: true },
        ]);
        expect(noteRepository.unresolvedLinks(50, conn).map((link) => link.targetTitle)).toEqual([original.id]);
        expect(noteRepository.backlinksFor(replacement.id, conn)).toHaveLength(1);
        expect(noteRepository.backlinksFor(sameIdTitle.id, conn)).toHaveLength(0);
        expect(noteRepository.backlinksFor(uriTitle.id, conn)).toHaveLength(0);
      };
      verify();
      // A peer can receive the replacement before the old owner's DELETE,
      // which clears the pointer after the title trigger has already fired.
      conn.run('UPDATE note_links SET target_id=NULL WHERE source_id=?1', [source.id]);
      verify();
      noteRepository.rebuildNoteLinks(1);
      verify();
    });
  });

  it('repairs old note:// pointers on a restored, already backfilled index without reassigning renamed title links', async () => {
    await withNotes((_host, storage) => {
      const conn = db(storage);
      const lower = 'note_case123456';
      const upper = 'note_CaSe123456';
      noteRepository.createNoteWithConn(conn, { title: '古文', content: '原文' }, lower);
      const content = `引用 [[note://${upper}#章节|大写]] 另见 note://${lower} 和 [[古文]]`;
      const source = createSimple(storage, '收藏', content);
      expect(noteRepository.backfillNoteLinksOnce(1)).toBe(true);
      conn.run(`UPDATE note_links SET target_title='古文',target_title_norm='古文',target_id=?1
        WHERE source_id=?2 AND link_type='noteref'`, [lower, source.id]);
      conn.run(`UPDATE notes SET title='已改名' WHERE id=?1`, [lower]);
      const replacement = createSimple(storage, '古文', '新目标');
      const pending = () => conn.get('SELECT COUNT(*) AS n FROM __change_log WHERE sync_version=0');
      const before = pending();
      expect(backfillNoteLinksAtStartup()).toBe(false);
      expect(pending()).toEqual(before);
      expect(noteRepository.getNoteContent(source.id, conn)).toBe(content);
      expect(noteRepository.outgoingLinksFor(source.id, conn)).toMatchObject([
        { targetId: null, targetTitle: upper, heading: '章节', alias: '大写', resolved: false },
        { targetId: lower, resolved: true },
        { targetId: lower, resolved: true },
      ]);
      expect(noteRepository.backlinksFor(replacement.id, conn)).toHaveLength(0);
      noteRepository.createNoteWithConn(conn, { title: '另一个目标', content: '后来者' }, upper);
      expect(noteRepository.outgoingLinksFor(source.id, conn).map((link) => link.targetId)).toEqual([upper, lower, lower]);
      expect(noteRepository.backlinksFor(upper, conn)).toMatchObject([{ sourceId: source.id, alias: '大写' }]);
      expect(noteRepository.backlinksFor(lower, conn)).toHaveLength(2);
      expect(noteRepository.unresolvedLinks(50, conn)).toHaveLength(0);
    });
  });

  it('recovers case-sensitive autocomplete IDs from legacy title pointers, including trashed sources', async () => {
    const conn = db(storage);
    const lower = 'note_case123456';
    const upper = 'note_CaSe123456';
    const existing = noteRepository.createNoteWithConn(conn, { title: 'Chapter', content: '正文' }, lower);
    const body = `🧩 [[${upper}#Scope|Chapter]] [[${lower}]] [[Chapter]] [原文](note://${lower}#Intro)`;
    const sources = [createSimple(storage, 'source', body), createSimple(storage, 'trashed', body)];
    noteRepository.deleteNote(sources[1]!.id, conn);
    // Old clients persisted only the resolved title and ID in the link graph.
    host.ctx.vfsRepo.noteOwnerWrites!.markNoteLinksBackfillDoneWithConn(conn, Date.now());
    conn.run(`UPDATE note_links SET target_title='Chapter', target_title_norm='chapter',
      target_id=?1, heading=NULL, alias=NULL`, [lower]);
    noteRepository.updateNote(existing.id, { title: 'Renamed' }, conn);
    const namesake = createSimple(storage, 'Chapter', 'other');
    const pending = () => conn.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0');
    const before = pending();
    expect(backfillNoteLinksAtStartup()).toBe(false);
    expect(pending()).toEqual(before);
    noteRepository.restoreNote(sources[1]!.id, conn);
    for (const source of sources) {
      await expect(host.invoke('notes_get_outgoing_links', { noteId: source.id })).resolves.toMatchObject([
        { targetId: null, targetTitle: upper, heading: 'Scope', alias: 'Chapter', resolved: false },
        { targetId: lower, resolved: true },
        { targetId: lower, resolved: true },
        { targetId: lower, alias: '原文', heading: 'Intro', resolved: true },
      ]);
      expect(noteRepository.getNoteContent(source.id, conn)).toBe(body);
    }
    expect(noteRepository.backlinksFor(namesake.id, conn)).toHaveLength(0);
    noteRepository.createNoteWithConn(conn, { title: 'Other', content: '迟到' }, upper);
    expect(noteRepository.backlinksFor(upper, conn)).toHaveLength(2);
    expect(noteRepository.backlinksFor(lower, conn)).toHaveLength(6);
    expect(backfillNoteLinksAtStartup()).toBe(false);
    await host.invoke('notes_rebuild_links', { batchSize: 1 });
    for (const source of sources) {
      expect(noteRepository.outgoingLinksFor(source.id, conn).map((row) => row.targetId))
        .toEqual([upper, lower, namesake.id, lower]);
    }
  });

  it('uses the same owner for late aliases in outgoing, reverse and unresolved results before rebuilding', async () => {
    const conn = db(storage);
    const source = createSimple(storage, 'source', '[[LA#Introduction]] [[线代]]');
    const later = noteRepository.createNoteWithConn(conn, {
      title: 'Linear Algebra', content: '英语', props: { aliases: 'LA, 线代' },
    }, 'note_z');
    const first = noteRepository.createNoteWithConn(conn, {
      title: '线性代数', content: '中文', props: { aliases: '线代' },
    }, 'note_a');
    for (const rebuild of [false, true]) {
      if (rebuild) await host.invoke('notes_rebuild_links', { batchSize: 1 });
      await expect(host.invoke('notes_get_outgoing_links', { noteId: source.id })).resolves.toMatchObject([
        { targetId: later.id, resolved: true, heading: 'Introduction' },
        { targetId: first.id, resolved: true },
      ]);
      expect(noteRepository.backlinksFor(first.id, conn)).toHaveLength(1);
      expect(noteRepository.backlinksFor(later.id, conn)).toHaveLength(1);
      expect(noteRepository.unresolvedLinks(10, conn)).toEqual([]);
    }
  });

  it('re-evaluates aliases after editing properties, removing them and undoing removal without touching the source', async () => {
    const conn = db(storage);
    const target = noteRepository.createNoteWithConn(conn, {
      title: '线性代数', content: 'x', props: { alias: 'LA；线代' },
    }, 'note_b');
    const source = createSimple(storage, 'source', '[[la#Intro|课程]] [[线代]] [[zzz]]');
    const check = async (id: string | null) => {
      await expect(host.invoke('notes_get_outgoing_links', { noteId: source.id })).resolves.toMatchObject([
        { targetId: id, heading: 'Intro', alias: '课程' }, { targetId: id }, { targetId: null },
      ]);
      await expect(host.invoke('notes_get_backlinks', { noteId: target.id })).resolves.toHaveLength(id ? 2 : 0);
      expect(noteRepository.unresolvedLinks(1, conn).map((row) => row.targetTitle)).toEqual([id ? 'zzz' : 'la']);
    };
    await check(target.id);
    noteRepository.setNoteProps(target.id, {}, conn);
    await check(null);
    noteRepository.setNoteProps(target.id, { aliases: '["LA","线代"]' }, conn);
    await check(target.id);
    const exact = createSimple(storage, 'LA', '优先精确标题');
    await expect(host.invoke('notes_get_outgoing_links', { noteId: source.id })).resolves.toMatchObject([
      { targetId: exact.id }, { targetId: target.id }, { targetId: null },
    ]);
    await expect(host.invoke('notes_get_backlinks', { noteId: exact.id })).resolves.toHaveLength(1);
    expect(noteRepository.getNoteContent(source.id, conn)).toBe('[[la#Intro|课程]] [[线代]] [[zzz]]');
  });

  it('tracks late and moved qualified links with stable ID and title links across rebuilds', async () => {
    const conn = db(storage);
    const folders = host.ctx.vfsRepo.folders;
    for (const title of ['A', 'B']) {
      folders.createFolder(conn, {
        id: 'fld_' + title, title, sortOrder: 0, isExpanded: true, isFavorite: false, createdAt: 1, updatedAt: 1,
      });
    }
    const target = noteRepository.createNoteInFolder({ title: '讲义', content: 'x' }, 'fld_A', conn, 'note_CaSe123456');
    const source = createSimple(storage, 'source', '[[/A/讲义.md#段落]] [[B/讲义]] [[讲义]] [[note_CaSe123456|讲义]]');
    const check = async (inA: boolean) => {
      const active = { targetId: target.id, resolved: true };
      const missing = { targetId: null, resolved: false };
      await expect(host.invoke('notes_get_outgoing_links', { noteId: source.id })).resolves.toMatchObject([
        inA ? active : missing, inA ? missing : active, active, active,
      ]);
      await expect(host.invoke('notes_get_backlinks', { noteId: target.id })).resolves.toHaveLength(3);
      expect(noteRepository.unresolvedLinks(10, conn).map((row) => row.targetTitle))
        .toEqual([inA ? 'B/讲义' : '/A/讲义.md']);
    };
    await check(true);
    folders.moveItemByItemId(conn, 'note', target.id, 'fld_B');
    await check(false);
    await host.invoke('notes_rebuild_links', { batchSize: 1 });
    await check(false);
    folders.moveItemByItemId(conn, 'note', target.id, 'fld_A');
    await check(true);
  });

  it('keeps excerpt backlinks with the accepted document through conflicts, copies and history', async () => {
    const conn = db(storage);
    const target = createSimple(storage, 'Review', 'Definitions');
    const source = createSimple(storage, 'Week 1', '[[Review]]');
    const pdf = 'ds-anchor://v1/pdf/optics?page=7&rect=0.1,0.2,0.3,0.4&quote=Bright%20bands';
    const media = 'ds-anchor://v1/media/lesson?t=3598000&end=3599800&quote=Variance';
    const cite = (uri: string) => '> — [Source](' + uri.replaceAll('&', '\\&') + ')';
    const body = ['[[Review]]', cite(pdf), cite(media), cite(media)].join('\n\n');
    const bySource = (id: string) => host.ctx.vfsRepo.studySpaces
      .queryAnchorEdgesByTarget(conn, ['optics', 'lesson']).filter(edge => edge.sourceResourceId === id)
      .sort((a, b) => b.targetKind.localeCompare(a.targetKind));
    const [original] = (await host.invoke<{ items: { version_id: string }[] }>(
      'notes_history_list', { noteId: source.id })).items;
    const saved = noteRepository.updateNote(source.id, { content: body, expectedUpdatedAt: source.updatedAt }, conn);
    expect(bySource(source.id)).toMatchObject([
      { targetPage: 7, targetAnchorUri: pdf, targetRect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
      { targetStartMs: 3598000, targetEndMs: 3599800, targetAnchorUri: media, sourceLabel: 'Variance' },
    ]);
    expect(noteRepository.backlinksFor(target.id, conn)).toHaveLength(1);
    const before = bySource(source.id);
    expect(() => noteRepository.updateNote(source.id, {
      content: 'Stale', expectedUpdatedAt: source.updatedAt,
    }, conn)).toThrow();
    expect(bySource(source.id)).toEqual(before);
    const copy = createSimple(storage, 'Copy', body);
    await host.invoke('notes_history_restore_current', {
      noteId: source.id, versionId: original!.version_id, expectedUpdatedAt: saved.updatedAt,
    });
    expect(bySource(source.id)).toEqual([]);
    expect(bySource(copy.id)).toHaveLength(2);
    noteRepository.deleteNoteWithFolderItem(copy.id, conn);
    expect(bySource(copy.id)).toEqual([]);
    noteRepository.restoreNote(copy.id, conn);
    expect(bySource(copy.id)).toHaveLength(2);
    noteRepository.deleteNote(copy.id, conn);
    noteRepository.purgeNote(copy.id, conn);
    expect(conn.pluck('SELECT count(*) FROM vfs_anchor_edges WHERE source_resource_id=?1', [copy.id])).toBe(0);
  });

  it('updates only quoted excerpt edges and rolls them back with the body', () => {
    const conn = db(storage);
    const spaces = host.ctx.vfsRepo.studySpaces;
    const media = 'ds-anchor://v1/media/recording?t=1000';
    const quote = '> — [Listen](' + media + ')';
    const examples = [
      '~~~md', quote, '~~~', '', '`' + quote + '`', '', '[Unrelated](' + media + ')',
      '', '> — [Invalid](ds-anchor://v1/media/recording?t=-1)',
    ].join('\n');
    const source = createSimple(storage, 'Examples', examples);
    const find = () => spaces.queryAnchorEdgesByTarget(conn, ['recording'])
      .filter(edge => edge.sourceResourceId === source.id);
    expect(find()).toEqual([]);
    spaces.upsertAnchorEdges(conn, [{
      sourceKind: 'note', sourceResourceId: source.id, sourceSubId: 'manual',
      targetAnchor: { kind: 'media', resourceId: 'recording', startMs: 1000 },
    }]);
    const manual = find();
    const active = examples + '\n\n' + quote;
    noteRepository.updateNote(source.id, { content: active }, conn);
    expect(find()).toHaveLength(2);
    const both = find();
    noteRepository.updateNote(source.id, { content: active + '\n\nSummary.' }, conn);
    expect(find()).toEqual(both);
    conn.exec(`CREATE TEMP TRIGGER reject_cleanup BEFORE DELETE ON vfs_anchor_edges
      BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`);
    try {
      expect(() => noteRepository.updateNote(source.id, { content: examples }, conn)).toThrow();
    } finally {
      conn.exec('DROP TRIGGER reject_cleanup');
    }
    expect(noteRepository.getNoteContent(source.id, conn)).toBe(active + '\n\nSummary.');
    expect(find()).toEqual(both);
    noteRepository.updateNote(source.id, { content: examples }, conn);
    expect(find()).toEqual(manual);
  });

  it('preserves handout sections, legacy parenthesized links and explicit IDs sharing the prefix', () => {
    const conn = db(storage);
    const spaces = host.ctx.vfsRepo.studySpaces;
    const url = 'ds-anchor://v1/media/talk?t=42&quote=Part(1)';
    const quote = '> — [Part](ds-anchor://v1/media/talk?t=42&quote=Part%281%29)';
    const rows = (id: string) => spaces.queryAnchorEdgesByTarget(conn, ['talk'])
      .filter(edge => edge.sourceResourceId === id);
    const legacy = createSimple(storage, 'Previous', 'Body');
    spaces.upsertAnchorEdges(conn, [{
      sourceKind: 'note', sourceResourceId: legacy.id, targetAnchorUri: url,
      targetKind: 'media', targetResourceId: 'talk', targetStartMs: 42,
    }]);
    const old = rows(legacy.id);
    noteRepository.updateNote(legacy.id, { content: quote }, conn);
    expect(rows(legacy.id)).toEqual(old);
    noteRepository.updateNote(legacy.id, { content: 'Body' }, conn);
    expect(rows(legacy.id)).toEqual(old);
    const handout = createSimple(storage, 'Handout', '## Intro\n\n' + quote);
    expect(rows(handout.id)).toHaveLength(1);
    spaces.upsertAnchorEdges(conn, [{
      sourceKind: 'note', sourceResourceId: handout.id, sourceSubId: 'sec_3',
      sourceAnchor: { kind: 'note', resourceId: handout.id, heading: 'Intro' },
      targetKind: 'media', targetResourceId: 'talk', targetStartMs: 42, targetAnchorUri: url,
    }]);
    expect(rows(handout.id).map(edge => edge.sourceSubId)).toEqual(['sec_3']);
    noteRepository.updateNote(handout.id, { content: '## Intro\n\n' + quote + '\n\nEnd' }, conn);
    expect(rows(handout.id).map(edge => edge.sourceSubId)).toEqual(['sec_3']);
    const manual = createSimple(storage, 'Record', quote);
    spaces.upsertAnchorEdges(conn, [{
      edgeId: 'edge_note_excerpt_manual', sourceKind: 'note', sourceResourceId: manual.id,
      targetAnchor: { kind: 'media', resourceId: 'talk', startMs: 1000 },
    }]);
    noteRepository.deleteNote(manual.id, conn);
    expect(rows(manual.id).map(edge => edge.edgeId)).toEqual(['edge_note_excerpt_manual']);
    noteRepository.restoreNote(manual.id, conn);
    expect(rows(manual.id)).toHaveLength(2);
  });

  it('finds file and resource aliases without priming a reader or duplicating target rows', () => {
    const conn = db(storage);
    conn.exec('SAVEPOINT excerpt_alias');
    try {
      const file = host.ctx.vfsRepo.files.createFile(conn, 'a'.repeat(64), 'Plot.pdf', 128, 'pdf');
      const link = (id: string, alias: string) => '> — [Plot](ds-anchor://v1/pdf/' + id + '?page=1&alias=' + alias + ')';
      const forward = createSimple(storage, 'By file', link(file.id, file.resourceId!));
      const reverse = createSimple(storage, 'By resource', link(file.resourceId!, file.id));
      const other = createSimple(storage, 'Other', link(file.id, 'other'));
      const read = (...ids: string[]) => host.ctx.vfsRepo.studySpaces.queryAnchorEdgesByTarget(conn, ids, 'pdf')
        .map(edge => edge.sourceResourceId).sort();
      expect(read(file.resourceId!)).toEqual([forward.id, reverse.id].sort());
      expect(read(file.id)).toEqual([forward.id, reverse.id, other.id].sort());
      expect(read(file.id, file.resourceId!)).toEqual([forward.id, reverse.id, other.id].sort());
      noteRepository.deleteNote(forward.id, conn);
      expect(read(file.resourceId!)).toEqual([reverse.id]);
    } finally {
      conn.exec('ROLLBACK TO excerpt_alias; RELEASE excerpt_alias');
    }
  });

  it('refreshes a changed citation label, even when its destination is unchanged', () => {
    const conn = db(storage);
    const quote = '> — [Listen](ds-anchor://v1/media/course?t=0)';
    const source = createSimple(storage, 'Labels', quote);
    const read = () => host.ctx.vfsRepo.studySpaces.queryAnchorEdgesByTarget(conn, ['course'])
      .find(edge => edge.sourceResourceId === source.id)!;
    const initial = read();
    expect(initial.sourceLabel).toBe('Listen');
    noteRepository.updateNote(source.id, { content: quote.replace('Listen', 'Lecture') }, conn);
    expect(read()).toMatchObject({ sourceLabel: 'Lecture', edgeId: initial.edgeId, createdAt: initial.createdAt });
  });

  it('test_rebuild_note_links_and_unlinked_mentions', async () => {
    await withNotes((_host, storage) => {
      const hub = createSimple(storage, '知识中枢', 'hub body');
      const linked = createSimple(storage, '已链接', '指向 [[知识中枢]] 的笔记');
      const mentioning = createSimple(storage, '只提及', '正文提到了知识中枢但没有加链接');
      createSimple(storage, '无关', 'nothing here');
      const rebuilt = noteRepository.rebuildNoteLinks(2);
      expect(rebuilt.noteCount).toBe(4);
      expect(rebuilt.linkCount).toBeGreaterThanOrEqual(1);
      const backlinks = noteRepository.backlinksFor(hub.id, db(storage));
      expect(backlinks).toHaveLength(1);
      expect(backlinks[0]!.sourceId).toBe(linked.id);
      const ids = noteRepository.unlinkedMentionCandidates(hub.id, 10, db(storage)).map(([note]) => note.id);
      expect(ids).toContain(mentioning.id);
      expect(ids).not.toContain(linked.id);
      expect(ids).not.toContain(hub.id);
    });
  });

  it('test_create_note_maintains_links_in_repo_layer', async () => {
    await withNotes((_host, storage) => {
      const target = createSimple(storage, '目标笔记', 'target body');
      const source = createSimple(storage, '来源笔记', `参考 [[目标笔记]] 与 note://${target.id}`);
      const outgoing = noteRepository.outgoingLinksFor(source.id, db(storage));
      expect(outgoing).toHaveLength(2);
      expect(outgoing.every((link) => link.resolved && link.targetId === target.id)).toBe(true);
      const backlinks = noteRepository.backlinksFor(target.id, db(storage));
      expect(backlinks).toHaveLength(2);
      // X6-AP-0356: note_repo.rs:3816 checks identity, not just backlink count.
      expect(backlinks.every((link) => link.sourceId === source.id)).toBe(true);
    });
  });

  it('test_update_note_refreshes_links_in_repo_layer', async () => {
    await withNotes((_host, storage) => {
      const alpha = createSimple(storage, 'Alpha', 'a');
      const beta = createSimple(storage, 'Beta', 'b');
      const source = createSimple(storage, '来源', '见 [[Alpha]]');
      noteRepository.updateNote(source.id, { content: '改为 [[Beta]]' }, db(storage));
      const outgoing = noteRepository.outgoingLinksFor(source.id, db(storage));
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0]!.targetId).toBe(beta.id);
      expect(noteRepository.backlinksFor(alpha.id, db(storage))).toHaveLength(0);
    });
  });

  it('test_update_note_unchanged_content_and_title_only_skip_link_refresh', async () => {
    await withNotes((_host, storage) => {
      createSimple(storage, 'Alpha', 'a');
      const content = '见 [[Alpha]]';
      const source = createSimple(storage, '来源', content);
      const clear = () => db(storage).run('DELETE FROM note_links WHERE source_id=?1', [source.id]);
      clear();
      noteRepository.updateNote(source.id, { content }, db(storage));
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(0);
      noteRepository.updateNote(source.id, { title: '来源改名' }, db(storage));
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(0);
      noteRepository.updateNote(source.id, { content: '还是见 [[Alpha]] 但内容变了' }, db(storage));
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(1);
    });
  });

  it('test_soft_delete_and_restore_preserve_outgoing_links', async () => {
    await withNotes((_host, storage) => {
      const target = createSimple(storage, '被引用', 't');
      const source = createSimple(storage, '引用者', '见 [[被引用]]');
      noteRepository.deleteNote(source.id, db(storage));
      expect(Number(db(storage).get<{ count: number }>('SELECT COUNT(*) AS count FROM note_links WHERE source_id=?1', [source.id])?.count)).toBe(1);
      noteRepository.restoreNote(source.id, db(storage));
      const outgoing = noteRepository.outgoingLinksFor(source.id, db(storage));
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0]!.targetId).toBe(target.id);
    });
  });

  it('recovers missing block rows once, including block-only and trashed notes, without rebinding titles', () => {
    const conn = db(storage);
    const target = createSimple(storage, 'Original', 'body');
    const block = `[normal\\_reading.pdf](ds-block://note/${target.id}#blk_data)`;
    const only = createSimple(storage, 'Block only', block);
    const mixed = createSimple(storage, 'Mixed', '[[Original]]\n\n' + block);
    const trash = createSimple(storage, 'Trashed', block);
    createSimple(storage, 'Code', '> ~~~\n> ' + block + '\n> ~~~');
    noteRepository.deleteNote(trash.id, conn);
    noteRepository.updateNote(target.id, { title: 'Renamed' }, conn);
    const namesake = createSimple(storage, 'Original', 'new body');
    const owner = host.ctx.vfsRepo.noteOwnerWrites!;
    owner.markNoteLinksBackfillDoneWithConn(conn, Date.now());
    owner.markNoteLinkIdentityRepairDoneWithConn(conn, Date.now());
    conn.run("DELETE FROM note_links WHERE link_type='noteref'");
    const pending = () => conn.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0');
    const before = pending();
    conn.exec(`CREATE TRIGGER fail_block_repair BEFORE INSERT ON note_links
      WHEN NEW.heading='^blk_data' BEGIN SELECT RAISE(ABORT, 'block repair failed'); END`);
    try {
      expect(() => noteRepository.backfillNoteLinksOnce(1)).toThrow('block repair failed');
      expect(owner.isNoteLinkIdentityRepairDoneWithConn(conn, 'blocks')).toBe(false);
    } finally { conn.exec('DROP TRIGGER fail_block_repair'); }
    expect(noteRepository.backfillNoteLinksOnce(1)).toBe(false);
    expect(pending()).toEqual(before);
    expect(noteRepository.backlinksFor(namesake.id, conn)).toEqual([]);
    expect(noteRepository.backlinksFor(target.id, conn)).toHaveLength(3);
    expect(noteRepository.outgoingLinksFor(mixed.id, conn)).toMatchObject([
      { targetId: target.id, linkType: 'wikilink' },
      { targetId: target.id, linkType: 'noteref', alias: 'normal_reading.pdf', heading: '^blk_data' },
    ]);
    noteRepository.restoreNote(trash.id, conn);
    expect(noteRepository.backlinksFor(target.id, conn)).toHaveLength(4);
    expect(noteRepository.getNoteContent(only.id, conn)).toBe(block);
    conn.run('DELETE FROM note_links WHERE source_id=?1', [only.id]);
    expect(noteRepository.backfillNoteLinksOnce(1)).toBe(false);
    expect(noteRepository.outgoingLinksFor(only.id, conn)).toEqual([]);
  });

  it('test_backfill_note_links_once_flag_and_retry_semantics', async () => {
    await withNotes((_host, storage) => {
      createSimple(storage, '枢纽', 'hub');
      const source = createSimple(storage, '来源', '见 [[枢纽]]');
      db(storage).run('DELETE FROM note_links', []);
      expect(noteRepository.backfillNoteLinksOnce(100)).toBe(true);
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(1);
      db(storage).run('DELETE FROM note_links', []);
      expect(noteRepository.backfillNoteLinksOnce(100)).toBe(false);
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(0);
    });
  });

  // The startup sweep (startup-sweep.test.ts) calls this last, under the DeletePropagation permit.
  it('test_startup_note_links_backfill_runs_once_in_batches_of_500', async () => {
    await withNotes((_host, storage) => {
      createSimple(storage, '枢纽', 'hub');
      const source = createSimple(storage, '来源', '见 [[枢纽]]');
      db(storage).run('DELETE FROM note_links', []);
      const backfill = vi.spyOn(noteRepository, 'backfillNoteLinksOnce');
      try {
        expect(backfillNoteLinksAtStartup()).toBe(true);
        expect(backfill).toHaveBeenCalledTimes(1);
        expect(backfill).toHaveBeenCalledWith(500);
      } finally {
        backfill.mockRestore();
      }
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(1);
      expect(db(storage).get<{ value: string }>(
        "SELECT value FROM vfs_indexing_config WHERE key='maintenance.note_links_backfill_done'")?.value).toBe('true');
    });
  });

  it('test_startup_note_links_backfill_failure_warns_and_retries_next_launch', async () => {
    await withNotes((_host, storage) => {
      createSimple(storage, '枢纽', 'hub');
      const source = createSimple(storage, '来源', '见 [[枢纽]]');
      db(storage).run('DELETE FROM note_links', []);
      const warnings: string[] = [];
      configureNotesLogger({ error() {}, warn: (message) => warnings.push(message), info() {}, debug() {} });
      const backfill = vi.spyOn(noteRepository, 'backfillNoteLinksOnce')
        .mockImplementationOnce(() => { throw new Error('disk I/O error'); });
      try {
        expect(() => backfillNoteLinksAtStartup()).not.toThrow();
      } finally {
        backfill.mockRestore();
        configureNotesLogger(host.ctx.logger('notes'));
      }
      expect(warnings).toEqual(['[AppSetup] Note links backfill failed (will retry next launch): disk I/O error']);
      expect(db(storage).get<{ value: string }>(
        "SELECT value FROM vfs_indexing_config WHERE key='maintenance.note_links_backfill_done'")).toBeUndefined();
      expect(backfillNoteLinksAtStartup()).toBe(true);
      expect(noteRepository.outgoingLinksFor(source.id, db(storage))).toHaveLength(1);
    });
  });

  it('test_search_notes_by_tags_with_snippets_exact_and_keyword', async () => {
    await withNotes((_host, storage) => {
      create(storage, 'math note', 'derivative rules', ['math', 'study']);
      create(storage, 'math2 note', 'unrelated', ['math2']);
      let hits = noteRepository.searchNotesByTags(null, ['math'], 10, db(storage));
      expect(hits).toHaveLength(1);
      expect(hits[0]![0].title).toBe('math note');
      hits = noteRepository.searchNotesByTags('derivative', ['math', 'study'], 10, db(storage));
      expect(hits).toHaveLength(1);
      expect(hits[0]![1]).toContain('derivative');
      expect(noteRepository.searchNotesByTags('nonexistent', ['math'], 10, db(storage))).toHaveLength(0);
      expect(noteRepository.noteIdsWithAllTags(['math', 'study'], db(storage))).toHaveLength(1);
    });
  });

  it('test_search_note_titles_prefers_prefix', async () => {
    await withNotes((_host, storage) => {
      createSimple(storage, '线性代数', 'a');
      createSimple(storage, '高等线性代数进阶', 'b');
      createSimple(storage, '别的', 'c');
      const hits = noteRepository.searchNoteTitles('线性代数', 10, db(storage));
      expect(hits).toHaveLength(2);
      expect(hits[0]!.title).toBe('线性代数');
    });
  });

  it('test_set_note_props_roundtrip_and_updated_at', async () => {
    await withNotes((_host, storage) => {
      const note = createSimple(storage, '属性宿主', '正文');
      expect(note.props).toBeNull();
      const updated = noteRepository.setNoteProps(note.id, { ' status ': 'in progress', priority: 2, pinned: true }, db(storage));
      const props = updated.props as Record<string, unknown>;
      expect(props.status).toBe('in progress');
      expect(props.priority).toBe(2);
      expect(props.pinned).toBe(true);
      expect(updated.updatedAt > note.updatedAt).toBe(true);
      expect(noteRepository.getNote(note.id, db(storage))!.props).toEqual(updated.props);
      expect(noteRepository.listNotes(null, 10, 0, db(storage))[0]!.props).toEqual(updated.props);
      const replaced = noteRepository.setNoteProps(note.id, { status: 'done' }, db(storage));
      expect((replaced.props as Record<string, unknown>).priority).toBeUndefined();
      const cleared = noteRepository.setNoteProps(note.id, {}, db(storage));
      expect(cleared.props).toBeNull();
      expect(noteRepository.getNote(note.id, db(storage))!.props).toBeNull();
    });
  });

  it('test_set_note_props_validation', async () => {
    await withNotes((_host, storage) => {
      const note = createSimple(storage, '属性校验', '正文');
      const bad = (props: unknown) => () => noteRepository.setNoteProps(note.id, props, db(storage));
      expect(bad([1, 2])).toThrow(NoteDocumentError);
      expect(bad({ Tags: 'x' })).toThrow(NoteDocumentError);
      expect(bad({ '  ': 'x' })).toThrow(NoteDocumentError);
      expect(bad({ meta: { nested: true } })).toThrow(NoteDocumentError);
      expect(bad({ ' Status ': 'draft', status: 'done' })).toThrow(NoteDocumentError);
      expect(bad({ key: 'v'.repeat(513) })).toThrow(NoteDocumentError);
      const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, 'v']));
      expect(bad(tooMany)).toThrow(NoteDocumentError);
      expect(noteRepository.getNote(note.id, db(storage))!.props).toBeNull();
    });
  });

  it('test_update_note_metadata_is_atomic_and_honors_occ', async () => {
    await withNotes((_host, storage) => {
      const note = createSimple(storage, '原标题', '正文');
      const updated = noteRepository.updateNoteMetadata(note.id, {
        title: '新标题', tags: ['math'], isFavorite: true, props: { status: 'done' },
        expectedUpdatedAt: note.updatedAt,
      }, db(storage));
      expect(updated.title).toBe('新标题');
      expect(updated.tags).toEqual(['math']);
      expect(updated.isFavorite).toBe(true);
      expect((updated.props as Record<string, unknown>).status).toBe('done');
      expect(() => noteRepository.updateNoteMetadata(note.id, {
        title: '不应写入', expectedUpdatedAt: note.updatedAt,
      }, db(storage))).toThrow(NoteDocumentError);
      expect(noteRepository.getNote(note.id, db(storage))!.title).toBe('新标题');
      expect(() => noteRepository.updateNoteMetadata(note.id, {
        title: '半成品标题', props: { nested: { bad: true } },
      }, db(storage))).toThrow(NoteDocumentError);
      expect(noteRepository.getNote(note.id, db(storage))!.title).toBe('新标题');

      db(storage).exec(`CREATE TRIGGER reject_unprovided_note_metadata
        BEFORE UPDATE OF tags, is_favorite, props ON notes
        WHEN OLD.id = '${note.id.replace(/'/g, "''")}'
        BEGIN SELECT RAISE(ABORT, 'omitted metadata column was assigned'); END;`);
      const titleOnly = noteRepository.updateNoteMetadata(note.id, { title: '仅标题更新' }, db(storage));
      expect(titleOnly.title).toBe('仅标题更新');
      expect(titleOnly.tags).toEqual(['math']);
      expect(titleOnly.isFavorite).toBe(true);
      expect((titleOnly.props as Record<string, unknown>).status).toBe('done');
    });
  });

  it('test_props_survive_metadata_and_content_updates', async () => {
    await withNotes((_host, storage) => {
      const note = createSimple(storage, '属性保持', '旧内容');
      noteRepository.setNoteProps(note.id, { status: 'done' }, db(storage));
      const updated = noteRepository.updateNote(note.id, {
        content: '新内容', title: '新标题', tags: ['t'],
      }, db(storage));
      expect((updated.props as Record<string, unknown>).status).toBe('done');
      expect(noteRepository.getNote(note.id, db(storage))!.props).toEqual(updated.props);
    });
  });

  it('test_row_to_note_malformed_props_fall_back_with_trace', async () => {
    await withNotes((_host, storage) => {
      const note = createSimple(storage, '畸形属性宿主', '正文');
      const inject = (raw: string) => db(storage).run('UPDATE notes SET props=?1 WHERE id=?2', [raw, note.id]);
      for (const raw of ['not-json{', '[1,2]', '"scalar"', '{}']) {
        inject(raw);
        const before = malformedPropsTotal();
        expect(noteRepository.getNote(note.id, db(storage))!.props).toBeNull();
        expect(malformedPropsTotal()).toBeGreaterThan(before);
      }
      inject('{"status":"done","priority":2}');
      const before = malformedPropsTotal();
      const props = noteRepository.getNote(note.id, db(storage))!.props as Record<string, unknown>;
      expect(props.priority).toBe(2);
      expect(malformedPropsTotal()).toBe(before);
    });
  });

  it('test_note_props_shared_key_vectors_round_trip_write_side', async () => {
    await withNotes((_host, storage) => {
      const note = createSimple(storage, '共享向量宿主', '正文');
      const valid: Record<string, string> = {};
      for (const key of propVectors.validOperatorKeys) valid[key] = 'v';
      for (const key of propVectors.storableButNotOperatorSearchable) valid[key] = 'v';
      delete valid.Status;
      expect(() => noteRepository.setNoteProps(note.id, valid, db(storage))).not.toThrow();
      for (const [key] of propVectors.invalidKeys) {
        expect(() => noteRepository.setNoteProps(note.id, { [key]: 'v' }, db(storage))).toThrow(NoteDocumentError);
      }
      expect(() => noteRepository.setNoteProps(note.id, { [propVectors.overlongKey()]: 'v' }, db(storage))).toThrow(NoteDocumentError);
    });
  });

  it('test_rewrite_tags_without_touching_updated_at_suppresses_change_log_echo', async () => {
    await withNotes((_host, storage) => {
      const conn = db(storage);
      const note = create(storage, '静默标签重写宿主', '正文', ['数学']);
      const originalUpdatedAt = note.updatedAt;
      conn.run('DELETE FROM __change_log', []);

      noteRepository.rewriteTagsWithoutTouchingUpdatedAtWithConn(
        conn,
        note.id,
        JSON.stringify(['数学', '_hits:5']),
      );

      const reloaded = noteRepository.getNote(note.id, conn)!;
      expect(reloaded.updatedAt).toBe(originalUpdatedAt);
      expect(reloaded.tags).toEqual(['数学', '_hits:5']);
      expect(noteRepository.noteIdsWithAllTags(['_hits:5'], conn)).toEqual([note.id]);

      const echoCount = Number(conn.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM __change_log WHERE table_name='notes' AND record_id=?1",
        [note.id],
      )?.count ?? 0);
      expect(echoCount).toBe(0);
    });
  });

  it('test_extract_note_links_transclusion_fullwidth_block_anchor_and_media_exclusion', () => {
    const content = [
      '导读 ![[核心定理]] 与章节透视 ![[核心定理#证明思路]] 及块嵌入 ![[核心定理#^blk-proof|证明块]]',
      '忽略静态媒体 ![[diagram.png|420]] ![[Assets/Cover.JPG]] ![[paper.pdf#page=3]] ![[audio.mp3]] ![[demo.mp4]] ！【【banner.webp｜300】】',
      '中文全角 【【高斯消元法】】 与 【【矩阵分解#QR分解｜QR】】 与 【【特征多项式＃性质|半角竖线】】 与 【【Jordan标准形#^thm1】】',
      '代码块内不提取：`![[行内假透视]]` 与 `【【行内假全角】】`',
      '```md',
      '![[代码围栏假透视]] 【【代码围栏假全角】】',
      '```',
      '未闭合容错 [[半截前缀 [[真实尾链]] 结束',
    ].join('\n');

    const links = extractNoteLinks(content);
    expect(links.map((item) => ({
      target: item.raw_target,
      heading: item.heading,
      alias: item.alias,
      kind: item.kind,
    }))).toEqual([
      { target: '核心定理', heading: null, alias: null, kind: 'wikilink' },
      { target: '核心定理', heading: '证明思路', alias: null, kind: 'wikilink' },
      { target: '核心定理', heading: '^blk-proof', alias: '证明块', kind: 'wikilink' },
      { target: '高斯消元法', heading: null, alias: null, kind: 'wikilink' },
      { target: '矩阵分解', heading: 'QR分解', alias: 'QR', kind: 'wikilink' },
      { target: '特征多项式', heading: '性质', alias: '半角竖线', kind: 'wikilink' },
      { target: 'Jordan标准形', heading: '^thm1', alias: null, kind: 'wikilink' },
      { target: '真实尾链', heading: null, alias: null, kind: 'wikilink' },
    ]);
    for (let i = 1; i < links.length; i += 1) {
      expect(links[i]!.position).toBeGreaterThan(links[i - 1]!.position);
    }
  });

  it('test_replace_note_links_priority_id_gt_title_gt_folder_path_gt_aliases', async () => {
    await withNotes((hostInstance, storage) => {
      const conn = db(storage);
      const now = Date.now();
      hostInstance.ctx.vfsRepo.folders.createFolder(conn, {
        id: 'fld_math', title: '高等数学', sortOrder: 0, isExpanded: true, isFavorite: false, createdAt: now, updatedAt: now,
      });
      hostInstance.ctx.vfsRepo.folders.createFolder(conn, {
        id: 'fld_calc', parentId: 'fld_math', title: '微积分', sortOrder: 0, isExpanded: true, isFavorite: false, createdAt: now, updatedAt: now,
      });
      hostInstance.ctx.vfsRepo.folders.createFolder(conn, {
        id: 'fld_analysis', title: '数学分析', sortOrder: 1, isExpanded: true, isFavorite: false, createdAt: now, updatedAt: now,
      });

      const taylorCalc = noteRepository.createNoteInFolder({ title: '泰勒公式', content: '高数版' }, 'fld_calc', conn, 'note_taylor_calc');
      const taylorAnalysis = noteRepository.createNoteInFolder({ title: '泰勒公式', content: '数分版' }, 'fld_analysis', conn, 'note_taylor_analysis');
      noteRepository.createNoteWithConn(conn, { title: '数学分析/泰勒公式', content: '斜杠标题同名干扰项' }, 'note_000_slash_literal');
      const tcpNote = noteRepository.createNoteWithConn(conn, { title: 'TCP/IP 协议', content: '网络层与传输层' }, 'note_tcp_ip');

      const aliasPrimary = noteRepository.createNoteWithConn(
        conn,
        { title: '线性代数导论', content: '矩阵与空间', props: { aliases: 'LA, 线代; Linear Algebra；矩阵分析' } },
        'note_001_alias_la',
      );
      const aliasNewline = noteRepository.createNoteWithConn(conn, { title: '谱理论专题', content: '特征分解' }, 'note_001b_alias_nl');
      conn.run('UPDATE notes SET props=?1 WHERE id=?2', [JSON.stringify({ aliases: '谱分解\n特征空间' }), aliasNewline.id]);
      const aliasSecondary = noteRepository.createNoteWithConn(
        conn,
        { title: '高等代数', content: '多项式与线性变换', props: { alias: '["线代", "高代"]' } },
        'note_002_alias_dup',
      );
      const exactLa = noteRepository.createNoteWithConn(conn, { title: 'LA', content: '精确标题命中' }, 'note_zzz_exact_la');
      noteRepository.createNoteWithConn(conn, { title: 'note_002_alias_dup', content: 'ID 同名标题干扰项' }, 'note_000_title_as_id');

      const source = noteRepository.createNote({
        title: '综合索引',
        content: [
          '1. [[/数学分析/泰勒公式/]]',
          '2. [[高等数学/微积分/泰勒公式#余项]]',
          '3. [[微积分/泰勒公式]]',
          '4. [[TCP/IP 协议]]',
          '5. [[LA]]',
          '6. [[线代]]',
          '7. [[linear algebra]]',
          '8. [[特征空间]]',
          '9. [[高代]]',
          `10. [[${aliasSecondary.id}]]`,
        ].join('\n'),
      }, conn);

      const outgoing = noteRepository.outgoingLinksFor(source.id, conn);
      expect(outgoing.map((item) => item.targetId)).toEqual([
        taylorAnalysis.id,
        taylorCalc.id,
        taylorCalc.id,
        tcpNote.id,
        exactLa.id,
        aliasPrimary.id,
        aliasPrimary.id,
        aliasNewline.id,
        aliasSecondary.id,
        aliasSecondary.id,
      ]);
      expect(outgoing.every((item) => item.resolved)).toBe(true);
    });
  });

  it('test_backlinks_and_unlinked_mentions_recall_late_aliases_and_transclusions', async () => {
    await withNotes((_host, storage) => {
      const conn = db(storage);
      const sourceLinked = create(
        storage,
        '考研复习提纲',
        '先看 [[LA]]，再看中文全角 【【矩阵论#特征值｜特征值】】 与块级透视 ![[线性代数#^def-eigen]]，插图 ![[eigen_plot.png|420]] 忽略。',
      );
      const sourceUnlinkedAlias = create(storage, '错题反思', '今天做矩阵论综合题时忘了相似对角化的充要条件。');

      expect(noteRepository.unresolvedLinks(50, conn).some((u) => u.targetTitle.includes('eigen_plot'))).toBe(false);

      const target = create(storage, '线性代数', '设 A 为 n 阶方阵。 ^def-eigen');
      expect(noteRepository.backlinksFor(target.id, conn)).toHaveLength(1);
      expect(noteRepository.backlinksFor(target.id, conn)[0]!.heading).toBe('^def-eigen');

      noteRepository.setNoteProps(target.id, { aliases: 'LA, 矩阵论' }, conn);
      const backlinks = noteRepository.backlinksFor(target.id, conn);
      expect(backlinks).toHaveLength(3);
      expect(backlinks.every((item) => item.sourceId === sourceLinked.id)).toBe(true);
      expect(backlinks.map((item) => ({ heading: item.heading, alias: item.alias }))).toEqual([
        { heading: null, alias: null },
        { heading: '特征值', alias: '特征值' },
        { heading: '^def-eigen', alias: null },
      ]);

      const mentionIds = noteRepository.unlinkedMentionCandidates(target.id, 10, conn).map(([n]) => n.id);
      expect(mentionIds).toContain(sourceUnlinkedAlias.id);
      expect(mentionIds).not.toContain(sourceLinked.id);
    });
  });
});
