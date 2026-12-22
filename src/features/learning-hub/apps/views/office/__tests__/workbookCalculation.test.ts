import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { calculateWorkbook } from '../workbookCalculation';

afterEach(() => vi.unstubAllGlobals());

describe('headless workbook calculation', () => {
  it('resolves named columns without changing formulas and distinguishes filters from manual row hiding', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Numbers');
    sheet.addTable({
      name: 'Items', ref: 'C2', headerRow: true, totalsRow: true,
      columns: [{ name: 'Label' }, { name: 'Cost', totalsRowFunction: 'sum' }],
      rows: [['A', 4], ['B', 6], ['C', 10]],
    });
    sheet.getRow(4).hidden = true;
    sheet.getCell('D7').value = { formula: 'SUBTOTAL(9, Items[Cost])' };
    sheet.getCell('D8').value = { formula: 'SUM(Items[Cost])' };
    sheet.getCell('D9').value = { formula: 'IFERROR(SUM(Items[Unknown]),0)' };
    const change = [{ sheet: sheet.name, address: 'D3', value: 8 }];
    const manual = await calculateWorkbook(book, change);
    expect(manual.results.get(sheet.name)).toEqual(new Map([['D6', 18], ['D7', 24], ['D8', 24]]));
    expect(manual.unresolved.get(sheet.name)).toEqual(new Set(['D9']));
    const data = await book.xlsx.writeBuffer();
    const grid = new ExcelJS.Workbook();
    await grid.xlsx.load(data, { ignoreNodes: ['tableParts'] });
    const zip = await JSZip.loadAsync(data);
    const path = 'xl/tables/table1.xml';
    const table = await zip.file(path)!.async('string');
    zip.file(path, table.replace(/<filterColumn colId="1"[^>]*\/>/,
      '<filterColumn colId="1"><customFilters><customFilter operator="notEqual" val="6"/></customFilters></filterColumn>'));
    const filtered = await calculateWorkbook(grid, change, undefined, zip);
    expect(filtered.results.get(sheet.name)).toEqual(new Map([['D6', 18], ['D7', 18], ['D8', 24]]));
    expect(filtered.unresolved.get(sheet.name)).toEqual(new Set(['D9']));
    expect(grid.worksheets[0].getCell('D7').formula).toBe('SUBTOTAL(9, Items[Cost])');
    expect(grid.worksheets[0].getCell('D3').value).toBe(4);
  });

  it('recalculates edits through other sheets, retaining boolean, error and numeric result types', async () => {
    const workbook = new ExcelJS.Workbook();
    const input = workbook.addWorksheet('New values');
    const summary = workbook.addWorksheet('Summary');
    input.addRow([2, 3, { formula: 'A1+B1', result: 999 }]);
    summary.addRow([
      { formula: "'New values'!C1*2", result: 123 },
      { formula: 'A1<0', result: true },
      { formula: '1/0', result: 123 },
    ]);
    const result = await calculateWorkbook(workbook, [
      { sheet: input.name, address: 'B1', value: 5 },
      { sheet: summary.name, address: 'D1', value: null, formula: 'SUM(A1,4)' },
    ]);
    expect(result.unresolved.size).toBe(0);
    expect(result.results.get(input.name)?.get('C1')).toBe(7);
    expect(result.results.get(summary.name)).toEqual(new Map<string, unknown>([
      ['A1', 14], ['B1', false], ['C1', { error: '#DIV/0!' }], ['D1', 18],
    ]));
    expect(input.getCell('B1').value).toBe(3);
    expect(input.getCell('C1').result).toBe(999);
    expect(summary.findCell(1, 4)).toBeUndefined();
  });

  it('never saves zeros from cycles, unavailable functions or dependent fallbacks', async () => {
    const network = vi.fn(() => { throw new Error('Offline'); });
    vi.stubGlobal('fetch', network);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Data');
    const expressions = [
      'B1+1', 'A1+1', 'A1+9', 'IFERROR(MISSING(1),1)', 'IFERROR(D1,0)',
      '[Other]Tab!A1', 'IFERROR(WEBSERVICE("https://example.invalid"),0)', '4-4', 'I1+1',
    ];
    sheet.addRow(expressions.map(formula => ({ formula, result: 32 })));
    const result = await calculateWorkbook(workbook, []);
    expect(result.results.get(sheet.name)).toEqual(new Map([['H1', 0]]));
    expect(result.unresolved.get(sheet.name)).toEqual(new Set(['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1', 'I1']));
    expect(network).not.toHaveBeenCalled();
  });

  it('replaces all legacy array cache cells and marks dependencies on projected cells unresolved', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Matrix');
    const array = { formula: 'A1:B1*2', shareType: 'array', ref: 'C1:E2', result: 99 };
    sheet.addRow([2, 3, array, 99, 99, { formula: 'D2+1', result: 0 }]);
    sheet.addRow([null, null, 99, 99, 99]);
    const result = await calculateWorkbook(workbook, [{ sheet: sheet.name, address: 'A1', value: 4 }]);
    const error = { error: '#N/A' };
    expect(result.results.get(sheet.name)).toEqual(new Map<string, unknown>([
      ['C1', 8], ['D1', 6], ['E1', error], ['C2', 8], ['D2', 6], ['E2', error],
    ]));
    expect(result.unresolved.get(sheet.name)).toEqual(new Set(['F1']));
  });

  it('uses the workbook date system and does not turn an explicit text value into a formula', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = true;
    const sheet = workbook.addWorksheet('Date');
    sheet.addRow([new Date('2025-01-01T00:00:00Z'), { formula: 'YEAR(A1)' }, { formula: 'A1+2' }]);
    const run = await calculateWorkbook(workbook, []);
    expect(run.results.get(sheet.name)).toEqual(new Map([['B1', 2025], ['C1', 44198]]));
    const cleared = await calculateWorkbook(workbook, [
      { sheet: sheet.name, address: 'B1', value: '=123' },
      { sheet: sheet.name, address: 'C1', value: null },
    ]);
    expect(cleared).toEqual({ results: new Map(), unresolved: new Map() });
    const controller = new AbortController();
    controller.abort();
    await expect(calculateWorkbook(workbook, [], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
