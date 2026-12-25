/**
 * Block-level DOCX renderers: headings, paragraphs (standard/note/caption),
 * semantic callouts, fenced code boxes, data tables, lists, display math, and images.
 */
import { AlignmentType, PageBreak, Paragraph, Table, TableCell, TableRow } from 'docx';
import type { NativeOfficeWriter } from '../../../../platform/native/office/api.ts';
import {
  arrayField, asObject, boolField, field, sanitizedStrField, sanitizeXml10Text, strField,
  type DocElement, type JsonObject, type RichChild,
} from './spec-utils.ts';
import {
  atLeastSpacing, bodyRun, BULLET_LIST_REF, CALLOUT_PALETTE, codeRun, DEFAULT_CALLOUT_PALETTE,
  fixedTable, gridTableBorders, HEADING_SIZES, leftAccentBorders, ORDERED_LIST_REF, singleBoxTable,
  solidBorder, spacerParagraph, tableCell, uniformBoxBorders,
} from './styles.ts';
import { buildFallbackInlineChildren, buildRunsChildren, latexToOmMl, renderRichParagraph } from './inline-math.ts';
import { renderImageBlock } from './media-embed.ts';

export function renderCalloutTable(block: JsonObject, widthTwips: number, isEnglish: boolean): Table {
  const palette = CALLOUT_PALETTE[strField(block, 'calloutType') || 'note'] ?? DEFAULT_CALLOUT_PALETTE;
  const title = sanitizedStrField(block, 'title') || (isEnglish ? 'Note' : '提示');
  const hasBody = sanitizeXml10Text(strField(block, 'text')).trim() !== '' || Array.isArray(field(block, 'runs'));

  const cellChildren: Paragraph[] = [
    new Paragraph({
      keepNext: hasBody,
      spacing: atLeastSpacing(300, hasBody ? 60 : 20, 20),
      children: [bodyRun(title, { bold: true, size: 21, color: palette.titleColor })],
    }),
  ];
  if (hasBody) {
    cellChildren.push(renderRichParagraph(block, { size: 21, color: '27272A' }, { spacing: atLeastSpacing(320, 20) }));
  }

  return singleBoxTable({
    widthTwips,
    fill: palette.fill,
    borders: leftAccentBorders(24, palette.border),
    margins: { top: 120, bottom: 120, left: 200, right: 160 },
    children: cellChildren,
    cantSplit: true,
  });
}

export function renderCodeTable(block: JsonObject, widthTwips: number): Table {
  const lang = sanitizedStrField(block, 'lang');
  const rawLines = strField(block, 'text').replace(/\t/g, '    ').split(/\r?\n/u).map((l) => sanitizeXml10Text(l));
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const paragraphs: Paragraph[] = [];
  if (lang !== '') {
    paragraphs.push(new Paragraph({
      keepNext: true,
      spacing: { after: 60 },
      children: [codeRun(lang.toUpperCase(), { size: 16, bold: true, color: '71717A' })],
    }));
  }
  for (let i = 0; i < rawLines.length; i += 1) {
    paragraphs.push(new Paragraph({
      keepLines: true,
      spacing: atLeastSpacing(260, i === rawLines.length - 1 ? 0 : 20),
      children: [codeRun(rawLines[i] === '' ? ' ' : rawLines[i]!, { size: 19, color: '18181B' })],
    }));
  }

  return singleBoxTable({
    widthTwips,
    fill: 'FAFAFA',
    borders: uniformBoxBorders(solidBorder(6, 'E4E4E7')),
    margins: { top: 120, bottom: 120, left: 160, right: 160 },
    children: paragraphs,
  });
}

export function renderDataTable(block: JsonObject, widthTwips: number): DocElement[] {
  const out: DocElement[] = [];
  const caption = sanitizedStrField(block, 'caption');
  if (caption !== '') {
    out.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      keepNext: true,
      spacing: { before: 120, after: 60 },
      children: [bodyRun(caption, { bold: true, size: 20, color: '18181B' })],
    }));
  }

  const rawRichRows = field(block, 'richRows');
  const sourceRows = Array.isArray(rawRichRows) && rawRichRows.length > 0 ? rawRichRows : arrayField(block, 'rows');
  const colCount = Math.max(1, sourceRows.reduce<number>((m, r) => (Array.isArray(r) ? Math.max(m, r.length) : m), 0));
  const colWidth = Math.max(400, Math.floor(widthTwips / colCount));
  const columnWidths = Array.from({ length: colCount }, (_, idx) =>
    idx === colCount - 1 ? Math.max(400, widthTwips - colWidth * (colCount - 1)) : colWidth,
  );
  const hasHeader = boolField(block, 'header');

  const rows: TableRow[] = [];
  for (let rowIdx = 0; rowIdx < sourceRows.length; rowIdx += 1) {
    const rawCells = Array.isArray(sourceRows[rowIdx]) ? (sourceRows[rowIdx] as unknown[]) : [];
    if (rawCells.length === 0) continue;
    const isHeaderRow = hasHeader && rowIdx === 0;
    const cells: TableCell[] = [];
    for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
      const cellVal = rawCells[colIdx];
      const cellObj = asObject(cellVal) ?? { text: typeof cellVal === 'string' ? cellVal : '' };
      cells.push(tableCell({
        widthTwips: columnWidths[colIdx] ?? colWidth,
        ...(isHeaderRow ? { fill: 'F4F4F5' } : {}),
        margins: { top: 80, bottom: 80, left: 110, right: 110 },
        children: [renderRichParagraph(cellObj, { size: 20, bold: isHeaderRow, color: '18181B' }, { spacing: atLeastSpacing(280, 0) })],
      }));
    }
    rows.push(new TableRow({ tableHeader: isHeaderRow, cantSplit: true, children: cells }));
  }

  if (rows.length > 0) {
    out.push(fixedTable({ widthTwips, columnWidths, borders: gridTableBorders(solidBorder(6, 'D4D4D8')), rows }));
    out.push(spacerParagraph(80));
  }
  return out;
}

function listParagraph(children: RichChild[], depth: number, isOrdered: boolean, getInstance: () => number): Paragraph {
  return new Paragraph({
    numbering: isOrdered
      ? { reference: ORDERED_LIST_REF, level: depth, instance: getInstance() }
      : { reference: BULLET_LIST_REF, level: depth },
    spacing: atLeastSpacing(320, 70),
    children,
  });
}

export function renderListBlock(block: JsonObject, allocateOrderedInstance: () => number): Paragraph[] {
  const richItems = field(block, 'richItems');
  const orderedTop = boolField(block, 'ordered');
  const out: Paragraph[] = [];
  let orderedInstance: number | null = null;
  const ensureInstance = (): number => (orderedInstance ??= allocateOrderedInstance());
  const itemRun = { size: 22, color: '18181B' } as const;

  if (Array.isArray(richItems) && richItems.length > 0) {
    for (const rawItem of richItems) {
      const item = asObject(rawItem);
      if (item === null) continue;
      const depth = typeof item.depth === 'number' && item.depth >= 0 ? Math.min(5, Math.trunc(item.depth)) : 0;
      const runs = field(item, 'runs');
      const bodyChildren = Array.isArray(runs) && runs.length > 0
        ? buildRunsChildren(runs, itemRun)
        : buildFallbackInlineChildren(strField(item, 'text'), itemRun);

      if (item.checked === true || item.checked === false) {
        out.push(new Paragraph({
          indent: { left: 360 * (depth + 1), hanging: 260 },
          spacing: atLeastSpacing(320, 70),
          children: [bodyRun(item.checked ? '☑ ' : '☐ ', { size: 22, color: '3F3F46' }), ...bodyChildren],
        }));
      } else {
        out.push(listParagraph(bodyChildren, depth, item.ordered === true, ensureInstance));
      }
    }
    return out;
  }

  for (const rawItem of arrayField(block, 'items')) {
    const rawStr = typeof rawItem === 'string' ? rawItem : '';
    const depth = Math.min(5, Math.floor((rawStr.match(/^ +/)?.[0].length ?? 0) / 4));
    const trimmed = rawStr.trim().replace(/^–\s+/, '');
    out.push(listParagraph(buildFallbackInlineChildren(trimmed, itemRun), depth, depth === 0 && orderedTop, ensureInstance));
  }
  return out;
}

function renderParagraphBlock(block: JsonObject, widthTwips: number): DocElement[] {
  const role = strField(block, 'role');
  if (role === 'note') {
    return [
      singleBoxTable({
        widthTwips,
        fill: 'FAFAFA',
        borders: leftAccentBorders(18, 'A1A1AA'),
        margins: { top: 80, bottom: 80, left: 180, right: 120 },
        children: [renderRichParagraph(block, { size: 21, color: '3F3F46', italics: true }, { spacing: atLeastSpacing(320, 0) })],
      }),
      spacerParagraph(80),
    ];
  }
  if (role === 'caption') {
    return [renderRichParagraph(block, { size: 19, italics: true, color: '52525B' }, { alignment: AlignmentType.CENTER, spacing: { after: 120 } })];
  }
  return [renderRichParagraph(block, { size: 22, color: '18181B', bold: boolField(block, 'bold') })];
}

export async function renderFlowBlocks(
  blocks: unknown[],
  widthTwips: number,
  isEnglish: boolean,
  writer: Pick<NativeOfficeWriter, 'generateDocx'>,
  allocateOrderedInstance: () => number,
): Promise<DocElement[]> {
  const children: DocElement[] = [];
  for (const raw of blocks) {
    const block = asObject(raw);
    if (block === null) continue;
    switch (strField(block, 'type')) {
      case 'heading': {
        const rawLevel = field(block, 'level');
        const level = typeof rawLevel === 'number' && Number.isFinite(rawLevel)
          ? Math.min(6, Math.max(1, Math.trunc(rawLevel))) : 1;
        children.push(renderRichParagraph(
          block,
          { bold: true, size: HEADING_SIZES[level] ?? 22, color: '09090B' },
          { style: `Heading${level}`, keepNext: true, spacing: atLeastSpacing(320, 90, level <= 2 ? 220 : 160) },
        ));
        break;
      }
      case 'paragraph':
        children.push(...renderParagraphBlock(block, widthTwips));
        break;
      case 'callout':
        children.push(renderCalloutTable(block, widthTwips, isEnglish), spacerParagraph(90));
        break;
      case 'list':
        children.push(...renderListBlock(block, allocateOrderedInstance));
        break;
      case 'table':
        children.push(...renderDataTable(block, widthTwips));
        break;
      case 'code':
        children.push(renderCodeTable(block, widthTwips), spacerParagraph(90));
        break;
      case 'math': {
        const latex = strField(block, 'text').trim();
        if (latex !== '') {
          children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 120 }, children: [latexToOmMl(latex)] }));
        }
        break;
      }
      case 'image':
        children.push(...(await renderImageBlock(block, widthTwips, writer)));
        break;
      case 'pagebreak':
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;
      default:
        if (strField(block, 'text') !== '') children.push(renderRichParagraph(block, { size: 22, color: '18181B' }));
    }
  }
  return children;
}
