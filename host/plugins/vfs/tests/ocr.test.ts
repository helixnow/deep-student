import { expect, it } from 'vitest';
import { classifyPdfContent, hasValidOcrPages, parseOcrPages } from '../src/ocr.ts';

it('classifies_short_text_as_scanned', () => {
  expect(classifyPdfContent('short', 100)).toBe('scanned');
  expect(classifyPdfContent('x'.repeat(100), 100)).toBe('text');
  const mixed = 'x'.repeat(120) + '\f\fend';
  expect(classifyPdfContent(mixed, 100, 3)).toBe('scanned');
  expect(classifyPdfContent(mixed, 0, 3)).toBe('text');
  expect(classifyPdfContent(mixed, 100, 4)).toBe('text');
});
it('compares trimmed Unicode code points and treats an absent text layer as zero characters', () => {
  const short = '文A𠮷'.repeat(33);
  expect(classifyPdfContent('　' + short + '\f\n', 100)).toBe('scanned');
  expect(classifyPdfContent(short + 'Z', 100)).toBe('text');
  expect(classifyPdfContent('A'.repeat(49) + '\f\f' + '汉'.repeat(49), 100)).toBe('scanned');
  expect(classifyPdfContent(null, 0)).toBe('text');
  expect(classifyPdfContent(undefined, 0)).toBe('text');
  expect(classifyPdfContent(null, 1)).toBe('scanned');
  expect(hasValidOcrPages([null], 0)).toBe(false);
});
it('keeps readable pages despite corrupt counts and sparse out-of-bounds indices', () => {
  expect(parseOcrPages(JSON.stringify({ total_pages: 4294967296, pages: [
    { pageIndex: 4294967296, text: 'bad' }, { pageIndex: 2, text: 'third' },
  ] }))).toEqual([null, null, 'third']);
});

it('rejects_failed_or_empty_ocr', () => {
  expect(hasValidOcrPages(parseOcrPages('["__OCR_FAILED__", "  "]'), 1)).toBe(false);
});
it('preserves sparse page positions and compares normalized block text by UTF-8 bytes', () => {
  expect(parseOcrPages(JSON.stringify({ total_pages: 1, pages: [
    { page_index: 2, blocks: [{ text: '  汉字  ' }], text: 'abcde' },
    { page_index: null, pageIndex: 9, text: '  second  ' },
  ] }))).toEqual([null, 'second', '汉字']);
});
