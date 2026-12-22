// docx-preview only looks for the first manual page break of each top-level
// paragraph. Work with its parsed blocks, so Word's page sizes, headers, notes
// and page-specific relationships still go through the normal renderer.
interface Section {
  columns?: { numberOfColumns?: number; equalWidth?: boolean; columns?: { width?: string }[] };
}

interface Block {
  type: string;
  children?: Block[];
  break?: string;
  pageBreakBefore?: boolean;
  verticalMerge?: string;
  props?: Section;
  sectionProps?: Section;
  cssStyle?: Record<string, string>;
}

type Break = 'page' | 'column' | 'lastRenderedPageBreak';

function breakKind(node?: Block): Break | undefined {
  if (node?.type !== 'break') return;
  const kind = node.break;
  if (kind === 'page' || kind === 'column' || kind === 'lastRenderedPageBreak') return kind;
}

// Never move a partial row, a continuation of a vertical merge or a break in
// the middle of a cell. Only split before a row's first run.
function rowBreak(row: Block) {
  const first = row.children?.[0]?.children?.[0];
  const run = first?.children?.[0];
  if (first?.type !== 'paragraph' || run?.type !== 'run') return;
  const kind = breakKind(run.children?.[0]);
  if (kind && !row.children?.some(cell => cell.verticalMerge === 'continue')) return kind;
}

function* fragments(block: Block): Generator<Block | Break> {
  const children = block.children ?? [];
  if (block.type === 'table') {
    let start = 0;
    for (const [index, row] of children.entries()) {
      const kind = rowBreak(row);
      if (!kind) continue;
      if (index > start) yield { ...block, children: children.slice(start, index) };
      yield kind;
      start = index;
    }
    yield start ? { ...block, children: children.slice(start) } : block;
    return;
  }
  if (block.type !== 'paragraph' || !children.some(run => run.type === 'run' && run.children?.some(breakKind))) {
    yield block;
    return;
  }

  let runs: Block[] = [];
  for (const run of children) {
    if (run.type !== 'run' || !run.children?.some(breakKind)) {
      runs.push(run);
      continue;
    }
    let start = 0;
    for (const [index, node] of run.children.entries()) {
      const kind = breakKind(node);
      if (!kind) continue;
      if (index > start) runs.push({ ...run, children: run.children.slice(start, index) });
      if (runs.length) yield { ...block, sectionProps: undefined, children: runs };
      runs = [];
      yield kind;
      start = index + 1;
    }
    if (start < run.children.length) runs.push({ ...run, children: run.children.slice(start) });
  }
  if (runs.length || block.sectionProps) yield { ...block, children: runs };
}

export function prepareWordPagination(body?: Block) {
  if (!body?.children) return;
  const blocks: Block[] = [];
  let start = 0;
  for (const [index, end] of body.children.entries()) {
    if (!end.sectionProps && index !== body.children.length - 1) continue;
    // A Word sectPr describes the content *preceding* it.
    const section = end.sectionProps ?? body.props;
    const columns = section?.columns?.numberOfColumns || 1;
    const content = body.children.slice(start, index + 1);
    // docx-preview defaults equalWidth to true. Explicit column definitions can
    // still specify different widths, so leave those sections in CSS multicol.
    const widths = section?.columns?.columns ?? [];
    const equalWidth = section?.columns?.equalWidth === true &&
      (!widths.length || (widths.length === columns && widths.every(col => col.width && col.width === widths[0].width)));
    let column = 1;
    let pending: Break | undefined;
    let hasContent = false;
    const advance = (kind: Break) => {
      const page = kind === 'page' || column >= columns;
      column = page ? 1 : column + 1;
      blocks.push({
        type: 'paragraph',
        cssStyle: !page && !equalWidth
          ? { 'break-before': 'column', margin: '0', height: '0' }
          : { '$data-section': page ? 'docx-page-break' : 'docx-column-break', display: 'none' },
        children: page ? [{ type: 'run', children: [{ type: 'break', break: 'page' }] }] : [],
      });
      hasContent = false;
      pending = undefined;
    };
    for (const block of content) {
      if (block.pageBreakBefore) pending = 'page';
      for (const item of fragments(block)) {
        if (typeof item === 'string') {
          // Cached marks often accompany manual breaks. Only a new piece of
          // content consumes a cached mark. Consecutive manual breaks, however,
          // intentionally leave a blank sheet or column.
          if (item === 'lastRenderedPageBreak') pending ??= item;
          else advance(item);
          continue;
        }
        if (pending && hasContent) advance(pending);
        blocks.push(item);
        hasContent = true;
        pending = undefined;
      }
    }
    start = index + 1;
  }
  body.children = blocks;
}

function fitColumnTable(table: HTMLTableElement) {
  const cols = Array.from(table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col'));
  if (!cols.length || !cols.every(col => col.style.width.endsWith('pt'))) return;
  const widths = cols.map(col => parseFloat(col.style.width));
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (!(total > 0)) return;
  // Fixed point widths in colgroup can override a table's max-width. Keep
  // Word's grid proportions even when the grid exceeds the printable column.
  cols.forEach((col, index) => { col.style.width = `${widths[index] * 100 / total}%`; });
  table.style.tableLayout = 'fixed';
  const width = table.style.width || `${total}pt`;
  if (width.endsWith('pt')) table.style.width = `min(100%, ${width})`;
}

export function layoutWordColumns(container: HTMLElement) {
  for (const article of container.querySelectorAll<HTMLElement>('section > article')) {
    article.querySelectorAll(':scope > p[data-section="docx-page-break"]').forEach(mark => mark.replaceWith());
    const count = Number(article.style.columnCount);
    if (!(count > 1)) continue;
    article.parentElement!.classList.add('docx-multicolumn');
    article.querySelectorAll<HTMLTableElement>(':scope > .docx-table-scroll > table').forEach(fitColumnTable);
    if (!article.querySelector(':scope > p[data-section="docx-column-break"]')) continue;
    // CSS multicol balances by height and can move a complete scrollable table
    // to the wrong column. Preserve explicit boundaries, letting each grow.
    const columns = [container.ownerDocument.createElement('div')];
    for (const child of Array.from(article.children)) {
      if (child.getAttribute('data-section') === 'docx-column-break') {
        columns.push(container.ownerDocument.createElement('div'));
      } else {
        columns[columns.length - 1].append(child);
      }
    }
    article.replaceChildren(...columns);
    article.style.columnCount = '';
    article.style.display = 'grid';
    article.style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;
  }
}
