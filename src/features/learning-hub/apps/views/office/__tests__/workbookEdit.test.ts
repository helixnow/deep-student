import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { editWorkbook, workbookCellInput } from '../workbookEdit';
import { calculateWorkbook, type WorkbookCalculationValue } from '../workbookCalculation';

vi.mock('../workbookCalculation', () => ({ calculateWorkbook: vi.fn() }));
const name = 'Data & 1';
const edit = (address: string, input: string) => ({ sheet: name, address, input });
const path = 'xl/worksheets/sheet1.xml';

function calculated(values: [string, WorkbookCalculationValue][]) {
  vi.mocked(calculateWorkbook).mockResolvedValue({
    results: new Map([[name, new Map(values)]]), unresolved: new Map(),
  });
}

async function source() {
  const book = new ExcelJS.Workbook();
  book.properties.date1904 = true;
  const sheet = book.addWorksheet(name);
  sheet.addRow([5, { formula: 'A1*2', result: 10 }, 'abc', '0012', new Date('2025-03-03T00:00:00Z')]);
  sheet.getCell('A1').numFmt = '"$"#,##0';
  sheet.getCell('B1').font = { bold: true };
  sheet.getCell('E1').numFmt = 'yyyy-mm-dd hh:mm';
  sheet.getCell('A3').value = true;
  sheet.mergeCells('D3:E3');
  book.addWorksheet('Other').addRow(['leave alone']);
  const zip = await JSZip.loadAsync(await book.xlsx.writeBuffer());
  zip.file('xl/charts/chart1.xml', '<chart/>');
  return { book, sheet, zip };
}
const encode = (zip: JSZip) => zip.generateAsync({ type: 'base64' });
const open = (result: { base64Content: string }) => JSZip.loadAsync(result.base64Content, { base64: true });
async function reload(zip: JSZip) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await zip.generateAsync({ type: 'arraybuffer' }));
  return book.getWorksheet(name)!;
}

describe('editWorkbook OOXML copies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calculated([]);
  });

  it('reopens the edited row, new cells, new formulas and date values without mutating the reader cache', async () => {
    const { book, sheet, zip } = await source();
    calculated([['B1', 22], ['AB7', 33]]);
    const result = await editWorkbook(await encode(zip), [
      edit('A1', '1'), edit('a1', '11'), edit('AB7', '=SUM(A1,B1)'), edit('D2', '  <a&b>  '),
      edit('C1', ''), edit('E1', '2026-01-07 10:20'), edit('A3', 'false'),
    ], book);
    expect(sheet.getCell('A1').value).toBe(5);
    expect(sheet.getCell('B1').result).toBe(10);
    expect(sheet.findRow(7)).toBeUndefined();
    const saved = await open(result);
    expect(result).toMatchObject({ calculated: 2, unresolved: 0 });
    const changed = await reload(saved);
    expect(changed.getCell('A1').numFmt).toBe('"$"#,##0');
    expect(changed.getCell('A1').value).toBe(11);
    expect(changed.getCell('B1').value).toEqual({ formula: 'A1*2', result: 22 });
    expect(changed.getCell('B1').font.bold).toBe(true);
    expect(changed.getCell('D2').value).toBe('  <a&b>  ');
    expect(changed.getCell('C1').value).toBeNull();
    expect(changed.getCell('E1').value).toEqual(new Date('2026-01-07T10:20:00Z'));
    expect(changed.getCell('A3').value).toBe(false);
    expect(changed.getCell('AB7').value).toEqual({ formula: 'SUM(A1,B1)', result: 33 });
    expect(await saved.file(path)!.async('string')).toContain('ref="A1:AB7"');
    for (const [key, entry] of Object.entries(zip.files)) {
      if (entry.dir || key === path || key === 'xl/workbook.xml') continue;
      expect(await saved.file(key)!.async('uint8array')).toEqual(await entry.async('uint8array'));
    }
  });

  it('distinguishes true zeros, false, empty strings, error values and unresolved caches', async () => {
    const { book, zip } = await source();
    calculated([['D2', 0], ['D4', false], ['D5', ''], ['D6', { error: '#DIV/0!' }]]);
    const result = await editWorkbook(await encode(zip), [
      edit('D2', '=0'), edit('D4', '=FALSE()'), edit('D5', '=""'), edit('D6', '=1/0'),
    ], book);
    const saved = await open(result);
    const doc = new DOMParser().parseFromString(await saved.file(path)!.async('string'), 'application/xml');
    const cell = (address: string) => doc.querySelector('c[r="' + address + '"]')!;
    expect(cell('B1').querySelector('f')!.textContent).toBe('A1*2');
    expect(cell('B1').querySelector('v')).toBeNull();
    expect(cell('D2').querySelector('v')!.textContent).toBe('0');
    expect(cell('D4').getAttribute('t')).toBe('b');
    expect(cell('D4').querySelector('v')!.textContent).toBe('0');
    expect(cell('D5').getAttribute('t')).toBe('str');
    expect(cell('D5').querySelector('v')!.textContent).toBe('');
    expect(cell('D6').getAttribute('t')).toBe('e');
    expect(cell('D6').querySelector('v')!.textContent).toBe('#DIV/0!');
    expect(await saved.file('xl/workbook.xml')!.async('string')).toContain('fullCalcOnLoad="1"');
    expect(result).toMatchObject({ calculated: 4, unresolved: 1 });
  });

  it('recalculates with no edits and clears old array followers on unsupported formulas', async () => {
    const { book, zip } = await source();
    const before = await zip.file(path)!.async('string');
    zip.file(path, before.replace('<f>A1*2</f>', '<f t="array" ref="B1:C1">A1*2</f>'));
    const input = await encode(zip);
    const empty = await editWorkbook(input, [], book);
    const cleared = await reload(await open(empty));
    expect(cleared.getCell('B1').formula).toBe('A1*2');
    expect(cleared.getCell('B1').result).toBeUndefined();
    expect(cleared.getCell('C1').value).toBeNull();
    calculated([['B1', 10], ['C1', 20]]);
    const refreshed = await editWorkbook(input, [], book);
    const computed = await reload(await open(refreshed));
    expect(computed.getCell('C1').value).toBe(20);
    await expect(editWorkbook(input, [edit('C1', '3')], book)).rejects.toMatchObject({ code: 'group' });
  });

  it('keeps text identifiers, literal equals signs and long integers as text', async () => {
    const { book, sheet, zip } = await source();
    sheet.getCell('C1').value = '=1+1';
    expect(workbookCellInput(sheet.getCell('A1'))).toBe('5');
    expect(workbookCellInput(sheet.getCell('B1'))).toBe('=A1*2');
    expect(workbookCellInput(sheet.getCell('C1'))).toBe("'=1+1");
    expect(workbookCellInput(sheet.getCell('D1'))).toBe('0012');
    expect(workbookCellInput(sheet.getCell('E1'))).toBe('2025-03-03');
    const copy = await editWorkbook(await encode(zip), [
      edit('D2', '0001'), edit('B2', '999999999999999999'), edit('C1', "'=1+1"),
    ], book);
    const saved = await reload(await open(copy));
    expect(saved.getCell('D2').value).toBe('0001');
    expect(saved.getCell('B2').value).toBe('999999999999999999');
    expect(saved.getCell('C1').value).toBe('=1+1');
  });

  it('blocks invalid addresses, protected sheets, non-master merges and shared formula groups', async () => {
    const { book, zip } = await source();
    const original = await encode(zip);
    for (const entry of [edit('XFE1', '1'), edit('A1048577', '1'), edit('B1', '= '), edit('E1', '2025-02-30')]) {
      await expect(editWorkbook(original, [entry], book)).rejects.toMatchObject({ code: 'invalid' });
    }
    await expect(editWorkbook(original, [edit('E3', 'B')], book)).rejects.toMatchObject({ code: 'group' });
    const text = await zip.file(path)!.async('string');
    zip.file(path, text.replace('</sheetData>', '</sheetData><sheetProtection sheet="1"/>'));
    await expect(editWorkbook(await encode(zip), [edit('A1', 'B')], book)).rejects.toMatchObject({ code: 'protected' });
    zip.file(path, text.replace('<f>', '<f t="shared" ref="B1:C1" si="0">'));
    await expect(editWorkbook(await encode(zip), [edit('B1', 'B')], book)).rejects.toMatchObject({ code: 'group' });
  });

  it('retains prefixed XML and invalidates only the changed copy’s calculation chain', async () => {
    const { book, zip } = await source();
    const before = await zip.file(path)!.async('string');
    zip.file(path, before.replace('xmlns=', 'xmlns:x=').replace(/<(\/?)([\w]+)(?=[\s/>])/g, '<$1x:$2'));
    zip.file('xl/calcChain.xml', '<calcChain/>');
    const copy = await editWorkbook(await encode(zip), [edit('B1', '19')], book);
    const saved = await open(copy);
    const text = await saved.file(path)!.async('string');
    expect(text).toContain('<x:v>19</x:v>');
    expect(text).not.toContain('A1*2');
    expect(saved.file('xl/calcChain.xml')).toBeNull();
    expect(zip.file('xl/calcChain.xml')).not.toBeNull();
  });
});
