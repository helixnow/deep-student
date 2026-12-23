import { describe, expect, it } from 'vitest';
import {
  fileDefinition,
  formatPdfTextWithPageMarkers as formatFilePdfPages,
} from '../definitions/file';
import {
  textbookDefinition,
  formatPdfTextWithPageMarkers as formatTextbookPdfPages,
} from '../definitions/textbook';
import type { Resource, ResolvedResource } from '../types';

function mixedResource(content: string, type: 'file' | 'textbook' = 'file', multimodalBlocks?: ResolvedResource['multimodalBlocks']): Resource {
  return {
    id: 'res_pdf', type, sourceId: 'file_mixed', hash: 'test', data: content, refCount: 1, createdAt: 0,
    _resolvedResources: [{
      sourceId: 'file_mixed', found: true, name: 'mixed.pdf', type, path: '/mixed.pdf',
      resourceHash: 'test', content, multimodalBlocks,
    }],
  };
}

describe('formatPdfTextWithPageMarkers blank-page numbering preservation', () => {
  it.each([fileDefinition, textbookDefinition])('keeps scanned cover and native page order for $typeId', definition => {
    const format = (content: string) => {
      const resource = mixedResource(content, definition.typeId === 'textbook' ? 'textbook' : 'file');
      return definition.formatToBlocks(resource, { injectModes: { pdf: ['text', 'ocr'] } })
        .slice(1).map(block => block.type === 'text' ? block.text : '').join('');
    };
    const cover = '<pdf_ocr name="mixed.pdf">--- 第 1 页 ---\ncover</pdf_ocr>';
    const middle = '<pdf_ocr name="mixed.pdf">--- 第 2 页 ---\nscan</pdf_ocr>';
    expect(format(cover + '\n\n\fbody')).toContain('第2页\nbody');
    for (const content of [middle + '\n\nfirst\f\flast', 'first\f' + middle + '\flast']) {
      expect(format(content).match(/第\d页\n\S+(?=<\/pdf_page>)/g))
        .toEqual(['第1页\nfirst', '第2页\nscan', '第3页\nlast']);
    }
    expect(format('first\fsecond')).not.toContain('<ocr_status');
    const scan = '<pdf_ocr name="mixed.pdf">--- 第 2 页 ---\n5 &lt; 7 &amp; 9 &gt; 2 --- 第 1 页 --- inline</pdf_ocr>';
    expect(format('first\f' + scan + '\fend')).toContain('第2页\n5 &lt; 7 &amp; 9 &gt; 2 --- 第 1 页 --- inline');
    const literal = format('first\fliteral --- 第 42 页 --- second\fend');
    expect(literal).toContain('第1页\nfirst');
    expect(literal).toContain('第2页\nliteral --- 第 42 页 --- second');
  });

  it('keeps scans in page order when truncating a long file', () => {
    const scan = '<pdf_ocr name="mixed.pdf">--- 第 2 页 ---\n5 &lt; 7</pdf_ocr>';
    const content = 'start ' + 'x'.repeat(100 * 1024) + '\f' + scan + '\fomitted';
    const blocks = fileDefinition.formatToBlocks(mixedResource(content), { injectModes: { pdf: ['text', 'ocr'] } });
    const output = blocks.slice(1).map(block => block.type === 'text' ? block.text : '').join('');
    expect(output.match(/第\d页\n/g)).toEqual(['第1页\n', '第2页\n']);
    expect(output).toContain('5 &lt; 7');
    expect(output).not.toContain('omitted');
    expect(output).toContain('File content truncated');
  });

  it('avoids repeating matching native and image OCR text while retaining OCR-only output', () => {
    const resource = mixedResource('a & b\fbody', 'file', [
      { type: 'text', text: '<page number="1">a &amp; b</page>' },
      { type: 'image', mediaType: 'image/png', base64: 'QQ==' },
    ]);
    const all = fileDefinition.formatToBlocks(resource, { injectModes: { pdf: ['text', 'ocr', 'image'] } });
    const ocr = fileDefinition.formatToBlocks(resource, { injectModes: { pdf: ['ocr'] } });
    expect(all.filter(block => block.type === 'image')).toHaveLength(1);
    for (const blocks of [all, ocr]) {
      const output = blocks.map(block => block.type === 'text' ? block.text : '').join('');
      expect(output.match(/a &amp; b/g)).toHaveLength(1);
    }
  });

  it('preserves original 1-based page numbers when middle pages are blank (file.ts)', () => {
    const raw = 'Page 1 intro\u000C   \u000CPage 3 content\u000C\u000CPage 5 table';
    const output = formatFilePdfPages('paper.pdf', 'att_pdf1', raw);

    expect(output).toContain('page="1"');
    expect(output).toContain('[PDF@att_pdf1:1] paper.pdf 第1页');
    expect(output).not.toContain('page="2"');
    expect(output).toContain('page="3"');
    expect(output).toContain('[PDF@att_pdf1:3] paper.pdf 第3页');
    expect(output).not.toContain('page="4"');
    expect(output).toContain('page="5"');
    expect(output).toContain('[PDF@att_pdf1:5] paper.pdf 第5页');
  });

  it('preserves original 1-based page numbers when leading pages are blank (file.ts)', () => {
    const raw = '\u000CPage 2 body';
    const output = formatFilePdfPages('cover.pdf', 'att_cover', raw);

    expect(output).not.toContain('page="1"');
    expect(output).toContain('page="2"');
    expect(output).toContain('[PDF@att_cover:2] cover.pdf 第2页');
  });

  it('preserves original 1-based page numbers in fileDefinition.formatToBlocks', () => {
    const resource: Resource = {
      id: 'res_1',
      typeId: 'file',
      sourceId: 'att_pdf1',
      metadata: { name: 'paper.pdf', mimeType: 'application/pdf' },
      _resolvedResources: [
        {
          sourceId: 'att_pdf1',
          found: true,
          name: 'paper.pdf',
          content: 'P1\u000C\u000CP3',
          metadata: { name: 'paper.pdf', mimeType: 'application/pdf' },
        },
      ],
    };

    const blocks = fileDefinition.formatToBlocks(resource, { injectModes: { pdf: ['text'] } });
    const attachmentBlock = blocks.find((b) => b.type === 'text' && b.text.includes('<attachment'));
    expect(attachmentBlock?.type).toBe('text');
    if (attachmentBlock?.type === 'text') {
      expect(attachmentBlock.text).toContain('page="1"');
      expect(attachmentBlock.text).toContain('page="3"');
      expect(attachmentBlock.text).not.toContain('page="2"');
    }
  });

  it('preserves original 1-based page numbers when middle pages are blank (textbook.ts)', () => {
    const raw = 'Chapter 1\u000C\n  \u000CChapter 3';
    const output = formatTextbookPdfPages('book.pdf', 'tb_1', raw);

    expect(output).toContain('page="1"');
    expect(output).toContain('[PDF@tb_1:1] book.pdf 第1页');
    expect(output).not.toContain('page="2"');
    expect(output).toContain('page="3"');
    expect(output).toContain('[PDF@tb_1:3] book.pdf 第3页');
  });

  it('preserves original 1-based page numbers in textbookDefinition.formatToBlocks', () => {
    const resource: Resource = {
      id: 'res_tb1',
      typeId: 'textbook',
      sourceId: 'tb_1',
      metadata: { title: 'book.pdf' },
      _resolvedResources: [
        {
          sourceId: 'tb_1',
          found: true,
          name: 'book.pdf',
          path: '/tb_1',
          content: 'Page 1\u000C\u000CPage 3',
          metadata: { title: 'book.pdf' },
        },
      ],
    };

    const blocks = textbookDefinition.formatToBlocks(resource);
    const textbookBlock = blocks.find((b) => b.type === 'text' && b.text.includes('<textbook'));
    expect(textbookBlock?.type).toBe('text');
    if (textbookBlock?.type === 'text') {
      expect(textbookBlock.text).toContain('page="1"');
      expect(textbookBlock.text).toContain('page="3"');
      expect(textbookBlock.text).not.toContain('page="2"');
    }
  });
});
