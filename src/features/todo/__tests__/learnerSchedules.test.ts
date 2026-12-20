import { describe, expect, it } from 'vitest';
import { parseQuickAddInput } from '../quickAddParser';
import { nextRepeatOccurrence } from '../types';

const sunday = new Date(2026, 11, 20, 10, 12);

describe('学习计划与提醒', () => {
  it.each([
    ['明天下午3:30提醒我交数学作业', '15:30'],
    ['明天下午3点半提醒我交数学作业', '15:30'],
    ['明天凌晨12点10分提醒我交数学作业', '00:10'],
    ['明天中午十二点提醒我交数学作业', '12:00'],
    ['明晚 8:00 提醒我交数学作业', '20:00'],
    ['明天晚上8:00提醒我交数学作业', '20:00'],
  ])('%s 保留时段', (input, time) => {
    expect(parseQuickAddInput(input, sunday)).toMatchObject({
      title: '交数学作业', dueDate: '2026-12-21', dueTime: time, reminder: '2026-12-21T' + time,
    });
  });

  it('午夜和提前提醒按本地日期跨日，不占用番茄', () => {
    const due = parseQuickAddInput('明天00:10提交报告，提前15分钟提醒我', sunday);
    expect(due).toMatchObject({ title: '提交报告', reminder: '2026-12-20T23:55', reminderOffsetMinutes: 15 });
    expect(due.estimatedPomodoros).toBeUndefined();
    expect(parseQuickAddInput('明天24点提交报告', sunday)).toMatchObject({ dueDate: '2026-12-22', dueTime: '00:00' });
    expect(parseQuickAddInput('周五中午十二点前交第九周实验报告，提前15分钟提醒我', sunday))
      .toMatchObject({ dueTime: '12:00', reminder: '2026-12-25T11:45' });
  });

  it.each(['每周一到周五', '每个工作日', 'every weekday '])('%s 首期避开周末', (period) => {
    expect(parseQuickAddInput(period + '早上8点提醒我听力练习', sunday)).toMatchObject({
      title: '听力练习', dueDate: '2026-12-21', reminder: '2026-12-21T08:00', repeat: { freq: 'weekdays' },
    });
  });

  it('月内日支持紧邻标题，经过二月保留原锚点', () => {
    expect(parseQuickAddInput('每月15号交报告', sunday)).toMatchObject({ title: '交报告', dueDate: '2027-01-15' });
    expect(parseQuickAddInput('每月31号交报告', sunday)).toMatchObject({
      title: '交报告', dueDate: '2026-12-31', repeat: { byMonthDay: [31] },
    });
    expect(nextRepeatOccurrence({ freq: 'monthly', interval: 1 }, '2027-01-31', '2027-03-01')).toBe('2027-03-31');
  });
});
