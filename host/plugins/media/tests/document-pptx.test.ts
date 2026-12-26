import { expect, it } from 'vitest';
import { office } from '../../../platform/native/office/extract.ts';
import { createOfficeWriter } from '../../../platform/native/office/writer.ts';
import { readZip } from '../../../platform/util/node.ts';
import { DocumentParser } from '../src/document-parser.ts';

it('keeps formula bars, empty rows and line breaks in editable PowerPoint table cells', async () => {
  const writer = createOfficeWriter(() => {});
  const parser = new DocumentParser({ office: () => office, officeWriter: () => writer });
  const slide = {
    type: 'table', title: '数学练习', headers: ['名称', '式子 | 条件', '结果'],
    rows: [
      ['绝对值', '|x|', '12'],
      ['条件概率', 'P(A|B)', '0.6'],
      ['-', '-', '-'],
      ['', '', ''],
      ['分组', 'A & B\nC | D', '2'],
    ],
  };
  const bytes = await parser.generatePptxFromSpec({ slides: [slide] });
  const spec = await parser.extractPptxAsSpec(bytes);
  expect.soft(spec.slides).toEqual([slide]);
  const expected = [{ slide_title: slide.title, headers: slide.headers, rows: slide.rows, row_count: 5, col_count: 3 }];
  expect.soft(await parser.extractPptxTables(bytes)).toEqual(expected);
  const rebuilt = await parser.generatePptxFromSpec(spec);
  expect.soft(await parser.extractPptxTables(rebuilt)).toEqual(expected);

  const xml = readZip(rebuilt).read('ppt/slides/slide1.xml').toString('utf8');
  const cells = xml.match(/<a:tc\b[^>]*>.*?<\/a:tc>/gsu);
  expect.soft(xml.match(/<a:tr\b/gu)).toHaveLength(6);
  expect.soft(cells).toHaveLength(18);
  expect.soft(cells?.[4]).toContain('<a:t>|x|</a:t>');
  expect.soft(cells?.[7]).toContain('<a:t>P(A|B)</a:t>');
  expect(cells?.[16]).toMatch(/<a:t>A &amp; B<\/a:t>.*<\/a:p><a:p>.*<a:t>C \| D<\/a:t>/su);
});

it('keeps the editable PowerPoint Markdown fallback when the slide table does not match', async () => {
  const bytes = await createOfficeWriter(() => {}).generatePptx({
    slides: [{ type: 'table', title: 'Course', headers: ['Topic'], rows: [['A | B']] }],
  });
  const pages = ['<!-- Slide 1 -->\n\n**Course**\n\n| Topic |\n| --- |\n| Reading |'];
  const parser = new DocumentParser({ office: () => ({ ...office, extractPptxPages: async () => pages }) });
  expect(await parser.extractPptxTables(bytes)).toEqual([
    { slide_title: 'Course', headers: ['Topic'], rows: [['Reading']], row_count: 1, col_count: 1 },
  ]);
  expect(await parser.extractPagedTextFromBytes('course.pptx', bytes)).toEqual(pages);
});

it('uses the same table boundaries for editable PowerPoint specs and table extraction on a mixed page', async () => {
  const bytes = await createOfficeWriter(() => {}).generatePptx({ slides: [{ type: 'blank', title: 'Quiz' }] });
  const pages = ['# Quiz\n- Compare\n\n| Force |\n| --- |\n| F=ma |\n\n| Energy |\n| --- |\n| E=mc² |'];
  const parser = new DocumentParser({ office: () => ({ ...office, extractPptxPages: async () => pages }) });
  const tables = [
    { headers: ['Force'], rows: [['F=ma']] },
    { headers: ['Energy'], rows: [['E=mc²']] },
  ];
  expect(await parser.extractPptxTables(bytes)).toEqual(
    tables.map(table => ({ slide_title: 'Quiz', ...table, row_count: 1, col_count: 1 })),
  );
  expect((await parser.extractPptxAsSpec(bytes)).slides).toEqual([
    { type: 'content', title: 'Quiz', bullets: ['Compare'] },
    ...tables.map(table => ({ type: 'table', title: 'Quiz - 表格', ...table })),
  ]);
});
