import type ExcelJS from 'exceljs';
import { normalizeBase64 } from '../previewUtils';
import { calculateWorkbook, type WorkbookCalculationEdit } from './workbookCalculation';
import { patchWorkbook, point, WorkbookEditError } from './workbookEditXml';

export { WorkbookEditError };

export interface WorkbookEdit {
  sheet: string;
  address: string;
  input: string;
}

const numberSyntax = /^[+-]?(?:0|[1-9]\d*)(?:\.\d*)?(?:e[+-]?\d+)?$|^[+-]?\.\d+(?:e[+-]?\d+)?$/i;

function literal(text: string) {
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if (numberSyntax.test(text)) {
    const number = Number(text);
    // Preserve identifiers that exceed Excel's 15 significant digits.
    const digits = text.split(/[eE]/)[0].replace(/[-+.]/g, '').replace(/^0+/, '');
    if (digits.length <= 15 && Number.isFinite(number) && (number !== 0 || !digits)) return number;
  }
  return text;
}

/** Raw edit text, independent of locale, cell number formats and stale formula caches. */
export function workbookCellInput(cell: ExcelJS.Cell | undefined): string {
  if (!cell) return '';
  const value = cell.value;
  if (value == null) return '';
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return '';
    return value.toISOString().replace(/T00:00:00\.000Z$/, '').replace(/(\.000)?Z$/, '').replace('T', ' ');
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    try {
      return cell.formula ? '=' + cell.formula : '';
    } catch {
      return '';
    }
  }
  const text = typeof value === 'string' ? value : cell.text;
  return /^['=]/.test(text) || typeof literal(text) !== 'string' ? "'" + text : text;
}

function parseInput(edit: WorkbookEdit, workbook: ExcelJS.Workbook): WorkbookCalculationEdit {
  const sheet = workbook.getWorksheet(edit.sheet);
  const address = edit.address.toUpperCase();
  if (!sheet) throw new WorkbookEditError('invalid');
  const { row, col } = point(address);
  const { input } = edit;
  const key = { sheet: edit.sheet, address };
  if (input.length > 32767 || /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(input)) {
    throw new WorkbookEditError('invalid');
  }
  if (!input) return { ...key, value: null };
  if (input.startsWith("'")) return { ...key, value: input.slice(1) };
  if (input.startsWith('=')) {
    const formula = input.slice(1).trim();
    if (!formula || formula.length > 8192) throw new WorkbookEditError('invalid');
    return { ...key, value: null, formula };
  }
  // ExcelJS exposes dates in UTC. A date entered over an existing date keeps the
  // source number format. Unformatted cells retain ISO-like text as text.
  if (/^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)?$/.test(input)) {
    const old = sheet.findCell(row, col);
    if (old?.value instanceof Date || old?.result instanceof Date) {
      const date = new Date(input.length === 10 ? input : input.replace(' ', 'T') + 'Z');
      if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(input.slice(0, 10))) {
        throw new WorkbookEditError('invalid');
      }
      const value = date.getTime() / 86400000 + (workbook.properties.date1904 ? 24107 : 25569);
      return { ...key, value };
    }
  }
  return { ...key, value: literal(input) };
}

/** Write to an independent archive. The preview workbook is shared by the reader's LRU. */
export async function editWorkbook(
  base64Content: string,
  edits: readonly WorkbookEdit[],
  workbook: ExcelJS.Workbook,
  signal?: AbortSignal,
): Promise<{ base64Content: string; calculated: number; unresolved: number }> {
  signal?.throwIfAborted();
  const latest = new Map<string, WorkbookCalculationEdit>();
  for (const edit of edits) {
    const change = parseInput(edit, workbook);
    latest.set(change.sheet + '!' + change.address, change);
  }
  const changes = [...latest.values()];
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(normalizeBase64(base64Content), { base64: true });
  const calculation = await calculateWorkbook(workbook, changes, signal, zip);
  signal?.throwIfAborted();
  return patchWorkbook(zip, changes, calculation.results, signal);
}
