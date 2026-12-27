import { expect, it } from 'vitest';
import { decodeBase64Standard } from '../src/base64.ts';

it('returns exactly the decoded bytes across eight-character boundaries and all padding lengths', () => {
  for (const size of [...Array.from({ length: 32 }, (_, i) => i), 1024 * 1024 + 1]) {
    const input = Buffer.alloc(size);
    for (let i = 0; i < size; i++) input[i] = i * 73;
    const bytes = decodeBase64Standard(input.toString('base64'));
    expect(bytes.buffer.byteLength).toBe(size);
    expect(Buffer.from(bytes).equals(input)).toBe(true);
  }
});

it('preserves the first offending byte and canonical suffix checks', () => {
  expect(() => decodeBase64Standard('abcd!fghijkl')).toThrow('Invalid byte 33, offset 4.');
  expect(() => decodeBase64Standard('a=cdabcdefgh')).toThrow('Invalid byte 61, offset 1.');
  expect(() => decodeBase64Standard('abcdefghij')).toThrow('Invalid padding');
  expect(() => decodeBase64Standard('abcdefghij==')).toThrow('Invalid last symbol 106, offset 9.');
});
