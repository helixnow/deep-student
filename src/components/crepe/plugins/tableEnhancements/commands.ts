import type { Node as ProseNode, Schema } from '@milkdown/prose/model';
import { TextSelection, type Command, type Transaction } from '@milkdown/prose/state';
import { deleteColumn, deleteRow, isInTable, selectedRect, TableMap, type TableRect } from '@milkdown/prose/tables';

export function createCleanBodyRowFromHeader(schema: Schema, headerRow: ProseNode): ProseNode | null {
  const rowType = schema.nodes.table_row;
  const cellType = schema.nodes.table_cell;
  if (!rowType || !cellType || headerRow.childCount === 0) return null;

  const cells: ProseNode[] = [];
  for (let i = 0; i < headerRow.childCount; i += 1) {
    const headerCell = headerRow.child(i);
    const cellAttrs: Record<string, unknown> = {};
    if ('alignment' in (cellType.spec.attrs ?? {})) {
      cellAttrs.alignment = headerCell.attrs?.alignment ?? 'left';
    }
    if ('colwidth' in (cellType.spec.attrs ?? {})) {
      cellAttrs.colwidth = headerCell.attrs?.colwidth ?? null;
    }
    const created = cellType.createAndFill(cellAttrs);
    if (!created) return null;
    cells.push(created);
  }
  return rowType.create(null, cells);
}

// The default selection after deleting the final row can land in the next
// paragraph (or the next table). Keep the caret in the nearest surviving cell.
function selectSurvivingCell(tr: Transaction, rect: TableRect): Transaction {
  const table = tr.doc.nodeAt(rect.tableStart - 1)!;
  const map = TableMap.get(table);
  const row = Math.min(rect.top, map.height - 1);
  const column = Math.min(rect.left, map.width - 1);
  const pos = rect.tableStart + map.positionAt(row, column, table);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1))).scrollIntoView();
}

export const deleteGfmRows: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  // GFM requires its header. PM's generic deleteRow would create an empty
  // header and the zero-column safety guard would discard the entire table.
  if (rect.top === 0) return false;
  if (!dispatch) return true;
  if (rect.top === 1 && rect.bottom === rect.map.height) {
    const header = rect.table.firstChild!;
    const row = createCleanBodyRowFromHeader(state.schema, header);
    if (!row) return false;
    const from = rect.tableStart + header.nodeSize;
    const tr = state.tr.replaceWith(from, rect.tableStart + rect.table.content.size, row);
    dispatch(selectSurvivingCell(tr, rect));
    return true;
  }
  return deleteRow(state, tr => dispatch(selectSurvivingCell(tr, rect)));
};

export const deleteGfmColumns: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  // deleteColumn only checks this when a dispatch function is supplied.
  if (rect.right - rect.left === rect.map.width) return false;
  if (!dispatch) return true;
  return deleteColumn(state, tr => dispatch(selectSurvivingCell(tr, rect)));
};
