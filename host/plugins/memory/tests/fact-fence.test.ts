import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupMemoryHost, type MemoryHost } from './support.ts';
import type { MemoryServiceImpl } from '../src/service.ts';

let fixture: MemoryHost | undefined;
afterEach(async () => { vi.restoreAllMocks(); await fixture?.dispose(); fixture = undefined; });
const label = '线性代数答疑';
const oldValue = '我本学期的线性代数答疑固定在周一。';
const fresh = '我本学期的线性代数答疑改到周三。';
const manual = '我本学期的线性代数答疑改到周五。';
async function setup() {
  let target = '';
  let action = () => {};
  let calls = 0;
  const h = fixture = await setupMemoryHost({ memoryDecision: prompt => {
    if (!prompt.includes('[ID: ')) return '- 摘要';
    calls++;
    action();
    return JSON.stringify({ event: 'UPDATE', target_note_id: target, replace_line: oldValue, confidence: 0.98 });
  } });
  const m = h.host.ctx.memory as unknown as MemoryServiceImpl;
  const note = m.write(null, label, oldValue, 'create');
  target = note.noteId;
  const run = (key: string | null = 'stable-operation', body = fresh) =>
    m.writeSmart(null, label, body, 'fact', null, key, 'auto_extract', 's1');
  return { h, m, note, run, calls: () => calls, during: (fn: () => void) => { action = fn; } };
}

describe('durable fact preconditions', () => {
  it('binds a key to the original payload, even after a successful commit', async () => {
    const { m, note, run, calls } = await setup();
    const first = await run();
    expect(first.event).toBe('UPDATE');
    expect(await run()).toEqual(first);
    await expect(run('stable-operation', manual)).rejects.toThrow('payload_mismatch');
    expect(m.read(note.noteId)?.content).toBe(fresh);
    expect(calls()).toBe(1);
  });

  it('blocks messages from guessing internal receipt keys', async () => {
    const { m } = await setup();
    for (const prefix of ['auto_extract_v2:', 'auto_extract_turn:', 'compaction_flush:']) {
      await expect(m.writeSmart(null, label, fresh, 'fact', null, prefix + 'x', 'tool_call'))
        .rejects.toThrow('reserved memory receipt');
    }
  });

  it('protects manual edits even without a caller-supplied operation key', async () => {
    const { m, note, run, during } = await setup();
    during(() => { m.updateById(note.noteId, null, manual); });
    await expect(run(null)).rejects.toThrow('memory.fact.precondition');
    expect(m.read(note.noteId)?.content).toBe(manual);
  });

  it('rejects a restored object even with the same ID, body, resource and revision', async () => {
    const { h, m, note, run, during } = await setup();
    const before = m.read(note.noteId);
    during(() => {
      h.db.run("UPDATE notes SET deleted_at='2026-01-02' WHERE id=?1", [note.noteId]);
      h.db.run('UPDATE notes SET deleted_at=NULL WHERE id=?1', [note.noteId]);
    });
    await expect(run()).rejects.toThrow('memory.fact.precondition');
    expect(m.read(note.noteId)).toEqual(before);
  });

  it('fences the old request after a privacy cycle even if it is retried', async () => {
    const { m, note, run, during } = await setup();
    during(() => { m.setPrivacyMode(true); m.setPrivacyMode(false); });
    await expect(run()).rejects.toThrow('memory.fact.precondition');
    await expect(run()).rejects.toThrow('payload_mismatch');
    expect(m.read(note.noteId)?.content).toBe(oldValue);
  });

  it('restores the last committed note after an indexing failure, then refuses to clobber a later edit', async () => {
    const { h, m, note, run } = await setup();
    vi.spyOn(h.repos.indexStates, 'markPending').mockImplementationOnce(() => { throw new Error('index write unavailable'); });
    await expect(run()).rejects.toThrow('index write unavailable');
    expect(m.read(note.noteId)?.content).toBe(oldValue);
    m.updateById(note.noteId, null, manual);
    await expect(run()).rejects.toThrow('memory.fact.precondition');
    expect(m.read(note.noteId)?.content).toBe(manual);
  });

  it('leaves an interrupted compaction item pending until storage recovers', async () => {
    const { h, m } = await setup();
    const flush = { facts: [{ folder: null, title: '编程偏好', content: '我喜欢在电脑上做练习。' }], activities: [] };
    const progress = vi.fn();
    const opts = { sessionId: 's', segmentId: 'seg1', onProgress: progress };
    const original = h.retrieval.responder;
    h.retrieval.responder = () => { throw new Error('offline'); };
    await expect(m.applyFlushExtraction(flush, opts)).rejects.toThrow('memory.flush.incomplete');
    expect(progress).not.toHaveBeenCalled();
    expect(m.queryFlushReceipts('seg1')).toHaveLength(0);
    h.retrieval.responder = original;
    expect((await m.applyFlushExtraction(flush, opts)).report.facts_stored).toBe(1);
    expect(progress).toHaveBeenCalledWith(1, 0);
  });

  it('uses only the writable exact target when a correction has one', async () => {
    const { h, run } = await setup();
    const baseline = h.retrieval.requests.length;
    expect((await run()).event).toBe('UPDATE');
    expect(h.retrieval.requests.length).toBe(baseline);
  });
});
