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
      <w:p>${header.map(image => `<w:r><w:drawing>${image}</w:drawing></w:r>`).join('')}</w:p></w:hdr>`);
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
