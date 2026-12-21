import { describe, expect, it } from 'vitest';
import { computeNextDueDate, parseDate, parseRepeatRule } from '../repository/todos-helpers.ts';

describe('long overdue study schedules', () => {
  it.each([
    ['daily', '2010-01-01', '2026-12-21', '2026-12-21'],
    ['weekdays', '2000-01-03', '2026-12-19', '2026-12-21'],
    ['weekly', '1900-01-01', '2026-12-20', '2026-12-21'],
  ])('does not stop a %s rule after 5000 occurrences', (freq, from, today, expected) => {
    const rule = parseRepeatRule(JSON.stringify({ freq }))!;
    expect(computeNextDueDate(rule, parseDate(from)!, parseDate(today)!)).toEqual(parseDate(expected));
  });

  it('preserves the original interval, weekday phase and inclusive end date when catching up', () => {
    const rule = parseRepeatRule('{"freq":"weekly","interval":2,"byWeekday":[1,3,5],"until":"2026-3-16"}')!;
    const from = parseDate('2016-03-04')!;
    expect(computeNextDueDate(rule, from, parseDate('2026-03-15')!)).toEqual(parseDate('2026-03-16'));
    expect(computeNextDueDate(rule, from, parseDate('2026-03-17')!)).toBeNull();
  });
});
