import { Fragment, Slice, type Node as ProseNode, type Schema } from '@milkdown/prose/model';
import { NodeSelection, TextSelection } from '@milkdown/prose/state';
import { CellSelection, handlePaste, isInTable, selectedRect } from '@milkdown/prose/tables';
import type { EditorView } from '@milkdown/prose/view';

function isCellTarget(view: EditorView): boolean {
  const { selection } = view.state;
  // Crepe selects the paragraph node on the first click in another cell.
  return view.editable && isInTable(view.state) && (
    selection instanceof CellSelection
    || (selection instanceof TextSelection && selection.$from.sameParent(selection.$to))
    || (selection instanceof NodeSelection && selection.node.type.name === 'paragraph')
  );
}

// Normalize before the GFM paste rule: it otherwise splits a copied header
// from its body, drops a lone <th> row, or turns extra paragraphs into cells.
export function normalizeTableClipboardHTML(html: string, view: EditorView): string {
  if (!isCellTarget(view) || !/<table\b/i.test(html) || !/<(?:th|p)\b/i.test(html)) return html;
  const template = view.dom.ownerDocument.createElement('template');
  template.innerHTML = html;
  const table = template.content.querySelector('table');
  if (!table || table.querySelector('table')) return html;
  // Leave surrounding prose and mixed fragments to the normal clipboard.
  if (Array.from(template.content.childNodes).some(node =>
    node !== table && (node.nodeType === 1 ? (node as Element).tagName !== 'META'
      : node.nodeType === 3 && node.textContent?.trim()))) return html;
  const first = table.rows[0];
  if (!first || !first.cells.length || Array.from(table.rows).some(row =>
    row.cells.length !== first.cells.length
    || Array.from(row.cells).some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1))) return html;

  let changed = false;
  // PM wraps selected rows in <table><tbody> for transport (-2). Keep the
  // table open at depth one so even a header without a body survives parsing.
  const slice = table.getAttribute('data-pm-slice');
  if (first.querySelector('th') && (slice === '1 1 -2 []' || (!slice && table.rows.length === 1))) {
    table.setAttribute('data-pm-slice', '1 1 []');
    changed = true;
  }
  for (const cell of table.querySelectorAll('td, th')) {
    if (cell.childElementCount < 2 || !Array.from(cell.children).every(el => el.tagName === 'P')) continue;
    const [firstParagraph, ...rest] = Array.from(cell.children);
    for (const paragraph of rest) {
      firstParagraph.append(cell.ownerDocument.createElement('br'), ...Array.from(paragraph.childNodes));
      paragraph.remove();
    }
    changed = true;
  }
  return changed ? template.innerHTML : html;
}

// GFM cells contain one paragraph. A literal newline in its Markdown would
// start another table row on reopen. Retain marks on both sides of the break.
function cellParagraph(schema: Schema, paragraphs: readonly ProseNode[]): ProseNode {
  const inline: ProseNode[] = [];
  paragraphs.forEach((paragraph, i) => {
    if (i) inline.push(schema.text(' '));
    paragraph.forEach(child => inline.push(child.type.name === 'hardbreak' ? schema.text(' ') : child));
  });
  return schema.nodes.paragraph.createChecked(null, inline);
}

export function pasteIntoTable(
  view: EditorView, event: ClipboardEvent, slice: Slice, parse?: (text: string) => ProseNode | null | undefined,
): boolean {
  const data = event.clipboardData;
  const { state } = view;
  const { schema, selection } = state;
  if (!data || !isCellTarget(view) || data.files?.length || data.getData('vscode-editor-data')) return false;

  const html = data.getData('text/html');
  const text = data.getData('text/plain');
  const grid: ProseNode[][] = [];
  if (!html && text.includes('\t')) {
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(line => line.split('\t'));
    if (lines[0].length > 1 && lines.every(line => line.length === lines[0].length)) {
      for (const line of lines) {
        grid.push(line.map(value => schema.nodes.paragraph.create(null, value ? schema.text(value) : null)));
      }
    }
  }
  if (!grid.length) {
    if (!html && (!text || (!(selection instanceof CellSelection) && !/[\r\n]/.test(text)))) return false;
    const content = html ? slice.content : parse?.(text)?.content;
    if (!content) return false;
    const table = content.childCount === 1 && content.firstChild?.type.name === 'table' ? content.firstChild : null;
    if (table) {
      // Milkdown synthesizes a blank header when HTML contains just one data row.
      let skipHeader = false;
      if (html && table.childCount === 2 && !table.firstChild?.textContent) {
        const template = document.createElement('template');
        template.innerHTML = html;
        skipHeader = template.content.querySelectorAll('tr').length === 1;
      }
      for (let r = skipHeader ? 1 : 0; r < table.childCount; r++) {
        const row = table.child(r);
        // The parser supplies a zero-cell placeholder for header-only GFM.
        if (r === 1 && table.childCount === 2 && !row.childCount) continue;
        const cells: ProseNode[] = [];
        for (let c = 0; c < row.childCount; c++) {
          const cell = row.child(c);
          if (cell.attrs.colspan !== 1 || cell.attrs.rowspan !== 1
            || cell.childCount !== 1 || cell.firstChild?.type.name !== 'paragraph') return false;
          cells.push(cellParagraph(schema, [cell.firstChild]));
        }
        if (!cells.length || (grid.length && grid[0].length !== cells.length)) return false;
        grid.push(cells);
      }
    } else {
      // In a cell, PM can wrap separate pasted paragraphs in table_cell nodes.
      const paragraphs: ProseNode[] = [];
      if (content.childCount && content.content.every(node => node.isInline)) {
        paragraphs.push(schema.nodes.paragraph.createChecked(null, content));
      } else {
        for (const node of content.content) {
          const paragraph = node.type.name === 'table_cell' || node.type.name === 'table_header' ? node.firstChild : node;
          if (paragraph?.type.name !== 'paragraph') return false;
          paragraphs.push(paragraph);
        }
      }
      if (!paragraphs.length) return false;
      if (!(selection instanceof CellSelection) && paragraphs.length === 1
        && !paragraphs[0].content.content.some(n => n.type.name === 'hardbreak')) return false;
      const paragraph = cellParagraph(schema, paragraphs);
      if (selection instanceof TextSelection) {
        view.dispatch(state.tr.replaceSelection(new Slice(paragraph.content, 0, 0)).scrollIntoView());
        return true;
      }
      grid.push([paragraph]);
    }
  }
  if (!grid.length) return false;

  // ProseMirror handles expansion and selection. Supply closed rows with
  // Milkdown's distinct header/body cell types, keeping destination alignment.
  const rect = selectedRect(state);
  const height = selection instanceof CellSelection ? rect.bottom - rect.top : grid.length;
  const width = selection instanceof CellSelection ? rect.right - rect.left : grid[0].length;
  const rows: ProseNode[] = [];
  for (let r = 0; r < height; r++) {
    const header = rect.top + r === 0;
    const cellType = header ? schema.nodes.table_header : schema.nodes.table_cell;
    const rowType = header ? schema.nodes.table_header_row : schema.nodes.table_row;
    const source = grid[r % grid.length];
    const cells = Array.from({ length: width }, (_, col) => {
      const attrs = rect.table.firstChild?.maybeChild(rect.left + col)?.attrs;
      return cellType.createChecked(attrs, source[col % source.length]);
    });
    rows.push(rowType.createChecked(null, cells));
  }
  return handlePaste(view, event, new Slice(Fragment.fromArray(rows), 0, 0));
}
