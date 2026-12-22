import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { readZip } from '../../util/node.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import native from '../index.ts';

function equations(bytes: Uint8Array): string[] {
  const xml = readZip(bytes).read('word/document.xml').toString();
  return xml.match(/<m:oMath>.*?<\/m:oMath>/gs) ?? [];
}

function xmlPart(zip: ReturnType<typeof readZip>, part = 'word/document.xml'): Document {
  return new JSDOM(zip.read(part).toString(), { contentType: 'application/xml' }).window.document;
}

describe('docx_handout.rs production generator', () => {
  it('separates editable report titles, headings, body paragraphs and tables', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ title: 'Report', blocks: [
        { type: 'heading', level: 1, text: 'Overview' },
        { type: 'paragraph', text: 'Before the table' },
        { type: 'table', headers: ['Route', 'Total'], rows: [['A', 0]] },
        { type: 'paragraph', text: 'After the table' },
      ] });
      const doc = xmlPart(readZip(bytes));
      const body = doc.getElementsByTagName('w:body')[0]!;
      const paragraphs = Array.from(body.children).filter(element => element.tagName === 'w:p');
      const property = (index: number, tag: string, attribute = 'val') =>
        paragraphs[index]!.getElementsByTagName('w:' + tag)[0]?.getAttribute('w:' + attribute);
      expect(paragraphs.map(p => p.textContent)).toEqual(['Report', 'Overview', 'Before the table', 'After the table']);
      expect(property(0, 'pStyle')).toBe('Title');
      expect(property(1, 'pStyle')).toBe('Heading1');
      expect(Number(property(0, 'sz'))).toBeGreaterThan(Number(property(1, 'sz')));
      expect(Number(property(1, 'sz'))).toBeGreaterThan(Number(property(2, 'sz')));
      expect(Number(property(0, 'spacing', 'after'))).toBeGreaterThan(Number(property(1, 'spacing', 'after')));
      expect(Number(property(2, 'spacing', 'after'))).toBeGreaterThan(0);
      expect(Number(property(3, 'spacing', 'before'))).toBeGreaterThan(0);
      expect(doc.getElementsByTagName('w:keepNext')).toHaveLength(2);
      expect(doc.getElementsByTagName('w:tblCellMar')).toHaveLength(1);
      expect(doc.getElementsByTagName('w:insideV')[0]?.getAttribute('w:val')).toBe('none');
    } finally { await host.dispose(); }
  });

  it.each(['default', 'handout', 'official'])('preserves explicit headers and only deduplicates an exact first row in %s', async template => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const headers = ['航班', '早班', '晚班'];
      const rows = [['FW05', 35, 48], ['FW06', 0, 142]];
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ template, blocks: [
        { type: 'table', headers, rows },
        { type: 'table', headers, rows: [headers, ...rows] },
        { type: 'table', headers, rows: [['航班', '早班', '晚班 '], ...rows] },
        { type: 'table', header: true, rows: [headers, ...rows] },
      ] });
      const tables = Array.from(xmlPart(readZip(bytes)).getElementsByTagName('w:tbl'));
      const values = tables.map(table => Array.from(table.getElementsByTagName('w:tr'),
        row => Array.from(row.getElementsByTagName('w:tc'), cell => cell.textContent)));
      const expected = [headers, ['FW05', '35', '48'], ['FW06', '0', '142']];
      expect(values).toEqual([expected, expected, [headers, ['航班', '早班', '晚班 '], ...expected.slice(1)], expected]);
      for (const table of tables.slice(0, 2)) {
        expect(table.getElementsByTagName('w:tr')[0]!.getElementsByTagName('w:b')).toHaveLength(3);
      }
      if (template !== 'default') {
        expect(tables[3]!.getElementsByTagName('w:tr')[0]!.getElementsByTagName('w:b')).toHaveLength(3);
        expect(tables[3]!.getElementsByTagName('w:tblW')[0]?.getAttribute('w:w')).toBe('8845');
      }
    } finally { await host.dispose(); }
  });

  it('writes editable Word equations for display blocks and inline study text', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'math', text: '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}' },
        { type: 'paragraph', text: 'A matrix satisfies $AA^T \\succeq 0$ in this example.' },
        { type: 'table', rows: [['Use $pK_a \\approx 3.9$ here.']] },
        { type: 'heading', level: 2, text: 'Limits $$\\lim_{x\\to 0} x$$' },
        { type: 'list', items: ['$\\left[\\sum_{i=1}^n x_i^2+\\int_0^1 t\\,dt+\\sqrt[3]{x}\\right]$'] },
      ] });
      const xml = readZip(bytes).read('word/document.xml').toString();
      expect(xml.match(/<m:oMath>/g)).toHaveLength(5);
      for (const tag of ['f', 'rad', 'sSup', 'sSub', 'sSubSup', 'limLow', 'nary', 'd']) {
        expect(xml).toContain('<m:' + tag + '>');
      }
      expect(xml).toContain('w:jc w:val="center"');
      expect(xml).toMatch(/<w:t[^>]*>A matrix satisfies <\/w:t>.*?<m:oMath>.*?<\/m:oMath>.*?<w:t[^>]*> in this example\.<\/w:t>/);
      expect(xml).toMatch(/<w:tc>.*?<w:t[^>]*>Use <\/w:t>.*?<m:oMath>.*?<\/m:oMath>.*?<w:t[^>]*> here\.<\/w:t>.*?<\/w:tc>/);
    } finally { await host.dispose(); }
  });

  it('keeps boxed answers editable in paragraphs and nested display equations', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'paragraph', text: 'Answer: $\\boxed{x=2}$.' },
        { type: 'math', text: '\\frac{1}{\\boxed{\\sqrt{y}}}' },
      ] });
      const xml = xmlPart(readZip(bytes));
      const [inline, nested] = Array.from(xml.getElementsByTagName('m:borderBox'));
      expect(inline?.parentElement?.tagName).toBe('m:oMath');
      expect(inline?.firstElementChild?.tagName).toBe('m:e');
      expect(inline?.textContent).toBe('x=2');
      expect(nested?.parentElement?.tagName).toBe('m:den');
      expect(nested?.getElementsByTagName('m:rad')[0]?.textContent).toBe('y');
    } finally { await host.dispose(); }
  });

  it('writes external hyperlink relationships alongside literal text and inline equations', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ template: 'handout', blocks: [
        { type: 'paragraph', text: 'Read [proof](https://example.org/a_(b)?x=1&y=2), then $x^2$ and [notes](http://example.org/notes).' },
        { type: 'paragraph', text: 'See [more](https://example.org/more).' },
        { type: 'paragraph', text: '[answer $x^2$](https://example.org/$key$)' },
        { type: 'paragraph', text: '[unsafe](javascript:alert(1)) [relative](/page) [invalid](https://bad:port)' },
        { type: 'code', text: '[sample](https://example.org/code)' },
      ] });
      const zip = readZip(bytes);
      const xml = xmlPart(zip);
      const paragraphs = xml.getElementsByTagName('w:p');
      const hyperlinks = Array.from(xml.getElementsByTagName('w:hyperlink'));
      const rels = xmlPart(zip, 'word/_rels/document.xml.rels');
      const targets = ['https://example.org/a_(b)?x=1&y=2', 'http://example.org/notes',
        'https://example.org/more', 'https://example.org/$key$'];
      expect(hyperlinks).toHaveLength(targets.length);
      const relationships = Array.from(rels.getElementsByTagName('Relationship'))
        .filter(rel => rel.getAttribute('Type')?.endsWith('/hyperlink'));
      expect(relationships).toHaveLength(targets.length);
      for (const [i, link] of hyperlinks.entries()) {
        const relationship = relationships.find(rel => rel.getAttribute('Id') === link.getAttribute('r:id'));
        expect(relationship?.getAttribute('Target')).toBe(targets[i]);
        expect(relationship?.getAttribute('TargetMode')).toBe('External');
      }
      expect(Array.from(paragraphs[0]!.children, node => [node.tagName, node.textContent])).toEqual([
        ['w:pPr', ''], ['w:r', 'Read '], ['w:hyperlink', 'proof'], ['w:r', ', then '], ['m:oMath', 'x2'],
        ['w:r', ' and '], ['w:hyperlink', 'notes'], ['w:r', '.'],
      ]);
      expect(paragraphs[1]?.getElementsByTagName('w:spacing')[0]?.getAttribute('w:lineRule')).toBe('exact');
      expect(hyperlinks[3]?.getElementsByTagName('m:sSup')).toHaveLength(1);
      expect(paragraphs[2]?.getElementsByTagName('w:spacing')[0]?.getAttribute('w:lineRule')).toBe('atLeast');
      expect(paragraphs[3]?.textContent).toBe('[unsafe](javascript:alert(1)) [relative](/page) [invalid](https://bad:port)');
      expect(paragraphs[4]?.textContent).toBe('[sample](https://example.org/code)');
    } finally { await host.dispose(); }
  });

  it.each(['default', 'handout', 'official'])('writes an explicit page break between %s paragraphs', async template => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ template, blocks: [
        { type: 'paragraph', text: 'Before' }, { type: 'pagebreak' }, { type: 'paragraph', text: 'After' },
      ] });
      const xml = xmlPart(readZip(bytes));
      const [before, page, after] = Array.from(xml.getElementsByTagName('w:p'));
      expect(before?.textContent).toBe('Before');
      const br = page?.getElementsByTagName('w:br')[0];
      expect(br?.getAttribute('w:type')).toBe('page');
      expect(br?.parentElement?.tagName).toBe('w:r');
      expect(br?.parentElement?.parentElement).toBe(page);
      expect(after?.textContent).toBe('After');
    } finally { await host.dispose(); }
  });

  it('keeps currency, escaped dollars, and code literal', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'paragraph', text: 'Price is $100' },
        { type: 'paragraph', text: 'Prices are $100 and $200.' },
        { type: 'paragraph', text: 'Escaped \\$x\\$ remains text.' },
        { type: 'code', text: '$HOME and $PATH$' },
      ] });
      const xml = readZip(bytes).read('word/document.xml').toString();
      expect(xml).not.toContain('<m:oMath>');
      expect(xml).toContain('>Price is $100</w:t>');
      expect(xml).toContain('>Prices are $100 and $200.</w:t>');
      expect(xml).toContain('>Escaped \\$x\\$ remains text.</w:t>');
      expect(xml).toContain('>$HOME and $PATH$</w:t>');
    } finally { await host.dispose(); }
  });

  it('preserves malformed or unsupported LaTeX in readable math runs', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'math', text: '\\frac{a}{b' },
        { type: 'paragraph', text: 'Unknown $\\notARealCommand{x}$' },
        { type: 'math', text: '\\Alpha + \\Omega + \\varepsilon + \\varphi + \\boxed{\\operatorname{rank}}' },
      ] });
      const xml = readZip(bytes).read('word/document.xml').toString();
      expect(xml.match(/<m:oMath>/g)).toHaveLength(3);
      for (const literal of ['\\frac{a}{b', '\\notARealCommand{x}', 'Α', 'Ω', 'ε', 'φ', 'rank']) {
        expect(xml).toContain(literal);
      }
      expect(xml).not.toContain('\\boxed');
    } finally { await host.dispose(); }
  });

  it('writes matrix rows, cells and delimiters in editable Word math', async () => {
    const host = await createTestHost({ plugins: [native] });
    const matrices = [
      ['bmatrix', '[', ']'],
      ['pmatrix', '(', ')'],
      ['vmatrix', '|', '|'],
      ['matrix', null, null],
      ['cases', '{', ''],
    ] as const;
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: matrices.map(([name]) => ({
        type: 'math', text: '\\begin{' + name + '}' + String.raw`1 & 2 \\ 3 & 4` + '\\end{' + name + '}',
      })) });
      const math = equations(bytes);
      expect(math).toHaveLength(matrices.length);
      for (const [index, [name, open, close]] of matrices.entries()) {
        const xml = math[index]!;
        expect(xml).toContain('<m:m>');
        expect(xml).toContain('<m:count m:val="2"');
        const rows = xml.match(/<m:mr>.*?<\/m:mr>/g) ?? [];
        expect(rows).toHaveLength(2);
        expect(rows.map(row => [...row.matchAll(/<m:e><m:r>.*?<m:t>(\d)<\/m:t>/g)].map(match => match[1])))
          .toEqual([['1', '2'], ['3', '4']]);
        if (open === null) expect(xml).not.toContain('<m:d>');
        else {
          expect(xml).toContain('<m:d>');
          expect(xml).toContain('<m:begChr m:val="' + open + '"');
          expect(xml).toContain('<m:endChr m:val="' + close + '"');
        }
        expect(xml).not.toContain('\\begin{' + name + '}');
      }
    } finally { await host.dispose(); }
  });

  it('writes native accents and an overline in inline and display equations', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ template: 'handout', blocks: [
        { type: 'paragraph', text: 'Accents $\\hat{x}+\\bar{x}+\\vec{v}+\\tilde{x}+\\dot{x}+\\ddot{x}$.' },
        { type: 'math', text: '\\overline{\\hat{a}+b}' },
      ] });
      const [inline, display] = equations(bytes);
      expect(inline?.match(/<m:acc>/g)).toHaveLength(6);
      for (const char of ['\u0302', '\u0305', '\u20d7', '\u0303', '\u0307', '\u0308']) {
        expect(inline).toContain('<m:chr m:val="' + char + '"');
      }
      expect(display).toMatch(/<m:bar>.*?<m:pos m:val="top".*?<m:e><m:acc>.*?<\/m:acc>.*?<\/m:bar>/);
      expect(readZip(bytes).read('word/document.xml').toString()).toContain('w:lineRule="atLeast"');
    } finally { await host.dispose(); }
  });

  it('writes no-bar binomials and upper and lower annotations with nested math', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'math', text: '\\binom{n}{k}' },
        { type: 'math', text: '\\[n\\choose k\\]' },
        { type: 'math', text: '\\sqrt{{n+1\\choose\\binom{k}{2}}^2}' },
        { type: 'math', text: '\\stackrel{!}{=}\\overset{a}{\\underset{b}{x}}' },
      ] });
      const [binom, choose, nested, annotated] = equations(bytes);
      for (const xml of [binom, choose]) {
        expect(xml).toMatch(/<m:d>.*?<m:f>.*?<m:type m:val="noBar".*?<m:num>.*?<m:t>n<\/m:t>.*?<m:den>.*?<m:t>k<\/m:t>/);
      }
      expect(nested?.match(/<m:type m:val="noBar"/g)).toHaveLength(2);
      expect(nested).toContain('<m:rad>');
      expect(nested).toContain('<m:sSup>');
      expect(annotated?.match(/<m:limUpp>/g)).toHaveLength(2);
      expect(annotated).toMatch(/<m:limUpp><m:e><m:limLow><m:e>.*?<m:t>x<\/m:t>.*?<m:lim>.*?<m:t>b<\/m:t>.*?<\/m:limLow><\/m:e><m:lim>.*?<m:t>a<\/m:t>/);
    } finally { await host.dispose(); }
  });

  it('keeps malformed environments and operands readable beside nested matrices', async () => {
    const host = await createTestHost({ plugins: [native] });
    const nested = '\\begin{bmatrix}\\begin{matrix}x & \\hat{y}\\end{matrix} & z\\end{bmatrix}';
    const malformed = [
      '\\begin{bmatrix}x & <y\\end{pmatrix}',
      '{n\\choose k\\choose m}',
      '\\overline{\\hat{x}\u0000',
    ];
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({
        blocks: [nested, ...malformed].map(text => ({ type: 'math', text })),
      });
      const [matrix, ...literal] = equations(bytes);
      expect(matrix?.match(/<m:m>/g)).toHaveLength(2);
      expect(matrix).toContain('<m:acc>');
      expect(literal).toHaveLength(malformed.length);
      for (const [index, input] of malformed.entries()) {
        expect(literal[index]).toContain(input.replace('&', '&amp;').replace('<', '&lt;').replace('\u0000', '\uFFFD'));
      }
    } finally { await host.dispose(); }
  });

  it('embeds a fixed PNG input instead of silently replacing it with an image placeholder', async () => {
    // Independent input: one red RGBA pixel with alpha 0, not produced by nativeImage.encode.
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DAAAAEAQEARwbK3gAAAABJRU5ErkJggg==';
    const host = await createTestHost({ plugins: [native] });
    try {
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [{ type: 'image', data, caption: 'fixed PNG' }] });
      const zip = readZip(output), xml = zip.read('word/document.xml').toString();
      const media = zip.entries.filter(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'));
      expect(media).toHaveLength(1);
      expect(xml).toContain('<w:drawing');
      expect(xml).toContain('fixed PNG');
      expect(xml).not.toContain('[image]');
      expect(await host.ctx.nativeImage.decodeRgba(zip.read(media[0]!)))
        .toEqual({ width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 0]) });
    } finally { await host.dispose(); }
  });

  it('default_spec_renders_image_block', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const data = await host.ctx.nativeImage.encode({ width: 32, height: 16, rgba: new Uint8Array(32 * 16 * 4).fill(128) }, { format: 'jpeg', quality: 80 });
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ title: 'T', blocks: [
        { type: 'paragraph', text: 'hello' },
        { type: 'image', data: `data:image/jpeg;base64,${Buffer.from(data).toString('base64')}`, caption: 'Figure 1' },
      ] });
      const zip = readZip(output), xml = zip.read('word/document.xml').toString();
      expect(zip.entries.some(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'))).toBe(true);
      expect(xml).toContain('<w:drawing');
      expect(xml).toContain('Figure 1');
      expect(xml).not.toContain('仿宋');
      expect(xml).not.toContain('w:lineRule="exact"');
    } finally { await host.dispose(); }
  });

  it('broken_image_degrades_to_placeholder', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [{ type: 'image', data: 'bm90LWFuLWltYWdl', alt: 'slide' }] });
      const zip = readZip(output);
      expect(zip.read('word/document.xml').toString()).toContain('[slide]');
      expect(zip.entries.some(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'))).toBe(false);
    } finally { await host.dispose(); }
  });

  it('handout_template_applies_official_layout', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeImage.encode({ width: 2400, height: 1200, rgba: new Uint8Array(2400 * 1200 * 4).fill(128) }, { format: 'jpeg', quality: 80 });
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ title: '讲义', template: 'handout', subtitle: '课程：测试', blocks: [
        { type: 'heading', level: 1, text: '一、概述' },
        { type: 'paragraph', text: '正文' }, { type: 'paragraph', role: 'note', text: '注意' },
        { type: 'table', header: true, caption: '表 1', rows: [['A', 'B'], ['1', '2']] },
        { type: 'image', data: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`, caption: '图 1 课件' },
      ] });
      const zip = readZip(output), xml = zip.read('word/document.xml').toString();
      expect(zip.entries.some(e => e.name.startsWith('word/media/') && !e.isDirectory)).toBe(true);
      for (const expected of ['w:lineRule="exact"', 'w:line="560"', 'w:eastAsia="仿宋"',
        'w:eastAsia="黑体"', 'w:firstLine="640"', 'w:left="1587"', 'w:top="2098"',
        '图 1 课件', 'cx="5616575"']) expect(xml).toContain(expected);
      const media = zip.entries.find(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'))!;
      expect(await host.ctx.nativeImage.dimensions(zip.read(media))).toEqual({ width: 2000, height: 1000 });
    } finally { await host.dispose(); }
  });

  it('settings_omit_even_and_odd_headers_like_docx_rs', async () => {
    // docx-rs Settings::build: `.apply_if(self.even_and_odd_headers, ..)`, default false.
    const host = await createTestHost({ plugins: [native] });
    try {
      for (const spec of [
        { title: 'T', blocks: [{ type: 'paragraph', text: 'hello' }] },
        { title: '讲义', template: 'handout', blocks: [{ type: 'paragraph', text: '正文' }] },
      ]) {
        const zip = readZip(await host.ctx.nativeOfficeWriter.generateDocx(spec));
        const settings = zip.read('word/settings.xml').toString();
        expect(settings).toContain('<w:settings');
        expect(settings).toContain('w:defaultTabStop');
        expect(settings).not.toContain('evenAndOddHeaders');
        expect(zip.read('word/document.xml').toString()).not.toContain('w:titlePg');
      }
    } finally { await host.dispose(); }
  });
});
