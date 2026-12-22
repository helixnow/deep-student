import React from 'react';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PptxPreview } from '../PptxPreview';
import { OFFICE_MATH } from '../officeMath';
import type { OfficePackageEdit } from '../office/officePackageEdit';
import { readSlideEquationDocument } from '../office/slideEquationEdit';

vi.mock('pptx-preview', async () => {
  const { createRequire } = await import('node:module');
  return createRequire(import.meta.url)('pptx-preview/dist/pptx-preview.umd.js');
});

afterEach(cleanup);

const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const path = 'ppt/slides/slide1.xml';
const run = (value: string) => '<m:r><m:t>' + value + '</m:t></m:r>';
const formula = `<m:oMath xmlns:m="${OFFICE_MATH}">
  <m:f><m:num>${run('x')}</m:num><m:den>${run('x')}</m:den></m:f>
  <m:rad><m:deg>${run('3')}</m:deg><m:e>${run('z')}</m:e></m:rad>
</m:oMath>`;

async function deck() {
  const pptx = new PptxGenJS();
  const page = pptx.addSlide();
  page.addText('Title', { x: 1, y: 0, w: 6, h: 1 });
  page.addText('Given', { x: 1, y: 1, w: 6, h: 1 });
  const zip = await JSZip.loadAsync(await pptx.write({ outputType: 'base64' }) as string, { base64: true });
  const xml = await zip.file(path)!.async('string');
  zip.file(path, xml.replace('<a:t>Given</a:t></a:r>', `<a:t>Given</a:t></a:r>${formula}<a:r><a:t>End</a:t></a:r>`));
  return zip.generateAsync({ type: 'base64' });
}

function session() {
  return { editing: true, saving: false, onChange: vi.fn<OfficePackageEdit['onChange']>() };
}

describe('editing a presentation on its lightweight canvas', () => {
  it('edits an exact repeated denominator and root degree, then reopens an escaped copy with both equations intact', async () => {
    const data = await deck();
    const edit = session();
    const { container, rerender } = render(<PptxPreview fileName="original.pptx" base64Content={data} editSession={edit} />);
    await waitFor(() => expect(container.querySelectorAll('.pptx-container [data-slide-editable]')).toHaveLength(2));
    expect(container.querySelector('.pptx-fallback-slide')).toBeNull();
    const [numerator, denominator] = container.querySelectorAll('.pptx-container mfrac mtext');
    fireEvent.click(denominator);
    expect(screen.getByRole('textbox')).toHaveValue('x');
    expect(screen.getByRole('textbox')).toHaveFocus();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'q' } });
    const firstSnapshot = edit.onChange.mock.calls[0][0]!;
    expect(numerator).toHaveTextContent('x');
    expect(denominator).toHaveTextContent('q');
    const [radicand, degree] = container.querySelectorAll('[data-slide-edit-panel] mroot mtext');
    expect(radicand).toHaveTextContent('z');
    fireEvent.click(degree);
    expect(screen.getByRole('textbox')).toHaveValue('3');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '5' } });
    fireEvent.click(container.querySelector('.pptx-container [data-slide-editable] span')!);
    const replacement = '<img> & "tag"';
    fireEvent.change(screen.getByRole('textbox'), { target: { value: replacement } });
    expect(container.querySelector('.pptx-container img')).toBeNull();
    const saved = await edit.onChange.mock.calls.at(-1)![0]!();
    const texts = async (archive: string) => (await readSlideEquationDocument(archive)).slides[0].paragraphs
      .flatMap(p => p.runs.map(entry => entry.text));
    expect(await texts(data)).toEqual(['Title', 'Given', 'x', 'x', '3', 'z', 'End']);
    expect(await texts(await firstSnapshot())).toEqual(['Title', 'Given', 'x', 'q', '3', 'z', 'End']);
    expect(await texts(saved)).toEqual([replacement, 'Given', 'x', 'q', '5', 'z', 'End']);
    rerender(<PptxPreview fileName="copy.pptx" base64Content={saved} />);
    await waitFor(() => expect(container.querySelector('.pptx-container mroot')?.textContent).toBe('z5'));
    expect(container.querySelector('.pptx-container mfrac')?.textContent).toBe('xq');
    expect(container.querySelector('[data-slide-editable], [data-slide-edit-panel]')).toBeNull();
  });

  it('enters on the current paragraph, scopes navigation and undo, and locks the editor during save', async () => {
    const data = await deck();
    const edit = session();
    const view = (props?: OfficePackageEdit) =>
      <PptxPreview fileName="deck.pptx" base64Content={data} editSession={props} />;
    const { container, rerender } = render(view());
    await waitFor(() => expect(container.querySelector('math mfrac')).toBeTruthy());
    expect(container.querySelector('[data-slide-editable]')).toBeNull();
    const page = container.querySelector('.pptx-preview-slide-wrapper');
    rerender(view(edit));
    await waitFor(() => expect(container.querySelectorAll('[data-slide-editable]')).toHaveLength(2));
    expect(container.querySelector('.pptx-preview-slide-wrapper')).toBe(page);
    expect(container.querySelector('[data-slide-edit-panel]')).toBeNull();
    const paragraph = container.querySelector('math')!.closest('p')!;
    fireEvent.keyDown(paragraph, { key: 'Enter' });
    expect(screen.getByRole('textbox')).toHaveValue('Given');
    const [previous, next, reset] = container.querySelectorAll('[data-slide-edit-panel] button');
    expect(previous).toBeDisabled();
    fireEvent.click(next);
    expect(screen.getByRole('textbox')).toHaveValue('x');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'n' } });
    fireEvent.click(reset);
    expect(screen.getByRole('textbox')).toHaveValue('x');
    expect(edit.onChange).toHaveBeenLastCalledWith();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'r' } });
    rerender(view({ ...edit, saving: true }));
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(next).toBeDisabled();
    rerender(view(edit));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(paragraph).toHaveFocus();
    expect(paragraph.querySelector('mfrac')?.textContent).toBe('rx');
    rerender(view());
    expect(paragraph.querySelector('mfrac')?.textContent).toBe('xx');
    expect(edit.onChange.mock.calls.at(-1)![0]).toBeTypeOf('function');
  });

  it('keeps auto fields read-only and maps fallback table cells by paragraph index across empty rows', async () => {
    const zip = new JSZip();
    zip.file(path, `<sld xmlns:a="${drawing}">
      <a:p><a:fld><a:t>Field</a:t></a:fld></a:p><a:p/>
      <a:tbl><a:tr><a:tc><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:tc></a:tr></a:tbl>
    </sld>`);
    const edit = session();
    const data = await zip.generateAsync({ type: 'base64' });
    const { container } = render(<PptxPreview fileName="minimal.pptx" base64Content={data} editSession={edit} />);
    await waitFor(() => expect(container.querySelector('td [data-slide-editable]')).toBeTruthy());
    fireEvent.click(screen.getByText('Field'));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByText('Cell'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Updated' } });
    const copy = await JSZip.loadAsync(await edit.onChange.mock.calls[0][0]!(), { base64: true });
    const xml = await copy.file(path)!.async('string');
    expect(xml).toContain('<a:fld><a:t>Field</a:t></a:fld>');
    expect(xml).toContain('<a:t>Updated</a:t>');
  });
});
