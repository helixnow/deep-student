import { afterEach, describe, expect, it } from 'vitest';
import { changedSince, hasFlushRevocation, mutationEpoch } from '../repository/write-guards.ts';
import { groundedResponse } from '../src/extraction-evidence.ts';
import { editFactLine, reviseFactLines } from '../src/fact-revision.ts';
import { buildDecisionPrompt, buildNewFactPrompt, parseDecisionResponse } from '../src/llm-decision.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';

let host: MemoryHost | undefined;
afterEach(async () => { await host?.dispose(); host = undefined; });

async function setup(model: (prompt: string) => string) {
  host = await setupMemoryHost({ memoryDecision: model });
  return host.host.ctx.memory as unknown as MemoryServiceImpl;
}

describe('automatic changes retain source and object boundaries', () => {
  const previous = '我的联考在7月9日。';
  const next = '我的联考改到8月6日。';
  const turn = { sessionId: 'lesson', messageId: 'reply', variantId: 'first' };
  it('uses a non-destructive decision vocabulary in both languages', () => {
    for (const [content, title] of [[next, '联考'], ['My test is on Sunday.', 'Exam']] as const) {
      const prompt = buildDecisionPrompt(content, title, [], true);
      expect(prompt).toContain('UPDATE');
      expect(prompt).not.toContain('DELETE');
    }
  });
  it('only offers creation or no change when similar notes are read-only deduplication context', () => {
    for (const text of ['本周六改到西馆自习', 'This Saturday only, study in the west wing']) {
      const prompt = buildNewFactPrompt(text, 'Study', [
        { note_id: 'private-id', title: 'Hours', content_preview: 'Saturday 9am' },
      ]);
      expect(prompt).toContain('Saturday 9am');
      expect(prompt).toContain('"ADD" | "NONE"');
      expect(prompt).not.toMatch(/private-id|APPEND|UPDATE|DELETE/);
    }
  });
  it.each([
    { event:'DELETE', line:previous, stored:false },
    { event:'UPDATE', line:undefined, stored:false },
    { event:'UPDATE', line:'我的听力考试在7月9日。', stored:false },
    { event:'UPDATE', line:previous, stored:true },
  ])('only changes a uniquely identified old line %#', async ({event,line,stored}) => {
    let target = '';
    const fact = { title: '联考日期', content: next, folder: null, decision:'retain', evidence:[next] };
    const service = await setup(prompt => prompt.includes('## 新记忆')
      ? JSON.stringify({event,target_note_id:target,replace_line:line,confidence:0.99})
      : JSON.stringify({ facts: [fact], activities: [] }));
    const independent = '午饭后练习小提琴。';
    target = service.write(null, fact.title, previous+'\n'+independent, 'create').noteId;
    const user = '请记住，' + next;
    expect(await service.extractAndStoreMemory(user, '好的', null, turn)).toBe(stored ? 1 : 0);
    expect(service.read(target)?.content).toBe((stored ? next : previous)+'\n'+independent);
    expect(host!.db.pluck('SELECT count(*) FROM notes WHERE title=?1', [fact.title])).toBe(1);
    const state = host!.db.pluck("SELECT event FROM memory_write_idempotency WHERE event LIKE 'EXTRACTION_%'");
    expect(state).toBe(stored ? 'EXTRACTION_DONE' : 'EXTRACTION_REVIEW');
    expect(await service.extractAndStoreMemory(user, '好的', null, turn)).toBe(0);
  });
  it.each([true, false])('revises stale titles atomically without collisions, occupied=%s', async occupied => {
    let id = '';
    const folder = '经历/时间节点';
    const title = '周三物理课';
    const updated = '物理课';
    const change = '物理课改到每周四';
    const service = await setup(prompt => prompt.includes('## 新记忆')
      ? JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1,
        merged_line: change, updated_title: updated, confidence: 1 })
      : JSON.stringify({ facts: [{ title, folder, content: change,
        decision: 'retain', evidence: [change] }], activities: [] }));
    id = service.write(folder, title, '每周三物理课', 'create').noteId;
    if (occupied) service.write(folder, updated, '物理课备考计划', 'create');
    expect(await service.extractAndStoreMemory(change, '好的', null, turn)).toBe(1);
    expect(service.read(id)).toMatchObject({ title: occupied ? title : updated, content: change });
  });
  it('retains the time in the selected line when only the room changes', async () => {
    let id = '';
    const change = '物理课教室改为东楼，时间不变';
    const merged = '物理课周四上午九点在东楼';
    const service = await setup(prompt => prompt.includes('## 新记忆')
      ? JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1, merged_line: merged, confidence: 1 })
      : JSON.stringify({ facts: [{ title: '物理课', folder: '经历/时间节点', content: change,
        decision: 'retain', evidence: [change] }], activities: [] }));
    id = service.write('经历/时间节点', '物理课', '物理课周四上午九点在西楼', 'create').noteId;
    expect(await service.extractAndStoreMemory(change, '好的', null, turn)).toBe(1);
    expect(service.read(id)?.content).toBe(merged);
  });
  it.each([
    ['周三上午', '周五下午借琴，周日19点还琴。'],
    ['周四上午', '周三上午借琴，周日19点还琴。'],
    ['周', '周三上午借琴，周日19点还琴。'],
  ])('changes only a unique span of the authorized line: %s', async (before, result) => {
    let id = '';
    const user = '改成周五下午借琴。';
    const service = await setup(prompt => prompt.includes('## 新记忆')
      ? JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1,
        edit: { before, after: '周五下午' }, confidence: 1 })
      : JSON.stringify({ facts: [{ target: 1, content: user, decision: 'retain', evidence: [user] }], activities: [] }));
    id = service.write(null, '借琴', '周三上午借琴，周日19点还琴。', 'create').noteId;
    await service.extractAndStoreMemory(user, '', null, turn);
    expect(service.read(id)?.content).toBe(result);
  });
  it('matches every edit on the original line even when replacements create new matches', () => {
    expect(editFactLine('A🚲ABC', [
      { before: 'B', after: 'C' }, { before: 'C', after: 'B' }, { before: 'A🚲', after: '🚲' },
    ])).toBe('🚲ACB');
  });
  it.each([
    { edits: null }, { edits: [] }, { edits: {} }, { edit: null },
    { edits: [{ before: 'a', after: 'b' }, { before: 'c' }] },
    { edits: [{ before: 'a', after: 'b\nc' }] },
    { edits: [{ before: 'a', after: 'b' }], edit: { before: 'c', after: 'd' } },
    { edits: [{ before: 'a', after: 'b' }], merged_line: 'replacement' },
  ])('rejects malformed patches instead of decoding a legacy whole-line update %#', patch => {
    expect(parseDecisionResponse(JSON.stringify({ event: 'UPDATE', replace_line_number: 1, ...patch }))).toBeNull();
  });
  it.each([
    ['南楼', '每周五在西馆与小黎借球拍练习45分钟，次日归还球拍。'],
    ['北楼', null], // missing span
    ['三在南楼', null], // overlap
    ['拍', null], // ambiguous span
  ])('commits every change together, leaving other fields and scoped exceptions intact %#', async (before, expected) => {
    let id = '';
    const old = '每周三在南楼与小黎借球拍练习45分钟，次日归还球拍。';
    const exception = '仅一月首周暂停练习。';
    const change = '今后改成周五在西馆。';
    const service = await setup(prompt => prompt.includes('## 新记忆')
      ? JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1, confidence: 1,
        edits: [{ before, after: '西馆' }, { before: '周三', after: '周五' }] })
      : JSON.stringify({ facts: [{ target: 1, content: change, decision: 'retain', evidence: [change] }], activities: [] }));
    id = service.write(null, '练习', old + '\n' + exception, 'create').noteId;
    await service.extractAndStoreMemory(change, '', null, turn);
    expect(service.read(id)?.content).toBe((expected ?? old) + '\n' + exception);
  });
  it('does not interpret a bare row number as permission to overwrite a whole line', async () => {
    let id = '';
    const bare = () => JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1, confidence: 1 });
    const service = await setup(bare);
    const prior = '每周日我在体育馆练习跳远四十分钟。';
    id = service.write(null, '跳远', prior, 'create').noteId;
    expect(parseDecisionResponse(bare())).toBeNull();
    const result = await service.writeSmart(null, '跳远', '改周一。', 'fact', null, null, 'auto_extract', 's1');
    expect(result.event).toBe('SKIPPED');
    expect(service.read(id)?.content).toBe(prior);
  });
  it.each([
    { before: '周二', append: '仅九月首周暂停活动。', stored: true },
    { before: '周四', append: '仅九月首周暂停活动。', stored: false },
    { before: '周二', append: '邮箱 test@example.com', stored: false },
    { before: '周二', append: '多行\n错误', stored: false },
  ])('edits the recurring rule and appends the new exception in one write %#', async ({ before, append, stored }) => {
    let id = '';
    const prior = '周二排练半小时。\n八月份改在户外。';
    const change = '排练以后改周五。';
    const exception = '仅九月首周暂停活动。';
    const user = change + exception;
    const service = await setup(prompt => {
      if (prompt.includes('## 新记忆')) {
        expect(prompt).toContain(change + '\n' + exception);
        return JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1,
          edits: [{ before, after: '周五' }], append_lines: [append], confidence: 1 });
      }
      return JSON.stringify({ facts: [change, exception].map(content => ({
        target: 1, content, decision: 'retain', evidence: [content],
      })), activities: [] });
    });
    id = service.write(null, '合唱团排练', prior, 'create').noteId;
    expect(await service.extractAndStoreMemory(user, '', null, turn)).toBe(stored ? 1 : 0);
    const expected = stored ? '周五排练半小时。\n八月份改在户外。\n' + exception : prior;
    expect(service.read(id)?.content).toBe(expected);
    if (stored) {
      expect(await service.extractAndStoreMemory(user, '', null, turn)).toBe(0);
      expect(service.read(id)?.content).toBe(expected);
    }
  });
  it('resolves the selected label only inside the supplied directory', () => {
    const label = { title: '联考日期', folder: '经历/时间节点' };
    const resolve = (target: number) => groundedResponse(JSON.stringify({ facts: [
      { target, title: '日期更正', content: next, decision: 'retain', evidence: [next] },
    ] }), [next], next, 'extraction', [label]);
    expect(JSON.parse(resolve(1)).facts).toEqual([{ ...label, content: next }]);
    expect(() => resolve(2)).toThrow('Invalid memory extraction element');
  });
  it('preserves the admitted replacement for an incomplete retraction without passing excluded text or replies', async () => {
    let id = '';
    let decisionPrompt = '';
    const correction = '周二的排练是室友的，我改到周五在家排练';
    const service = await setup(prompt => {
      if (prompt.includes('## 新记忆')) {
        decisionPrompt = prompt;
        return JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 1,
          merged_line: '周五在家排练，每次半小时', confidence: 1 });
      }
      return JSON.stringify({ facts: [{ target: 1, content: '撤回本人周二排练',
        decision: 'retain', evidence: ['周二的排练是室友的'] }], activities: [] });
    });
    id = service.write(null, '排练', '周二排练，每次半小时', 'create').noteId;
    await service.extractAndStoreMemory('请记住' + correction + '。不要记住住址在山前路。', '助手补充周日排练', null, turn);
    expect(decisionPrompt).toContain(correction);
    expect(decisionPrompt).not.toMatch(/山前路|助手补充/);
    expect(service.read(id)?.content).toBe('周五在家排练，每次半小时');
  });
  it('marks only facts written in this session, without sending the session id or old text', async () => {
    const prompts: string[] = [];
    const service = await setup(prompt => {
      prompts.push(prompt);
      return JSON.stringify({ facts: [], activities: [] });
    });
    const scope = { spaceId: null, memoryScope: 'global_only' as const, sessionId: 'private-session-a' };
    const current = service.scoped(scope);
    current.write(null, '排练', '周一在星辰剧场排练', 'create');
    service.scoped({ ...scope, sessionId: 'private-session-b' }).write(null, '搭档', '搭档喜欢夜跑', 'create');
    await current.extractMemoryCandidates('我跟搭档的排练改到周五', '', null);
    const directory = JSON.parse(prompts[0]!.split('\n').find(line => line.startsWith('{"1":'))!) as
      Record<string, { entry: { title: string }; sameSession?: boolean }>;
    expect(Object.values(directory).filter(item => item.sameSession).map(item => item.entry.title)).toEqual(['排练']);
    expect(prompts[0]).not.toMatch(/private-session|星辰剧场|夜跑/);
  });
  it('locates a correction outside the recent titles without sending note bodies', async () => {
    const prompts: string[] = [];
    const service = await setup(prompt => {
      prompts.push(prompt);
      return JSON.stringify({ facts: [], activities: [] });
    });
    service.write(null, '晨星天文固定辅导时段', '不应暴露的旧教室', 'create');
    for (let i = 0; i < 24; i++) service.write(null, '英语练习' + i, '听写练习', 'create');
    expect(service.extractionTargets().slice(0, 10).map(t => t.title)).not.toContain('晨星天文固定辅导时段');
    await service.extractMemoryCandidates('晨星天文辅导改到行远楼', '', null);
    expect(prompts[0]).toContain('晨星天文固定辅导时段');
    expect(prompts[0]).not.toContain('不应暴露的旧教室');
  });
  it('finds an old fact by its subject even when the title shares no words with the correction', async () => {
    const prompts: string[] = [];
    const service = await setup(prompt => {
      prompts.push(prompt);
      return JSON.stringify({ facts: [], activities: [] });
    });
    service.write(null, '轮班表', '每周六到兰苑北门取工具箱，交接员姓陆', 'create');
    for (let i = 0; i < 24; i++) service.write(null, '英语阅读' + i, '阅读练习', 'create');
    expect(service.extractionTargets().slice(0, 10).map(t => t.title)).not.toContain('轮班表');
    await service.extractMemoryCandidates('以后取工具箱改在周五', '', null);
    expect(prompts[0]).toContain('轮班表');
    expect(prompts[0]).toContain('"取工具箱"');
    expect(prompts[0]).toContain('"工具"');
    expect(prompts[0]).not.toContain('兰苑');
    expect(prompts[0]).not.toContain('交接员');
  });
  it('uses the selected row of the scoped fact without exposing other spaces to extraction', async () => {
    let id = '';
    const service = await setup(prompt => {
      if (prompt.includes('## 新记忆')) {
        expect(prompt).toContain(JSON.stringify({ line: 2, text: previous }));
        return JSON.stringify({ event: 'UPDATE', target_note_id: id, replace_line_number: 2, confidence: 1,
          edits: [{ before: '在7月9日', after: '改到8月6日' }] });
      }
      expect(prompt).toContain(JSON.stringify({ title: '联考日期', folder: '经历/时间节点' }));
      expect(prompt).not.toContain('其他空间标题');
      expect(prompt).not.toContain(previous);
      return JSON.stringify({ facts: [{ title: '联考日期', folder: '经历/时间节点', content: next,
        decision: 'retain', evidence: [next] }], activities: [] });
    });
    const makeScope = (spaceId: string) => {
      const rootFolderId = 'fld_' + spaceId;
      host!.repos.folders.createFolder(host!.db, { id: rootFolderId, title: spaceId, isExpanded: true,
        isFavorite: false, sortOrder: 0, createdAt: Date.now(), updatedAt: Date.now() });
      const scope = { spaceId, rootFolderId, memoryScope: 'space_isolated' as const };
      host!.repos.studySpaces.upsertProfile(host!.db, scope);
      return scope;
    };
    service.scoped(makeScope('B')).write(null, '其他空间标题', 'private', 'create');
    const scope = makeScope('A');
    const scoped = service.scoped(scope);
    id = scoped.write('经历/时间节点', '联考日期', '报名已完成。\n' + previous, 'create').noteId;
    expect(await scoped.extractAndStoreMemory(next, '好的', null, { ...turn, ...scope })).toBe(1);
    expect(scoped.read(id)?.content).toBe('报名已完成。\n' + next);
  });
  it('preserves CRLF and requires a unique verbatim old line even when surface terms overlap', () => {
    const old = '晚饭后做阅读训练。\r\n午间散步时听日语。';
    expect(reviseFactLines(old, 'Dinner is for sketching.', '晚饭后做阅读训练。'))
      .toBe('Dinner is for sketching.\r\n午间散步时听日语。');
    expect(reviseFactLines(old, '晚饭后练毛笔字。')).toBeNull();
    expect(reviseFactLines(old, '晚饭后练毛笔字。', '晚饭后做阅读训练')).toBeNull();
    expect(reviseFactLines('x\nx', 'y', 'x')).toBeNull();
    expect(reviseFactLines('x', 'y\nz', 'x')).toBeNull();
  });
  it('isolates a bad destination without committing rejected directories', async () => {
    const valid = { title:'读书', content:'我固定在午饭后精读英语。', folder:null, decision:'retain', evidence:['我固定在午饭后精读英语。'] };
    const service = await setup(() => JSON.stringify({facts:[{ ...valid, title:'副本', folder:'不存在的目录' },valid],
      activities:[{content:'精读了一篇英语文章。', decision:'retain', evidence:['精读了一篇英语文章。']}]}));
    service.setAutoCreateSubfolders(false);
    expect(await service.extractAndStoreMemory('请记住，我固定在午饭后精读英语。精读了一篇英语文章。', '好的', null, turn)).toBe(1);
    expect(host!.db.pluck("SELECT count(*) FROM folders WHERE title='不存在的目录'")).toBe(0);
    expect(host!.db.pluck("SELECT count(*) FROM notes WHERE title='读书'")).toBe(1);
    expect(host!.db.pluck("SELECT count(*) FROM notes WHERE title LIKE '__daily_log_%'")).toBe(1);
  });
  it('preserves the first binding through a failed inference and a user deletion', async () => {
    let calls = 0;
    const fact = { title:'自习习惯',content:'我每晚读半小时传记。',folder:null, decision:'retain', evidence:['我每晚读半小时传记。'] };
    const service = await setup(() => {
      if (++calls === 1) throw new Error('ETIMEDOUT');
      return JSON.stringify({facts:[fact],activities:[]});
    });
    const {noteId} = service.write(null, fact.title, fact.content, 'create');
    const fire = () => service.extractAndStoreMemory('请记住，'+fact.content, '好的', null, turn);
    await expect(fire()).rejects.toThrow('ETIMEDOUT');
    await service.delete(noteId);
    expect(await fire()).toBe(0);
    expect(host!.db.pluck("SELECT count(*) FROM notes WHERE title=?1 AND deleted_at IS NULL",[fact.title])).toBe(0);
  });
  it('uses a local sequence, isolates unrelated titles and keeps revocations across a toggle', async () => {
    const service = await setup(() => '{}');
    const { db } = host!;
    const start = mutationEpoch(db);
    const {noteId} = service.write(null, '乐理', '我喜欢先看五线谱。', 'create');
    expect(changedSince(db, '乐理', start)).toBe(true);
    expect(changedSince(db, '地理', start)).toBe(false);
    const afterCreate = mutationEpoch(db);
    expect(changedSince(db, '乐理', afterCreate)).toBe(false);
    service.updateById(noteId, null, '我习惯先看简谱。');
    expect(changedSince(db, '乐理', afterCreate)).toBe(true);
    expect(changedSince(db, '地理', afterCreate)).toBe(false);
    expect(hasFlushRevocation(db)).toBe(false);
    for (let i = 0; i < 2; i++) {
      service.setPrivacyMode(true);
      service.setPrivacyMode(false);
      expect(hasFlushRevocation(db)).toBe(true);
    }
  });
});
