import { expect, it } from 'vitest';
import { wordMathText } from '../office/word-math.ts';
import { xmlTokens } from '../../util/xml-tokens.ts';

const math = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const run = (s: string) => '<m:r><m:t>' + s + '</m:t></m:r>';
const eq = (s: string) => '<m:oMath>' + s + '</m:oMath>';
const operand = (s: string) => '<m:e>' + run(s) + '</m:e>';
const paragraph = (s: string) => '<w:p xmlns:w="' + word + '" xmlns:m="' + math + '">' + s + '</w:p>';
function text(body: string) {
  return Array.from(xmlTokens(wordMathText(paragraph(body)))).map(t => t.text).join('');
}

it('keeps adjacent equations and a trailing digit separate without changing the surrounding prose', () => {
  const body = '<w:r><w:t>A</w:t></w:r>' + eq(run('a')) + eq(run('b')) + '<w:r><w:t>2.</w:t></w:r>';
  expect(text(body)).toBe('A$a$ $b$ 2.');
  expect(text('<m:oMathPara>' + eq(run('a')) + eq(run('b')) + '</m:oMathPara>')).toBe('$$a\\quad b$$');
});

it('uses only visible runs to separate equations across hyperlink revisions', () => {
  const deleted = '<w:del><w:r><w:delText>旧</w:delText></w:r></w:del>';
  const inserted = '<w:ins>' + deleted + '<w:r><w:t>新</w:t><w:br/><w:tab/></w:r></w:ins>';
  const xml = paragraph(eq(run('p')) + '<w:hyperlink>' + deleted + eq(run('q')) + inserted
    + '</w:hyperlink><w:r><w:t>8</w:t></w:r>');
  for (const format of ['text', 'images', 'tables', 'markdown', 'spec'] as const) {
    const copy = wordMathText(xml, format);
    expect(copy).toContain('> $q$</w:t>');
    expect(copy).toContain('<w:t> 8</w:t>');
  }
  const mobile = wordMathText(xml, 'mobile');
  expect(mobile).toContain('> $q$</w:t>');
  expect(mobile).toContain('<w:t>8</w:t>');
});

it('does not add a space before a digit for an equation hidden by a hyperlink revision', () => {
  const hidden = '<w:hyperlink><w:ins>' + eq(run('q')) + '</w:ins></w:hyperlink>';
  const tail = '<w:r><w:t>8</w:t></w:r>';
  expect(wordMathText(paragraph(hidden + tail))).toContain(tail);
  expect(wordMathText(paragraph(hidden + tail), 'mobile')).toContain('<w:t> 8</w:t>');
});

it('keeps a desktop hyperlink revision beside a text box from ending the outer paragraph', () => {
  const box = '<w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>注</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>';
  const link = '<w:hyperlink><w:ins><w:r><w:t>新</w:t></w:r></w:ins></w:hyperlink>';
  const xml = paragraph(eq(run('a')) + box + link + eq(run('b')) + link + box + '<w:r><w:t>7</w:t></w:r>');
  for (const format of ['text', 'images', 'tables', 'spec'] as const) {
    const copy = wordMathText(xml, format);
    expect(copy).toContain('> $b$</w:t>');
    expect(copy).toContain('<w:t> 7</w:t>');
    expect(copy.split(box)).toHaveLength(3);
  }
});

it('handles strict and shadowed namespaces and leaves unrelated XML unchanged', () => {
  const foreign = '<m:oMath xmlns:m="urn:unrelated"><m:t>plain</m:t></m:oMath>';
  const comment = '<!--' + eq(run('y')) + '-->';
  const plain = paragraph(foreign + comment);
  expect(wordMathText(plain)).toBe(plain);
  expect(text(foreign + comment + eq(run('x')))).toBe('plain$x$');
  const strict = '<p xmlns="http://purl.oclc.org/ooxml/wordprocessingml/main">'
    + '<oMath xmlns="http://purl.oclc.org/ooxml/officeDocument/math"><r><t>x</t></r></oMath></p>';
  const tokens = Array.from(xmlTokens(wordMathText(strict), true));
  expect(tokens.find(t => t.kind === 'text')?.text).toBe('$x$');
  expect(tokens.find(t => t.local === 'r')?.namespace).toBe('http://purl.oclc.org/ooxml/wordprocessingml/main');
});

it('preserves matrix cells, operator limits and explicit display options', () => {
  const row = '<m:mr>' + operand('a') + operand('b') + '</m:mr>';
  expect(text(eq('<m:m>' + row + row + '</m:m>'))).toBe('$\\begin{matrix}a&b\\\\a&b\\end{matrix}$');
  const sum = '<m:nary><m:naryPr><m:chr m:val="∑"/><m:subHide m:val="0"/><m:supHide/></m:naryPr>'
    + '<m:sub>' + run('k=1') + '</m:sub><m:sup>' + run('n') + '</m:sup>' + operand('x') + '</m:nary>';
  expect(text(eq(sum))).toBe('$\\sum_{k=1}{x}$');
  expect(text(eq('<m:rad><m:radPr><m:degHide/></m:radPr><m:deg>' + run('2')
    + '</m:deg>' + operand('x') + '</m:rad>'))).toBe('$\\sqrt{x}$');
});

it('keeps XML characters and escapes literal math delimiters, commands and spaces', () => {
  expect(text(eq(run('a &lt; b&amp;&gt;')))).toBe('$a\\text{ }<\\text{ }b\\&>$');
  expect(text(eq(run('\\abc{$}')))).toBe('$\\backslash{}abc\\{\\$\\}$');
});

it('quotes math spacing inside the original inline and display fences only in the specification', () => {
  const prose = '<w:r><w:t>价格\u00a0$5，\u2003</w:t></w:r>';
  const inline = eq(run('\u2002x\u2004y\u2005z\u00a0'));
  const display = '<m:oMathPara>' + eq(run('\u2003a\u2003')) + '</m:oMathPara>';
  const xml = paragraph(prose + inline + display);
  const spec = wordMathText(xml, 'spec');
  expect(spec).toContain('>价格\u00a0\\$5，\u2003</w:t>');
  expect(spec).toContain('>$\\enspace{}x\\;y\\:z~$</w:t>');
  expect(spec).toContain('> $$\\quad{}a\\quad{}$$</w:t>');
  for (const format of ['text', 'images', 'mobile', 'tables', 'markdown'] as const) {
    expect(wordMathText(xml, format)).toContain('>$\u2002x\u2004y\u2005z\u00a0$</w:t>');
  }
});

it('keeps other whitespace in math runs away from the inline delimiters', () => {
  const xml = paragraph(eq(run('\u202fx&#10;')) + eq('<w:r><w:t>&#9;y\u3000</w:t></w:r>'));
  const spec = wordMathText(xml, 'spec');
  expect(spec).toContain('>$\\text{ }x\\text{ }$</w:t>');
  expect(spec).toContain('> $\\text{ }y\\text{ }$</w:t>');
});

it('bounds nesting and does not expand long separator attributes for each operand', () => {
  const d = '<m:d><m:dPr><m:sepChr m:val="' + 'z'.repeat(2000) + '"/></m:dPr>'
    + operand('a') + operand('b') + '</m:d>';
  expect(text(eq(d))).toBe('$(a|b)$');
  expect(() => text(eq('<m:e>'.repeat(130) + run('x') + '</m:e>'.repeat(130)))).toThrow(/complexity/);
  expect(() => text('<x>'.repeat(260) + eq(run('x')) + '</x>'.repeat(260))).toThrow(/nesting/);
});

it('distinguishes function limits from ordinary letters with a lower annotation', () => {
  const lower = '<m:limLow>' + operand('lim') + '<m:lim>' + run('n→∞') + '</m:lim></m:limLow>';
  const func = (name: string) => eq('<m:func><m:fName>' + name + '</m:fName>' + operand('x') + '</m:func>');
  expect(text(func(lower))).toBe('$\\lim_{n→∞}{x}$');
  expect(text(func(run('sin')))).toBe('$\\sin{x}$');
  expect(text(eq(lower))).toBe('$\\underset{n→∞}{lim}$');
  expect(text(eq(run('lim')))).toBe('$lim$');
});

it('keeps embedded prose, skips hidden operands and respects existing separators', () => {
  const hidden = '<m:phant><m:phantPr><m:show m:val="0"/></m:phantPr>' + operand('y') + '</m:phant>';
  expect(text(eq(run('x') + hidden))).toBe('$x$');
  expect(text(eq(run('a') + '<w:r><w:t>备注</w:t></w:r>' + run('b')))).toBe('$a备注b$');
  const body = eq(run('a')) + '<w:r><w:tab/><w:t>2</w:t></w:r>';
  expect(wordMathText(paragraph(body))).toContain('<w:tab/><w:t>2</w:t>');
  expect(() => text(eq(run('x'.repeat(1024 * 1024))))).toThrow(/supported size/);
});

it('separates math across a drawing omitted by a text or table reader', () => {
  const drawing = '<w:r><w:drawing/></w:r>';
  const first = eq(run('x')) + drawing;
  for (const format of ['text', 'spec'] as const) {
    const xml = wordMathText(paragraph(first + eq(run('y'))), format);
    expect(Array.from(xmlTokens(xml)).map(token => token.text).join('')).toBe('$x$ $y$');
  }
  expect(text(first + '<w:r><w:t>2</w:t></w:r>')).toBe('$x$ 2');
  const inCell = wordMathText(paragraph('<w:tc>' + first + eq(run('y')) + '</w:tc>'), 'markdown');
  expect(inCell).toContain('> $y$</w:t>');
});

it('keeps prose and silent drawings inside mixed math from changing adjacent delimiters', () => {
  const drawing = '<w:r><w:drawing/></w:r>';
  const mixed = eq('<w:r><w:t>金额 $5</w:t></w:r>' + drawing + '<w:r><w:delText>目录\\</w:delText></w:r>');
  const xml = paragraph(eq(run('x')) + mixed + eq(run('z')));
  const visible = (value: string) => Array.from(xmlTokens(value)).map(token => token.text).join('');
  for (const format of ['spec', 'markdown'] as const) {
    const copy = wordMathText(xml, format);
    expect(copy).toContain(drawing);
    expect(visible(copy)).toBe('$x$金额 \\$5目录\\\\$z$');
  }
  expect(visible(wordMathText(xml, 'images'))).toBe('$x$金额 $5目录\\$z$');
  expect(text(eq(run('a')) + eq(drawing) + eq(run('b')))).toBe('$a$ $b$');
});

it('counts escaped prose against the same output budget as equation runs', () => {
  const prose = '<w:r><w:t>' + '$'.repeat(8 * 1024 * 1024) + '</w:t></w:r>';
  const xml = paragraph(prose + eq(run('x')) + prose);
  expect(() => wordMathText(xml, 'spec')).toThrow(/supported size/);
});

it('keeps one break across chunk boundaries and accounts for the added markup', () => {
  const xml = (value: string) => paragraph(eq(run('x')) + '<w:r><w:t>' + value + '</w:t></w:r>' + eq(run('y')));
  const prefix = 'a'.repeat(16 * 1024 - 1);
  const copy = wordMathText(xml(prefix + '\r\n$5'), 'spec');
  expect(copy.match(/<w:br\/>/gu)).toHaveLength(1);
  expect(Array.from(xmlTokens(copy)).map(t => t.text).join('')).toBe('$x$' + prefix + '\\$5$y$');
  expect(() => wordMathText(xml('\n'.repeat(512 * 1024)), 'spec')).toThrow(/supported size/);
});
