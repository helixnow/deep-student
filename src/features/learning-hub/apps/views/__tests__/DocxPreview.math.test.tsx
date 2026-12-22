import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { DocxPreview } from '../DocxPreview';

const beforeCleanup = vi.hoisted(() => vi.fn<(container: HTMLElement) => void>());
vi.mock('docx-preview', async importOriginal => {
  const { renderAsync } = await importOriginal<typeof import('docx-preview')>();
  return {
    async renderAsync(...args: Parameters<typeof renderAsync>) {
      const result = await renderAsync(...args);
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

async function equationDocument() {
  const run = (value: string) => '<m:r><m:t>' + value + '</m:t></m:r>';
  const square = (value: string) =>
    '<m:sSup><m:e>' + run(value) + '</m:e><m:sup>' + run('2') + '</m:sup></m:sSup>';
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>' +
    '<w:p><w:r><w:t>Before</w:t></w:r><m:oMath>' +
    square('a') + run('+') + square('b') + run('=') + square('c') +
    '</m:oMath><w:r><w:t>After</w:t></w:r></w:p><w:sectPr/></w:body></w:document>');
  return zip.generateAsync({ type: 'base64' });
}

describe('DOCX static equations', () => {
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
