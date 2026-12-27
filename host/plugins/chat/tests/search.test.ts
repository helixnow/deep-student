import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { databaseFixture } from './database-fixture.ts';
import { countSessions, createSession, listSessions } from '../repository/sessions.ts';
import { addManualTag, getSessionTags, listAllTags, rebuildContentFts, searchContent, searchSessions } from '../repository/search.ts';
import { newSession } from '../src/types.ts';

describe('chat_v2/repo.rs content search', () => {
  let f: ReturnType<typeof databaseFixture>;
  beforeEach(() => { f = databaseFixture(); });
  afterEach(() => f.dispose());
  function text(id: string, content: string) {
    f.db.run(`INSERT INTO chat_v2_messages (id, session_id, role, block_ids_json, timestamp)
      VALUES (?1, ?2, 'user', ?3, ?4)`, [`msg_${id}`, `sess_${id}`, JSON.stringify([`blk_${id}`]), Date.now()]);
    f.db.run(`INSERT INTO chat_v2_blocks (id, message_id, block_type, status, block_index, content)
      VALUES (?1, ?2, 'content', 'success', 0, ?3)`, [`blk_${id}`, `msg_${id}`, content]);
  }
  function searchable(id: string, metadata: unknown, mode = 'chat') {
    const session = { ...newSession(`sess_${id}`, mode), title: 'needle', metadata };
    createSession(f.db, session);
    text(id, 'needle 中文正文内容');
    addManualTag(f.db, session.id, 'topic');
  }
  it.each(['needle', '正文'])('applies the history scope before limiting %s matches', (query) => {
    searchable('draft', { chatV2Draft: { hidden: true } });
    searchable('router', { superagent: 'router' }, 'automation');
    searchable('worker', { superagent: 'worker' });
    searchable('hidden', { super_agent: { hidden: true, active: true } });
    searchable('agent', null, 'agent');
    searchable('normal', null);
    searchable('visible', { super_agent: { hidden: false, active: true } });
    searchable('headless', { headless: true }, 'automation');
    searchable('old', null);
    searchable('trash', null);
    f.db.run("UPDATE chat_v2_sessions SET persist_status = 'archived' WHERE id = 'sess_old'");
    f.db.run("UPDATE chat_v2_sessions SET persist_status = 'deleted' WHERE id = 'sess_trash'");
    const expected = ['sess_headless', 'sess_normal', 'sess_visible'];
    expect(countSessions(f.db, 'active', null)).toBe(expected.length);
    expect(listSessions(f.db, 'active', null, 10, 0).map(s => s.id).sort()).toEqual(expected);
    expect(searchContent(f.db, query, 3).map(row => row.sessionId).sort()).toEqual(expected);
    expect(searchContent(f.db, query, 20, null, null, null, true).map(row => row.sessionId).sort())
      .toEqual([...expected, 'sess_old'].sort());
    expect(searchSessions(f.db, 'topic', 20, false).map(s => s.id).sort()).toEqual(expected);
  });
  it('keeps explicit internal reads and tag access while excluding them from global tag counts', () => {
    searchable('draft', { chatV2Draft: { hidden: true } });
    searchable('agent', null, 'agent');
    searchable('plain', null);
    addManualTag(f.db, 'sess_agent', 'private');
    expect(getSessionTags(f.db, 'sess_agent')).toContain('private');
    for (const id of ['sess_agent', 'sess_draft']) {
      for (const query of ['needle', '正文']) {
        expect(searchContent(f.db, query, 5, null, null, id)).toMatchObject([{ sessionId: id }]);
      }
    }
    expect(listAllTags(f.db)).toEqual([['topic', 1]]);
  });
  it('includes legacy saved rows with malformed metadata and numeric dates, like the history list', () => {
    const from = '2026-12-01T00:00:00Z';
    const to = '2026-12-02T00:00:00Z';
    for (const unit of [1, 1000]) {
      searchable(String(unit), null);
      f.db.run(`UPDATE chat_v2_sessions SET persist_status = 'saved', metadata_json = '{bad',
        updated_at = ?1 WHERE id = ?2`, [Date.parse(from) / unit, `sess_${unit}`]);
    }
    const rows = listSessions(f.db, 'active', null, 5, 0);
    expect(rows).toHaveLength(2);
    expect(searchSessions(f.db, 'needle', 2, false)).toEqual(rows);
    expect(listAllTags(f.db)).toEqual([['topic', 2]]);
    for (const query of ['needle', '正文']) {
      expect(searchContent(f.db, query, 2, from, to).map(hit => hit.updatedAt)).toEqual([from, from]);
      expect(searchContent(f.db, query, 2, to)).toEqual([]);
    }
  });
  it('never attaches an obsolete indexed snippet to an unrelated live message', async () => {
    searchable('plain', null);
    expect(searchContent(f.db, 'needle', 1)).toHaveLength(1);
    f.db.run(`INSERT OR REPLACE INTO chat_v2_content_fts(rowid, content)
      SELECT docid, 'obsolete private text needle' FROM chat_v2_search_docs`);
    expect(searchContent(f.db, 'obsolete', 2)).toEqual([]);
    expect(searchContent(f.db, 'needle', 2)).toMatchObject([{ blockId: 'blk_plain', snippet: 'needle 中文正文内容', ranges: [[0, 6]] }]);
    expect(await rebuildContentFts(f.db)).toBe(1);
    expect(searchContent(f.db, 'needle', 2)).toMatchObject([{ blockId: 'blk_plain', snippet: 'needle 中文正文内容', ranges: [[0, 6]] }]);
  });
  it('excludes sync tombstones at each layer, even with archived history enabled', () => {
    for (const [layer, prefix] of [['sessions', 'sess'], ['messages', 'msg'], ['blocks', 'blk']] as const) {
      searchable(layer, null);
      f.db.run(`UPDATE chat_v2_${layer} SET deleted_at = datetime('now') WHERE id = ?1`, [`${prefix}_${layer}`]);
    }
    expect(searchContent(f.db, 'needle', 10, null, null, null, true)).toEqual([]);
    expect(searchContent(f.db, '正文', 10)).toEqual([]);
    expect(searchSessions(f.db, 'needle', 10, true).map(s => s.id).sort()).toEqual(['sess_blocks', 'sess_messages']);
    expect(listAllTags(f.db)).toEqual([['topic', 2]]);
  });
  it('does not turn a negative limit into an unbounded search', () => {
    searchable('plain', null);
    expect(searchSessions(f.db, 'needle', -1, false)).toEqual([]);
    expect(searchContent(f.db, 'needle', -1)).toEqual([]);
  });
  it('keeps the real match near the start of a two-line preview, without splitting emoji or HTML', () => {
    createSession(f.db, newSession('sess_mixed', 'chat'));
    text('mixed', 'İ' + '学习'.repeat(40) + '复习点<img> & " + ' + '😀'.repeat(40));
    const [hit] = searchContent(f.db, '复习点', 1);
    expect(hit!.snippet).toContain('复习点&lt;img&gt; &amp; &quot;');
    expect(hit!.ranges![0]![0]).toBeLessThan(24);
    expect(hit!.snippet).not.toMatch(/[\uD800-\uDFFF]/u);
    f.db.run("UPDATE chat_v2_blocks SET content = ?1", ['word '.repeat(36) + 'needle <img>']);
    const [english] = searchContent(f.db, 'needle', 1);
    expect(english!.snippet).toContain('needle &lt;img&gt;');
    expect(english!.ranges![0]![0]).toBeLessThan(24);
  });
  it('test_search_content_date_range_preserves_legacy_search', () => {
    for (const [index, updatedAt] of ['2026-07-10T12:00:00Z', '2026-07-11T18:30:00Z'].entries()) {
      createSession(f.db, { ...newSession(`sess_fts_date_${index}`, 'chat'), title: `Date ${index}`, updatedAt });
      text(`fts_date_${index}`, `needle date result ${index}`);
    }
    expect(searchContent(f.db, 'needle', 10)).toHaveLength(2);
    const filtered = searchContent(f.db, 'needle', 10, '2026-07-11T00:00:00.000Z', '2026-07-11T23:59:59.999Z');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.sessionId).toBe('sess_fts_date_1');
  });
  it('test_fts_triggers_cover_block_type_changes', () => {
    createSession(f.db, newSession('sess_fts_blocktype', 'chat'));
    text('fts_blocktype', 'blocktypeneedle indexed text');
    expect(searchContent(f.db, 'blocktypeneedle', 10)).toHaveLength(1);
    f.db.run("UPDATE chat_v2_blocks SET block_type = 'mcp_tool' WHERE id = 'blk_fts_blocktype'");
    expect(searchContent(f.db, 'blocktypeneedle', 10)).toEqual([]);
    f.db.run("UPDATE chat_v2_blocks SET block_type = 'thinking' WHERE id = 'blk_fts_blocktype'");
    expect(searchContent(f.db, 'blocktypeneedle', 10)).toEqual([]);
    expect(searchContent(f.db, 'blocktypeneedle', 10, null, null, null, false, undefined, ['thinking']))
      .toMatchObject([{ field: 'thinking', blockId: 'blk_fts_blocktype' }]);
  });
});
