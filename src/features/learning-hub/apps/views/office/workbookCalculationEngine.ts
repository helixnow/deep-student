import ExcelJS from 'exceljs';
import type JSZip from 'jszip';
import {
  CellValueType, DateSystem, LogLevel, Univer, UniverInstanceType,
  type ICellData, type IRange, type IWorkbookData, type Workbook,
} from '@univerjs/core';
import { FUniver } from '@univerjs/core/facade';
import {
  deserializeRangeWithSheet, ERROR_TYPE_SET, ErrorType, FormulaCalculationTriggerService, FormulaDataModel, IFunctionService, sequenceNodeType,
  UniverFormulaEnginePlugin, type IFunctionNames,
} from '@univerjs/engine-formula';
import '@univerjs/engine-formula/facade';
import { UniverSheetsPlugin } from '@univerjs/sheets';
import { CalculationMode, TriggerCalculationController, UniverSheetsFormulaPlugin } from '@univerjs/sheets-formula';
import { registerWorkbookTables } from './workbookCalculationTables';
import type {
  WorkbookCalculationEdit, WorkbookCalculationResult, WorkbookCalculationValue, WorkbookFormula,
} from './workbookCalculation';

function scalar(value: string | number | boolean): ICellData {
  if (typeof value === 'boolean') return { t: CellValueType.BOOLEAN, v: Number(value) };
  return { t: typeof value === 'number' ? CellValueType.NUMBER : CellValueType.STRING, v: value };
}

function sourceValue(cell: ExcelJS.Cell, date1904: boolean): ICellData | undefined {
  if (cell.type === ExcelJS.ValueType.Merge || cell.type === ExcelJS.ValueType.Formula) return;
  const value = cell.value;
  if (value == null) return;
  if (typeof value !== 'object') return scalar(value);
  if (value instanceof Date) return scalar(value.getTime() / 86400000 + (date1904 ? 24107 : 25569));
  if ('error' in value) return scalar(value.error);
  return scalar(cell.text);
}

function computedValue(cell: ICellData | null | undefined): WorkbookCalculationValue | undefined {
  const value = cell?.v;
  if (value == null) return;
  if (cell?.t === CellValueType.BOOLEAN) return Boolean(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return;
  if (!ERROR_TYPE_SET.has(value as ErrorType)) return value;
  // Engine diagnostics, unsupported expressions and circular dependencies aren't results.
  if (value === ErrorType.DIV_BY_ZERO || value === ErrorType.NA ||
      value === ErrorType.VALUE || value === ErrorType.NUM || value === ErrorType.NULL) {
    return { error: value };
  }
}

interface Target {
  sheet: string;
  id: string;
  address: string;
  extent: IRange;
  values?: Map<string, WorkbookCalculationValue>;
}

const key = (id: string, r: number, c: number) => id + ':' + r + ':' + c;

function addressOf(row: number, col: number) {
  let letters = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
  }
  return letters + (row + 1);
}

/** A new in-memory Univer unit per run. No UI, scripts, links, custom functions or network loader. */
export async function recalculate(
  source: ExcelJS.Workbook,
  edits: readonly WorkbookCalculationEdit[],
  formulas: Map<string, Map<string, WorkbookFormula>>,
  signal?: AbortSignal,
  archive?: JSZip,
): Promise<WorkbookCalculationResult> {
  const univer = new Univer({ logLevel: LogLevel.SILENT });
  try {
    univer.registerPlugin(UniverSheetsPlugin);
    univer.registerPlugin(UniverFormulaEnginePlugin);
    univer.registerPlugin(UniverSheetsFormulaPlugin, { initialFormulaComputing: CalculationMode.NO_CALCULATION });
    const engine = FUniver.newAPI(univer).getFormula();
    const date1904 = Boolean(source.properties.date1904);
    const sheets: IWorkbookData['sheets'] = {};
    const targets = new Map<string, Target>();
    const invalid = new Set<string>();

    for (const sheet of source.worksheets) {
      const id = 'sheet_' + sheet.id;
      const data: Record<number, Record<number, ICellData>> = {};
      const rowData: Record<number, { hd: 1 }> = {};
      let rowCount = Math.max(1, sheet.rowCount);
      let columnCount = Math.max(1, sheet.columnCount);
      sheet.eachRow((row, r) => {
        if (row.hidden) rowData[r - 1] = { hd: 1 };
        row.eachCell((cell, c) => {
          const value = sourceValue(cell, date1904);
          if (value) (data[r - 1] ??= {})[c - 1] = value;
        });
      });
      for (const edit of edits) {
        if (edit.sheet !== sheet.name) continue;
        const { startRow: r, startColumn: c } = deserializeRangeWithSheet(edit.address.toUpperCase()).range;
        rowCount = Math.max(rowCount, r + 1);
        columnCount = Math.max(columnCount, c + 1);
        if (edit.value == null) delete data[r]?.[c];
        else (data[r] ??= {})[c] = scalar(edit.value);
      }
      for (const [address, entry] of formulas.get(sheet.name)!) {
        const { startRow: r, startColumn: c } = deserializeRangeWithSheet(address).range;
        const extent = deserializeRangeWithSheet(entry.array ?? address).range;
        const target = key(id, r, c);
        targets.set(target, { sheet: sheet.name, id, address, extent });
        if (extent.startRow !== r || extent.startColumn !== c || extent.endColumn >= columnCount ||
            extent.endRow >= rowCount || !entry.formula.trim()) {
          invalid.add(target);
          continue;
        }
        if (entry.array) {
          // Old follower values must not obstruct a new spill or feed later calculations.
          for (let y = r; y <= extent.endRow; y++) {
            if (data[y]) for (let x = c; x <= extent.endColumn; x++) delete data[y][x];
          }
        }
        const f = entry.formula.startsWith('=') ? entry.formula : '=' + entry.formula;
        (data[r] ??= {})[c] = { f };
      }
      sheets[id] = { id, name: sheet.name, rowCount, columnCount, cellData: data, rowData };
    }

    const book = univer.createUnit<IWorkbookData, Workbook>(UniverInstanceType.UNIVER_SHEET, {
      id: 'local', name: 'Workbook', sheets, sheetOrder: Object.keys(sheets),
      dateSystem: date1904 ? DateSystem.Date1904 : DateSystem.Date1900,
    });
    // Both the engine and the sheets adapter wait for Rendered in a browser. This
    // isolated unit has no UI plugin to advance its lifecycle after createUnit.
    univer.__getInjector().get(TriggerCalculationController);
    univer.__getInjector().get(FormulaCalculationTriggerService).start();
    const columns = await registerWorkbookTables(univer, source, archive, signal);
    const registry = univer.__getInjector().get(IFunctionService);
    for (const [target, { id, extent }] of targets) {
      const f = sheets[id].cellData?.[extent.startRow]?.[extent.startColumn]?.f;
      if (!f) continue;
      // Resolve actual tokens with the installed parser. A string that looks like a
      // function name is still just text. No remote reference provider is installed.
      const nodes = engine.sequenceNodesBuilder(f);
      if (nodes.some((node, index) => {
        if (typeof node === 'string') return false;
        if (node.nodeType === sequenceNodeType.FUNCTION) {
          // The facade tokenizes a structured column as a function token and a
          // separate closing bracket, even though the engine resolves it correctly.
          if (nodes[index + 1] === ']' && columns.has(node.token + ']')) return false;
          return !registry.hasExecutor(node.token.toUpperCase() as IFunctionNames);
        }
        if (node.nodeType === sequenceNodeType.REFERENCE) {
          return Boolean(deserializeRangeWithSheet(node.token).unitId);
        }
        if (node.nodeType === sequenceNodeType.TABLE) return !columns.has(node.token);
        return node.nodeType === sequenceNodeType.DEFINED_NAME;
      })) invalid.add(target);
    }
    signal?.throwIfAborted();
    const cancel = () => engine.stopCalculation();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      engine.executeCalculation();
      await engine.onCalculationResultApplied(15000);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    signal?.throwIfAborted();

    const spills = univer.__getInjector().get(FormulaDataModel).getArrayFormulaRange().local;
    const unmodelled: Array<{ id: string; area: IRange }> = [];
    for (const [target, output] of targets) {
      const { startRow, startColumn, endRow, endColumn } = output.extent;
      const spill = spills?.[output.id]?.[startRow]?.[startColumn];
      const sheet = book.getSheetBySheetId(output.id);
      if (!sheet) {
        invalid.add(target);
        unmodelled.push({ id: output.id, area: output.extent });
        continue;
      }
      const bottom = spill?.endRow ?? startRow;
      const right = spill?.endColumn ?? startColumn;
      // A dynamic spill outside the declared rectangle cannot be represented by this XML.
      if (bottom > endRow || right > endColumn) invalid.add(target);
      const values = new Map<string, WorkbookCalculationValue>();
      if (!invalid.has(target)) {
        // Legacy fixed arrays broadcast one-row/one-column results on that axis;
        // a multi-cell axis shorter than its destination is padded with Excel #N/A.
        // All values inside the engine's result rectangle must actually be present.
        outer: for (let y = startRow; y <= endRow; y++) {
          for (let x = startColumn; x <= endColumn; x++) {
            const row = bottom === startRow ? startRow : y;
            const col = right === startColumn ? startColumn : x;
            const cell = sheet.getCell(row, col);
            const value = row > bottom || col > right ? { error: ErrorType.NA } :
              cell ? computedValue(cell) : undefined;
            if (value === undefined) {
              invalid.add(target);
              break outer;
            }
            values.set(addressOf(y, x), value);
          }
        }
      }
      output.values = values;
      // The engine has not seen any additional cells filled by that fixed-array rule.
      // Never certify downstream results if their inputs include one of these cells.
      if (invalid.has(target)) {
        unmodelled.push({ id: output.id, area: output.extent });
      } else {
        if (bottom < endRow) unmodelled.push({
          id: output.id, area: { ...output.extent, startRow: bottom + 1 },
        });
        if (right < endColumn) unmodelled.push({
          id: output.id, area: { ...output.extent, startColumn: right + 1 },
        });
      }
    }

    // Univer can expose a numeric zero for a cycle. Only release results whose
    // dependencies have all been resolved, starting at the leaves of the real graph.
    const trees = await engine.getAllDependencyTrees(15000);
    const byId = new Map(trees.map(tree => [tree.treeId, tree]));
    const pending = new Map(trees.map(tree => [tree.treeId, tree.children.length]));
    const ready = new Set(trees.filter(tree => !tree.children.length).map(tree => tree.treeId));
    const resolved = new Set<string>();
    for (const id of ready) {
      const tree = byId.get(id);
      if (!tree) continue;
      const target = key(tree.subUnitId, tree.row, tree.column);
      if (invalid.has(target)) continue;
      if (tree.rangeList.some(({ sheetId, range }) => unmodelled.some(({ id, area }) =>
        sheetId === id && !(range.startRow > area.endRow || range.endRow < area.startRow ||
          range.startColumn > area.endColumn || range.endColumn < area.startColumn)))) continue;
      resolved.add(target);
      for (const parent of tree.parents) {
        const count = (pending.get(parent) ?? 0) - 1;
        pending.set(parent, count);
        if (!count) ready.add(parent);
      }
    }
    signal?.throwIfAborted();
    const results: WorkbookCalculationResult['results'] = new Map();
    const unresolved: WorkbookCalculationResult['unresolved'] = new Map();
    for (const [target, { sheet, address, values }] of targets) {
      if (!values?.size || !resolved.has(target)) {
        if (!unresolved.has(sheet)) unresolved.set(sheet, new Set());
        unresolved.get(sheet)!.add(address);
      } else {
        if (!results.has(sheet)) results.set(sheet, new Map());
        for (const [position, value] of values) results.get(sheet)!.set(position, value);
      }
    }
    return { results, unresolved };
  } finally {
    univer.dispose();
  }
}
