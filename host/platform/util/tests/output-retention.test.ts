import { describe, expect, it, vi } from 'vitest';
import { detachRetainedText, formatRetentionNotice, ItemRetainer, retainText, TextRetainer } from '../output-retention.ts';

describe('bounded output retention', () => {
  it('copies excerpts verbatim with and without a native buffer', () => {
    const expected = '\ufeff\ud800-中😀-\udfff';
    const excerpt = ('x'.repeat(100_000) + expected).slice(-expected.length);
    expect(detachRetainedText(excerpt)).toBe(expected);
    vi.stubGlobal('Buffer', undefined);
    let portable, retained;
    try {
      portable = detachRetainedText(excerpt);
      retained = retainText('😁' + 'x'.repeat(128) + '🌛', 8);
    } finally { vi.unstubAllGlobals(); }
    expect(portable).toBe(expected);
    expect(retained).toEqual({ head: '😁', tail: '🌛', omittedBytes: 128, totalBytes: 136 });
  });

  it('preserves UTF-8 and UTF-16 boundaries at every input split and limit', () => {
    const text = '序🙂aé中😀tail終';
    const bytes = new TextEncoder().encode(text);
    for (const mode of ['head', 'tail', 'headTail'] as const) {
      for (let cap = 0; cap <= bytes.length + 1; cap++) {
        const expected = retainText(text, cap, mode);
        const { head, tail, omittedBytes, totalBytes } = expected;
        expect(head + tail).not.toContain('�');
        expect(text.startsWith(head) && text.endsWith(tail)).toBe(true);
        expect(totalBytes).toBe(bytes.length);
        expect(new TextEncoder().encode(head + tail).length).toBe(totalBytes - omittedBytes);
        expect(totalBytes - omittedBytes).toBeLessThanOrEqual(cap);
        for (const source of [text, bytes]) {
          for (let split = 0; split <= source.length; split++) {
            const kept = new TextRetainer(cap, mode);
            kept.append(source.slice(0, split));
            kept.append(source.slice(split));
            expect(kept.finish()).toEqual(expected);
          }
        }
      }
    }
  });

  it('retains the same prefix and moving suffix regardless of chunk size or buffer reuse', () => {
    const kept = new TextRetainer(9);
    const data = new Uint8Array(7);
    for (let i = 0; i < 100_000; i++) {
      data.fill(i % 2 ? 98 : 97);
      kept.append(data);
    }
    data.fill(0);
    expect(kept.finish()).toEqual({ head: 'aaaa', tail: 'bbbbb', totalBytes: 700_000, omittedBytes: 699_991 });
    expect(retainText('x'.repeat(16_383) + '🚀end', 7, 'tail').tail).toBe('🚀end');
    expect(retainText('1234567', 3, 'head').head).toBe('123');
    expect(retainText('1234567', 3, 'tail').tail).toBe('567');
    expect(formatRetentionNotice(0)).toBe('');
    expect(formatRetentionNotice(42)).toContain('42 bytes');
  });

  it('retains complete items in order and accounts for a zero limit', () => {
    for (const [mode, expected] of [['head', [1, 2, 3]], ['tail', [5, 6, 7]], ['headTail', [1, 6, 7]]] as const) {
      const result = new ItemRetainer<number>(3, mode);
      for (let n = 1; n <= 7; n++) result.append(n);
      expect(result.finish()).toEqual({ items: expected, omitted: 4 });
    }
    const empty = new ItemRetainer(0);
    empty.append('a');
    expect(empty.finish()).toEqual({ items: [], omitted: 1 });
    expect(() => new TextRetainer(-1)).toThrow(RangeError);
  });
});
