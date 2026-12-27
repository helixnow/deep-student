import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readZip, writeZip } from '../../util/node.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import native from '../index.ts';
import { OfficeParsingError } from '../office/api.ts';

/**
 * document_parser.rs structured DOCX/PPTX readers (`extract_docx_structured` / `_tables` /
 * `_metadata` / `_as_spec`, `extract_pptx_metadata`) through `ctx.nativeOffice`, running the
 * copied Rust over docx-rs 0.4.19 / pptx-to-md 0.2.0 in the F7 WASI engine. document_parser.rs
 * has no tests for these readers; these are contract tests on the production entry.
 */
type Host = Awaited<ReturnType<typeof createTestHost>>;
let host: Host;
beforeAll(async () => { host = await createTestHost({ plugins: [native] }); });
afterAll(async () => { await host.dispose(); });

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>';
const DOC_REL = '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>';
const CORE_REL = '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>';
const rels = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
const CORE = '<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
  + '<dc:title>讲义</dc:title><dc:subject>数学</dc:subject><dc:creator>张三</dc:creator><cp:lastModifiedBy>李四</cp:lastModifiedBy>'
  + '<dcterms:created xsi:type="dcterms:W3CDTF">2026-01-02T03:04:05Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2026-02-03T04:05:06Z</dcterms:modified></cp:coreProperties>';

function docx(body: string, withCore = false): Uint8Array {
  const files: Record<string, string> = {
    '[Content_Types].xml': CONTENT_TYPES,
    '_rels/.rels': rels(DOC_REL + (withCore ? CORE_REL : '')),
    'word/_rels/document.xml.rels': rels(''),
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
  };
  if (withCore) files['docProps/core.xml'] = CORE;
  return writeZip(Object.entries(files).map(([name, data]) => ({ name, data })));
}

const cell = (text: string) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:tc>`;
const BODY = [
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Intro</w:t></w:r></w:p>',
  '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:t xml:space="preserve"> plain</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>it</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>',
  '<w:p><w:hyperlink r:id="rId9"><w:r><w:t>link</w:t></w:r></w:hyperlink><w:hyperlink w:anchor="sec"><w:r><w:t>jump</w:t></w:r></w:hyperlink></w:p>',
  '<w:p><w:del w:id="1"><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>',
  '<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Outline</w:t></w:r></w:p>',
  '<w:p><w:r><w:t xml:space="preserve">  </w:t></w:r></w:p>',
  `<w:tbl><w:tr>${cell(' a ')}${cell('b')}</w:tr><w:tr>${cell('c')}${cell('')}</w:tr></w:tbl>`,
].join('');

describe('nativeOffice structured DOCX readers (document_parser.rs:1601-2041, docx-rs 0.4.19 via WASI)', () => {
  it('extract_docx_structured: headings, run formatting, lists, hyperlink rid/anchor, deletions, tables', async () => {
    // heading (Heading2) / bold+plain+italic runs / numbered list ilvl=1 (no blank line) /
    // hyperlink rid (not the target URL) and #anchor / ~~deleted~~ / outlineLvl 0 -> h1 /
    // whitespace-only paragraph dropped / Markdown table, then the whole output trimmed.
    expect(await host.ctx.nativeOffice.extractDocxStructured(docx(BODY))).toBe(
      '## Intro\n\n**Bold** plain*it*\n\n  1. item\n[link](rId9)[jump](#sec)\n\n~~gone~~\n\n# Outline\n\n'
      + '| a | b |\n| --- | --- |\n| c |  |');
  });

  it('extract_docx_tables: top-level tables with trimmed cell text', async () => {
    expect(await host.ctx.nativeOffice.extractDocxTables(docx(BODY))).toEqual([[['a', 'b'], ['c', '']]]);
  });

  it('extract_docx_as_spec: heading/paragraph/table blocks with Run-level bold/italic flags', async () => {
    // docx-rs 0.4.19 `read_docx` never parses docProps/core.xml (reader/mod.rs), so the
    // title is "" even when the part exists.
    expect(await host.ctx.nativeOffice.extractDocxAsSpec(docx(BODY, true))).toEqual({
      title: '',
      blocks: [
        { type: 'heading', level: 2, text: 'Intro' },
        { type: 'paragraph', text: 'Bold plainit', bold: true, italic: true },
        { type: 'paragraph', text: 'item', bold: false, italic: false },
        { type: 'paragraph', text: 'linkjump', bold: false, italic: false },
        { type: 'paragraph', text: 'gone', bold: false, italic: false },
        { type: 'heading', level: 1, text: 'Outline' },
        { type: 'table', rows: [['a', 'b'], ['c', '']] },
      ],
      block_count: 7, textSource: 'word',
    });
  });

  it('extract_docx_metadata: docx-rs leaves core properties unread, so every field is ""', async () => {
    const empty = { title: '', subject: '', creator: '', description: '', lastModifiedBy: '', created: '', modified: '' };
    // Same reader limitation: core.xml present or not, every field falls back to "".
    expect(await host.ctx.nativeOffice.extractDocxMetadata(docx(BODY, true))).toEqual(empty);
    expect(await host.ctx.nativeOffice.extractDocxMetadata(docx(BODY))).toEqual(empty);
  });

  it('reads documents written by the production DOCX generator', async () => {
    const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ title: '标题', blocks: [
      { type: 'paragraph', text: '第一段' }, { type: 'table', rows: [['h1', 'h2'], ['c1', 'c2']] },
    ] });
    expect(await host.ctx.nativeOffice.extractDocxTables(bytes)).toEqual([[['h1', 'h2'], ['c1', 'c2']]]);
  });

  it('reports DocxParsingError like extract_docx_text', async () => {
    const error = await host.ctx.nativeOffice.extractDocxAsSpec(Buffer.from('not a zip')).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OfficeParsingError);
    expect((error as OfficeParsingError).message).toBe('DOCX解析错误: Failed to read from zip.');
  });
});

const PPTX_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const EMPTY_SLIDE = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PPTX_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/></p:spTree></p:cSld></p:sld>`;

describe('nativeOffice.extractPptxMetadata (document_parser.rs:3046, pptx-to-md 0.2.0 via WASI)', () => {
  it('counts slides and sums md.len() of the untrimmed convert_to_md output', async () => {
    // convert_to_md of a slide without elements is exactly "<!-- Slide N -->\n\n" (slide.rs:58).
    const deck = writeZip([{ name: '[Content_Types].xml', data: CONTENT_TYPES },
      { name: 'ppt/slides/slide1.xml', data: EMPTY_SLIDE }, { name: 'ppt/slides/slide12.xml', data: EMPTY_SLIDE }]);
    expect(await host.ctx.nativeOffice.extractPptxMetadata(deck)).toEqual({
      slide_count: 2, total_text_length: '<!-- Slide 1 -->\n\n'.length + '<!-- Slide 12 -->\n\n'.length, format: 'pptx',
    });
  });

  it('reads decks written by the production PPTX generator (UTF-8 byte lengths, untrimmed)', async () => {
    const deck = await host.ctx.nativeOfficeWriter.generatePptx({ title: 'T', slides: [
      { type: 'title', title: '标题', subtitle: '副标题' },
      { type: 'content', title: '要点', bullets: ['甲', '乙'] },
    ] });
    const metadata = await host.ctx.nativeOffice.extractPptxMetadata(deck);
    const trimmed = (await host.ctx.nativeOffice.extractPptxPages(deck)).reduce((sum, page) => sum + Buffer.byteLength(page, 'utf8'), 0);
    expect(metadata.slide_count).toBe(2);
    expect(metadata.format).toBe('pptx');
    // Every page ends in at least one newline that extract_pptx_pages trims away.
    expect(metadata.total_text_length).toBeGreaterThan(trimmed);
  });

  it('fails the whole deck where pptx-to-md does', async () => {
    const error = await host.ctx.nativeOffice.extractPptxMetadata(Buffer.from('nope')).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OfficeParsingError);
    expect((error as OfficeParsingError).message).toMatch(/^PPTX解析错误: 无法打开PPTX: /u);
  });
});

it('keeps Word equations in order in text, structured blocks and table cells', async () => {
  const math = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
  const frac = '<q:oMath xmlns:q="' + math + '"><q:f><q:num><q:r><q:t>a</q:t></q:r></q:num>'
    + '<q:den><q:r><q:t>b</q:t></q:r></q:den></q:f></q:oMath>';
  const row = '<w:p><w:r><w:t>ratio=</w:t></w:r>' + frac + '<w:r><w:t>;</w:t></w:r>' + frac + '</w:p>';
  const bytes = docx(row + '<w:tbl><w:tr><w:tc>' + row + '</w:tc></w:tr></w:tbl>');
  const before = Uint8Array.from(bytes);
  const text = 'ratio=$\\frac{a}{b}$;$\\frac{a}{b}$';
  const reader = host.ctx.nativeOffice;
  expect(await reader.extractText('lesson.docx', bytes)).toContain(text);
  expect(await reader.extractDocxStructured(bytes)).toContain(text);
  expect(await reader.extractDocxTables(bytes)).toEqual([[[text]]]);
  expect((await reader.extractDocxAsSpec(bytes)).blocks).toMatchObject([
    { type: 'paragraph', text }, { type: 'table', rows: [[text]] },
  ]);
  expect(Uint8Array.from(bytes)).toEqual(before);
});

it('keeps literal prices separate from math through a JSON specification round trip', async () => {
  const math = '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
    + '<m:r><m:t>x</m:t></m:r></m:oMath>';
  const row = (prefix: string) => '<w:p><w:r><w:t>' + prefix + '</w:t></w:r>' + math + '</w:p>';
  const bytes = docx(row('费用 $5，解为') + row('每件$') + '<w:tbl><w:tr><w:tc>' + row('$3 ') + '</w:tc></w:tr></w:tbl>');
  const reader = host.ctx.nativeOffice;
  const spec = await reader.extractDocxAsSpec(bytes);
  const regenerated = await host.ctx.nativeOfficeWriter.generateDocx(JSON.parse(JSON.stringify(spec)));
  const xml = readZip(regenerated).read('word/document.xml').toString();
  expect(xml.match(/<m:t>[^<]*<\/m:t>/gu)).toEqual(Array(3).fill('<m:t>x</m:t>'));
  for (const prefix of ['费用 $5，解为', '每件$', '$3 ']) expect(xml).toContain('>' + prefix + '</w:t>');
  expect(await reader.extractText('prices.docx', bytes)).toContain('费用 $5，解为$x$');
});

it.each(['default', 'handout', 'official'])('preserves spaced equations and intervening prose twice in %s', async template => {
  const writer = host.ctx.nativeOfficeWriter;
  const reader = host.ctx.nativeOffice;
  let file = await writer.generateDocx({ blocks: [
    { type: 'paragraph', text: '比较$\\frac{a+b}{c}\\quad$与$x_{i}^{2}$。' },
    { type: 'paragraph', text: '根式为$\\quad \\sqrt[3]{y+1}$。' },
    { type: 'math', text: '\\int_{0}^{1}{t^{2}dt}\\qquad' },
    { type: 'table', rows: [
      ['题目', '解法'], ['甲', '先算$\\sum_{k=1}^{n}{k^{2}}\\quad$再算$\\lim_{n\\to\\infty}\\frac{1}{n}$。'],
      ['乙', '$\\enspace \\begin{matrix}1&2\\\\3&4\\end{matrix}$'],
    ] },
  ] });
  const equations = (xml: string) => xml.match(/<m:oMath>.*?<\/m:oMath>/gsu) ?? [];
  const original = equations(readZip(file).read('word/document.xml').toString());
  expect(original).toHaveLength(7);
  for (let generation = 0; generation < 2; generation++) {
    const spec = JSON.parse(JSON.stringify(await reader.extractDocxAsSpec(file)));
    file = await writer.generateDocx({ ...spec, template });
    const xml = readZip(file).read('word/document.xml').toString();
    expect(equations(xml)).toEqual(original);
    expect(xml).toContain('>与</w:t>');
  }
});

it('keeps nonbreaking math spaces separate from prices, literal dollars and digits', async () => {
  const prose = (s: string) => '<w:r><w:t xml:space="preserve">' + s + '</w:t></w:r>';
  const prefix = '金额 $5，字面 $v$，目录\\\u00a0';
  const file = paragraphAndTable(prose(prefix) + equation('x\u00a0') + prose('与') + equation('\u00a0y') + prose('7'));
  const spec = await host.ctx.nativeOffice.extractDocxAsSpec(file);
  const out = await host.ctx.nativeOfficeWriter.generateDocx(JSON.parse(JSON.stringify(spec)));
  const xml = readZip(out).read('word/document.xml').toString();
  const formulas = xml.match(/<m:oMath>.*?<\/m:oMath>/gsu) ?? [];
  expect(formulas.map(eq => eq.replace(/<[^>]+>/gu, ''))).toEqual(['x\u00a0', '\u00a0y', 'x\u00a0', '\u00a0y']);
  for (const value of [prefix, '与', ' 7']) expect(xml.split('>' + value + '</w:t>')).toHaveLength(3);
});

it('retains a native display equation beside an inline equation across two generations', async () => {
  const display = '<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
    + '<m:oMath><m:r><m:t>\u2003</m:t></m:r><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num>'
    + '<m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath></m:oMathPara>';
  let file = docx('<w:p><w:r><w:t>例</w:t></w:r>' + equation('x') + '</w:p><w:p>' + display + '</w:p>');
  const reader = host.ctx.nativeOffice;
  let spec = await reader.extractDocxAsSpec(file);
  for (let generation = 0; generation < 2; generation++) {
    file = await host.ctx.nativeOfficeWriter.generateDocx(JSON.parse(JSON.stringify(spec)));
    const xml = readZip(file).read('word/document.xml').toString();
    expect(xml.match(/<m:oMathPara>/gu)).toHaveLength(1);
    expect(xml).toContain('<m:oMathPara><m:oMath>');
    expect(xml).toContain('</m:f></m:oMath></m:oMathPara>');
    spec = await reader.extractDocxAsSpec(file);
    expect(spec.blocks).toMatchObject([{ text: '例$x$' }, { text: '$$\\quad{}\\frac{a}{b}$$' }]);
  }
});

it('retains functions and distinguishes annotations from powers on regeneration', async () => {
  const terms = ['\\log_{2}{x}', '\\sin^{2}{x}', '\\overset{2}{x}', '\\underset{b}{x}',
    'x^{2}', '\\binom{n}{k}', '\\boxed{x=2}'];
  const writer = host.ctx.nativeOfficeWriter;
  const reader = host.ctx.nativeOffice;
  const bytes = await writer.generateDocx({ blocks: terms.map(text => ({ type: 'math', text })) });
  const spec = await reader.extractDocxAsSpec(bytes);
  const next = await writer.generateDocx(spec);
  for (const file of [bytes, next]) {
    expect((await reader.extractText('terms.docx', file)).split('\n')).toEqual(terms.map(t => '$' + t + '$'));
  }
  const xml = readZip(next).read('word/document.xml').toString();
  expect(xml.match(/<m:func>/gu)).toHaveLength(2);
  expect(xml).toContain('<m:limUpp>');
  expect(xml).toContain('<m:limLow>');
});

it('preserves two table columns and absolute values in structured Markdown', async () => {
  const rows = [['A', 'B'], ['$|x|$', 'end']];
  const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [{ type: 'table', rows }] });
  const reader = host.ctx.nativeOffice;
  expect(await reader.extractDocxTables(bytes)).toEqual([rows]);
  expect((await reader.extractDocxAsSpec(bytes)).blocks).toMatchObject([{ rows }]);
  const markdown = await reader.extractDocxStructured(bytes);
  expect(markdown).toContain('| $\\vert{}x\\vert{}$ | end |');
});

it('distinguishes currency and literal backslashes from equations in structured output', async () => {
  const math = '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
    + '<m:r><m:t>x</m:t></m:r></m:oMath>';
  const row = (prefix: string) => '<w:p><w:r><w:t>' + prefix + '</w:t></w:r>' + math + '</w:p>';
  const table = '<w:tbl><w:tr><w:tc>' + row('价格 $5，') + '</w:tc></w:tr></w:tbl>';
  const bytes = docx(row('价格 $5，') + row('结尾$') + row('目录\\') + table);
  const reader = host.ctx.nativeOffice;
  const markdown = await reader.extractDocxStructured(bytes);
  expect(markdown.split('价格 \\$5，$x$')).toHaveLength(3);
  expect(markdown).toContain('结尾\\$$x$');
  expect(markdown).toContain('目录\\\\$x$');
  expect(await reader.extractText('prices.docx', bytes)).toContain('价格 $5，$x$');
  expect(await reader.extractDocxTables(bytes)).toEqual([[['价格 $5，$x$']]]);
});

it.each(['handout', 'official'])('restores literal text in the %s template', async template => {
  const math = '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
    + '<m:r><m:t>x</m:t></m:r></m:oMath>';
  const line = '<w:r><w:t>价格 $5，目录\\</w:t></w:r>' + math + '</w:p>';
  const bytes = docx('<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' + line + '<w:p>' + line);
  const spec = await host.ctx.nativeOffice.extractDocxAsSpec(bytes);
  const regenerated = await host.ctx.nativeOfficeWriter.generateDocx({ ...spec, template });
  const xml = readZip(regenerated).read('word/document.xml').toString();
  expect(xml.split('>价格 $5，目录\\</w:t>')).toHaveLength(3);
  expect(xml.split('<m:t>x</m:t>')).toHaveLength(3);
});

const equation = (value: string) => '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
  + '<m:r><m:t>' + value + '</m:t></m:r></m:oMath>';

function paragraphAndTable(content: string) {
  const line = '<w:p>' + content + '</w:p>';
  const cell = (p: string) => '<w:tc>' + p + '</w:tc>';
  const label = cell('<w:p><w:r><w:t>value</w:t></w:r></w:p>');
  return docx(line + '<w:tbl><w:tr>' + label + label + '</w:tr><w:tr>' + cell(line) + label + '</w:tr></w:tbl>');
}

it.each(['default', 'handout', 'official'])('keeps Word link syntax visible around native fractions in %s', async template => {
  const writer = host.ctx.nativeOfficeWriter;
  const reader = host.ctx.nativeOffice;
  const text = '甲[题解](https://example.org/$\\frac{a + b}{c}$)乙$x_{i}^{2}$。';
  let file = await writer.generateDocx({ blocks: [
    { type: 'paragraph', text }, { type: 'table', rows: [['题', '解'], ['一', text]] },
  ] });
  const formulas = (xml: string) => xml.match(/<m:oMath>.*?<\/m:oMath>/gsu) ?? [];
  const original = formulas(readZip(file).read('word/document.xml').toString());
  expect(original).toHaveLength(4);
  expect(original[0]).toContain('<m:f>');
  const line = text.replace('a + b', 'a+b');
  for (let generation = 0; generation < 2; generation++) {
    const spec = await reader.extractDocxAsSpec(file);
    expect(spec.blocks).toMatchObject([{ text: line }, { rows: [['题', '解'], ['一', line]] }]);
    file = await writer.generateDocx({ ...JSON.parse(JSON.stringify(spec)), template });
    const zip = readZip(file);
    const xml = zip.read('word/document.xml').toString();
    expect(formulas(xml)).toEqual(original);
    expect(xml).not.toContain('<w:hyperlink');
    expect(zip.read('word/_rels/document.xml.rels').toString()).not.toContain('/hyperlink');
    expect(await reader.extractDocxTables(file)).toEqual([[['题', '解'], ['一', line]]]);
    expect(await reader.extractText('lesson.docx', file)).toContain(line);
  }
});

it('keeps literal Word paragraphs and cells literal without any math objects', async () => {
  const reader = host.ctx.nativeOffice;
  const tail = '(https://example.org/$key$) $v$，路径 C:\\notes\\';
  const label = '[目录]' + tail;
  const file = paragraphAndTable('<w:r><w:t>[目录]</w:t></w:r><w:r><w:t>' + tail + '</w:t></w:r>');
  const spec = await reader.extractDocxAsSpec(file);
  const out = await host.ctx.nativeOfficeWriter.generateDocx(JSON.parse(JSON.stringify(spec)));
  const zip = readZip(out);
  const xml = zip.read('word/document.xml').toString();
  expect(xml.split('>' + label + '</w:t>')).toHaveLength(3);
  expect(xml).not.toMatch(/<m:oMath|<w:hyperlink/u);
  expect(zip.read('word/_rels/document.xml.rels').toString()).not.toContain('/hyperlink');
});

it('quotes link punctuation only in Markdown prose and keeps real link labels editable', async () => {
  const text = (s: string) => '<w:r><w:t>' + s + '</w:t></w:r>';
  const file = paragraphAndTable(text('[例](') + text('https:') + text('//example.org/') + equation('x') + text(')与')
    + '<w:hyperlink w:anchor="notes">' + text('证明') + equation('y') + '</w:hyperlink>'
    + text(' 参考 www') + text('.example.org，比较') + equation('z'));
  const reader = host.ctx.nativeOffice;
  const markdown = await reader.extractDocxStructured(file);
  expect(markdown).toContain('\\[例\\](https\\://example.org/$x$)与[证明$y$](#notes)');
  expect(markdown).toContain('参考 www\\.example.org，比较$z$');
  const line = '[例](https://example.org/$x$)与证明$y$ 参考 www.example.org，比较$z$';
  expect((await reader.extractDocxAsSpec(file)).blocks[0]).toMatchObject({ text: line });
  expect(await reader.extractDocxTables(file)).toEqual([[['value', 'value'], [line, 'value']]]);
});

it('distinguishes authored link targets from identical Word text next to literal dollars', async () => {
  const writer = host.ctx.nativeOfficeWriter;
  const url = 'https://example.org/$key$';
  const label = '解$z$';
  const literal = '[' + label + '](' + url + ')';
  const authored = readZip(await writer.generateDocx({ blocks: [{ type: 'paragraph', text: literal }] }));
  expect(authored.read('word/_rels/document.xml.rels').toString()).toContain('Target="' + url + '"');
  expect(authored.read('word/document.xml').toString()).toMatch(/<w:hyperlink\b[^>]*>.*?<m:t>z<\/m:t>.*?<\/w:hyperlink>/su);
  const text = (s: string) => '<w:r><w:t>' + s + '</w:t></w:r>';
  const file = docx('<w:p>' + text('[解') + equation('z') + text('](' + url + ')$')
    + equation('x\u2003') + text('$') + equation('y') + text('7') + '</w:p>');
  const spec = await host.ctx.nativeOffice.extractDocxAsSpec(file);
  const out = readZip(await writer.generateDocx(JSON.parse(JSON.stringify(spec))));
  const xml = out.read('word/document.xml').toString();
  expect(out.read('word/_rels/document.xml.rels').toString()).not.toContain('/hyperlink');
  const equations = xml.match(/<m:oMath>.*?<\/m:oMath>/gsu) ?? [];
  expect(equations.map(eq => eq.replace(/<[^>]+>/gu, ''))).toEqual(['z', 'x\u2003', 'y']);
  for (const value of ['[解', '](' + url + ')$', '$', ' 7']) expect(xml).toContain('>' + value + '</w:t>');
});

it('separates equations across omitted picture fallbacks and keeps visible choices', async () => {
  const alternate = (choice: string) => '<w:r><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
    + '<mc:Choice Requires="w">' + choice + '</mc:Choice><mc:Fallback><w:t>图甲</w:t></mc:Fallback>'
    + '</mc:AlternateContent></w:r>';
  const picture = alternate('<w:drawing/>');
  let file = paragraphAndTable(equation('a') + picture + equation('b') + alternate('<w:t>与</w:t>') + equation('c')
    + picture + '<w:r><w:t>7</w:t></w:r>');
  const reader = host.ctx.nativeOffice;
  const line = '$a$ $b$与$c$ 7';
  const rows = [['value', 'value'], [line, 'value']];
  expect(await reader.extractText('diagram.docx', file)).toContain(line);
  expect(await reader.extractDocxTables(file)).toEqual([rows]);
  for (let generation = 0; generation < 2; generation++) {
    const spec = await reader.extractDocxAsSpec(file);
    expect(spec.blocks).toMatchObject([{ text: line }, { rows }]);
    file = await host.ctx.nativeOfficeWriter.generateDocx(JSON.parse(JSON.stringify(spec)));
    const xml = readZip(file).read('word/document.xml').toString();
    expect(xml.match(/<m:t>.<\/m:t>/gu)).toEqual(['a', 'b', 'c', 'a', 'b', 'c'].map(c => '<m:t>' + c + '</m:t>'));
  }
});

it('separates equations across empty field instructions without hiding their results', async () => {
  const empty = '<w:r><w:instrText/><w:t>field</w:t></w:r>';
  const result = '<w:r><w:instrText> REF example </w:instrText><w:t>4</w:t></w:r>';
  const display = '<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
    + equation('b') + '</m:oMathPara>';
  const file = docx('<w:p>' + equation('a') + empty + display + empty + equation('c') + result + equation('d') + '</w:p>');
  const reader = host.ctx.nativeOffice;
  const spec = await reader.extractDocxAsSpec(file);
  expect(spec.blocks).toMatchObject([{ text: '$a$ $$b$$ $c$ 4$d$' }]);
  const out = await host.ctx.nativeOfficeWriter.generateDocx(spec);
  const xml = readZip(out).read('word/document.xml').toString();
  expect(xml.match(/<m:oMath>/gu)).toHaveLength(4);
  expect(xml).toContain('<m:oMathPara><m:oMath><m:r><m:t>b</m:t></m:r></m:oMath></m:oMathPara>');
});

it('keeps native link labels and equations next to literal exclamation marks and backticks', async () => {
  const text = (s: string) => '<w:r><w:t>' + s + '</w:t></w:r>';
  const bytes = docx('<w:p>' + text('Check!') + '<w:hyperlink r:id="rId9">' + text('Proof ') + equation('x')
    + '</w:hyperlink>' + text('!') + '<w:hyperlink w:anchor="sec">' + equation('y') + '</w:hyperlink>'
    + text(' `') + equation('z') + text('`') + '</w:p>');
  const reader = host.ctx.nativeOffice;
  const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
  const markdown = await reader.extractDocxStructured(bytes);
  const math = (value: string) => ({ type: 'inlineMath', value });
  expect(parser.parse(markdown).children).toMatchObject([{ type: 'paragraph', children: [
    { type: 'text', value: 'Check!' },
    { type: 'link', url: 'rId9', children: [{ type: 'text', value: 'Proof ' }, math('x')] },
    { type: 'text', value: '!' },
    { type: 'link', url: '#sec', children: [math('y')] },
    { type: 'text', value: ' `' }, math('z'), { type: 'text', value: '`' },
  ] }]);
  const line = 'Check!Proof $x$!$y$ `$z$`';
  expect(await reader.extractText('link.docx', bytes)).toBe(line);
  expect((await reader.extractDocxAsSpec(bytes)).blocks).toMatchObject([{ text: line }]);
});

it('keeps the visible text and equation boundaries of nested revisions', async () => {
  const text = (value: string) => '<w:r><w:t>' + value + '</w:t></w:r>';
  const ins = (body: string) => '<w:ins w:id="1" w:author="Editor">' + body + '</w:ins>';
  const del = (body: string) => '<w:del w:id="2" w:author="Editor">' + body + '</w:del>';
  const deleted = del('<w:r><w:delText>旧</w:delText></w:r>');
  const box = '<w:r><w:drawing><wps:txbx xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
    + '<w:txbxContent><w:p>' + text('注') + '</w:p></w:txbxContent></wps:txbx></w:drawing></w:r>';
  const hidden = '<w:hyperlink w:anchor="notes">' + ins(deleted + box) + '</w:hyperlink>';
  const file = paragraphAndTable(equation('a') + ins(deleted) + equation('b') + hidden + text('7，')
    + equation('c') + del(ins(text('新'))) + text('8'));
  const line = '$a$ $b$ 7，$c$新8';
  const reader = host.ctx.nativeOffice;
  expect(await reader.extractText('lesson.docx', file)).toContain(line);
  expect((await reader.extractDocxAsSpec(file)).blocks).toMatchObject([
    { text: line }, { rows: [['value', 'value'], [line, 'value']] },
  ]);
});

it.each(['default', 'handout', 'official'])('keeps equations editable across hyperlink revisions in %s', async template => {
  const link = (body: string) => '<w:hyperlink w:anchor="notes">' + body + '</w:hyperlink>';
  const del = '<w:del w:id="1" w:author="Editor"><w:r><w:delText>旧</w:delText></w:r></w:del>';
  const ins = '<w:ins w:id="2" w:author="Editor"><w:r><w:t>新</w:t></w:r></w:ins>';
  const text = (value: string) => '<w:r><w:t>' + value + '</w:t></w:r>';
  let file = paragraphAndTable(equation('p') + link(del) + equation('q') + link(ins) + text('7，')
    + link(equation('r') + ins + equation('s') + del + text('8')));
  const reader = host.ctx.nativeOffice;
  const line = '$p$ $q$ 7，$r$ $s$ 8';
  const rows = [['value', 'value'], [line, 'value']];
  expect(await reader.extractText('lesson.docx', file)).toContain(line);
  const markdown = await reader.extractDocxStructured(file);
  expect(markdown).toContain('$p$ $q$ 7，[$r$ $s$ 8](#notes)');
  expect(markdown).toContain('| ' + line + ' | value |');
  let spec = await reader.extractDocxAsSpec(file);
  expect(spec.blocks).toMatchObject([{ text: line }, { rows }]);
  for (let generation = 0; generation < 2; generation++) {
    file = await host.ctx.nativeOfficeWriter.generateDocx({ ...JSON.parse(JSON.stringify(spec)), template });
    const xml = readZip(file).read('word/document.xml').toString();
    const equations = xml.match(/<m:oMath>.*?<\/m:oMath>/gsu) ?? [];
    expect(equations.map(eq => eq.replace(/<[^>]+>/gu, ''))).toEqual(['p', 'q', 'r', 's', 'p', 'q', 'r', 's']);
    expect(await reader.extractDocxTables(file)).toEqual([rows]);
    spec = await reader.extractDocxAsSpec(file);
    expect(spec.blocks).toMatchObject([{ text: line }, { rows }]);
  }
});

it('reads line breaks embedded in older text runs without losing prices or splitting a table', async () => {
  const text = (value: string) => '<w:r><w:t xml:space="preserve">' + value + '</w:t></w:r>';
  const bytes = paragraphAndTable(equation('a') + text('\n') + equation('b') + text('\r\n7，价格 $5，目录\\&#10;')
    + equation('x') + text('\r9'));
  const reader = host.ctx.nativeOffice;
  const line = '$a$\n$b$\n7，价格 $5，目录\\\n$x$\n9';
  expect(await reader.extractText('lesson.docx', bytes)).toContain(line);
  expect(await reader.extractDocxTables(bytes)).toEqual([[['value', 'value'], [line, 'value']]]);
  const escaped = '$a$\n$b$\n7，价格 \\$5，目录\\\\\n$x$\n9';
  expect((await reader.extractDocxAsSpec(bytes)).blocks).toMatchObject([
    { text: escaped }, { rows: [['value', 'value'], [escaped, 'value']] },
  ]);
  const markdown = await reader.extractDocxStructured(bytes);
  expect(markdown).toContain(escaped.replaceAll('\n', '  \n'));
  expect(markdown).toContain('| ' + escaped.replaceAll('\n', '\t') + ' | value |');
});

it.each(['default', 'handout', 'official'])('round trips Word breaks and equations twice with %s formatting', async template => {
  const bytes = paragraphAndTable(equation('a') + '<w:r><w:cr/></w:r>' + equation('b')
    + '<w:r><w:br/></w:r>' + equation('x') + '<w:r><w:cr></w:cr><w:t>2</w:t></w:r>');
  const reader = host.ctx.nativeOffice;
  const line = '$a$\n$b$\n$x$\n2';
  const rows = [['value', 'value'], [line, 'value']];
  const read = async (file: Uint8Array) => {
    const spec = await reader.extractDocxAsSpec(file);
    expect(spec.blocks).toMatchObject([{ text: line }, { rows }]);
    expect(await reader.extractDocxTables(file)).toEqual([rows]);
    const markdown = await reader.extractDocxStructured(file);
    expect(markdown).toContain('$a$  \n$b$  \n$x$  \n2');
    expect(markdown).toContain(['| $a$', '$b$', '$x$', '2 | value |'].join('\t'));
    return spec;
  };
  let file = bytes;
  for (let generation = 0; generation < 2; generation++) {
    const spec = JSON.parse(JSON.stringify(await read(file)));
    file = await host.ctx.nativeOfficeWriter.generateDocx({ ...spec, template });
    const xml = readZip(file).read('word/document.xml').toString();
    expect(xml.match(/<m:t>[^<]*<\/m:t>/gu)).toEqual(['a', 'b', 'x', 'a', 'b', 'x'].map(t => '<m:t>' + t + '</m:t>'));
    expect(xml.match(/<w:br\b/gu)).toHaveLength(6);
    expect(xml).not.toMatch(/<w:t\b[^>]*>[^<]*[\r\n]/u);
  }
});

it('quotes prices and backslashes in tracked deletions wherever visible to a math reader', async () => {
  const del = (value: string) => '<w:del w:id="1" w:author="Editor"><w:r><w:delText>' + value + '</w:delText></w:r></w:del>';
  const bytes = paragraphAndTable(del('总额 $5，') + equation('x') + del('目录\\') + equation('z'));
  const reader = host.ctx.nativeOffice;
  const markdown = await reader.extractDocxStructured(bytes);
  expect(markdown).toContain('~~总额 \\$5，~~$x$~~目录\\\\~~$z$');
  expect(markdown).toContain('| 总额 \\$5，$x$目录\\\\$z$ | value |');
  expect(await reader.extractText('lesson.docx', bytes)).toContain('总额 $5，$x$目录\\$z$');
  const spec = await reader.extractDocxAsSpec(bytes);
  for (const template of [undefined, 'handout', 'official']) {
    const file = await host.ctx.nativeOfficeWriter.generateDocx({ ...spec, template });
    const xml = readZip(file).read('word/document.xml').toString();
    expect(xml.match(/<m:t>[^<]*<\/m:t>/gu)).toEqual(['x', 'z', 'x', 'z'].map(t => '<m:t>' + t + '</m:t>'));
    expect(xml.split('>总额 $5，</w:t>')).toHaveLength(3);
    expect(xml.split('>目录\\</w:t>')).toHaveLength(3);
  }
});

it('protects literal dollars inside Markdown equations and pipes inside table prose', async () => {
  const bytes = paragraphAndTable('<w:r><w:t>A|B</w:t></w:r>' + equation('p=$5') + equation('$'));
  const reader = host.ctx.nativeOffice;
  const markdown = await reader.extractDocxStructured(bytes);
  expect(markdown).toContain('A|B$$ p=\\$5 $$ $$ \\$ $$');
  expect(markdown).toContain('| A\\|B$$ p=\\$5 $$ $$ \\$ $$ | value |');
  expect(await reader.extractDocxTables(bytes)).toEqual([[['value', 'value'], ['A|B$p=\\$5$ $\\$$', 'value']]]);
});

it('keeps a multiline cell on one Markdown row even without equations', async () => {
  const reader = host.ctx.nativeOffice;
  const rows = [['value', 'label'], ['甲\n乙', '末']];
  const file = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [{ type: 'table', rows }] });
  expect(await reader.extractDocxTables(file)).toEqual([rows]);
  const spec = await reader.extractDocxAsSpec(file);
  expect(spec.blocks).toEqual([{ type: 'table', rows }]);
  expect(spec.escapedMathText).toBeUndefined();
  expect(await reader.extractDocxStructured(file)).toContain('| 甲\t乙 | 末 |');
  expect(await reader.extractText('table.docx', file)).toContain('| 甲\t乙 | 末 |');
});
