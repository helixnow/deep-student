import { describe, expect, it } from 'vitest';
import { normalizeCalendarDates, rankTemporalCandidates, requestedCalendarDay } from '../src/temporal-ranking.ts';

const doc = (title: string | null, text: string) => ({ hit: { title, text } });

describe('temporal evidence in sibling editions', () => {
  const older = doc('建筑史 课程设计 2023年旧版', '2023年12月旧学期，正式定稿');
  const future = doc('建筑史 课程设计 2025年春季计划', '仅为预告，不适用于2024年秋季');
  const draft = doc('建筑史 课程设计 征求意见稿', '2024-12-03 草案已作废，以正式版为准');
  const final = doc('建筑史 课程设计 定稿', '2024-12-03 正式版。此前草案作废。');
  const unrelated = doc('建筑史 过程考核 定稿', '2024-12-03 正式版');
  const entries = [older, unrelated, future, draft, final];

  it('distinguishes a dated lookup from an ambiguous comparison or a range', () => {
    const match = requestedCalendarDay('十月十四号那次的反思');
    expect(match?.('2026-10-14 复习')).toBe(true);
    expect(match?.('2026-10-28 复习')).toBe(false);
    expect(requestedCalendarDay('2026年十月十四日')?.('2025-10-14')).toBe(false);
    expect(requestedCalendarDay('十月十四号和十月二十号')).toBeNull();
    expect(requestedCalendarDay('十月十四号之前')).toBeNull();
    expect(requestedCalendarDay('不是十月十四号')).toBeNull();
    expect(requestedCalendarDay('2025-02-29')).toBeNull();
    expect(requestedCalendarDay('2024-02-29')?.('2024年2月29号')).toBe(true);
  });

  it('matches a month in prose, retains other topics in place and does not mutate hits', () => {
    const ranked = rankTemporalCandidates('2024年十二月课程设计最终版', entries);
    expect(ranked[0]).toBe(final);
    expect(ranked[1]).toBe(unrelated);
    expect(entries[0]).toBe(older);
    expect(new Set(ranked)).toEqual(new Set(entries));
  });

  it('respects the requested edition even if that edition is no longer current', () => {
    expect(rankTemporalCandidates('2024年12月的征求意见稿', entries)[0]).toBe(draft);
    expect(rankTemporalCandidates('2023年的要求', entries.toReversed())[0]).toBe(older);
    expect(rankTemporalCandidates('2025年春季预告', entries)[0]).toBe(future);
    expect(rankTemporalCandidates('2024年秋季，排除旧版和计划', entries)[0]).toBe(final);
  });

  it('distinguishes a revoked draft and an excluded version from edition comparisons', () => {
    expect(rankTemporalCandidates('请查已作废的草案', entries)[0]).toBe(draft);
    expect(rankTemporalCandidates('2025年春季预告，别用旧版', entries)[0]).toBe(future);
    expect(rankTemporalCandidates('旧版和草稿有哪些差异', entries)).toEqual(entries);
  });

  it('disregards a negated year, including when it occurs only in the body', () => {
    const next = doc('建筑史 课程设计 计划', '2025年春季开始，不适用于2024年秋季');
    expect(rankTemporalCandidates('2024年秋季', [next, final])[0]).toBe(final);
  });

  it('ranks English terms by explicit year, semester and version', () => {
    const first = doc('Art 2024 Spring Final', 'Spring 2024');
    const second = doc('Art Fall 2024 Draft', 'Fall 2024');
    const third = doc('Art 2024 Fall Final', 'Fall 2024');
    expect(rankTemporalCandidates('Fall 2024 final', [first, second, third])[0]).toBe(third);
  });

  it.each(['课程设计', '对比2024年草稿和终稿', '对比2023年、2024年两个定稿', '2023-2024学年', '2024年春季和秋季'])(
    'retains fused order for an unconstrained or multi-period request %s', query => {
      expect(rankTemporalCandidates(query, entries)).toEqual(entries);
    },
  );

  it('does not assume a plan as the topic means the user requested a preview', () => {
    const preview = doc('研学方案 2024年预告', '');
    const current = doc('研学方案 2024年终稿', '');
    expect(rankTemporalCandidates('2024年研学计划', [preview, current])[0]).toBe(current);
    const proposal = doc('研学方案 2024年12月初稿', '');
    expect(rankTemporalCandidates('2024年12月研学方案终稿', [proposal, current])[0]).toBe(current);
  });

  it('distinguishes the publication date from a stated applicable semester', () => {
    const issued = doc('素描 2026年定稿', '2026年12月发布。适用于2027年春季。');
    const active = doc('素描 2025年定稿', '2025年12月发布。适用于2026年春季。');
    expect(rankTemporalCandidates('2026年春季素描要求', [issued, active])[0]).toBe(active);
    expect(rankTemporalCandidates('2026年12月发布的素描要求', [active, issued])[0]).toBe(issued);
  });

  it('retains the order of multiple passages from one document', () => {
    const passages = ['2023年', '2024年'].map(text => ({
      hit: { title: '研讨课', text, identity: { resourceId: 'same' } },
    }));
    expect(rankTemporalCandidates('2024年研讨课', passages)).toEqual(passages);
  });

  it.each(['2026年以前的物理', '2026-12-18之后的考试', '对比2026-12-18和2026-12-19',
    '比较2026年12月18日和19日', 'physics before 2026'])('preserves order across a range: %s', query => {
    const pair = [doc('物理 2025年', ''), doc('物理 2026-12-19', ''), doc('物理 2026-12-18', '')];
    expect(rankTemporalCandidates(query, pair)).toEqual(pair);
  });

  it('keeps the positive year after a contrast', () => {
    const pair = [doc('课程 2025年', ''), doc('课程 2026年', '')];
    expect(rankTemporalCandidates('不是2025而是2026年的课程要求', pair)[0]).toBe(pair[1]);
  });

  it('distinguishes withdrawal of the document from withdrawal of a prior draft', () => {
    const cancelled = doc('课程 2026年定稿', '课程要求。此稿已废止。');
    const active = doc('课程 2026年修订版', '此前草案作废。');
    expect(rankTemporalCandidates('课程 2026年定稿', [cancelled, active])[0]).toBe(active);
    expect(rankTemporalCandidates('课程 2026年旧版', [active, cancelled])[0]).toBe(cancelled);
    expect(rankTemporalCandidates('课程 2026年修订版', [final, cancelled, active])[1]).toBe(active);
  });

  it('keeps unidentified and unrelated resources in place', () => {
    const unnamed = doc(null, '2024年定稿');
    expect(rankTemporalCandidates('2024年定稿', [older, unnamed, unrelated])).toEqual([older, unnamed, unrelated]);
  });

  it('aligns calendar text with ISO months and preserves ranges and non-calendar numbers', () => {
    expect(normalizeCalendarDates('2024年三月1日 / 2024年 03 月 / 2024.3 / 2024-03-01'))
      .toBe('2024-03-01 / 2024-03 / 2024-03 / 2024-03-01');
    expect(normalizeCalendarDates('2026年2月31日')).toBe('2026年2月31日');
    expect(normalizeCalendarDates('十月十四号那次复盘和3月31日')).toBe('10-14那次复盘和03-31');
    expect(normalizeCalendarDates('2024年二月二十九日')).toBe('2024-02-29');
    expect(normalizeCalendarDates('2025年二月二十九号')).toBe('2025年二月二十九号');
    expect(normalizeCalendarDates('二月三十日')).toBe('二月三十日');
    expect(normalizeCalendarDates('120240 2023-2024 学年')).toBe('120240 2023-2024 学年');
  });
});

describe('linked notices and renamed materials', () => {
  it('recognizes a stated former name without overriding an explicitly requested class or historical year', () => {
    const old = doc('山水课报名', '2023年秋季二班山水课');
    const sibling = doc('一班安排', '2024年秋季一班山水课');
    const current = doc('水彩入门', '2024年秋季二班，原“山水课”现更名为“水彩入门”。');
    const rows = [old, sibling, current];
    expect(rankTemporalCandidates('2024年秋季二班山水课', rows)[0]).toBe(current);
    expect(rankTemporalCandidates('2024年秋季一班山水课', rows)[0]).toBe(sibling);
    expect(rankTemporalCandidates('2023年秋季二班山水课', rows)[0]).toBe(old);
  });

  it('reads applicability on another page, preserving a distinct notice and the original page objects', () => {
    const page = (id: string, text: string) => ({ hit: { title: '实践周手册 ' + id, resourceId: id, text } });
    const reply = doc('实践周答疑', '2024年春季地点另行通知。');
    const end = page('P-72', 'P-72 参观入口是东门');
    const start = page('P-72', 'P-72 适用学期：2024年春季');
    const older = page('P-77', 'P-77 适用学期：2023年春季');
    expect(rankTemporalCandidates('实践周2024年春季入口', [reply, end, older, start])).toEqual([end, start, reply, older]);
  });

  it('ranks a historical page within a current handbook without displacing another source', () => {
    const page = (text: string) => ({ hit: { title: '合奏手册', resourceId: 'book', text } });
    const cover = page('本册适用于2026年秋季。春季学员沿用往期通知。');
    const prior = page('往期回顾：2026年春季交纸质谱。');
    const current = page('验收要求：带录音。');
    const unrelated = doc('写生手册', '2026年春季到美术馆集合。');
    const rows = [cover, unrelated, prior, current];
    expect(rankTemporalCandidates('合奏2026年春季交什么', rows)).toEqual([prior, unrelated, current, cover]);
    expect(rankTemporalCandidates('合奏2026年秋季验收', rows)).toEqual([cover, unrelated, current, prior]);
    expect(rankTemporalCandidates('合奏2026年春季与秋季对比', rows)).toEqual(rows);
  });

  it('keeps distinct references separate and respects the latest explicit correction', () => {
    const a = doc('规则', 'WS-9 收件');
    const b = doc('其他', 'WS-90 更正');
    const c = doc('时间', 'WS-9 更正时间');
    const d = doc('地点', 'WS-9 第二次更正地点');
    expect(rankTemporalCandidates('最新更正', [a, b, c, d])).toEqual([d, c, a, b]);
    expect(rankTemporalCandidates('原定地点', [a, b, c, d])[0]).toBe(a);
  });
});

describe('scope of linked document revisions', () => {
  it('does not treat a room shared by two courses as a notice number', () => {
    const rows = [doc('化学', '2025年 A-101'), doc('物理', '2026年 A-101 改为隔壁楼')];
    expect(rankTemporalCandidates('化学 2025年最终版', rows)).toEqual(rows);
    expect(rankTemporalCandidates('比较2025年和2026年最终版',
      [...rows, doc('饭堂', 'A-101 变更')]).slice(0, 2)).toEqual(rows);
  });
  it('does not elevate a different class or task on a title prefix', () => {
    const rows = [doc('地理一班作业', '2026年地点甲楼'), doc('地理二班考试', '适用于2026年考场乙楼')];
    expect(rankTemporalCandidates('地理2026年一班作业', rows)).toEqual(rows);
  });
  it('restores the original ahead of a correction when explicitly requested', () => {
    const original = doc('原文', '教室安排编号 Q-33，原定甲楼');
    const change = doc('勘误', 'Q-33 更正教室至乙楼');
    expect(rankTemporalCandidates('原定教室', [change, original])).toEqual([original, change]);
  });
  it('ignores another year even on an explicit reference', () => {
    const rows = [doc('化学', '2025年编号 T-01'), doc('勘误', 'T-01 2026年更正')];
    expect(rankTemporalCandidates('化学2025年最新通知', rows)).toEqual(rows);
  });
});
