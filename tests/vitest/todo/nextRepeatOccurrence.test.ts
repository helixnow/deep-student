/**
 * nextRepeatOccurrence — 重复任务「下次出现」预览
 *
 * 语义必须与后端 step_due_date / compute_next_due_date 一致：
 * - 从当前到期日推进一步
 * - 结果早于 today 时继续推进（跳过已错过周期）
 * - weekly byWeekday 以周一为一周起点，interval 按周差取模
 */
import { describe, it, expect } from 'vitest';
import { nextRepeatOccurrence, parseRepeatRule } from '@/features/todo/types';

describe('nextRepeatOccurrence', () => {
  it('daily 按 interval 推进', () => {
    expect(
      nextRepeatOccurrence({ freq: 'daily', interval: 1 }, '2026-06-10', '2026-06-01'),
    ).toBe('2026-06-11');
    expect(
      nextRepeatOccurrence({ freq: 'daily', interval: 3 }, '2026-06-10', '2026-06-01'),
    ).toBe('2026-06-13');
  });

  it('daily 逾期时跳到 >= today', () => {
    expect(
      nextRepeatOccurrence({ freq: 'daily', interval: 1 }, '2026-06-01', '2026-06-10'),
    ).toBe('2026-06-10');
  });

  it('weekly 普通每周 +7 天', () => {
    expect(
      nextRepeatOccurrence({ freq: 'weekly', interval: 2 }, '2026-06-10', '2026-06-01'),
    ).toBe('2026-06-24');
  });

  it('weekly byWeekday 找同周下一个命中日', () => {
    // 2026-06-10 是周三；每周一三五 → 下一个是周五 06-12
    expect(
      nextRepeatOccurrence(
        { freq: 'weekly', interval: 1, byWeekday: [1, 3, 5] },
        '2026-06-10',
        '2026-06-01',
      ),
    ).toBe('2026-06-12');
  });

  it('weekly byWeekday 跨周回到第一个选中星期', () => {
    // 2026-06-12 是周五；每周一三五 → 下周一 06-15
    expect(
      nextRepeatOccurrence(
        { freq: 'weekly', interval: 1, byWeekday: [1, 3, 5] },
        '2026-06-12',
        '2026-06-01',
      ),
    ).toBe('2026-06-15');
  });

  it('weekly byWeekday interval=2 跳过下一周', () => {
    // 2026-06-12 周五，每两周的周五 → 跳过 06-19，命中 06-26
    expect(
      nextRepeatOccurrence(
        { freq: 'weekly', interval: 2, byWeekday: [5] },
        '2026-06-12',
        '2026-06-01',
      ),
    ).toBe('2026-06-26');
  });

  it('monthly 月末收敛', () => {
    // 1/31 + 1 月 → 2/28（2026 非闰年）
    expect(
      nextRepeatOccurrence({ freq: 'monthly', interval: 1 }, '2026-01-31', '2026-01-01'),
    ).toBe('2026-02-28');
  });

  it('yearly 推进一年', () => {
    expect(
      nextRepeatOccurrence({ freq: 'yearly', interval: 1 }, '2026-06-10', '2026-01-01'),
    ).toBe('2027-06-10');
  });

  it('按原到期日补齐跨过平年的闰日计划，仍遵守间隔和含当天的截止日', () => {
    const rule = { freq: 'yearly' as const, interval: 2, until: '2028-02-29' };
    expect(nextRepeatOccurrence(rule, '2024-02-29', '2026-03-01')).toBe('2028-02-29');
    expect(nextRepeatOccurrence(rule, '2024-02-29', '2028-02-29')).toBe('2028-02-29');
    expect(nextRepeatOccurrence(rule, '2024-02-29', '2028-03-01')).toBeNull();
    expect(nextRepeatOccurrence({ ...rule, until: '2028-02-28' }, '2024-02-29', '2028-02-28')).toBeNull();
    expect(nextRepeatOccurrence(rule, '2024-02-28', '2028-02-28')).toBe('2028-02-28');
  });

  it('monthly byMonthDay 同月匹配，跨月遵守 interval 并收敛月末', () => {
    const rule = { freq: 'monthly' as const, interval: 2, byMonthDay: [1, 15, 31] };
    expect(nextRepeatOccurrence(rule, '2026-02-01', '2026-02-01')).toBe('2026-02-15');
    expect(nextRepeatOccurrence(rule, '2026-02-15', '2026-02-01')).toBe('2026-02-28');
    expect(nextRepeatOccurrence(rule, '2026-02-28', '2026-02-01')).toBe('2026-04-01');
    expect(nextRepeatOccurrence(rule, '2026-02-01', '2026-04-14')).toBe('2026-04-15');
  });

  it('until 包含当天，超过结束日期返回 null', () => {
    const rule = { freq: 'daily' as const, interval: 1, until: '2026-06-11' };
    expect(nextRepeatOccurrence(rule, '2026-06-10', '2026-06-01')).toBe('2026-06-11');
    expect(nextRepeatOccurrence(rule, '2026-06-11', '2026-06-01')).toBeNull();
    expect(nextRepeatOccurrence(rule, '2026-06-01', '2026-06-12')).toBeNull();
  });

  it('weekdays 跳过周末', () => {
    // 2026-06-12 是周五 → 下一个工作日是周一 06-15
    expect(
      nextRepeatOccurrence({ freq: 'weekdays', interval: 1 }, '2026-06-12', '2026-06-01'),
    ).toBe('2026-06-15');
  });

  it('非法日期返回 null', () => {
    expect(nextRepeatOccurrence({ freq: 'daily', interval: 1 }, 'bad-date')).toBeNull();
    expect(nextRepeatOccurrence({ freq: 'daily', interval: 1 }, '2026-02-29')).toBeNull();
  });

  it('很早的每日、工作日和每周计划仍可预览下一期', () => {
    expect(nextRepeatOccurrence({ freq: 'daily', interval: 1 }, '2010-01-01', '2026-12-21')).toBe('2026-12-21');
    expect(nextRepeatOccurrence({ freq: 'weekdays', interval: 1 }, '2000-01-03', '2026-12-19')).toBe('2026-12-21');
    expect(nextRepeatOccurrence({ freq: 'weekly', interval: 1 }, '1900-01-01', '2026-12-20')).toBe('2026-12-21');
  });

  it('和宿主一样识别历史的非补零结束日，跨夏令时仍按自然周对齐', () => {
    const rule = parseRepeatRule('{"freq":"weekly","interval":2,"byWeekday":[1,3,5],"until":"2026-3-16"}')!;
    expect(rule.until).toBe('2026-03-16');
    expect(nextRepeatOccurrence(rule, '2016-03-04', '2026-03-15')).toBe('2026-03-16');
    expect(nextRepeatOccurrence(rule, '2016-03-04', '2026-03-17')).toBeNull();
  });
});
