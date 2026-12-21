import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryServiceImpl } from '../src/service.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';

let host: MemoryHost | undefined;
afterEach(async () => { await host?.dispose(); host = undefined; });
const text = '[#2 USER]\n请长期记住，我的舞蹈排练改为每周六上午。完成舞蹈练习。\n\n[#3 ASSISTANT]\n收到了这次调整的内容。';
const fact = { title: '舞蹈排练', content: '我的舞蹈排练改为每周六上午。', folder: null, decision:'retain', evidence:['我的舞蹈排练改为每周六上午。'] };
const options = { segmentId: 'segment', sessionId: 'session' };

async function setup(model: (prompt: string) => string) {
  host = await setupMemoryHost({ memoryDecision: model });
  return host.host.ctx.memory as unknown as MemoryServiceImpl;
}

describe('compaction admission and durable target versions', () => {
  it('refuses opt-outs in the direct compaction entry before the provider sees them', async () => {
    const service = await setup(() => JSON.stringify({ facts: [fact], activities: ['完成排练。'] }));
    expect(await service.flushSegment(text + '请不要保存本次对话。', 's')).toMatchObject({
      facts_stored: 0, activities_stored: 0,
    });
    expect(host!.memoryDecision!.calls).toHaveLength(0);
  });

  it.each(['{"facts":[', '{"facts":[{"title":"只有标题"}],"activities":[]}', '{}'])(
    'does not turn broken extraction into a successful empty plan: %s', async response => {
      const service = await setup(() => response);
      await expect(service.extractCompactionSegment(text)).rejects.toThrow('Invalid memory flush');
    });

  it('leaves a manual correction during inference untouched', async () => {
    let noteId = '';
    const service = await setup(() => {
      service.updateById(noteId, null, '我改到周三排练。');
      return JSON.stringify({ facts: [fact], activities: [] });
    });
    noteId = service.write(null, fact.title, '每周二排练。', 'create').noteId;
    const report = await service.flushSegment(text, 's');
    expect(report.facts_stored).toBe(0);
    expect(service.read(noteId)?.content).toBe('我改到周三排练。');
  });

  it.each(['edit', 'delete'])('retains the precondition after JSON round-trip and %s', async mode => {
    const service = await setup(() => JSON.stringify({ facts: [fact], activities: [] }));
    const id = service.write(null, fact.title, '周四排练。', 'create').noteId;
    const frozen = JSON.stringify(await service.extractCompactionSegment(text));
    if (mode === 'edit') service.updateById(id, null, '周日排练。');
    else await service.delete(id);
    const result = await service.applyFlushExtraction(JSON.parse(frozen), options);
    expect(result.report.facts_stored).toBe(0);
    expect(result.factsCompleted).toBe(1);
    expect(service.read(id)?.content).toBe(mode === 'edit' ? '周日排练。' : undefined);
    expect(host!.db.pluck<number>('SELECT count(*) FROM notes WHERE title=?1 AND deleted_at IS NULL',
      [fact.title])).toBe(mode === 'edit' ? 1 : 0);
    expect(host!.memoryDecision!.calls).toHaveLength(1);
  });

  it('rejects a changed plan body even if its target version is current', async () => {
    const service = await setup(() => JSON.stringify({ facts: [fact], activities: [] }));
    const frozen = await service.extractCompactionSegment(text);
    frozen.facts[0]!.content = '错误内容';
    expect((await service.applyFlushExtraction(frozen, options)).report.facts_stored).toBe(0);
  });

  it('continues with independent items after a missing destination', async () => {
    const service = await setup(() => JSON.stringify({
      facts: [{ ...fact, title: '失效目录', folder: '已移除' }, fact],
      activities: [{content:'完成舞蹈练习。', decision:'retain', evidence:['完成舞蹈练习。']}],
    }));
    service.setAutoCreateSubfolders(false);
    const plan = await service.extractCompactionSegment(text);
    expect((await service.applyFlushExtraction(plan, options)).report)
      .toMatchObject({ facts_stored: 1, activities_stored: 1 });
  });
});

describe('queued compaction mutation watermark', () => {
  it.each(['delete', 'edit', 'retry', 'legacy'])('keeps the original note precondition after %s', async mode => {
    let calls = 0;
    const service = await setup(() => {
      if (mode === 'retry' && ++calls === 1) throw new Error('ETIMEDOUT');
      return JSON.stringify({ facts: [fact], activities: [] });
    });
    const note = service.write(null, fact.title, '我周一排练。', 'create');
    const stamp = service.captureFlushPolicy();
    const queued = mode === 'legacy' ? stamp.split('@')[0] : stamp;
    if (mode === 'retry') {
      await expect(service.extractCompactionSegment(text, null, null, queued)).rejects.toThrow('ETIMEDOUT');
    }
    if (mode === 'edit') service.updateById(note.noteId, null, '改为周三排练。');
    else await service.delete(note.noteId);
    const plan = await service.extractCompactionSegment(text, null, null, queued);
    expect(plan.fences).toEqual([null]);
    expect((await service.applyFlushExtraction(plan, options)).report.facts_stored).toBe(0);
    expect(service.read(note.noteId)?.content).toBe(mode === 'edit' ? '改为周三排练。' : undefined);
  });

  it.each(['same', 'other', 'legacy'])('guards a newly created title before the first drain: %s', async mode => {
    const service = await setup(() => JSON.stringify({ facts: [fact], activities: [] }));
    const stamp = service.captureFlushPolicy();
    const queued = mode === 'legacy' ? stamp.split('@')[0] : stamp;
    const title = mode === 'other' ? '拉伸训练' : fact.title;
    const note = service.write(null, title, '我的手动版本。', 'create');
    const plan = await service.extractCompactionSegment(text, null, null, queued);
    if (mode === 'same') {
      expect(plan.fences).toEqual([null]);
      expect((await service.applyFlushExtraction(plan, options)).report.facts_stored).toBe(0);
    } else {
      // Unrelated creations are harmless. Old pre-watermark segments cannot
      // establish creation ordering, so only edits and deletes are fenced.
      expect(plan.fences?.[0]).toBeTruthy();
    }
    expect(service.read(note.noteId)?.content).toBe('我的手动版本。');
  });

  it('allows an independent fact after another title changes and drops the counter after binding', async () => {
    const service = await setup(() => JSON.stringify({ facts: [fact], activities: [] }));
    const other = service.write(null, '跑步训练', '我周二跑步。', 'create');
    const stamp = service.captureFlushPolicy();
    service.updateById(other.noteId, null, '我周三跑步。');
    expect(service.captureFlushPolicy()).not.toBe(stamp);
    const plan = await service.extractCompactionSegment(text, null, null, stamp);
    expect(plan.policy).toBe(stamp.split('@')[0]);
    expect(plan.fences?.[0]).toBeTruthy();
    service.updateById(other.noteId, null, '我周日跑步。');
    expect((await service.applyFlushExtraction(plan, options)).report.facts_stored).toBe(1);
  });
});
