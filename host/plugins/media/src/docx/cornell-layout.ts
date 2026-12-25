/**
 * Academic Cornell Handout two-column (Cues/Questions + Notes) grid, cue extraction,
 * page segmentation, and ruled Summary box rendering.
 */
import { PageBreak, Paragraph, Table, TableRow } from 'docx';
import type { NativeOfficeWriter } from '../../../../platform/native/office/api.ts';
import { asObject, field, sanitizedStrField, strField, type DocElement, type JsonObject } from './spec-utils.ts';
import {
  atLeastSpacing, bodyRun, buildTitleHeaderBlocks, fixedTable, singleBoxTable, solidBorder,
  spacerParagraph, tableCell, uniformBoxBorders,
} from './styles.ts';
import { renderRichParagraph } from './inline-math.ts';
import { renderFlowBlocks } from './blocks.ts';

export interface CornellSection {
  cueHeading: string;
  cueHeadingBlock: JsonObject | null;
  blocks: JsonObject[];
}

export interface CornellLabels {
  cuesHeader: string;
  notesHeader: string;
  summaryHeader: string;
  summaryPrompt: string;
}

const CORNELL_TOTAL_W = 9386; // A4 11906 - 2 * 1260 twips (~165.5mm)
const CORNELL_CUE_COL_W = 2440; // ~26%
const CORNELL_NOTES_COL_W = CORNELL_TOTAL_W - CORNELL_CUE_COL_W; // 6946 twips (~74%)
const CORNELL_NOTES_INNER_W = CORNELL_NOTES_COL_W - 320;
const MAX_CUE_TERMS = 5;

/** Extract concise cue terms (bold/highlighted/wikilink phrases) from a Cornell section's blocks. */
export function extractSectionCueTerms(sectionBlocks: JsonObject[]): string[] {
  const seen = new Set<string>();
  const cues: string[] = [];
  const pushCue = (term: string): void => {
    if (term.length >= 2 && term.length <= 48 && !seen.has(term) && cues.length < MAX_CUE_TERMS) {
      seen.add(term);
      cues.push(term);
    }
  };
  const scanRuns = (runs: unknown[]) => {
    for (const raw of runs) {
      const r = asObject(raw);
      if (r === null) continue;
      if (r.bold === true || r.highlight === true || typeof r.wikilink === 'string') {
        const label = strField(r, 'text').trim();
        const wl = strField(r, 'wikilink').trim();
        pushCue(wl !== '' && wl !== label ? `${label} (${wl})` : label);
        if (cues.length >= MAX_CUE_TERMS) return;
      }
    }
  };

  for (const b of sectionBlocks) {
    if (cues.length >= MAX_CUE_TERMS) break;
    if (b.type === 'callout') {
      const calloutTitle = strField(b, 'title').trim();
      if (calloutTitle && !seen.has(calloutTitle)) { seen.add(calloutTitle); cues.push(calloutTitle); }
    }
    const runs = field(b, 'runs');
    if (Array.isArray(runs)) scanRuns(runs);
    const richItems = field(b, 'richItems');
    if (Array.isArray(richItems)) {
      for (const item of richItems) {
        const itemRuns = field(item, 'runs');
        if (Array.isArray(itemRuns)) scanRuns(itemRuns);
        if (cues.length >= MAX_CUE_TERMS) break;
      }
    }
  }
  return cues.slice(0, MAX_CUE_TERMS);
}

/** Group raw blocks into segments separated by explicit `pagebreak` blocks. */
export function splitCornellPageSegments(rawBlocks: unknown[]): JsonObject[][] {
  let currentSeg: JsonObject[] = [];
  const pageSegments: JsonObject[][] = [currentSeg];
  for (const raw of rawBlocks) {
    const b = asObject(raw);
    if (b === null) continue;
    if (b.type === 'pagebreak') { currentSeg = []; pageSegments.push(currentSeg); }
    else currentSeg.push(b);
  }
  return pageSegments;
}

/** Split a page segment's blocks into Cornell rows anchored on level-1 headings. */
export function groupCornellSections(segBlocks: JsonObject[]): CornellSection[] {
  const sections: CornellSection[] = [];
  let currentSec: CornellSection | null = null;
  for (const b of segBlocks) {
    if (b.type === 'heading' && field(b, 'level') === 1) {
      currentSec = { cueHeading: sanitizedStrField(b, 'text'), cueHeadingBlock: b, blocks: [] };
      sections.push(currentSec);
    } else {
      if (currentSec === null) {
        currentSec = { cueHeading: '', cueHeadingBlock: null, blocks: [] };
        sections.push(currentSec);
      }
      currentSec.blocks.push(b);
    }
  }
  return sections;
}

function buildCueColumnChildren(sec: CornellSection): Paragraph[] {
  const cueChildren: Paragraph[] = [];
  const cueHeadingRuns = sec.cueHeadingBlock !== null ? field(sec.cueHeadingBlock, 'runs') : undefined;
  const hasRichCueRuns = sec.cueHeadingBlock !== null && Array.isArray(cueHeadingRuns) && cueHeadingRuns.length > 0;

  if (sec.cueHeading !== '' || hasRichCueRuns) {
    cueChildren.push(hasRichCueRuns
      ? renderRichParagraph(sec.cueHeadingBlock!, { bold: true, size: 21, color: '0F172A' }, { spacing: atLeastSpacing(300, 80) })
      : new Paragraph({ spacing: atLeastSpacing(300, 80), children: [bodyRun(sec.cueHeading, { bold: true, size: 21, color: '0F172A' })] }));
  }

  for (const term of extractSectionCueTerms(sec.blocks)) {
    if (term === sec.cueHeading) continue;
    cueChildren.push(new Paragraph({
      indent: { left: 180, hanging: 140 },
      spacing: atLeastSpacing(270, 50),
      children: [bodyRun('• ', { size: 19, color: '64748B' }), bodyRun(term, { size: 19, color: '334155' })],
    }));
  }

  return cueChildren.length > 0 ? cueChildren : [spacerParagraph(120)];
}

export function buildCornellGridTable(
  headerCues: string,
  headerNotes: string,
  sections: CornellSection[],
  renderedSectionNotes: DocElement[][],
  cueColW: number,
  notesColW: number,
): Table {
  const outerBorder = solidBorder(8, 'CBD5E1');
  const headerCell = (text: string, widthTwips: number, left: number, right: number) => tableCell({
    widthTwips,
    fill: 'F1F5F9',
    margins: { top: 100, bottom: 100, left, right },
    children: [new Paragraph({ spacing: { after: 0 }, children: [bodyRun(text, { bold: true, size: 20, color: '334155' })] })],
  });

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: [headerCell(headerCues, cueColW, 140, 120), headerCell(headerNotes, notesColW, 180, 140)],
  });

  const bodyRows = sections.map((sec, idx) => {
    const notesChildren = renderedSectionNotes[idx] ?? [];
    return new TableRow({
      children: [
        tableCell({ widthTwips: cueColW, fill: 'FAFAFA', margins: { top: 140, bottom: 140, left: 140, right: 120 }, children: buildCueColumnChildren(sec) }),
        tableCell({ widthTwips: notesColW, margins: { top: 140, bottom: 140, left: 180, right: 140 }, children: notesChildren.length > 0 ? notesChildren : [new Paragraph({ children: [] })] }),
      ],
    });
  });

  return fixedTable({
    widthTwips: cueColW + notesColW,
    columnWidths: [cueColW, notesColW],
    borders: {
      top: outerBorder, bottom: outerBorder, left: outerBorder, right: outerBorder,
      insideHorizontal: solidBorder(6, 'E2E8F0'), insideVertical: solidBorder(8, '94A3B8'),
    },
    rows: [headerRow, ...bodyRows],
  });
}

export function buildCornellSummaryTable(summaryHeader: string, summaryPrompt: string, totalW: number): Table {
  const ruledLine = solidBorder(4, 'E2E8F0');
  return singleBoxTable({
    widthTwips: totalW,
    fill: 'F8FAFC',
    borders: uniformBoxBorders(solidBorder(10, '64748B')),
    margins: { top: 130, bottom: 140, left: 180, right: 180 },
    cantSplit: true,
    children: [
      new Paragraph({ keepNext: true, spacing: { after: 50 }, children: [bodyRun(summaryHeader, { bold: true, size: 21, color: '0F172A' })] }),
      new Paragraph({ keepNext: true, spacing: { after: 100 }, children: [bodyRun(summaryPrompt, { italics: true, size: 18, color: '64748B' })] }),
      ...[60, 60, 20].map((after) => new Paragraph({ border: { bottom: ruledLine }, spacing: { before: 180, after }, children: [] })),
    ],
  });
}

export async function renderCornellLayout(options: {
  title: string; subtitle: string; date: string; rawBlocks: unknown[];
  labels: CornellLabels; isEnglish: boolean;
  writer: Pick<NativeOfficeWriter, 'generateDocx'>;
  allocateOrderedInstance: () => number;
}): Promise<DocElement[]> {
  const { title, subtitle, date, rawBlocks, labels, isEnglish, writer, allocateOrderedInstance } = options;
  const children: DocElement[] = [...buildTitleHeaderBlocks({ title, subtitle, date, variant: 'cornell' })];
  const pageSegments = splitCornellPageSegments(rawBlocks);

  for (let segIdx = 0; segIdx < pageSegments.length; segIdx += 1) {
    const segBlocks = pageSegments[segIdx] ?? [];
    if (segIdx > 0) children.push(new Paragraph({ children: [new PageBreak()] }));
    if (segBlocks.length === 0) continue;

    const sections = groupCornellSections(segBlocks);
    const renderedSectionNotes: DocElement[][] = [];
    for (const sec of sections) {
      renderedSectionNotes.push(await renderFlowBlocks(sec.blocks, CORNELL_NOTES_INNER_W, isEnglish, writer, allocateOrderedInstance));
    }
    children.push(
      buildCornellGridTable(labels.cuesHeader, labels.notesHeader, sections, renderedSectionNotes, CORNELL_CUE_COL_W, CORNELL_NOTES_COL_W),
      spacerParagraph(140),
    );
  }

  children.push(buildCornellSummaryTable(labels.summaryHeader, labels.summaryPrompt, CORNELL_TOTAL_W));
  return children;
}
