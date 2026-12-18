import { describe, expect, it } from 'vitest';
import { searchExcerpt } from '../searchExcerpt';

describe('note previews', () => {
  it('shows the original case and the surrounding sentence, without FTS or highlight marks', () => {
    expect(searchExcerpt('光反应产生 ATP 和 ==<b>NADPH</b>==。', 'nadph')).toEqual({
      before: '光反应产生 ATP 和 ', match: 'NADPH', after: '。',
    });
  });

  it('preserves literal punctuation and whole Unicode characters at the clipping point', () => {
    expect(searchExcerpt('ABC🧪 a+b? [1]', 'a+b?', 2)).toEqual({
      before: '…🧪 ', match: 'a+b?', after: ' [1]',
    });
    expect(searchExcerpt('==H2O==', '==H2O==')?.match).toBe('==H2O==');
    expect(searchExcerpt('前缀  **term**', 'term', 0)?.before).toBe('…');
  });

  it('has no highlight for a missing or empty literal', () => {
    expect(searchExcerpt(undefined, 'query')).toBeNull();
    expect(searchExcerpt('title', '  ')).toBeNull();
    expect(searchExcerpt('unrelated', 'query')).toBeNull();
  });
});
