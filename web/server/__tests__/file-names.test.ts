import { describe, expect, it } from 'vitest';
import { prepareWebFileName } from '../file-names.ts';

describe('Web upload and export names', () => {
  it.each([
    ['C:\\课程\\资料\\线性代数 2026（上）.pdf', '线性代数 2026（上）.pdf'],
    ['/课程/资料/线性代数 2026（上）.pdf', '线性代数 2026（上）.pdf'],
    ['A: 课程讲义.pdf', 'A_ 课程讲义.pdf'],
    ['课程\\Unit 4/Archive.tar.gz', 'Archive.tar.gz'],
    ['a"b:c?.txt', 'a_b_c_.txt'],
    ['课堂笔记. . ', '课堂笔记'],
    ['   ', 'file.bin'],
    ['.editorconfig', '.editorconfig'],
  ])('normalizes %s independently of the server OS', (raw, expected) => {
    expect(prepareWebFileName(raw).fileName).toBe(expected);
  });

  it('reserves extension bytes and never splits a Unicode code point', () => {
    const title = 'a'.repeat(192) + '📚';
    const { fileName, contentDisposition } = prepareWebFileName(title + '课程.pdf');
    expect(fileName).toBe(title + '.pdf');
    expect(Buffer.byteLength(fileName)).toBe(200);
    expect(contentDisposition).toContain("filename*=UTF-8''" + encodeURIComponent(fileName));
    expect(prepareWebFileName('a'.repeat(193) + '📚.pdf').fileName).toBe('a'.repeat(193) + '.pdf');
  });

  it.each([
    ['导出学习笔记.md', 'deep-student-export.md'],
    ['新版临床切点急救单_48h版.docx', '48h.docx'],
    ['课程COM10.csv', 'COM10.csv'],
    ['_Aux.notes.pdf', 'deep-student-export.pdf'],
  ])('keeps the UTF-8 name and derives a portable ASCII alternative for %s', (name, ascii) => {
    expect(prepareWebFileName(name)).toEqual({
      fileName: name,
      contentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
  });
});
