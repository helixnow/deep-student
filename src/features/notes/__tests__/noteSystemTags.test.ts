import { describe, expect, it } from 'vitest';
import {
  isInternalSystemNoteTag,
  preserveSystemNoteTags,
  splitNoteTags,
} from '../noteInputLimits';

describe('internal system note tags helpers', () => {
  it('identifies underscore-prefixed internal system tags', () => {
    expect(isInternalSystemNoteTag('_type:study')).toBe(true);
    expect(isInternalSystemNoteTag('_last_injected:2026-11-30')).toBe(true);
    expect(isInternalSystemNoteTag('  _important  ')).toBe(true);
    expect(isInternalSystemNoteTag('_system')).toBe(true);
    expect(isInternalSystemNoteTag('_hits:3')).toBe(true);

    expect(isInternalSystemNoteTag('physics')).toBe(false);
    expect(isInternalSystemNoteTag('exam_prep')).toBe(false);
    expect(isInternalSystemNoteTag('数学')).toBe(false);
    expect(isInternalSystemNoteTag('')).toBe(false);
  });

  it('splits mixed tags into user-visible tags and hidden system tags', () => {
    const raw = [
      '_type:study',
      '线性代数',
      '_last_injected:2026-11-29T10:00:00Z',
      '期末复习',
      '_important',
      '   ',
    ];
    expect(splitNoteTags(raw)).toEqual({
      userTags: ['线性代数', '期末复习'],
      systemTags: ['_type:study', '_last_injected:2026-11-29T10:00:00Z', '_important'],
    });
  });

  it('preserves existing system tags when caller writes updated user tags', () => {
    const previous = ['_type:study', '_last_injected:1700000000', '旧标签', '数学'];

    // Caller removes '旧标签' and adds '新标签', passing only user tags
    expect(preserveSystemNoteTags(previous, ['数学', '新标签'])).toEqual([
      '_type:study',
      '_last_injected:1700000000',
      '数学',
      '新标签',
    ]);

    // Caller already includes system tags -> deduplicated without duplication
    expect(
      preserveSystemNoteTags(previous, ['_type:study', '_last_injected:1700000000', '数学']),
    ).toEqual(['_type:study', '_last_injected:1700000000', '数学']);

    // Caller removes all user tags -> system tags are still preserved losslessly
    expect(preserveSystemNoteTags(previous, [])).toEqual([
      '_type:study',
      '_last_injected:1700000000',
    ]);
  });
});
