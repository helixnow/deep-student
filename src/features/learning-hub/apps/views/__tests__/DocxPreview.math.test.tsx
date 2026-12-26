import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import katex from 'katex';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { DocxPreview } from '../DocxPreview';
import { readWordSelection, wordSelectionTarget, wordSelectionText } from '../office/wordSelection';
import { selectionAnchor } from '@/dstu/selectionAnchor';

const beforeCleanup = vi.hoisted(() => vi.fn<(container: HTMLElement) => void>());
vi.mock('docx-preview', async importOriginal => {
  const { parseAsync, renderDocument } = await importOriginal<typeof import('docx-preview')>();
  return {
    parseAsync,
    async renderDocument(...args: Parameters<typeof renderDocument>) {
      const result = await renderDocument(...args);
      beforeCleanup(args[1]);
      return result;
    },
  };
});
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => true }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { warn: vi.fn() } }));

afterEach(() => {
  cleanup();
  beforeCleanup.mockReset();
});

const ns = 'http://www.w3.org/1998/Math/MathML';
const run = (value: string) => '<m:r><m:t>' + value + '</m:t></m:r>';
const base = (value: string) => '<m:e>' + run(value) + '</m:e>';

async function equationDocument(extra = '') {
  const square = (value: string) =>
    '<m:sSup><m:e>' + run(value) + '</m:e><m:sup>' + run('2') + '</m:sup></m:sSup>';
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>' +
    '<w:p><w:r><w:t>Before</w:t></w:r><m:oMath>' +
    square('a') + run('+') + square('b') + run('=') + square('c') +
    '</m:oMath><w:r><w:t>After</w:t></w:r></w:p>' + extra + '<w:sectPr/></w:body></w:document>');
  return zip.generateAsync({ type: 'base64' });
}

async function renderEquations(...equations: string[]) {
  const paragraphs = equations.map(body => `<w:p><m:oMathPara><m:oMath>${body}</m:oMath></m:oMathPara></w:p>`);
  const data = await equationDocument(paragraphs.join(''));
  const { container } = render(<DocxPreview base64Content={data} fileName="examples.docx" narrowPane />);
  await waitFor(() => expect(container.querySelector('[aria-busy="true"]')).toBeNull());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  const formulas = Array.from(container.querySelectorAll('article math'));
  expect(formulas).toHaveLength(equations.length + 1);
  expect(formulas[0].parentElement?.textContent).toBe('Beforea2+b2=c2After');
  return formulas.slice(1);
}

describe('DOCX static equations', () => {
  it('keeps leading signs, numbers and rules as literal text in plain and mixed Markdown excerpts', () => {
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
    const wrapper = document.createElement('div');
    wrapper.innerHTML = '<section class="docx-preview"><p></p></section>';
    const paragraph = wrapper.querySelector('p')!;
    for (const formula of [false, true]) {
      paragraph.innerHTML = '<span>-</span><span> 5 + 2 = </span>' +
        (formula ? '<math><mtext>−3</mtext></math>' : '<span>−3</span>') +
        '<span>\n+ 5\n1.</span><span> example\n2) next\n---\n- - -\n***\n___</span>';
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selected = readWordSelection(range, range.toString(), 'file_notes', 'Physics.docx', String, 'Unsupported')!;
      const quote = parser.parse(selected.note.content).children[0];
      expect(quote).toMatchObject({ type: 'blockquote', children: [{ type: 'paragraph' }] });
      if (quote.type !== 'blockquote' || quote.children[0].type !== 'paragraph') throw new Error('Missing quote');
      const body = quote.children[0].children;
      if (formula) expect(body[1]).toMatchObject({ type: 'inlineMath', value: '−3' });
      expect(body.map(node => 'value' in node ? node.value : '').join('')).toBe(paragraph.textContent);
    }
  });

  it('keeps literal Word spaces between numbers in rendered KaTeX', async () => {
    const [normal, split] = await renderEquations(
      '<m:r><m:rPr><m:nor/></m:rPr><m:t>1 2</m:t></m:r>',
      run('1') + run(' ') + run('2'),
    );
    for (const formula of [normal, split]) {
      const range = document.createRange();
      range.selectNodeContents(formula);
      const { text } = wordSelectionText(range, range.toString(), 'Unsupported');
      const rendered = document.createElement('div');
      rendered.innerHTML = katex.renderToString(text.slice(1, -1), { output: 'mathml', throwOnError: true });
      expect(rendered.querySelector('mrow')?.textContent?.replaceAll('\u00a0', ' ')).toBe('1 2');
    }
  });

  it('warns when Unicode scripts could overwrite native Word scripts in KaTeX', async () => {
    const power = '<m:sSup>' + base('x') + '<m:sup>' + run('2') + '</m:sup></m:sSup>';
    const index = '<m:sSub>' + base('x') + '<m:sub>' + run('i') + '</m:sub></m:sSub>';
    const expressions = await renderEquations(power + run('³'), index + run('₁'), power + run('ⁿ'), index + run('ᵢ'));
    expect(expressions.map(node => node.textContent)).toEqual(['x2³', 'xi₁', 'x2ⁿ', 'xiᵢ']);
    for (const expression of expressions) {
      const range = document.createRange();
      range.selectNodeContents(expression);
      const selected = readWordSelection(range, range.toString(), 'file_notes', 'Physics.docx', String, 'Check original')!;
      expect(selected.text).toBe('Check original');
      expect(selected.note.content).toContain('> Check original\n\n');
      expect(selected.note.content).toContain(selected.source.anchorUri);
    }
  });

  it('locates the first selected text when a drag starts at the end of the preceding page', () => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = '<section class="docx"><p>Old</p></section><section class="docx"><p>New<math><msqrt><mi>x</mi></msqrt></math></p></section>';
    const range = document.createRange();
    range.setStart(wrapper.querySelector('p')!.firstChild!, 3);
    range.setEndAfter(wrapper.querySelector('math')!);
    const selected = readWordSelection(range, range.toString(), 'file_notes', 'Physics.docx', String, 'Unsupported')!;
    expect(selected.text).toBe('New$\\sqrt{x}$');
    const anchor = selectionAnchor(selected.source);
    if (anchor?.kind !== 'custom') throw new Error('Missing document source');
    expect(anchor.locator).toBe('docx:2');
    expect(wordSelectionTarget(wrapper, anchor)).toBe(wrapper.querySelectorAll('p')[1]);
  });

  it('quotes complete radicals and fractions even when dragging only over their arguments', async () => {
    const sub = (a: string, b: string) => '<m:sSub>' + base(a) + '<m:sub>' + run(b) + '</m:sub></m:sSub>';
    const [frac, root] = await renderEquations(
      sub('a', 'n') + run('=') + '<m:f><m:num><m:sSup>' + base('v') + '<m:sup>' + run('2') +
        '</m:sup></m:sSup></m:num><m:den>' + run('r') + '</m:den></m:f>',
      sub('v', 'max') + run('=') + '<m:rad><m:e>' + sub('μ', 's') + run('g') + run('r') + '</m:e></m:rad>',
    );
    for (const [element, expected] of [
      [frac.querySelector('mfrac')!, '$a_{n}=\\frac{v^{2}}{r}$'],
      [root.querySelector('msqrt')!, '$v_{max}=\\sqrt{\\mu_{s}gr}$'],
    ] as const) {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selected = readWordSelection(range, range.toString(), 'file_notes', 'Physics.docx', n => 'Section ' + n, 'Unsupported')!;
      expect(selected.text).toBe(expected);
      expect(selected.note.title).toBe('Physics.docx · Section 1');
      expect(selected.note.content).toContain('> ' + expected + '\n\n');
      expect(selected.note.content).toContain(selected.source.anchorUri);
      const anchor = selectionAnchor(selected.source);
      if (anchor?.kind !== 'custom') throw new Error('Missing document source');
      expect(wordSelectionTarget(element.closest('[data-docx-instance]')!, anchor)).toBe(element.closest('p'));
    }
  });

  it('quotes a whole sum with its limits and overbar when selected inside the operand', async () => {
    const mean = '<m:bar>' + base('x') + '</m:bar>';
    const sum = '<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr>'
      + '<m:sub>' + run('j=2') + '</m:sub><m:sup>' + run('m') + '</m:sup>'
      + '<m:e>' + mean + '</m:e></m:nary>';
    const [formula] = await renderEquations('<m:f><m:num>' + sum + '</m:num><m:den>' + run('m') + '</m:den></m:f>');
    const range = document.createRange();
    range.selectNodeContents(formula.querySelector('mover mtext')!);
    const selected = readWordSelection(range, range.toString(), 'file_notes', 'Examples.docx', String, 'Unsupported')!;
    const expected = '$\\frac{\\sum\\limits_{j=2}^{m}\\overline{x}}{m}$';
    expect(selected.text).toBe(expected);
    expect(selected.note.content).toContain('> ' + expected + '\n\n');
    expect(selected.note.content).toContain(selected.source.anchorUri);
    const rendered = document.createElement('div');
    rendered.innerHTML = katex.renderToString(selected.text.slice(1, -1), { output: 'mathml', throwOnError: true });
    // KaTeX may place limits beside the operator in a compact fraction.
    const operator = rendered.querySelector('mfrac msubsup, mfrac munderover')!;
    expect(Array.from(operator.children, part => part.textContent)).toEqual(['∑', 'j=2', 'm']);
    expect(rendered.querySelector('mfrac mover')?.firstElementChild?.textContent).toBe('x');
  });

  it('distinguishes a bar from one-sided limits and rejects unsupported adornments', async () => {
    const limit = (side: 'sub' | 'sup', value: string) =>
      '<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:' + side + '>'
      + run(value) + '</m:' + side + '>' + base('x') + '</m:nary>';
    const expressions = await renderEquations(
      '<m:bar><m:barPr><m:pos m:val="bot"/></m:barPr>' + base('u') + '</m:bar>',
      limit('sub', 'k'), limit('sup', 'p'),
      limit('sub', '0').replace('∑', '∫').replace('</m:naryPr>', '<m:limLoc m:val="undOvr"/></m:naryPr>'),
      limit('sup', '\\href{a}{b}'),
      '<m:acc><m:accPr><m:chr m:val="^"/></m:accPr>' + base('x') + '</m:acc>',
      '<m:limLow>' + base('y') + '<m:lim>' + run('t') + '</m:lim></m:limLow>',
    );
    expect(expressions.map(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return wordSelectionText(range, range.toString(), 'Unsupported').text;
    })).toEqual([
      '$\\underline{u}$', '$\\sum\\limits_{k}x$', '$\\sum\\limits^{p}x$', '$\\int\\limits_{0}x$',
      'Unsupported', 'Unsupported', 'Unsupported',
    ]);
  });

  it('keeps surrounding prose, handles double scripts, and warns instead of flattening unsupported structures', async () => {
    const [double, array, unsafe, unknown] = await renderEquations(
      '<m:sSubSup>' + base('v') + '<m:sub>' + run('i') + '</m:sub><m:sup>' + run('3') + '</m:sup></m:sSubSup>',
      '<m:eqArr>' + base('a') + base('b') + '</m:eqArr>',
      run('\\href{url}{click}'),
      '<m:phant>' + base('x') + '</m:phant>',
    );
    const text = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return wordSelectionText(range, range.toString(), 'Check the original').text;
    };
    expect(text(double)).toBe('$v_{i}^{3}$');
    expect(text(array)).toBe('Check the original');
    expect(text(unsafe)).toBe('Check the original');
    expect(text(unknown)).toBe('Check the original');
    const before = double.closest('article')!.querySelector('p')!;
    expect(text(before)).toBe('Before$a^{2}+b^{2}=c^{2}$After');
    expect(text(before.querySelector('span')!)).toBe('Before');
    const end = before.querySelector('math')!.lastElementChild!.lastElementChild!.querySelector('mtext')!.firstChild!;
    const range = document.createRange();
    range.setStart(end, end.textContent!.length);
    range.setEndAfter(before.lastElementChild!);
    expect(wordSelectionText(range, range.toString(), 'Check the original').text).toBe('After');
  });

  it('uses display spacing for a standalone Word equation while keeping text and numbered formulas inline', async () => {
    const expression = `<m:oMathPara><m:oMathParaPr><m:jc m:val="right"/></m:oMathParaPr>
      <m:oMath>${run('a=b±c')}<m:r><m:rPr><m:nor/></m:rPr><m:t>A+B</m:t></m:r>
        <m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr>
        <m:sub>${run('1')}</m:sub><m:sup>${run('n')}</m:sup>${base('x')}</m:nary>
      </m:oMath></m:oMathPara>`;
    const data = await equationDocument(`<w:p>${expression}</w:p><w:p>${expression}<w:r><w:t>(3)</w:t></w:r></w:p>`);
    const { container } = render(<DocxPreview base64Content={data} fileName="layout.docx" narrowPane />);
    await waitFor(() => expect(container.querySelectorAll('article math')).toHaveLength(3));
    const [inline, block, numbered] = Array.from(container.querySelectorAll('article math'));
    expect(inline.hasAttribute('display')).toBe(false);
    expect(block.getAttribute('display')).toBe('block');
    expect(block.getAttribute('displaystyle')).toBe('true');
    expect(block.getAttribute('data-align')).toBe('right');
    expect(Array.from(block.querySelectorAll('mo'), op => op.textContent)).toEqual(['=', '±', '∑']);
    expect(block.querySelector('mo[largeop="true"]')?.textContent).toBe('∑');
    expect(numbered.hasAttribute('display')).toBe(false);
    expect(numbered.textContent).toBe(block.textContent);
    expect(numbered.closest('p')?.textContent).toBe(block.textContent + '(3)');
  });

  it('keeps matrix cells and equation rows separate inside delimiters, including aligned terms', async () => {
    const [matrix, equations] = await renderEquations(
      `<m:d><m:e><m:m><m:mr>${base('1')}${base('0')}</m:mr><m:mr>${base('0')}${base('1')}</m:mr></m:m></m:e></m:d>`,
      `<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr><m:e><m:eqArr>
        <m:e><m:sSubSup>${base('v')}<m:sub>${run('a')}</m:sub><m:sup>${run('3')}</m:sup></m:sSubSup>${run('&amp;=1')}</m:e>
        ${base('y&amp;=2')}</m:eqArr></m:e></m:d>`,
    );
    const rows = (formula: Element) => Array.from(formula.querySelectorAll('mtr'),
      row => Array.from(row.children, cell => cell.textContent));
    expect(rows(matrix)).toEqual([['1', '0'], ['0', '1']]);
    expect(matrix.textContent).toBe('(1001)');
    expect(equations.querySelector('mo')?.textContent).toBe('{');
    expect(rows(equations)).toEqual([['va3', '=1'], ['y', '=2']]);
    expect(equations.querySelector('mtd msubsup')?.textContent).toBe('va3');
  });

  it('places one-sided, hidden and explicit integral limits without empty script slots', async () => {
    const lower = '<m:sub>' + run('0') + '</m:sub>';
    const upper = '<m:sup>' + run('t') + '</m:sup>';
    const integral = (settings: string, limits: string) =>
      `<m:nary><m:naryPr><m:chr m:val="∫"/>${settings}</m:naryPr>${limits}${base('u')}</m:nary>`;
    const [one, hidden, right, both, none] = await renderEquations(
      integral('', lower), integral('<m:limLoc m:val="undOvr"/><m:subHide m:val="true"/>', lower + upper),
      integral('<m:limLoc m:val="subSup"/>', lower + upper),
      integral('<m:limLoc m:val="undOvr"/>', lower + upper),
      integral('<m:subHide m:val="1"/><m:supHide m:val="on"/>', lower + upper),
    );
    expect(one.querySelector('msub')?.textContent).toBe('∫0');
    expect(hidden.querySelector('mover')?.textContent).toBe('∫t');
    expect(right.querySelector('msubsup')?.textContent).toBe('∫0t');
    expect(both.querySelector('munderover')?.textContent).toBe('∫0t');
    expect(none.querySelector('munderover, msubsup')).toBeNull();
    expect(none.textContent).toBe('∫u');
  });

  it('preserves nested short radicals and the difference between stacked, barless and linear fractions', async () => {
    const fraction = (type: string, denominator: string) =>
      `<m:f><m:fPr><m:type m:val="${type}"/></m:fPr><m:num>${run('1')}</m:num><m:den>${denominator}</m:den></m:f>`;
    const [simple, binomial, linear, root] = await renderEquations(
      fraction('bar', '<m:rad>' + base('u') + '</m:rad>'),
      fraction('noBar', run('k')), fraction('lin', run('z')),
      `<m:rad><m:deg>${run('3')}</m:deg>${base('a')}</m:rad>`,
    );
    expect(simple.querySelector('mfrac msqrt')?.textContent).toBe('u');
    expect(simple.querySelector('mfrac')?.hasAttribute('linethickness')).toBe(false);
    expect(binomial.querySelector('mfrac')?.getAttribute('linethickness')).toBe('0');
    expect(linear.textContent).toBe('1/z');
    expect(Array.from(root.querySelector('mroot')!.children, part => part.textContent)).toEqual(['a', '3']);
  });

  it('retains delimiters, group braces and left-side scripts', async () => {
    const [delimited, grouped, pre] = await renderEquations(
      `<m:d><m:dPr><m:sepChr m:val=";"/></m:dPr>${base('a')}${base('b')}${base('c')}</m:d>`,
      `<m:groupChr><m:groupChrPr><m:pos m:val="top"/><m:chr m:val="⏞"/></m:groupChrPr>${base('g')}</m:groupChr>`,
      `<m:sPre><m:sub>${run('p')}</m:sub><m:sup>${run('q')}</m:sup>${base('A')}</m:sPre>`,
    );
    expect(delimited.textContent).toBe('(a;b;c)');
    expect(grouped.querySelector('mover mo')?.textContent).toBe('⏞');
    expect(Array.from(pre.querySelector('mmultiscripts')!.children, part =>
      part.localName === 'mprescripts' ? part.localName : part.textContent)).toEqual(['A', 'mprescripts', 'p', 'q']);
  });

  it('does not shift or expose a deleted formula when matching the following equation', async () => {
    const data = await equationDocument(`<w:p><w:del><m:oMath>${run('removed')}</m:oMath></w:del>
      <m:oMath><m:acc><m:accPr><m:chr m:val="^"/></m:accPr>${base('k')}</m:acc></m:oMath></w:p>`);
    const { container } = render(<DocxPreview base64Content={data} fileName="changes.docx" />);
    await waitFor(() => expect(container.querySelector('math mover')?.textContent).toBe('k^'));
    expect(container.querySelectorAll('article math')).toHaveLength(2);
    expect(container.querySelector('article')?.textContent).not.toMatch(/removed|docx-math-/);
  });

  it('keeps the footnote equation in its own part without copying attributes or foreign nodes', async () => {
    const document = await equationDocument(
      '<w:p><w:r><w:footnoteReference w:id="1"/></w:r><m:oMath>' + run('x') + '</m:oMath></w:p>');
    const archive = await JSZip.loadAsync(document, { base64: true });
    archive.file('word/_rels/document.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
    </Relationships>`);
    archive.file('word/footnotes.xml', `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
      <w:footnote w:id="1"><w:p><m:oMath><m:f onclick="discard()"><m:num>${run('1')}</m:num>
        <m:den>${run('k')}</m:den><w:object>ignored</w:object></m:f></m:oMath></w:p></w:footnote>
    </w:footnotes>`);
    const file = await archive.generateAsync({ type: 'base64' });
    const { container } = render(<DocxPreview base64Content={file} fileName="note.docx" />);
    await waitFor(() => expect(container.querySelector('li math mfrac')?.textContent).toBe('1k'));
    expect(container.querySelectorAll('article math')).toHaveLength(2);
    expect(container.querySelector('article math mfrac, math [onclick], math object')).toBeNull();
  });

  it('restores simultaneous scripts inside a Word table without removing fractions or radicals', async () => {
    const data = await equationDocument(`<w:tbl><w:tr><w:tc><w:p><m:oMath>
      <m:sSubSup><m:e><m:r><m:t>x</m:t></m:r></m:e>
        <m:sub><m:r><m:t>i</m:t></m:r></m:sub><m:sup><m:r><m:t>2</m:t></m:r></m:sup>
      </m:sSubSup><m:r><m:t>=</m:t></m:r>
      <m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den>
        <m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e><m:r><m:t>b</m:t></m:r></m:e></m:rad>
      </m:den></m:f>
    </m:oMath></w:p></w:tc></w:tr></w:tbl>`);
    const { container } = render(<DocxPreview base64Content={data} fileName="notes.docx" narrowPane />);
    await waitFor(() => expect(container.querySelector('td math msubsup')?.textContent).toBe('xi2'));
    expect(container.querySelector('td math mfrac msqrt')?.textContent).toBe('b');
    expect(container.querySelector('td math')?.textContent).toBe('xi2=ab');
    expect(container.querySelectorAll('math msup')).toHaveLength(3);
  });

  it('preserves all three superscripts from a real OMML paragraph in reading order', async () => {
    const { container } = render(<DocxPreview base64Content={await equationDocument()} fileName="equation.docx" narrowPane />);
    await waitFor(() => expect(container.querySelectorAll('math msup')).toHaveLength(3));
    const formula = container.querySelector('math')!;
    expect(formula.namespaceURI).toBe(ns);
    expect(formula.parentElement?.textContent).toBe('Beforea2+b2=c2After');
    expect(Array.from(formula.querySelectorAll('msup'), power => power.lastElementChild?.textContent)).toEqual(['2', '2', '2']);
    expect(container.querySelector('[data-section^="docx-formula-"]')).toBeNull();
  });

  it('keeps only inert math nodes and text, and still sanitizes the surrounding HTML', async () => {
    beforeCleanup.mockImplementationOnce(root => {
      const formula = root.querySelector('math')!;
      formula.setAttribute('href', 'https://example.invalid/');
      formula.setAttribute('style', 'background-image:url(https://example.invalid/asset)');
      formula.setAttribute('onclick', 'ignored');
      formula.querySelector('ms')!.setAttribute('class', 'external');
      for (const tag of ['maction', 'mglyph', 'annotation-xml', 'script', 'style']) {
        const node = document.createElementNS(ns, tag);
        node.setAttribute('src', 'https://example.invalid/');
        node.textContent = 'discard';
        formula.append(node);
      }
      formula.append(document.createElementNS('http://www.w3.org/2000/svg', 'image'));
      formula.append(document.createElement('mrow'));
      formula.parentElement!.setAttribute('onclick', 'ignored');
      formula.parentElement!.append(document.createElement('iframe'));
    });
    const { container } = render(<DocxPreview base64Content={await equationDocument()} fileName="equation.docx" />);
    await waitFor(() => expect(container.querySelector('math')).toBeTruthy());
    const formula = container.querySelector('math')!;
    expect(formula.textContent).toBe('a2+b2=c2');
    for (const node of [formula, ...Array.from(formula.querySelectorAll('*'))]) {
      expect(node.namespaceURI).toBe(ns);
      expect(node.attributes).toHaveLength(0);
    }
    expect(container.querySelector('iframe, [onclick], math image, math maction, math mglyph, math annotation-xml, math script, math style')).toBeNull();
  });
});
