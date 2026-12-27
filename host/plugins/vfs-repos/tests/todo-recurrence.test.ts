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

  it.each([
    [1, '2028-02-28', '2028-02-29'],
    [1, '2028-02-29', '2028-02-29'],
    [2, '2026-03-01', '2028-02-29'],
    [2, '2028-03-01', '2030-02-28'],
  ] as const)('keeps the leap-day anchor every %i year(s) when catching up on %s', (interval, today, expected) => {
    const rule = parseRepeatRule(JSON.stringify({ freq: 'yearly', interval, until: expected }))!;
    expect(computeNextDueDate(rule, parseDate('2024-02-29')!, parseDate(today)!)).toEqual(parseDate(expected));
  });

  it('does not invent an occurrence on the day before the leap-year anniversary', () => {
    const rule = parseRepeatRule('{"freq":"yearly","until":"2028-02-28"}')!;
    expect(computeNextDueDate(rule, parseDate('2024-02-29')!, parseDate('2028-01-01')!)).toBeNull();
  });

  it('retains the original monthly date even when the skipped month was shorter', () => {
    const rule = parseRepeatRule('{"freq":"monthly"}')!;
    expect(computeNextDueDate(rule, parseDate('2027-01-31')!, parseDate('2027-03-01')!)).toEqual(parseDate('2027-03-31'));
  });

  it('preserves the original interval, weekday phase and inclusive end date when catching up', () => {
    const rule = parseRepeatRule('{"freq":"weekly","interval":2,"byWeekday":[1,3,5],"until":"2026-3-16"}')!;
    const from = parseDate('2016-03-04')!;
    expect(computeNextDueDate(rule, from, parseDate('2026-03-15')!)).toEqual(parseDate('2026-03-16'));
    expect(computeNextDueDate(rule, from, parseDate('2026-03-17')!)).toBeNull();
  });
});
