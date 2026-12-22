import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readZip } from '../../util/node.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import native from '../index.ts';

describe('document_parser.rs Office generation', () => {
  it('paginates long tables as editable complete rows with repeated headings before the next slide', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const headers = ['Route', 'Region', 'Morning', 'Evening', 'Total'];
      const rows = Array.from({ length: 50 }, (_, i) => ['route-' + i,
        i % 3 === 0 ? 'Northern and Southern' : 'West', i, i + 1, i * 2 + 1]);
      const bytes = await host.ctx.nativeOfficeWriter.generatePptx({ slides: [
        { type: 'title', title: 'Weekly report' },
        { type: 'table', title: 'Route details', headers, rows },
        { type: 'content', title: 'Summary', bullets: ['See all routes'] },
      ] });
      const zip = readZip(bytes);
      const { slide_count: count } = await host.ctx.nativeOffice.extractPptxMetadata(bytes);
      expect(count).toBeGreaterThan(3);
      const actual: string[][] = [];
      for (let page = 2; page < count; page++) {
        const xml = zip.read(`ppt/slides/slide${page}.xml`).toString();
        const doc = new JSDOM(xml, { contentType: 'application/xml' }).window.document;
        expect(doc.getElementsByTagName('p:sp')[0]?.textContent).toBe('Route details');
        expect(doc.getElementsByTagName('a:tbl')).toHaveLength(1);
        const [heading, ...body] = Array.from(doc.getElementsByTagName('a:tr'),
          row => Array.from(row.getElementsByTagName('a:tc'),
            cell => Array.from(cell.getElementsByTagName('a:t'), run => run.textContent).join('')));
        expect(heading).toEqual(headers);
        expect(body.length).toBeGreaterThan(0);
        actual.push(...body);
      }
      expect(actual).toEqual(rows.map(row => row.map(String)));
      expect(zip.read(`ppt/slides/slide${count}.xml`).toString()).toContain('<a:t>Summary</a:t>');
    } finally { await host.dispose(); }
  });

  it('uses separate title and subtitle text boxes and a readable, rectangular native PPTX table', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const zip = readZip(await host.ctx.nativeOfficeWriter.generatePptx({ slides: [
        { type: 'title', title: '渡轮客流周报', subtitle: '运营团队' },
        { type: 'table', title: '客流数据', headers: ['航班', '早班'], rows: [['FW05', 35, 48], ['FW06'], ['FW07', 0, 142]] },
        { type: 'content', title: '说明', bullets: ['数据来源'] },
      ] }));
      const page = (n: number) => new JSDOM(zip.read(`ppt/slides/slide${n}.xml`).toString(),
        { contentType: 'application/xml' }).window.document;
      const cover = page(1);
      expect(Array.from(cover.getElementsByTagName('p:sp'), shape => shape.textContent)).toEqual(['渡轮客流周报', '运营团队']);
      expect(cover.getElementsByTagName('a:buChar')).toHaveLength(0);
      expect(cover.getElementsByTagName('a:normAutofit')).toHaveLength(2);
      const coverSizes = Array.from(cover.getElementsByTagName('a:rPr'), run => Number(run.getAttribute('sz')));
      expect(coverSizes[0]).toBeGreaterThan(coverSizes[1]!);
      expect(page(3).getElementsByTagName('a:buChar')).toHaveLength(1);
      const data = page(2);
      expect(data.getElementsByTagName('a:tbl')).toHaveLength(1);
      expect(data.getElementsByTagName('a:gridCol')).toHaveLength(3);
      const rows = Array.from(data.getElementsByTagName('a:tr'));
      // Formatting XML between a:tcPr children can contain whitespace outside editable a:t runs.
      expect(rows.map(row => Array.from(row.getElementsByTagName('a:tc'),
        cell => Array.from(cell.getElementsByTagName('a:t'), run => run.textContent).join('')))).toEqual([
        ['航班', '早班', ''], ['FW05', '35', '48'], ['FW06', '', ''], ['FW07', '0', '142'],
      ]);
      const heading = rows[0]!.getElementsByTagName('a:rPr')[0]!;
      expect(heading.getAttribute('b')).toBe('1');
      expect(Number(heading.getAttribute('sz'))).toBeGreaterThanOrEqual(1800);
      expect(Number(rows[1]!.getElementsByTagName('a:rPr')[0]!.getAttribute('sz'))).toBeGreaterThanOrEqual(2000);
      for (const row of rows.slice(0, 2)) {
        const align = row.getElementsByTagName('a:tc')[1]!.getElementsByTagName('a:pPr')[0]!;
        expect(align.getAttribute('algn')).toBe('r');
      }
    } finally { await host.dispose(); }
  });

  it('writes numbers and booleans as actual DOCX and PPTX table text, preserving zero and null', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const writer = host.ctx.nativeOfficeWriter;
      const rows = [['FW05', 35, 48], ['FW06', 0, -1.25], [true, false, null]];
      const word = readZip(await writer.generateDocx({ blocks: [{ type: 'table', rows }] }));
      const deck = readZip(await writer.generatePptx({ slides: [{ type: 'table', headers: ['Trip', 2026, 2027], rows }] }));
      const slide = deck.read('ppt/slides/slide1.xml').toString();
      for (const [xml, prefix] of [[word.read('word/document.xml').toString(), 'w'], [slide, 'a']] as const) {
        const cells = Array.from(xml.matchAll(new RegExp('<' + prefix + ':t(?: [^>]*)?>([^<]*)</' + prefix + ':t>', 'g')), m => m[1]);
        expect(cells).toEqual(expect.arrayContaining(['FW05', '35', '48', '0', '-1.25', 'true', 'false']));
        expect(cells).not.toContain('null');
      }
      expect(slide).toContain('<a:t>2026</a:t>');
    } finally { await host.dispose(); }
  });

  it('generate_xlsx_from_spec writes typed values, bold headers and ordered worksheets', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateXlsx({ sheets: [
        { name: '词表', headers: ['姓名', '年龄'], rows: [['张三', '25'], ['李四', 30], [true, null]] },
        { headers: ['A'] },
      ] });
      const zip = readZip(bytes);
      const workbook = zip.read('xl/workbook.xml').toString();
      expect(workbook).toContain('name="词表"');
      expect(workbook).toContain('name="Sheet2"');
      const xml = zip.read('xl/worksheets/sheet1.xml').toString();
      expect(xml).toContain('<v>25</v>');
      expect(xml).toContain('<v>30</v>');
      expect(xml).toContain('t="b"');
      expect(zip.read('xl/styles.xml').toString()).toContain('<b/>');
      expect(zip.read('xl/sharedStrings.xml').toString()).toContain('张三');
      await expect(host.ctx.nativeOfficeWriter.generateXlsx({ rows: [[{}]] })).rejects
        .toThrow('XLSX 单元格只支持字符串、数字、布尔值或 null');
      await expect(host.ctx.nativeOfficeWriter.generateXlsx({ rows: ['not a row'] })).rejects
        .toThrow('XLSX rows 中的每一项都必须是数组');
    } finally { await host.dispose(); }
  });

  it('generate_xlsx_from_spec retains umya first-sheet naming and case-sensitive duplicate rules', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const api = host.ctx.nativeOfficeWriter;
      const data = readZip(await api.generateXlsx({ sheets: [
        { name: '' }, { name: 'History' }, { name: 'history' }, { name: 'A/B' }, { name: '😀'.repeat(31) },
      ] })).read('xl/workbook.xml').toString();
      for (const name of ['', 'History', 'history', 'A/B', '😀'.repeat(31)]) expect(data).toContain(`name="${name}"`);
      await expect(api.generateXlsx({ sheets: [{ name: 'A' }, { name: 'A' }] })).rejects
        .toThrow('创建工作表失败: name duplicate.');
    } finally { await host.dispose(); }
  });

  it('generate_pptx_from_spec preserves titles, subtitles, bullet text, tables and slide dimensions/count', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generatePptx({ title: 'Deck', slides: [
        { type: 'title', title: '欢迎', subtitle: '副标题' },
        { type: 'content', title: '重点', bullets: ['第一点', 42, '第二点'] },
        { type: 'table', title: '表格', headers: ['名称', '值'], rows: [['A', 'B']] },
        { type: 'unknown', title: '空白' },
      ] });
      const zip = readZip(bytes);
      expect(zip.entries.filter(e => /^ppt\/slides\/slide\d+\.xml$/u.test(e.name))).toHaveLength(4);
      expect(zip.read('ppt/slides/slide1.xml').toString()).toContain('副标题');
      const content = zip.read('ppt/slides/slide2.xml').toString();
      expect(content).toContain('第一点');
      expect(content).toContain('第二点');
      const table = zip.read('ppt/slides/slide3.xml').toString();
      expect(table).toContain('<a:tbl>');
      expect(table).toContain('名称');
      expect(table).toContain('<a:t>A</a:t>');
      const presentation = zip.read('ppt/presentation.xml').toString();
      expect(presentation).toContain('cx="9144000"');
      expect(presentation).toContain('cy="6858000"');
      const empty = readZip(await host.ctx.nativeOfficeWriter.generatePptx({}));
      expect(empty.read('ppt/slides/slide1.xml').toString()).toContain('Presentation');
    } finally { await host.dispose(); }
  });
});
