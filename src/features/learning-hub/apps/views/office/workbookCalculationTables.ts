import type ExcelJS from 'exceljs';
import type JSZip from 'jszip';
import type { Univer } from '@univerjs/core';
import {
  deserializeRangeWithSheet, ISheetRowFilteredService, ISuperTableService,
} from '@univerjs/engine-formula';

interface TableDefinition {
  name: string;
  ref: string;
  columns: string[];
  header: boolean;
  footer: boolean;
  filtered: boolean;
}

/** The grid reader omits ExcelJS table parts because some valid filter types cannot
 * be parsed by ExcelJS. Reuse the writer's in-memory ZIP, resolving local parts only. */
async function readTables(archive: JSZip, signal?: AbortSignal) {
  const tables = new Map<string, TableDefinition[]>();
  const parser = new DOMParser();
  const read = async (path: string) => {
    signal?.throwIfAborted();
    const xml = await archive.file(path)?.async('string');
    return xml ? parser.parseFromString(xml, 'application/xml').documentElement : undefined;
  };
  const relationships = async (path: string) => Array.from((await read(path))?.children ?? [])
    .filter(r => r.localName === 'Relationship' && r.getAttribute('TargetMode') !== 'External');
  const workbook = await read('xl/workbook.xml');
  const sheets = await relationships('xl/_rels/workbook.xml.rels');
  for (const sheet of Array.from(workbook?.getElementsByTagNameNS('*', 'sheet') ?? [])) {
    const name = sheet.getAttribute('name');
    const rel = sheets.find(r => r.getAttribute('Id') === sheet.getAttribute('r:id'));
    const part = /^(?:\/xl\/)?worksheets\/([^/]+\.xml)$/.exec(rel?.getAttribute('Target') ?? '')?.[1];
    if (!name || !part) continue;
    const definitions: TableDefinition[] = [];
    for (const link of await relationships('xl/worksheets/_rels/' + part + '.rels')) {
      if (!link.getAttribute('Type')?.endsWith('/table')) continue;
      const target = /^(?:\/xl\/|\.\.\/)tables\/([^/]+\.xml)$/.exec(link.getAttribute('Target') ?? '')?.[1];
      if (!target) continue;
      const table = await read('xl/tables/' + target);
      if (table?.localName !== 'table') continue;
      definitions.push({
        name: table.getAttribute('displayName') || table.getAttribute('name') || '',
        ref: table.getAttribute('ref') ?? '',
        columns: Array.from(table.getElementsByTagNameNS('*', 'tableColumn'), column => column.getAttribute('name') ?? ''),
        header: table.getAttribute('headerRowCount') !== '0',
        footer: table.getAttribute('totalsRowCount') === '1',
        // A filter arrow by itself must not turn a manually hidden row into a filtered row.
        filtered: Array.from(table.getElementsByTagNameNS('*', 'filterColumn')).some(column => column.children.length > 0),
      });
    }
    if (definitions.length) tables.set(name, definitions);
  }
  return tables;
}

function excelTables(sheet: ExcelJS.Worksheet): TableDefinition[] {
  // ExcelJS 4.4 returns Table[]; its declaration incorrectly labels each item a tuple.
  const tables = sheet.getTables() as unknown as Array<{ model: ExcelJS.TableProperties & { tableRef: string } }>;
  return tables.map(({ model }) => ({
    name: model.displayName || model.name,
    ref: model.tableRef,
    columns: model.columns.map(c => c.name),
    header: model.headerRow !== false,
    footer: Boolean(model.totalsRow),
    filtered: false,
  }));
}

/** Register table geometry with Univer. It resolves data/total ranges and dependencies
 * itself, so both the original worksheet and the calculation copy retain the formula. */
export async function registerWorkbookTables(
  univer: Univer, source: ExcelJS.Workbook, archive?: JSZip, signal?: AbortSignal,
) {
  const references = new Set<string>();
  const tables = archive?.file(/^xl\/tables\/[^/]+\.xml$/).length
    ? await readTables(archive, signal) : undefined;
  const registry = univer.__getInjector().get(ISuperTableService);
  const filtered = new Map<string, Set<number>>();
  for (const sheet of source.worksheets) {
    const sheetId = 'sheet_' + sheet.id;
    for (const { name, ref, columns, header, footer, filtered: active } of tables?.get(sheet.name) ?? excelTables(sheet)) {
      if (!name || !/^[A-Z]+\d+:[A-Z]+\d+$/.test(ref) || columns.some(column => !column)) continue;
      const range = deserializeRangeWithSheet(ref).range;
      if (range.endColumn - range.startColumn + 1 !== columns.length ||
          range.endRow - range.startRow + 1 <= Number(header) + Number(footer) ||
          range.endRow >= 1048576 || range.endColumn >= 16384) continue;
      const titleMap = new Map(columns.map((column, index) => [column, index]));
      if (titleMap.size !== columns.length) continue;
      registry.registerTable('local', name, { sheetId, titleMap, range, showHeader: header, showFooter: footer });
      for (const title of columns) references.add(name + '[' + title + ']');
      if (active) {
        // Use the file's saved row visibility, without running an Excel filter or icon set.
        const rows = filtered.get(sheetId) ?? new Set<number>();
        for (let row = range.startRow + Number(header); row <= range.endRow - Number(footer); row++) {
          if (sheet.findRow(row + 1)?.hidden) rows.add(row);
        }
        filtered.set(sheetId, rows);
      }
    }
  }
  if (filtered.size) {
    univer.__getInjector().get(ISheetRowFilteredService)
      .register((_, sheetId, row) => filtered.get(sheetId)?.has(row) ?? false);
  }
  return references;
}
