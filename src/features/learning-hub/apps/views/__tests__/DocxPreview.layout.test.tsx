import React from 'react';
import JSZip from 'jszip';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DocxPreview } from '../DocxPreview';

vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => false }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { warn: vi.fn() } }));

afterEach(cleanup);

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const landscape = '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>';
const portrait = '<w:pgSz w:w="11906" w:h="16838"/>';

async function renderWord(body: string, header?: string[]) {
  const zip = new JSZip();
  function relationship(path: string, type: string, target: string) {
    zip.file(path, `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`);
  }
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  relationship('_rels/.rels', 'officeDocument', 'word/document.xml');
  zip.file('word/document.xml', `<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body>${body}</w:body></w:document>`);
  if (header) {
    relationship('word/_rels/document.xml.rels', 'header', 'header1.xml');
    relationship('word/_rels/header1.xml.rels', 'image', 'media/cover.png');
    zip.file('word/media/cover.png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7pUAAAAASUVORK5CYII=', { base64: true });
    zip.file('word/header1.xml', `<w:hdr xmlns:w="${word}" xmlns:r="${rel}"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Lead</w:t>
      ${header.map(image => `<w:drawing>${image}</w:drawing>`).join('')}<w:t>Tail</w:t></w:r></w:p></w:hdr>`);
  }
  const base64Content = await zip.generateAsync({ type: 'base64' });
  const { container } = render(<DocxPreview fileName="sample.docx" base64Content={base64Content} narrowPane />);
  await waitFor(() => expect(container.querySelector('section.docx-preview')).not.toBeNull());
  return container;
}

it('keeps Word page dimensions as minima without clipping a long section to one sheet', async () => {
  const root = await renderWord(`<w:p><w:pPr><w:sectPr>${landscape}</w:sectPr></w:pPr></w:p>
    <w:p><w:r><w:t>Page two</w:t></w:r></w:p><w:sectPr>${portrait}</w:sectPr>`);
  const pages = Array.from(root.querySelectorAll<HTMLElement>('section.docx-preview'));
  expect(pages.map(page => parseFloat(page.style.minHeight))).toEqual([595.3, 841.9]);
  expect(pages.map(page => parseFloat(page.style.width))).toEqual([841.9, 595.3]);
  expect(pages.every(page => !page.style.height)).toBe(true);
});

it('keeps the cover image behind the text, centered against the page instead of a zero-width header anchor', async () => {
  const picture = `<wp:anchor behindDoc="1"><wp:positionH relativeFrom="page"><wp:align>center</wp:align></wp:positionH>
    <wp:positionV relativeFrom="page"><wp:align>top</wp:align></wp:positionV>
    <wp:extent cx="7620000" cy="10668000"/><wp:wrapNone/>
    <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill>
    <pic:spPr><a:xfrm><a:ext cx="7620000" cy="10668000"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:anchor>`;
  const root = await renderWord(`<w:p/><w:sectPr><w:headerReference w:type="default" r:id="rId1"/>${portrait}</w:sectPr>`,
    [picture, picture.replace('behindDoc="1"', 'behindDoc="0"')]);
  const image = root.querySelector<HTMLImageElement>('header img')!;
  const anchor = image.parentElement!.style;
  expect(root.querySelectorAll('header p')).toHaveLength(1);
  // Writer may combine two images and surrounding text in a single run.
  expect(root.querySelectorAll('header p img')).toHaveLength(2);
  expect(root.querySelector('header p')?.textContent).toBe('LeadTail');
  expect(image.src).toMatch(/^data:/);
  expect(anchor.position).toBe('absolute');
  expect(anchor.width).toBe(image.style.width);
  expect(anchor.height).toBe(image.style.height);
  expect(anchor.left).toBe('50%');
  expect(anchor.transform).toContain('-50%');
  expect(anchor.zIndex).toBe('-1');
  expect(anchor.pointerEvents).toBe('none');
  expect(root.querySelectorAll('header img')[1].parentElement!.style.zIndex).toBe('');
});

it('scrolls tables independently without splitting nested tables or enclosing the intervening paragraph', async () => {
  const table = (content: string) => `<w:tbl><w:tr><w:tc>${content}<w:p/></w:tc></w:tr></w:tbl>`;
  const root = await renderWord(`${table(table(''))}<w:p><w:r><w:t>Text</w:t></w:r></w:p>${table('')}
    <w:sectPr>${portrait}</w:sectPr>`);
  expect(root.querySelectorAll('article > .docx-table-scroll')).toHaveLength(2);
  expect(root.querySelectorAll('article table')).toHaveLength(3);
  expect(root.querySelector('td > table')).not.toBeNull();
  expect(root.querySelector('article > p')?.textContent).toBe('Text');
});

const cached = '<w:lastRenderedPageBreak/>';
const bothColumns = `<w:sectPr>${landscape}<w:cols w:num="2" w:space="709"/></w:sectPr>`;
const cell = (content: string) => `<w:tc><w:p><w:r>${content}</w:r></w:p></w:tc>`;

it('flows row-start Word marks through columns before creating a new sheet and preserves the grid proportions', async () => {
  const rows = ['A', 'B', 'C', 'D'].map((text, i) =>
    `<w:tr>${cell((i ? cached : '') + '<w:t>' + text + '</w:t>')}${cell('')}</w:tr>`);
  const root = await renderWord(`<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="9000"/></w:tblPr>
    <w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6000"/></w:tblGrid>
    ${rows.join('')}</w:tbl>${bothColumns}`);
  const pages = Array.from(root.querySelectorAll('section.docx-multicolumn'));
  expect(pages.map(page => Array.from(page.querySelectorAll('article > div'), col => col.textContent))).toEqual([
    ['A', 'B'], ['C', 'D'],
  ]);
  expect(root.querySelectorAll('tr')).toHaveLength(4);
  expect(root.querySelectorAll('article p[data-section]')).toHaveLength(0);
  for (const table of root.querySelectorAll('table')) {
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).toMatch(/^min\(100%, 450(\.0+)?pt\)$/);
    expect(parseFloat(table.querySelector('col')!.style.width)).toBeCloseTo(100 / 3);
  }
});

it('leaves tables intact when only minimum row heights are available', async () => {
  const row = (text: string, height: number) => `<w:tr><w:trPr><w:trHeight w:val="${height}"/></w:trPr>
    ${cell('<w:t>' + text + '</w:t>')}</w:tr>`;
  const root = await renderWord(`<w:tbl>${row('A', 4500)}</w:tbl>
    <w:tbl>${row('B', 4500)}${row('C', 4800)}${row('D', 4800)}</w:tbl>
    <w:sectPr><w:pgSz w:w="16000" w:h="10000"/><w:pgMar w:top="500" w:bottom="500"/>
    <w:cols w:num="2" w:space="700"/></w:sectPr>`);
  expect(Array.from(root.querySelectorAll('article'), article => article.textContent)).toEqual(['ABCD']);
  expect(Array.from(root.querySelectorAll('table'), table => table.textContent)).toEqual(['A', 'BCD']);
  expect(root.querySelector('article')!.style.display).not.toBe('grid');
  expect(root.querySelectorAll('tr')).toHaveLength(4);
});

it('keeps nonuniform columns in the original flow with an explicit column break', async () => {
  const root = await renderWord(`<w:p><w:r><w:t>A</w:t><w:br w:type="column"/><w:t>B</w:t></w:r></w:p>
    <w:sectPr>${landscape}<w:cols w:num="2" w:equalWidth="0">
      <w:col w:w="3000" w:space="700"/><w:col w:w="6000"/>
    </w:cols></w:sectPr>`);
  const article = root.querySelector('article')!;
  expect(article.textContent).toBe('AB');
  expect(article.style.columnCount).toBe('2');
  expect(article.style.display).not.toBe('grid');
  expect(article.querySelectorAll('p')[1].style.breakBefore).toBe('column');
});

it('prioritizes saved Word boundaries over declared minimum row heights', async () => {
  const rows = ['A', 'B', 'C'].map(text =>
    `<w:tr><w:trPr><w:trHeight w:val="7500"/></w:trPr>${cell((text === 'C' ? cached : '') + '<w:t>' + text + '</w:t>')}</w:tr>`);
  const root = await renderWord(`<w:tbl>${rows.join('')}</w:tbl>${bothColumns}`);
  expect(root.querySelectorAll('section.docx-preview')).toHaveLength(1);
  expect(Array.from(root.querySelector('article')!.children, column => column.textContent)).toEqual(['AB', 'C']);
});

it('uses explicit column and page breaks in the same run without duplicating adjacent cached breaks', async () => {
  const root = await renderWord(`<w:p><w:r>
    <w:t>A</w:t><w:br w:type="column"/>${cached}<w:t>B</w:t>
    <w:br w:type="page"/>${cached}<w:t>C</w:t><w:br w:type="column"/><w:t>D</w:t>
    </w:r></w:p>${bothColumns}`);
  expect(Array.from(root.querySelectorAll('article'), article => article.textContent)).toEqual(['AB', 'CD']);
  expect(Array.from(root.querySelectorAll('article > div'), div => div.textContent)).toEqual(['A', 'B', 'C', 'D']);
});

it('follows direct paragraph pagination and rendered breaks on a single column without empty edge pages', async () => {
  const root = await renderWord(`<w:p><w:r>${cached}<w:t>First</w:t>${cached}<w:t>Second</w:t></w:r></w:p>
    <w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Third</w:t></w:r></w:p>
    <w:p><w:pPr><w:pageBreakBefore w:val="0"/></w:pPr><w:r><w:t>More</w:t>${cached}</w:r></w:p>
    <w:sectPr>${portrait}</w:sectPr>`);
  expect(Array.from(root.querySelectorAll('article'), article => article.textContent)).toEqual(['First', 'Second', 'ThirdMore']);
});

it('preserves a deliberately blank page between manual breaks even when Word caches the same boundaries', async () => {
  const root = await renderWord(`<w:p><w:r><w:t>A</w:t><w:br w:type="page"/>${cached}
    <w:br w:type="page"/>${cached}<w:t>B</w:t></w:r></w:p><w:sectPr>${portrait}</w:sectPr>`);
  expect(Array.from(root.querySelectorAll('article'), article => article.textContent)).toEqual(['A', '', 'B']);
});

it('keeps merged rows and partial cell content together', async () => {
  const root = await renderWord(`<w:tbl>
    <w:tr>${cell('<w:t>A</w:t>')}<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p/></w:tc></w:tr>
    <w:tr>${cell(cached + '<w:t>B</w:t>')}<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr>
    <w:tr>${cell('<w:t>C</w:t>' + cached + '<w:t>D</w:t>')}${cell('')}</w:tr>
    </w:tbl><w:sectPr>${portrait}</w:sectPr>`);
  expect(root.querySelectorAll('table')).toHaveLength(1);
  expect(root.querySelector('td[rowspan="2"]')).not.toBeNull();
  expect(root.querySelector('table')?.textContent).toBe('ABCD');
});
