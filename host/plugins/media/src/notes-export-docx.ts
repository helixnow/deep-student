/**
 * `src-tauri/src/cmd/handout.rs:144-187 notes_export_docx` + v2 Lossless Rich-Text & Cornell Handout renderer.
 *
 * - Legacy v1 specs (used by Rust equivalence fixtures and raw `template: 'handout'` official tests)
 *   delegate directly to `nativeOfficeWriter.generateDocx` for 100% byte-level compatibility.
 * - v2 specs (`formatVersion === 2` / `layout === 'cornell'` / rich runs & callout blocks) render
 *   lossless inline formatting (bold, italic, strike, shaded inline code, highlight, hyperlinks,
 *   wikilinks, native OMML math), semantic Callouts, multi-line code blocks, rich tables/lists,
 *   and the academic Cornell Handout two-column Cues/Notes + Summary layout.
 */
import { Packer } from 'docx';
import { CommandError } from '../../../kernel/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type { NativeOfficeWriter } from '../../../platform/native/office/api.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import {
  arrayField, asObject, field, isRichV2Spec, sanitizedStrField, strField,
  type DocElement, type JsonObject, type NotesExportDocxDeps,
} from './docx/spec-utils.ts';
import {
  buildDocxDocument, buildTitleHeaderBlocks, CORNELL_PAGE_MARGIN, STANDARD_PAGE_MARGIN,
} from './docx/styles.ts';
import { resolveNoteImages } from './docx/media-embed.ts';
import { renderFlowBlocks } from './docx/blocks.ts';
import { renderCornellLayout, type CornellLabels } from './docx/cornell-layout.ts';

export { sanitizeXml10Text, type NotesExportDocxDeps } from './docx/spec-utils.ts';
export { extractFirstPngFromDocxZip, resolveNoteImages } from './docx/media-embed.ts';

const STANDARD_CONTENT_W = 8504; // A4 11906 - 2 * 1701 twips

interface ResolvedExportLabels extends CornellLabels {
  footerTemplate: string;
}

function resolveExportLabels(specObj: JsonObject, isEnglish: boolean): ResolvedExportLabels {
  const labels = asObject(field(specObj, 'labels'));
  return {
    cuesHeader: strField(labels, 'cornellCuesHeader') || (isEnglish ? 'Cues & Questions' : '线索与疑问'),
    notesHeader: strField(labels, 'cornellNotesHeader') || (isEnglish ? 'Lecture & Study Notes' : '课堂与精读笔记'),
    summaryHeader: strField(labels, 'cornellSummaryHeader') || (isEnglish ? 'Key Summary & Review' : '核心总结与复盘'),
    summaryPrompt: strField(labels, 'cornellSummaryPrompt')
      || (isEnglish
        ? 'Summarize the core takeaways, edge cases, and open questions in your own words:'
        : '用自己的话概括本节主线、易错边界与待巩固问题：'),
    footerTemplate: strField(labels, 'pageFooterTemplate') || (isEnglish ? 'Page {{current}}' : '第 {{current}} 页'),
  };
}

async function generateRichDocxV2(
  specObj: JsonObject,
  writer: Pick<NativeOfficeWriter, 'generateDocx'>,
): Promise<Uint8Array> {
  const isEnglish = (strField(specObj, 'locale') || 'zh-CN').toLowerCase().startsWith('en');
  const isCornell = strField(specObj, 'layout') === 'cornell';
  const labels = resolveExportLabels(specObj, isEnglish);
  const title = sanitizedStrField(specObj, 'title');
  const subtitle = sanitizedStrField(specObj, 'subtitle');
  const date = sanitizedStrField(specObj, 'date');
  const rawBlocks = arrayField(specObj, 'blocks');

  let nextOrderedListInstance = 0;
  const allocateOrderedInstance = (): number => { nextOrderedListInstance += 1; return nextOrderedListInstance; };

  const children: DocElement[] = isCornell
    ? await renderCornellLayout({ title, subtitle, date, rawBlocks, labels, isEnglish, writer, allocateOrderedInstance })
    : [
        ...buildTitleHeaderBlocks({ title, subtitle, date, variant: 'standard' }),
        ...(await renderFlowBlocks(rawBlocks, STANDARD_CONTENT_W, isEnglish, writer, allocateOrderedInstance)),
      ];

  const doc = buildDocxDocument({
    children,
    pageMargin: isCornell ? CORNELL_PAGE_MARGIN : STANDARD_PAGE_MARGIN,
    footerTemplate: labels.footerTemplate,
  });
  return new Uint8Array(await Packer.toArrayBuffer(doc));
}

/** Returns the DOCX bytes as standard base64. */
export async function notesExportDocx(spec: unknown, deps: NotesExportDocxDeps): Promise<string> {
  // Rust takes `mut spec` by value; never mutate the caller's object.
  const owned: unknown = spec === undefined ? null : structuredClone(spec);
  await resolveNoteImages(owned, deps);
  const writer = deps.writer();
  let bytes: Uint8Array;
  try {
    bytes = isRichV2Spec(owned)
      ? await generateRichDocxV2(owned as JsonObject, writer)
      : await writer.generateDocx(owned);
  } catch (error) {
    // handout.rs:183-187: ParsingError → AppError::internal(e.to_string()).
    throw new CommandError(AppError.internal(error instanceof Error ? error.message : String(error)));
  }
  return toBase64(bytes);
}
