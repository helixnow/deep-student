import { afterEach, describe, expect, it } from 'vitest';
import { setupMemoryHost, type MemoryHost } from './support.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { currentRecallRows } from '../src/recall-delivery.ts';

let fixture: MemoryHost | undefined;
afterEach(async () => { await fixture?.dispose(); fixture = undefined; });

async function setup() {
  fixture = await setupMemoryHost();
  const { db, host, notes, retrieval } = fixture;
  const svc = host.ctx.memory as unknown as MemoryServiceImpl;
  const root = await host.invoke('memory_create_root_folder', { title: '记忆' }) as string;
  const add = (title: string, content: string, state: string, unit?: string, tags: string[] = []) => {
    const note = notes.repository.createNoteInFolder({ title, content, tags }, root, db);
    db.run('UPDATE resources SET index_state=?1 WHERE id=?2', [state, note.resourceId]);
    if (unit) db.run(`INSERT INTO vfs_index_units
      (id, resource_id, unit_index, text_content, text_required, text_state, mm_required, mm_state, created_at, updated_at)
      VALUES (?1,?2,0,?3,1,'indexed',0,'disabled',1,1)`, ['unit_' + note.id, note.resourceId, unit]);
    return note;
  };
  return { db, svc, host, retrieval, add };
}

describe('memory read after commit before index publication', () => {
  it.each(['pending', 'indexing'])('uses the current %s revision even with a full retrieval window', async state => {
    const { add, svc, host, retrieval } = await setup();
    const query = '星桥口译现在在哪上课';
    for (let i = 0; i < 3; i++) {
      const body = query + '。仅作提问，没有提供地点。' + '历史参考'.repeat(30) + i;
      add('历史提问' + i, body, 'indexed', body);
    }
    const note = add('星桥口译', '星桥口译现在在赤霞楼上课。', state, '翠竹楼');
    const rows = await svc.search(query, 1);
    expect(retrieval.requests).toHaveLength(1);
    expect(rows).toMatchObject([{ noteId: note.id, chunkText: '星桥口译现在在赤霞楼上课。' }]);
    expect(await host.invoke('memory_search', { query, topK: 1 })).toMatchObject([{ noteId: note.id }]);
    expect(await svc.search('翠竹楼', 5)).toEqual([]);
    expect(await host.invoke('memory_search', { query: '翠竹楼', topK: 1 })).toEqual([]);
  });

  it('does not normalize an unrelated pending partial match above an indexed exact match', async () => {
    const { svc, add } = await setup();
    const query = '星桥口译周二教室';
    const keep = add('星桥口译', query + '在赤霞楼', 'indexed', query + '在赤霞楼');
    add('周二', '周二记得带雨伞', 'pending');
    expect(await svc.search(query, 1)).toMatchObject([{ noteId: keep.id }]);
  });

  it('finds a committed note without units and rechecks visibility after retrieval and before delivery', async () => {
    const { db, svc, add, retrieval } = await setup();
    const keep = add('选课', '鹭岛研学集合在正门', 'pending');
    const removed = add('选课', '鹭岛研学集合在东门', 'pending');
    add('选课', '鹭岛研学集合在西门', 'disabled');
    add('选课', '鹭岛研学集合在北门', 'pending', undefined, ['_archived']);
    add('__user_profile__', '鹭岛研学集合在南门', 'pending');
    retrieval.responder = request => {
      db.run('UPDATE notes SET tags=?1 WHERE id=?2', ['["_archived"]', removed.id]);
      return { capabilitySnapshot: {} as never, queryDerivations: [],
        plan: { queryModality: 'text', topK: request.topK, routes: [], imageFallbackChain: [] },
        result: { hits: [], failures: [] } };
    };
    const rows = await svc.search('鹭岛研学在哪里集合？', 5);
    expect(rows.map(row => row.noteId)).toEqual([keep.id]);
    expect(currentRecallRows(rows)).toBe(true);
    db.run('UPDATE notes SET deleted_at = updated_at WHERE id=?1', [keep.id]);
    expect(currentRecallRows(rows)).toBe(false);
    svc.config.setPrivacyMode(true);
    expect(await svc.search('鹭岛研学', 5)).toEqual([]);
    expect(retrieval.requests).toHaveLength(1);
  });
});
