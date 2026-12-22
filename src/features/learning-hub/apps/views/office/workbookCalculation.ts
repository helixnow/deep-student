import ExcelJS from 'exceljs';
import type JSZip from 'jszip';

export interface WorkbookCalculationEdit {
  sheet: string;
  address: string;
  value: number | string | boolean | null;
  /** Only this explicit field can create a formula. Strings starting with "=" are still text. */
  formula?: string;
}

export type WorkbookCalculationValue = number | string | boolean | { error: string };

export interface WorkbookCalculationResult {
  /** Sheet name → A1 address. Includes every member of a successfully recalculated array. */
  results: Map<string, Map<string, WorkbookCalculationValue>>;
  /** Only formula anchors, never stale cached values. */
  unresolved: Map<string, Set<string>>;
}

export interface WorkbookFormula {
  formula: string;
  array?: string;
}

/** Do not load the calculation engine when an ordinary table contains only data. */
export async function calculateWorkbook(
  workbook: ExcelJS.Workbook,
  edits: readonly WorkbookCalculationEdit[],
  signal?: AbortSignal,
  archive?: JSZip,
): Promise<WorkbookCalculationResult> {
  signal?.throwIfAborted();
  const formulas = new Map<string, Map<string, WorkbookFormula>>();
  for (const sheet of workbook.worksheets) {
    const entries = new Map<string, WorkbookFormula>();
    formulas.set(sheet.name, entries);
    sheet.eachRow(row => row.eachCell(cell => {
      if (cell.type !== ExcelJS.ValueType.Formula) return;
      // ExcelJS also preserves the original OOXML array extent on its formula model.
      const model = cell.model as ExcelJS.CellModel & { shareType?: string; ref?: string };
      let formula = '';
      try { formula = cell.formula || ''; } catch { /* Unresolvable shared master. */ }
      entries.set(cell.address, { formula, array: model.shareType === 'array' ? model.ref : undefined });
    }));
  }
  for (const edit of edits) {
    const sheet = formulas.get(edit.sheet);
    if (!sheet) throw new RangeError('Unknown worksheet');
    const address = edit.address.toUpperCase();
    if (edit.formula !== undefined) sheet.set(address, { formula: edit.formula });
    else sheet.delete(address);
  }
  if (![...formulas.values()].some(entries => entries.size)) {
    return { results: new Map(), unresolved: new Map() };
  }
  // An unavailable engine must not turn a valid workbook into a copy without any caches.
  // Individual unsupported formulas are identified separately by the calculation engine.
  const { recalculate } = await import('./workbookCalculationEngine');
  signal?.throwIfAborted();
  return recalculate(workbook, edits, formulas, signal, archive);
}
