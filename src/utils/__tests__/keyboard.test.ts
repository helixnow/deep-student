import { describe, expect, it } from 'vitest';
import { isImeComposing } from '../keyboard';

describe('isImeComposing', () => {
  it('returns false for regular non-composing Enter key events', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(
      isImeComposing({
        isComposing: false,
        keyCode: 13,
        nativeEvent: { isComposing: false, keyCode: 13 },
      }),
    ).toBe(false);
  });

  it('detects top-level or nativeEvent isComposing flags', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(
      isImeComposing({
        isComposing: false,
        nativeEvent: { isComposing: true, keyCode: 13 },
      }),
    ).toBe(true);
  });

  it('detects WebKit IME confirmation keyCode 229', () => {
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ keyCode: 13, nativeEvent: { keyCode: 229 } })).toBe(true);
  });
});
