import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { Connection } from '../../../platform/storage/connection.ts';
import { DEFAULT_MIGRATIONS_DIR } from '../../../platform/storage/migration/definitions/index.ts';
import { loadSqlMigrations, Runner } from '../../../platform/storage/migration/refinery.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import plugin from '../index.ts';
import { indexSearchBatch, prepareSearchIndex } from '../repository/search-index.ts';
import { rebuildContentFts, searchContent } from '../repository/search.ts';
import { createSession } from '../repository/sessions.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

describe('session full-text search', () => {
  let f: ReturnType<typeof databaseFixture>;
  beforeEach(() => {
    f = databaseFixture();
    createSession(f.db, newSession('sess_index', 'chat'));
    f.db.run(`INSERT INTO chat_v2_messages(id, session_id, role, block_ids_json, timestamp)
      VALUES ('msg_index', 'sess_index', 'assistant', '[]', ?)`, [Date.now()]);
  });
  afterEach(() => f.dispose());

  function add(id: string, text: string, field = 'content') {
    f.db.run(`INSERT OR REPLACE INTO chat_v2_blocks(id, message_id, block_type, status, block_index, content)
      VALUES (?, 'msg_index', ?, 'success', 0, ?)`, [id, field, text]);
  }

  it('migrates saved text from the previous index and resumes after a committed batch', () => {
    const file = join(f.root, 'legacy.db');
    const legacy = new Connection(file, { label: 'previous', profile: PROFILES.plain });
    try {
      const migrations = loadSqlMigrations(join(DEFAULT_MIGRATIONS_DIR, 'chat_v2'));
      new Runner(migrations, { target: { kind: 'Version', version: 20261202 } }).run(legacy);
      legacy.exec(`INSERT INTO chat_v2_sessions(id, mode, created_at, updated_at)
        VALUES ('sess_old', 'chat', datetime('now'), datetime('now'));
        INSERT INTO chat_v2_messages(id, session_id, role, block_ids_json, timestamp)
        VALUES ('msg_old', 'sess_old', 'user', '[]', 1);
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 130)
        INSERT INTO chat_v2_blocks(id, message_id, block_type, status, block_index, content)
        SELECT 'blk_' || i, 'msg_old', 'content', 'success', i, '归档第' || i || '条' FROM n;`);
      expect(legacy.pluck('SELECT count(content) FROM chat_v2_content_fts')).toBe(130);
      new Runner(migrations).run(legacy);
      expect(legacy.pluck("SELECT COUNT(*) FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH '归档第'")).toBe(130);
      expect(legacy.pluck('SELECT COUNT(content) FROM chat_v2_content_fts')).toBe(0);
    } finally { legacy.close(); }
    const first = f.storage.openFile(file);
    expect(first.transaction(indexSearchBatch)).toBe(128);
    f.storage.dispose();
    const reopened = f.storage.openFile(file);
    expect(reopened.pluck('SELECT COUNT(*) FROM chat_v2_search_docs WHERE dirty=1')).toBe(2);
    expect(searchContent(reopened, '第130条 归档', 1)).toMatchObject([{ blockId: 'blk_130' }]);
    expect(reopened.pluck('SELECT COUNT(*) FROM chat_v2_search_docs WHERE dirty=1')).toBe(0);
    for (const [table, column] of [['chat_v2_content_fts', 'content'], ['chat_v2_short_fts', 'pairs']]) {
      expect(reopened.pluck(`SELECT COUNT(*) FROM ${table}`)).toBe(130);
      expect(reopened.pluck(`SELECT COUNT(${column}) FROM ${table}`)).toBe(0);
    }
  });

  it('retires initial postings before backfill, including rowid reuse, restore and VACUUM', () => {
    const db = new Connection(':memory:', { label: 'pending', profile: PROFILES.plain });
    try {
      const migrations = loadSqlMigrations(join(DEFAULT_MIGRATIONS_DIR, 'chat_v2'));
      new Runner(migrations, { target: { kind: 'Version', version: 20261202 } }).run(db);
      db.exec(`INSERT INTO chat_v2_sessions(id, mode, created_at, updated_at)
        VALUES ('old', 'chat', datetime('now'), datetime('now'));
        INSERT INTO chat_v2_messages(id, session_id, role, block_ids_json, timestamp)
        VALUES ('question', 'old', 'user', '[]', 1);
        INSERT INTO chat_v2_blocks(rowid, id, message_id, block_type, content) VALUES
          (9, 'deleted', 'question', 'content', 'RemovedOld'),
          (20, 'restored', 'question', 'content', 'RestoredOld 双字'),
          (30, 'kept', 'question', 'content', 'RetainedOld ＡＢＣ');`);
      new Runner(migrations).run(db);
      const postings = (term: string) => db.all(
        'SELECT rowid FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH ?', [term]);
      expect(postings('RemovedOld')).toEqual([{ rowid: 9 }]);
      expect(postings('RestoredOld')).toEqual([{ rowid: 20 }]);
      db.exec(`DELETE FROM chat_v2_blocks WHERE id='deleted';
        UPDATE chat_v2_blocks SET deleted_at=datetime('now') WHERE id='restored';
        INSERT INTO chat_v2_blocks(rowid, id, message_id, block_type, content)
        VALUES (9, 'new', 'question', 'content', 'NewToken');
        VACUUM;`);
      expect(postings('RemovedOld')).toEqual([]);
      expect(postings('RestoredOld')).toEqual([]);
      expect(postings('RetainedOld')).toEqual([{ rowid: 30 }]);
      db.exec("UPDATE chat_v2_blocks SET deleted_at=NULL WHERE id='restored'");
      expect(indexSearchBatch(db)).toBe(3);
      expect(postings('RemovedOld')).toEqual([]);
      expect(postings('NewToken')).toHaveLength(1);
      expect(postings('abc')).toEqual([{ rowid: 30 }]);
      expect(postings('ＡＢＣ')).toEqual([]);
      expect(db.pluck("SELECT count(*) FROM chat_v2_short_fts WHERE chat_v2_short_fts MATCH '双字'")).toBe(1);
    } finally { db.close(); }
  });

  it('preserves the caller transaction when a search batch fails after both postings', () => {
    f.db.transaction(tx => {
      tx.run(`INSERT INTO chat_v2_blocks(id, message_id, block_type, content)
        VALUES ('nested', 'msg_index', 'content', 'NestedMarker 嵌套')`);
      tx.exec(`CREATE TEMP TRIGGER stop_index BEFORE UPDATE OF dirty ON chat_v2_search_docs
        BEGIN SELECT RAISE(ABORT, 'interrupted batch'); END`);
      expect(() => searchContent(tx, 'NestedMarker 嵌套', 1)).toThrow(/interrupted batch/);
      expect(tx.pluck('SELECT COUNT(*) FROM chat_v2_content_fts')).toBe(0);
      expect(tx.pluck('SELECT COUNT(*) FROM chat_v2_short_fts')).toBe(0);
      expect(tx.pluck('SELECT COUNT(*) FROM chat_v2_search_docs WHERE dirty=1')).toBe(1);
      tx.exec('DROP TRIGGER stop_index');
      expect(searchContent(tx, 'NestedMarker 嵌套', 1)).toMatchObject([{ blockId: 'nested' }]);
    });
    expect(searchContent(f.db, '嵌套', 1)).toMatchObject([{ blockId: 'nested' }]);
  });

  it('rolls back an interrupted pair write and preserves adjacent 64-bit document IDs', () => {
    add('alpha', 'needle 甲乙');
    add('beta', 'marker 甲丙');
    f.db.run('UPDATE chat_v2_search_docs SET docid = docid + 9007199254740991');
    expect(() => f.db.transaction(tx => {
      expect(indexSearchBatch(tx)).toBe(2);
      throw new Error('interrupted');
    })).toThrow('interrupted');
    expect(f.db.pluck('SELECT COUNT(*) FROM chat_v2_search_docs WHERE dirty=1')).toBe(2);
    expect(f.db.pluck('SELECT COUNT(*) FROM chat_v2_content_fts')).toBe(0);
    expect(f.db.pluck('SELECT COUNT(*) FROM chat_v2_short_fts')).toBe(0);
    expect(searchContent(f.db, 'marker 甲丙', 5)).toMatchObject([{ blockId: 'beta' }]);
    expect(searchContent(f.db, 'needle 甲乙', 5)).toMatchObject([{ blockId: 'alpha' }]);
    f.db.exec("DELETE FROM chat_v2_blocks WHERE id='alpha'; VACUUM");
    expect(searchContent(f.db, 'marker 甲丙', 5)).toMatchObject([{ blockId: 'beta' }]);
    expect(f.db.pluck("SELECT COUNT(*) FROM chat_v2_short_fts WHERE chat_v2_short_fts MATCH '甲乙'")).toBe(0);
    expect(f.db.pluck("SELECT COUNT(*) FROM chat_v2_content_fts WHERE chat_v2_content_fts MATCH 'needle'")).toBe(0);
  });

  it('indexes replacements, edits, tombstones, restores and hard deletes without obsolete postings', async () => {
    add('one', '中文索引 example_one');
    expect(searchContent(f.db, '索引', 1)).toHaveLength(1);
    add('one', '替换 example_two');
    expect(searchContent(f.db, 'example_one', 1)).toEqual([]);
    expect(searchContent(f.db, '替换 example_two', 1)).toHaveLength(1);
    f.db.run("UPDATE chat_v2_blocks SET content='已修改 new_value'");
    expect(searchContent(f.db, '替换', 1)).toEqual([]);
    expect(searchContent(f.db, '改 new_value', 1)).toHaveLength(1);
    f.db.run("UPDATE chat_v2_blocks SET deleted_at = datetime('now')");
    expect(searchContent(f.db, 'new_value', 1)).toEqual([]);
    expect(await rebuildContentFts(f.db)).toBe(0);
    f.db.run('UPDATE chat_v2_blocks SET deleted_at = NULL');
    expect(searchContent(f.db, '改', 1)).toHaveLength(1);
    add('one', '不收录 new_value', 'mcp_tool');
    expect(searchContent(f.db, 'new_value', 1)).toEqual([]);
    f.db.run('DELETE FROM chat_v2_blocks');
    expect(f.db.pluck('SELECT COUNT(*) FROM chat_v2_search_docs')).toBe(0);
  });

  it('returns original UTF-16 ranges for compatibility folds, accents, code and CJK run endings', () => {
    const content = '😀𠮷野家中文。İ Ｃａｆｅ\u0301 Straße Ｆｏｏ_bar42 ὈΣ ﬃ </a> & "';
    add('mixed', content);
    for (const [query, original] of [
      ['𠮷', '𠮷'], ['𠮷野', '𠮷野'], ['野家中', '野家中'], ['文', '文'], ['家中', '家中'],
      ['😀', '😀'], ['ＣＡＦÉ', 'Ｃａｆｅ\u0301'], ['STRASSE', 'Straße'], ['Foo_bar', 'Ｆｏｏ_bar'],
      ['ὀσ', 'ὈΣ'], ['ffi', 'ﬃ'], ['a>', 'a>'], ['"', '"'], ['_b', '_b'],
    ] as const) {
      const [hit] = searchContent(f.db, query, 1);
      expect(hit, query).toBeDefined();
      expect(hit!.ranges, query).toHaveLength(1);
      const [start, end] = hit!.ranges![0]!;
      expect(hit!.text!.slice(start, end), query).toBe(original);
      expect(hit!.snippet).not.toMatch(/[<>]/);
      expect(hit!.text).not.toMatch(/[\uD800-\uDFFF]/u);
    }
    expect(searchContent(f.db, 'cafe', 1)).toEqual([]);
    expect(searchContent(f.db, '中文 STRASSE', 2)[0]!.ranges).toHaveLength(2);
    expect(searchContent(f.db, '中文 missing_term', 2)).toEqual([]);
  });

  it.each([
    ['ㄱㅏ中文', '中文', 2, 4],
    ['ㄱㅏ中文', '가', 0, 2],
    ['ﾡￂ hello', 'hello', 3, 8],
    ['😀ㄱㅏㄴㅏ中文', '가나', 2, 6],
  ] as const)('maps whole-string normalization back to %s for %s', (text, query, start, end) => {
    add('jamo', text);
    const [hit] = searchContent(f.db, query, 1);
    expect(hit).toMatchObject({ text, ranges: [[start, end]] });
    expect(hit!.text!.slice(...hit!.ranges![0]!).normalize('NFKC')).toBe(query);
  });

  it.each([
    ['Maße', 'mas se', [[0, 4]]],
    ['Masse', 'mas se', [[0, 3], [3, 5]]],
    ['Maße', 'masse', [[0, 4]]],
    ['㍻元年', '平 成元年', [[0, 3]]],
    ['平成元年', '平 成元年', [[0, 1], [1, 4]]],
    ['㍻元年', '平成元年', [[0, 3]]],
    ['😀Ⅳ章', 'i v章', [[2, 4]]],
    ['😀IV章', 'i v章', [[2, 3], [3, 5]]],
    ['😀Ⅳ章', 'iv章', [[2, 4]]],
    ['㍻Ⅳ章', '平 成i v章', [[0, 3]]],
  ] as const)('merges only overlapping source ranges in %s for %s', (text, query, ranges) => {
    add('expansion', text);
    expect(searchContent(f.db, query, 1)).toMatchObject([{ text, ranges }]);
  });

  it.each([
    ['a' + 'x'.repeat(62) + 'b', 'a b', [[0, 1], [63, 64]]],
    ['a' + 'x'.repeat(63) + 'b', 'a b', [[0, 1], [64, 65]]],
    ['a' + 'x'.repeat(64) + 'b', 'a b', [[0, 1], [65, 66]]],
    ['a' + 'x'.repeat(64) + 'bbb', 'a bb', [[0, 1], [65, 68]]],
    ['甲' + '😀'.repeat(31) + '中乙', '甲 乙', [[0, 1], [64, 65]]],
    ['甲' + '㍿'.repeat(15) + '乙⚡ﬂow', 'low f 甲', [[0, 1], [18, 21]]],
    ['甲' + '㍿'.repeat(15) + 'Maße', '甲 mas se', [[0, 1], [16, 20]]],
    ['甲' + '㍿'.repeat(15) + '乙丙㍻元年', '甲 平 成元年', [[0, 1], [18, 21]]],
    ['甲' + '㍿'.repeat(15) + '😀Ⅳ章', '甲 i v章', [[0, 1], [18, 20]]],
    ['甲' + '㍿'.repeat(78) + '乙', '甲 乙', [[0, 1], [79, 80]]],
  ] as const)('highlights complete terms at the visible boundary in %s', (text, query, ranges) => {
    add('boundary', text);
    expect(searchContent(f.db, query, 1)).toMatchObject([{ text, ranges }]);
  });

  it('uses the source edge for a clipped preview and excludes partial terms', () => {
    const visible = '甲' + '㍿'.repeat(63) + '乙';
    add('long', visible + '丙'.repeat(1000));
    expect(searchContent(f.db, '甲 乙 乙丙', 1)).toMatchObject([{
      text: visible + '...', ranges: [[0, 1], [64, 65]],
    }]);
  });

  it('keeps adjacent and overlapping hits at the preview boundary through IPC', async () => {
    const prefix = '㍿'.repeat(15) + '乙丙⚡';
    const host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
    try {
      for (const [word, ranges] of [['ﬂow', [[0, 21]]], ['flow', [[0, 19], [19, 22]]]] as const) {
        const text = prefix + word;
        add('ipc', text);
        await expect(host.invoke('chat_v2_search_content', { query: prefix + 'f low', limit: 1 }))
          .resolves.toMatchObject([{ text, ranges }]);
      }
    } finally { await host.dispose(); }
  });

  it('keeps visible literal hits through IPC when only the hidden suffix changes case', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
    try {
      for (const [word, modifier] of [['go⚡', '\uFE0F'], ['go✈', '\uFE0F'], ['ok👍', '🏻'], ['出发', '']] as const) {
        for (const padding of [0, 1, 16]) {
          const prefix = '甲' + '中'.repeat(64 - word.length - padding);
          for (const fill of ['abc', 'ABC']) {
            const body = prefix + word + modifier + fill.repeat(32);
            add('suffix', body);
            const [hit] = searchContent(f.db, '甲 ' + word, 1);
            const edge = modifier === '🏻' && padding === 1 ? 64 : 65;
            expect(hit).toMatchObject({
              text: body.slice(0, edge) + '...', ranges: [[0, 1], [prefix.length, prefix.length + word.length]],
            });
            await expect(host.invoke('chat_v2_search_content', { query: '甲 ' + word, limit: 1 }))
              .resolves.toEqual([hit]);
          }
        }
      }
    } finally { await host.dispose(); }
  });

  it('preserves the aligned part of a grapheme when hidden marks compose or reorder', async () => {
    const host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
    try {
      for (const [word, visible, hidden] of [
        ['কমল', '\u09C7', '\u09BE'], ['ক', '\u09C7', '\u09BE'], ['க', '\u0BC6', '\u0BBE'],
        ['ഫ', '\u0D46', '\u0D3E'], ['go⚡', '\u0301', '\u0323'],
      ] as const) {
        const prefix = '甲' + '中'.repeat(63 - word.length);
        const body = prefix + word + visible;
        for (const suffix of ['x', hidden]) {
          add('combining', body + suffix + 'ABC'.repeat(32));
          await expect(host.invoke('chat_v2_search_content', { query: '甲 ' + word, limit: 1 }))
            .resolves.toMatchObject([{ text: body + '...', ranges: [[0, 1], [prefix.length, 64]] }]);
        }
      }
    } finally { await host.dispose(); }
  });

  it('does not create matches by clipping a composed character or a partial word', () => {
    for (const [tail, term] of [['e\u0301', 'e'], ['ㄱㅏ', 'ㄱ'], ['😀', '😀'], ['乙丙', '乙丙']] as const) {
      add('partial', '甲' + '中'.repeat(63) + tail + 'X'.repeat(45) + term);
      const [hit] = searchContent(f.db, '甲 ' + term, 1);
      expect(hit!.ranges).toEqual([[0, 1]]);
      expect(hit!.text).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });

  it('handles literal FTS syntax and ignores empty searches without touching pending rows', () => {
    add('syntax', 'abc"def 100%_ * OR <img src=x> &');
    for (const query of ['', ' \n\t　']) expect(searchContent(f.db, query, 1)).toEqual([]);
    expect(searchContent(f.db, 'abc', 0)).toEqual([]);
    expect(f.db.pluck('SELECT COUNT(*) FROM chat_v2_search_docs WHERE dirty=1')).toBe(1);
    for (const query of ['abc"def', '%_', '100%_', '*', 'OR', 'img']) {
      expect(searchContent(f.db, query, 1)).toMatchObject([{
        snippet: 'abc&quot;def 100%_ * OR &lt;img src=x&gt; &amp;',
      }]);
    }
    expect(searchContent(f.db, '" OR unrelated*', 1)).toEqual([]);
  });

  it('processes a concurrent edit to an already indexed row while yielding between batches', async () => {
    for (let i = 0; i < 130; i++) add('row' + i, 'prior content');
    const warming = prepareSearchIndex(f.db);
    expect(f.db.pluck('SELECT COUNT(*) FROM chat_v2_search_docs WHERE dirty=0')).toBe(128);
    f.db.run("UPDATE chat_v2_blocks SET content = '最新 revision' WHERE id = 'row0'");
    await warming;
    expect(searchContent(f.db, '最新 revision', 1)).toMatchObject([{ blockId: 'row0' }]);
    expect(searchContent(f.db, 'prior', 131)).toHaveLength(129);
  });

  it('reclaims one bounded group of free pages on incremental-vacuum databases', async () => {
    f.db.exec(`PRAGMA auto_vacuum=INCREMENTAL;
      VACUUM;
      CREATE TABLE scratch_pages(x BLOB);
      INSERT INTO scratch_pages VALUES(zeroblob(4194304));
      DROP TABLE scratch_pages;`);
    const free = () => f.db.pluck<number>('PRAGMA freelist_count')!;
    const before = free();
    expect(before).toBeGreaterThan(256);
    expect(await rebuildContentFts(f.db)).toBe(0);
    expect(before - free()).toBe(256);
  });

  it('defaults to content and filters before limiting through the real command, including explicit sessions', async () => {
    add('reasoning', '内部 private', 'thinking');
    add('prose', '内部 public');
    const host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
    try {
      for (const query of ['内部', '内', 'private']) {
        const args = { query, sessionId: 'sess_index', limit: 1 };
        const rows = await host.invoke('chat_v2_search_content', args);
        if (query === 'private') expect(rows).toEqual([]);
        else expect(rows).toMatchObject([{ blockId: 'prose', field: 'content', text: '内部 public', ranges: [[0, query.length]] }]);
        await expect(host.invoke('chat_v2_search_content', { ...args, fields: ['thinking'] }))
          .resolves.toMatchObject([{ blockId: 'reasoning', field: 'thinking' }]);
        await expect(host.invoke('chat_v2_search_content', { ...args, fields: [] })).resolves.toEqual([]);
      }
      await expect(host.invoke('chat_v2_search_content', { query: '内部', fields: ['content', 'thinking'] }))
        .resolves.toHaveLength(2);
    } finally { await host.dispose(); }
  });
});
