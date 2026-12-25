/**
 * Shared OOXML typography, palette, border/shading/table builders, numbering,
 * footer, title headers, and A4 Document assembly for DOCX note exports.
 */
import {
  AlignmentType, BorderStyle, Document, Footer, LevelFormat, LineRuleType, PageNumber, Paragraph,
  ShadingType, Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType,
  type IBorderOptions, type INumberingOptions, type IRunOptions, type IShadingAttributesProperties,
  type ISpacingProperties, type ITableBordersOptions, type ITableCellOptions,
} from 'docx';
import { sanitizeXml10Text, type DocElement } from './spec-utils.ts';

export interface PageMarginSpec {
  top: number; bottom: number; left: number; right: number; header: number; footer: number; gutter: number;
}

export interface CalloutPaletteEntry {
  readonly border: string;
  readonly fill: string;
  readonly titleColor: string;
}

export const A4_PAGE_SIZE = { width: 11906, height: 16838 } as const;
export const CORNELL_PAGE_MARGIN: PageMarginSpec = {
  top: 1440, bottom: 1440, left: 1260, right: 1260, header: 720, footer: 840, gutter: 0,
};
export const STANDARD_PAGE_MARGIN: PageMarginSpec = {
  top: 1800, bottom: 1701, left: 1701, right: 1701, header: 851, footer: 992, gutter: 0,
};

export const BODY_FONT: IRunOptions['font'] = {
  ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: 'PingFang SC', cs: 'Calibri',
};
export const CODE_FONT: IRunOptions['font'] = {
  ascii: 'Consolas', hAnsi: 'Consolas', eastAsia: 'PingFang SC', cs: 'Consolas',
};

export const DEFAULT_CALLOUT_PALETTE: CalloutPaletteEntry = {
  border: '2563EB', fill: 'EFF6FF', titleColor: '1E40AF',
};
export const CALLOUT_PALETTE: Readonly<Record<string, CalloutPaletteEntry>> = {
  note: DEFAULT_CALLOUT_PALETTE,
  tip: { border: '059669', fill: 'ECFDF5', titleColor: '065F46' },
  important: { border: '7C3AED', fill: 'F5F3FF', titleColor: '5B21B6' },
  warning: { border: 'D97706', fill: 'FFFBEB', titleColor: '92400E' },
  caution: { border: 'DC2626', fill: 'FEF2F2', titleColor: '991B1B' },
};

export const HEADING_SIZES: Readonly<Record<number, number>> = { 1: 34, 2: 29, 3: 25, 4: 23, 5: 22, 6: 21 };
export const NONE_BORDER: IBorderOptions = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
export const BULLET_LIST_REF = 'ds-bullet-list';
export const ORDERED_LIST_REF = 'ds-ordered-list';

export function safeTextRun(options: IRunOptions): TextRun {
  return typeof options.text === 'string'
    ? new TextRun({ ...options, text: sanitizeXml10Text(options.text) })
    : new TextRun(options);
}

export function bodyRun(text: string, options: Omit<IRunOptions, 'text' | 'font'> = {}): TextRun {
  return safeTextRun({ text, font: BODY_FONT, ...options });
}

export function codeRun(text: string, options: Omit<IRunOptions, 'text' | 'font'> = {}): TextRun {
  return safeTextRun({ text, font: CODE_FONT, ...options });
}

export function clearShading(fill: string): IShadingAttributesProperties {
  return { type: ShadingType.CLEAR, color: 'auto', fill };
}

export function solidBorder(size: number, color: string, space?: number): IBorderOptions {
  return space !== undefined
    ? { style: BorderStyle.SINGLE, size, color, space }
    : { style: BorderStyle.SINGLE, size, color };
}

export function uniformBoxBorders(border: IBorderOptions): ITableBordersOptions {
  return { top: border, bottom: border, left: border, right: border, insideHorizontal: NONE_BORDER, insideVertical: NONE_BORDER };
}

export function gridTableBorders(border: IBorderOptions): ITableBordersOptions {
  return { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
}

export function leftAccentBorders(size: number, color: string): ITableBordersOptions {
  return {
    top: NONE_BORDER, bottom: NONE_BORDER, right: NONE_BORDER,
    insideHorizontal: NONE_BORDER, insideVertical: NONE_BORDER, left: solidBorder(size, color),
  };
}

export function atLeastSpacing(line: number, after: number, before?: number): ISpacingProperties {
  return before !== undefined
    ? { before, after, line, lineRule: LineRuleType.AT_LEAST }
    : { after, line, lineRule: LineRuleType.AT_LEAST };
}

export function spacerParagraph(after: number): Paragraph {
  return new Paragraph({ spacing: { after }, children: [] });
}

export function tableCell(options: {
  widthTwips: number;
  fill?: string;
  margins: ITableCellOptions['margins'];
  children: DocElement[];
}): TableCell {
  return new TableCell({
    width: { size: options.widthTwips, type: WidthType.DXA },
    ...(options.fill !== undefined ? { shading: clearShading(options.fill) } : {}),
    margins: options.margins,
    children: options.children,
  });
}

export function fixedTable(options: {
  widthTwips: number;
  columnWidths: number[];
  borders: ITableBordersOptions;
  rows: TableRow[];
}): Table {
  return new Table({
    width: { size: options.widthTwips, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: options.columnWidths,
    borders: options.borders,
    rows: options.rows,
  });
}

export interface SingleBoxTableOptions {
  widthTwips: number;
  fill: string;
  borders: ITableBordersOptions;
  margins: ITableCellOptions['margins'];
  children: Paragraph[];
  cantSplit?: boolean;
}

export function singleBoxTable(options: SingleBoxTableOptions): Table {
  return fixedTable({
    widthTwips: options.widthTwips,
    columnWidths: [options.widthTwips],
    borders: options.borders,
    rows: [
      new TableRow({
        ...(options.cantSplit ? { cantSplit: true } : {}),
        children: [tableCell({ widthTwips: options.widthTwips, fill: options.fill, margins: options.margins, children: options.children })],
      }),
    ],
  });
}

export function buildDocumentNumbering(): INumberingOptions {
  const bulletGlyphs = ['\u2022', '\u25E6', '\u25AA', '\u2022', '\u25E6', '\u25AA'];
  const orderedFormats = [
    LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN,
    LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN,
  ];
  const levelStyle = (level: number) => ({
    paragraph: { indent: { left: 360 * (level + 1), hanging: 260 } },
    run: { font: BODY_FONT, size: 22, color: '3F3F46' },
  });
  return {
    config: [
      {
        reference: BULLET_LIST_REF,
        levels: bulletGlyphs.map((glyph, level) => ({
          level, format: LevelFormat.BULLET, text: glyph, alignment: AlignmentType.LEFT, style: levelStyle(level),
        })),
      },
      {
        reference: ORDERED_LIST_REF,
        levels: orderedFormats.map((format, level) => ({
          level, format, text: `%${level + 1}.`, alignment: AlignmentType.LEFT, style: levelStyle(level),
        })),
      },
    ],
  };
}

export function buildPageFooter(template: string): Footer {
  const parts = template.split('{{current}}');
  const prefix = parts[0] ?? '';
  const suffix = parts.length > 1 ? parts.slice(1).join('') : '';
  const style = { size: 18, color: '71717A' } as const;
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          ...(prefix ? [bodyRun(prefix, style)] : []),
          safeTextRun({ children: [PageNumber.CURRENT], font: BODY_FONT, ...style }),
          ...(suffix ? [bodyRun(suffix, style)] : []),
        ],
      }),
    ],
  });
}

export function buildTitleHeaderBlocks(options: {
  title: string; subtitle: string; date: string; variant: 'cornell' | 'standard';
}): Paragraph[] {
  const { title, subtitle, date, variant } = options;
  const paragraphs: Paragraph[] = [];
  const hasMeta = subtitle !== '' || date !== '';
  const metaLine = [subtitle, date].filter(Boolean).join('  ·  ');
  const isCornell = variant === 'cornell';
  const ruleBottom = isCornell ? { bottom: solidBorder(12, '0F172A', 6) } : undefined;

  if (title !== '') {
    paragraphs.push(new Paragraph({
      style: isCornell ? 'Title' : 'Heading1',
      keepNext: true,
      spacing: { before: isCornell ? 40 : 80, after: hasMeta ? 60 : (isCornell ? 160 : 200) },
      border: hasMeta ? undefined : ruleBottom,
      children: [bodyRun(title, { bold: true, size: isCornell ? 38 : 44, color: isCornell ? '0F172A' : '09090B' })],
    }));
  }
  if (metaLine !== '') {
    paragraphs.push(new Paragraph({
      ...(isCornell ? { keepNext: true, border: ruleBottom } : {}),
      spacing: { after: 180 },
      children: [bodyRun(metaLine, { size: 20, color: isCornell ? '475569' : '52525B' })],
    }));
  }
  return paragraphs;
}

export function buildDocxDocument(options: {
  children: DocElement[]; pageMargin: PageMarginSpec; footerTemplate: string;
}): Document {
  return new Document({
    numbering: buildDocumentNumbering(),
    sections: [{
      properties: { page: { size: A4_PAGE_SIZE, margin: options.pageMargin } },
      footers: { default: buildPageFooter(options.footerTemplate) },
      children: options.children,
    }],
  });
}
