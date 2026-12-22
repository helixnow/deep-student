import React from 'react';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import XlsxPreview from '../XlsxPreview';

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children, viewportRef }: { children: React.ReactNode; viewportRef: React.MutableRefObject<HTMLDivElement | null> }) => (
    <div data-testid="viewport" ref={node => {
      if (node) node.scrollTo = vi.fn();
      viewportRef.current = node;
    }}>{children}</div>
  ),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { warn: vi.fn() } }));
vi.mock('react-i18next', async original => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openBook(book: ExcelJS.Workbook, modify?: (zip: JSZip) => Promise<void>) {
  const zip = await JSZip.loadAsync(await book.xlsx.writeBuffer());
  if (modify) await modify(zip);
  const input = await zip.generateAsync({ type: 'base64' });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(350);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(660);
  render(<XlsxPreview base64Content={input} fileName="grid.xlsx" />);
  return screen.findByRole('table');
}

describe('XlsxPreview grid', () => {
  it('reads prefixed SpreadsheetML and shows literals, quoted currency and all three number sections', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('A & B');
    sheet.addRow(['<x:t>literal</x:t>', 1234, { formula: '-B1', result: -1234 }, 0, 0.12, 3.1]);
    for (const address of ['B1', 'C1', 'D1']) sheet.getCell(address).numFmt = '"¥"#,##0;("¥"#,##0);"-"';
    sheet.getCell('E1').numFmt = '0.0%';
    sheet.getCell('F1').numFmt = '0.00" kg"';
    const table = await openBook(book, async zip => {
      for (const part of ['xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml']) {
        const text = await zip.file(part)!.async('string');
        zip.file(part, text.replace('xmlns=', 'xmlns:x=').replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)(?=[\s/>])/g, '<$1x:$2'));
      }
    });
    expect(table.dataset.xlsxSheet).toBe('A & B');
    expect(Array.from(table.querySelectorAll('td'), cell => cell.textContent)).toEqual([
      '<x:t>literal</x:t>', '¥1,234', '(¥1,234)', '-', '12.0%', '3.10 kg',
    ]);
    expect(table.querySelector('[data-xlsx-cell="C1"]')).toHaveClass('xlsx-num');
  });

  it('keeps frozen headers and reads the real last row without creating all intervening cells', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Tall', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
    sheet.addRow(['Key', 'Value', 'Notes']);
    sheet.getCell('A2').value = 'First';
    sheet.getCell('B1204').value = 'Last';
    sheet.mergeCells('B1204:C1204');
    const table = await openBook(book);
    expect(table.querySelectorAll('td').length).toBeLessThan(1000);
    expect(table.querySelector('[data-xlsx-cell="A1"]')).toHaveAttribute('data-frozen-col', 'true');
    expect(table.querySelector('[data-xlsx-cell="A1"]')?.parentElement).toHaveAttribute('data-frozen-row', 'true');
    expect(screen.queryByTestId('xlsx-truncated-download-btn')).toBeNull();
    const viewport = screen.getByTestId('viewport');
    fireEvent.keyDown(table, { key: 'End' });
    expect(viewport.scrollTo).toHaveBeenLastCalledWith({ top: viewport.scrollHeight, behavior: 'instant' });
    fireEvent.scroll(screen.getByTestId('viewport'), { target: { scrollTop: 1204 * 29 - 350 } });
    expect(await screen.findByText('Last')).toHaveAttribute('colspan', '2');
    expect(screen.getByText('Key')).toBeVisible();
    expect(screen.queryByText('First')).toBeNull();
    fireEvent.keyDown(table, { key: 'Home' });
    expect(viewport.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'instant' });
    expect(table.querySelectorAll('td').length).toBeLessThan(1000);
  });

  it('retains all-empty merged templates without calling the quadratic ExcelJS merger', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Template');
    sheet.mergeCells('B1:D1');
    sheet.mergeCells('B2:B61');
    const merge = vi.spyOn(Object.getPrototypeOf(sheet) as ExcelJS.Worksheet, 'mergeCellsWithoutStyle');
    const table = await openBook(book);
    expect(merge).not.toHaveBeenCalled();
    expect(table.querySelector('[data-xlsx-cell="B1"]')).toHaveAttribute('colspan', '3');
    expect(table.querySelector('[data-xlsx-cell="B2"]')).toHaveAttribute('rowspan', '60');
    expect(table.querySelector('[data-xlsx-cell="B61"]')).toBeNull();
    expect(table.querySelector('[data-xlsx-cell="C61"]')).toBeTruthy();
  });
});
