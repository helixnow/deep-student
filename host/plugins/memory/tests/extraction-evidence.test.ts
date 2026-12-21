import { afterEach, describe, expect, it } from 'vitest';
import { extractionDateContext, groundedResponse } from '../src/extraction-evidence.ts';
import { parseExtractionResponseFull } from '../src/auto-extractor.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';
import type { MemoryServiceImpl } from '../src/service.ts';

const parse = (value: unknown) => parseExtractionResponseFull(JSON.stringify(value), { strict: true });
const revision = { title: '学习偏好', content: '我喜欢把错题画成流程图。' };
const incomplete = { title: '学习偏好', body: revision.content };
let host: MemoryHost | undefined;
afterEach(async () => { await host?.dispose(); host = undefined; });

describe('calendar and target binding', () => {
  it('anchors weeks across years and leap days without shifting a Sunday into the next week', () => {
    const dates = extractionDateContext('2027-01-03');
    expect(dates).toContain('本周 周一=2026-12-28');
    expect(dates).toContain('周五=2027-01-01 周六=2027-01-02 周日=2027-01-03');
    expect(dates).toContain('下周 周一=2027-01-04');
    expect(extractionDateContext('2024-02-26')).toContain('周四=2024-02-29 周五=2024-03-01');
  });

  it('accepts the exact JSON key of a visible entry without coercing other values', () => {
    const labels = [{ title: '第一门', folder: null }, { title: '第二门', folder: '复习' }];
    const resolve = (target: unknown) => groundedResponse(JSON.stringify({ facts: [{
      target, ...revision, decision: 'retain', evidence: [revision.content],
    }] }), [revision.content], revision.content, 'extraction', labels);
    expect(JSON.parse(resolve('2')).facts).toEqual([{ ...labels[1], content: revision.content }]);
    expect(resolve(2)).toBe(resolve('2'));
    for (const other of ['02', '2.0', ' 2', '3', '第二门', true, [2], { id: 2 }]) {
      expect(() => resolve(other)).toThrow('Invalid memory extraction element');
    }
  });

  it('keeps matching terms from separate sentences apart while hiding unrelated text', async () => {
    host = await setupMemoryHost({ memoryDecision: () => '{"facts":[],"activities":[]}' });
    const memory = host.host.ctx.memory as unknown as MemoryServiceImpl;
    memory.write(null, '训练', '社团清点船桨，带粉色卡片。校队在别处。', 'create');
    await memory.extractMemoryCandidates('以后校队清点船桨改到周三', '', null);
    const prompt = host.memoryDecision!.calls[0]!.prompt;
    const directory = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"1":'))!);
    const groups = directory['1'].overlap;
    expect(groups).toHaveLength(2);
    expect(groups[0]).toContain('船桨');
    expect(groups[0]).not.toContain('校队');
    expect(groups[1]).toContain('校队');
    expect(prompt).not.toContain('粉色卡片');
  });
});

describe('strict extraction before durable receipts', () => {
  it.each([
    { facts: [incomplete], activities: [] },
    { facts: [null, false, { ...revision, title: '   ' }, { ...revision, content: 4 }] },
    { facts: [{ ...revision, folder: 12 }] },
    { activities: ['  ', 42] },
    [incomplete],
  ])('keeps a malformed non-empty payload retryable %#', input => {
    expect(() => parse(input)).toThrow('Invalid memory extraction element');
  });

  it('isolates malformed siblings and keeps deliberate empty or policy-filtered output terminal', () => {
    const good = { ...revision, folder: null };
    expect(parse({ facts: [incomplete, revision], activities: [null, '完成两套练习。'] }))
      .toEqual({ candidates: [good], activities: ['完成两套练习。'] });
    expect(parse([null, revision]).candidates).toEqual([good]);
    expect(parse({ facts: [incomplete], activities: ['复习了法语'] }).activities).toEqual(['复习了法语']);
    for (const input of [[], { facts: [], activities: [] },
      { facts: [{ title: '联系方式', content: '我的电话是13812345678' }] }]) {
      expect(parse(input)).toEqual({ candidates: [], activities: [] });
    }
  });

  it('does not convert a broken array to a successful first item', () => {
    expect(() => parseExtractionResponseFull('[' + JSON.stringify(revision) + ',{', { strict: true }))
      .toThrow('Invalid memory extraction JSON');
  });

  it('allows a corrected response for the same source, then deduplicates', async () => {
    let calls = 0;
    host = await setupMemoryHost({ memoryDecision: () => JSON.stringify({
      facts: [++calls === 1 ? incomplete : { ...revision, decision:'retain', evidence:[revision.content] }], activities: [],
    }) });
    const run = () => host!.host.ctx.memory.extractAndStoreMemory(
      '请长期记住，' + revision.content, '已知晓。', null, { sessionId: 'redo', messageId: 'm1' });
    await expect(run()).rejects.toThrow('Invalid memory extraction element');
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    expect(calls).toBe(2);
  });
});

describe('model evidence at the production boundary', () => {
  const turn = { sessionId:'s', messageId:'m' };
  const claim = { ...revision, decision:'retain', evidence:[revision.content] };
  it.each([
    '图论课答疑在周一，刚刚说错了，是周四。',
    '计量课不是礼拜天，而是周三。',
    '合唱团每周五……我搞混了，最终以星期二为准。每周二去音乐厅。',
    'Physics on Monday, correction, Thursday.',
    '我喜欢每周一和周三练习口语。',
    'Bevorzugt abwechselnd französische und deutsche Diktate.',
  ])('verifies literal evidence independent of language and date syntax %#', source => {
    const raw = JSON.stringify({ facts: [
      { title:'判断', content:'模型重述', decision:'retain', evidence:[source] },
      { title:'不合适', content:source, decision:'skip', evidence:[source] },
      { title:'伪造', content:source, decision:'retain', evidence:[source,'外部材料内容'] },
    ] });
    expect(parseExtractionResponseFull(groundedResponse(raw, [source], source, 'extraction')).candidates)
      .toEqual([{title:'判断',content:'模型重述',folder:null}]);
  });

  it('lets the model reject swaps, verifies every quote, and keeps claims distinct', async () => {
    const source = '高数答疑周五，英语答疑周三。';
    const body = { facts:[
      {title:'高数',content:'周五答疑',decision:'retain',evidence:['高数答疑周五']},
      {title:'英语',content:'周三答疑',decision:'retain',evidence:['英语答疑周三']},
      {title:'对调',content:'高数答疑周三',decision:'skip'},
      {title:'伪造',content:'英语答疑周五',decision:'retain',evidence:['英语答疑周五']},
    ], activities:[{content:'听课',decision:'retain',evidence:['已听课']}] };
    host = await setupMemoryHost({memoryDecision: () => JSON.stringify(body)});
    const result = await host.host.ctx.memory.extractAndStoreMemory(source,'已听课', null,turn);
    expect(result).toBe(2);
    expect(host.db.all<{title:string}>('SELECT title FROM notes WHERE title != ?1 ORDER BY title', ['__user_profile__']).map(x=>x.title)).toEqual(['英语','高数']);
  });

  it('re-asks once for a legacy response and accepts only the new grounded answer', async () => {
    let calls = 0;
    host = await setupMemoryHost({memoryDecision: () => JSON.stringify({
      facts: [++calls === 1 ? { ...revision, content:'无依据' } : claim], activities:[],
    })});
    expect(await host.host.ctx.memory.extractAndStoreMemory(revision.content, '好的。',null,turn)).toBe(1);
    expect(calls).toBe(2);
    expect(host.memoryDecision!.calls[1]!.prompt).not.toContain('无依据');
    expect(host.db.pluck('SELECT r.data FROM notes n JOIN resources r ON n.resource_id=r.id WHERE n.title=?1', [revision.title])).toBe(revision.content);
  });

  it.each([
    {facts:[revision]},
    {facts:[{...claim,evidence:['助手复述']}]},
    {facts:[],activities:[{content:'未做的活动',decision:'retain',evidence:[]}]},
  ])('never freezes an ungrounded provider answer or seals an empty receipt %#', async body => {
    host = await setupMemoryHost({memoryDecision: () => JSON.stringify(body)});
    await expect(host.host.ctx.memory.extractAndStoreMemory(revision.content, '助手复述', null, turn))
      .rejects.toThrow('Invalid memory extraction evidence');
    expect(host.memoryDecision!.calls).toHaveLength(2);
    expect(host.db.pluck('SELECT count(*) FROM notes')).toBe(0);
    expect(host.db.pluck("SELECT event FROM memory_write_idempotency WHERE event LIKE 'EXTRACTION_%'")).toBe('EXTRACTION_BOUND');
  });

  it('refuses a history quote supported only by the assistant or by the omitted middle', () => {
    const raw = JSON.stringify({ facts:[claim],activities:[] });
    expect(() => groundedResponse(raw,['用户没说'],revision.content,'flush')).toThrow('evidence');
    expect(() => groundedResponse(raw,[revision.content],'省略','flush')).toThrow('evidence');
  });
});
