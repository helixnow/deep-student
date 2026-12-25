/**
 * Pure unit tests for the decomposed `host/plugins/media/src/docx/` modules:
 * spec parsing/sanitization, typography/table/document styles, inline runs & OMML math,
 * block renderers (callouts/code/tables/lists), Cornell layout, and image embedding.
 */
import { deflateRawSync } from 'node:zlib';
import { Packer } from 'docx';
import { describe, expect, it } from 'vitest';
import {
  arrayField,
  asObject,
  boolField,
  errorText,
  field,
  isRichV2Spec,
  sanitizedStrField,
  sanitizeXml10Text,
  strField,
  type DocElement,
} from '../src/docx/spec-utils.ts';
import {
  buildDocxDocument,
  buildDocumentNumbering,
  buildPageFooter,
  buildTitleHeaderBlocks,
  clearShading,
  CORNELL_PAGE_MARGIN,
  gridTableBorders,
  leftAccentBorders,
  safeTextRun,
  singleBoxTable,
  solidBorder,
  STANDARD_PAGE_MARGIN,
  uniformBoxBorders,
} from '../src/docx/styles.ts';
import {
  buildFallbackInlineChildren,
  buildRunsChildren,
  latexToOmMl,
  renderRichParagraph,
} from '../src/docx/inline-math.ts';
import {
  renderCalloutTable,
  renderCodeTable,
  renderDataTable,
  renderFlowBlocks,
  renderListBlock,
} from '../src/docx/blocks.ts';
import {
  buildCornellGridTable,
  buildCornellSummaryTable,
  extractSectionCueTerms,
  groupCornellSections,
  renderCornellLayout,
  splitCornellPageSegments,
} from '../src/docx/cornell-layout.ts';
import {
  extractFirstPngFromDocxZip,
  renderImageBlock,
  resolveNoteImages,
} from '../src/docx/media-embed.ts';
import { readZipEntries } from '../src/zip.ts';
import { encodePngRgba } from './helpers/png.ts';

async function packToXml(
  children: DocElement[],
  options: { footerTemplate?: string; cornell?: boolean } = {},
): Promise<{ docXml: string; footerXml: string; numberingXml: string }> {
  const doc = buildDocxDocument({
    children,
    pageMargin: options.cornell ? CORNELL_PAGE_MARGIN : STANDARD_PAGE_MARGIN,
    footerTemplate: options.footerTemplate ?? 'Page {{current}}',
  });
  const buf = Buffer.from(await Packer.toArrayBuffer(doc));
  const entries = readZipEntries(buf)!;
  const docXml = entries.find((e) => e.name === 'word/document.xml')?.bytes.toString('utf8') ?? '';
  const footerXml = entries.find((e) => e.name.startsWith('word/footer'))?.bytes.toString('utf8') ?? '';
  const numberingXml = entries.find((e) => e.name === 'word/numbering.xml')?.bytes.toString('utf8') ?? '';
  return { docXml, footerXml, numberingXml };
}

function buildMinimalZip(entryName: string, payload: Uint8Array, deflate = false): Uint8Array {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const method = deflate ? 8 : 0;
  const compressed = deflate ? deflateRawSync(payload) : Buffer.from(payload);

  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x0403_4b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(payload.byteLength, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const centralOffset = local.length + compressed.length;
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x0201_4b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(payload.byteLength, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x0605_4b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  return new Uint8Array(Buffer.concat([local, compressed, central, eocd]));
}

describe('docx/spec-utils', () => {
  it('reads typed object fields safely and ignores inherited properties and non-objects', () => {
    expect(asObject(null)).toBeNull();
    expect(asObject([1, 2])).toBeNull();
    expect(asObject('str')).toBeNull();
    expect(field({ a: 1 }, 'a')).toBe(1);
    expect(field({ a: 1 }, 'toString')).toBeUndefined();
    expect(strField({ s: 'hi', n: 42 }, 's')).toBe('hi');
    expect(strField({ n: 42 }, 'n')).toBe('');
    expect(boolField({ ok: true, s: 'true' }, 'ok')).toBe(true);
    expect(boolField({ s: 'true' }, 's')).toBe(false);
    expect(arrayField({ xs: [1, 2] }, 'xs')).toEqual([1, 2]);
    expect(arrayField({ xs: 'nope' }, 'xs')).toEqual([]);
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText(123)).toBe('123');
    expect(sanitizedStrField({ t: '  hi\u0000\tthere  ' }, 't')).toBe('hi there');
  });

  it('sanitizes XML 1.0 control chars, non-characters, and lone surrogates while keeping astral pairs', () => {
    expect(sanitizeXml10Text('a\tb\nc\rd\u0000e\u007ff\ufffeg\uffff')).toBe('a b c defg');
    expect(sanitizeXml10Text('x\ud800y\udfffz\ud83d\ude00!')).toBe('xyz😀!');
  });

  it('detects v2 specs across version, layout, and rich block markers', () => {
    expect(isRichV2Spec(null)).toBe(false);
    expect(isRichV2Spec({ title: 'legacy', blocks: [{ type: 'paragraph', text: 'plain' }] })).toBe(false);
    expect(isRichV2Spec({ formatVersion: 2 })).toBe(true);
    expect(isRichV2Spec({ layout: 'cornell' })).toBe(true);
    expect(isRichV2Spec({ layout: 'standard' })).toBe(true);
    expect(isRichV2Spec({ blocks: [{ type: 'callout', title: 'Tip' }] })).toBe(true);
    expect(isRichV2Spec({ blocks: [{ type: 'paragraph', runs: [] }] })).toBe(true);
    expect(isRichV2Spec({ blocks: [{ type: 'list', richItems: [] }] })).toBe(true);
    expect(isRichV2Spec({ blocks: [{ type: 'table', richRows: [] }] })).toBe(true);
  });
});

describe('docx/styles', () => {
  it('builds consistent shading, borders, numbering, footers, and title headers', async () => {
    expect(clearShading('F4F4F5')).toEqual({ type: 'clear', color: 'auto', fill: 'F4F4F5' });
    expect(solidBorder(8, 'CBD5E1')).toMatchObject({ size: 8, color: 'CBD5E1' });
    expect(solidBorder(12, '0F172A', 6)).toMatchObject({ size: 12, color: '0F172A', space: 6 });
    expect(uniformBoxBorders(solidBorder(6, 'E4E4E7')).insideHorizontal).toMatchObject({ size: 0 });
    expect(gridTableBorders(solidBorder(6, 'D4D4D8')).insideVertical).toMatchObject({ color: 'D4D4D8' });
    expect(leftAccentBorders(24, '2563EB').left).toMatchObject({ size: 24, color: '2563EB' });

    const numbering = buildDocumentNumbering();
    expect(numbering.config).toHaveLength(2);
    expect(numbering.config[0]!.levels).toHaveLength(6);
    expect(numbering.config[1]!.levels).toHaveLength(6);
    expect(buildPageFooter('Page {{current}} of doc')).toBeDefined();

    const cornellHeader = buildTitleHeaderBlocks({
      title: 'Linear Algebra',
      subtitle: 'Week 3',
      date: '2026-12-01',
      variant: 'cornell',
    });
    const standardHeader = buildTitleHeaderBlocks({
      title: 'Standard Doc',
      subtitle: '',
      date: '',
      variant: 'standard',
    });
    const box = singleBoxTable({
      widthTwips: 6000,
      fill: 'FAFAFA',
      borders: leftAccentBorders(18, 'A1A1AA'),
      margins: { top: 80, bottom: 80, left: 160, right: 120 },
      children: [renderRichParagraph({ text: 'boxed' })],
      cantSplit: true,
    });

    const { docXml, footerXml } = await packToXml([...cornellHeader, ...standardHeader, box], {
      footerTemplate: '第 {{current}} 页 / 共多页',
      cornell: true,
    });
    expect(docXml).toContain('Linear Algebra');
    expect(docXml).toContain('Week 3  ·  2026-12-01');
    expect(docXml).toContain('Standard Doc');
    expect(docXml).toContain('boxed');
    expect(footerXml).toContain('第 ');
    expect(footerXml).toContain('PAGE');
    expect(footerXml).toContain(' 页 / 共多页');
    expect(safeTextRun({ text: 'ok\u0000' })).toBeDefined();
  });
});

describe('docx/inline-math', () => {
  it('converts TeX expressions including Greek aliases and falls back safely on malformed LaTeX', async () => {
    const valid = latexToOmMl('\\operatorname{tr}(\\Alpha) + x^2');
    const fallback = latexToOmMl('\\left( unclosed');
    const p1 = renderRichParagraph({
      text: 'See [Paper](https://example.org/p?a=1&b=2) and $E = mc^2$ plus $$a^2+b^2=c^2$$ and $ $.',
    });
    const p2 = renderRichParagraph({
      runs: [
        { text: 'bold', bold: true },
        { text: 'code', code: true },
        { text: 'mark', highlight: true },
        { text: 'wiki', wikilink: 'TopicA' },
        { text: 'ext', link: 'https://example.com/path' },
        { text: 'unsafe', link: 'javascript:alert(1)' },
        { break: true },
        { text: '\\Alpha + \\beta', math: true },
      ],
    });

    expect(valid).toBeDefined();
    expect(fallback).toBeDefined();
    expect(buildFallbackInlineChildren('', {})).toHaveLength(1);
    expect(buildRunsChildren([], {})).toHaveLength(1);

    const { docXml } = await packToXml([p1, p2]);
    expect(docXml).toContain('<w:hyperlink');
    expect(docXml).toContain('<m:oMath');
    expect(docXml).toContain('FEF08A');
    expect(docXml).toContain('F4F4F5');
    expect(docXml).toContain('unsafe');
    expect(docXml).not.toContain('javascript:alert');
    expect(docXml).toContain('<w:br/>');
  });
});

describe('docx/blocks', () => {
  it('renders callouts, code blocks, data tables, lists, headings, and special paragraph roles', async () => {
    let instance = 0;
    const alloc = () => {
      instance += 1;
      return instance;
    };

    const calloutTip = renderCalloutTable({ calloutType: 'tip', text: 'Try factoring.' }, 8000, true);
    const calloutUnknown = renderCalloutTable({ calloutType: 'custom', title: '' }, 8000, false);
    const code = renderCodeTable({ lang: 'ts', text: 'if (a) {\n\treturn 1;\n}\n' }, 8000);
    const table = renderDataTable(
      {
        caption: 'Table 1',
        header: true,
        richRows: [
          [{ text: 'Key' }, { text: 'Value' }],
          [{ runs: [{ text: 'alpha', bold: true }] }, { text: '1' }],
        ],
      },
      8000,
    );
    const richList = renderListBlock(
      {
        richItems: [
          { text: 'bullet', depth: 0, ordered: false },
          { text: 'nested ordered', depth: 8, ordered: true },
          { text: 'done', depth: 0, checked: true },
          { text: 'open', depth: 1, checked: false },
        ],
      },
      alloc,
    );
    const plainList = renderListBlock(
      {
        ordered: true,
        items: ['first', '    – nested item'],
      },
      alloc,
    );
    const flow = await renderFlowBlocks(
      [
        { type: 'heading', level: 9, text: 'Clamped H6' },
        { type: 'paragraph', role: 'note', text: 'Quoted remark' },
        { type: 'paragraph', role: 'caption', text: 'Centered caption' },
        { type: 'math', text: 'a^2 + b^2 = c^2' },
        { type: 'pagebreak' },
        { type: 'unknown_kind', text: 'Fallback text' },
      ],
      8000,
      true,
      { generateDocx: async () => new Uint8Array() },
      alloc,
    );

    expect(instance).toBe(2);
    const { docXml, numberingXml } = await packToXml([
      calloutTip,
      calloutUnknown,
      code,
      ...table,
      ...richList,
      ...plainList,
      ...flow,
    ]);
    expect(docXml).toContain('059669'); // tip accent
    expect(docXml).toContain('Note'); // EN fallback title
    expect(docXml).toContain('提示'); // ZH fallback title
    expect(docXml).toContain('TS');
    expect(docXml).toContain('    return 1;');
    expect(docXml).toContain('Table 1');
    expect(docXml).toContain('<w:tblHeader/>');
    expect(docXml).toContain('☑ ');
    expect(docXml).toContain('☐ ');
    expect(docXml).toContain('w:ilvl w:val="5"'); // depth clamped to max 5
    expect(docXml).toContain('Heading6');
    expect(docXml).toContain('Quoted remark');
    expect(docXml).toContain('Centered caption');
    expect(docXml).toContain('<w:br w:type="page"/>');
    expect(docXml).toContain('Fallback text');
    expect(numberingXml).toContain('<w:numFmt w:val="decimal"/>');
    expect(numberingXml).toContain('<w:numFmt w:val="bullet"/>');
    const orderedNumMatches = [...numberingXml.matchAll(/<w:num w:numId="\d+"><w:abstractNumId w:val="3"\/>/g)];
    expect(orderedNumMatches).toHaveLength(2);
  });
});

describe('docx/cornell-layout', () => {
  it('extracts up to 5 deduplicated cue terms and groups page segments and sections accurately', async () => {
    const blocks = [
      { type: 'callout', title: 'Core Idea' },
      {
        type: 'paragraph',
        runs: [
          { text: 'a', bold: true }, // too short (<2)
          { text: 'Eigenvalue', bold: true },
          { text: 'Eigenvalue', highlight: true }, // duplicate
          { text: 'Spectral', wikilink: 'Spectral Theorem' },
          { text: 'Same', wikilink: 'Same' },
        ],
      },
      {
        type: 'list',
        richItems: [
          { runs: [{ text: 'Term Four', bold: true }] },
          { runs: [{ text: 'Term Five', highlight: true }] },
          { runs: [{ text: 'Term Six Overflow', bold: true }] },
        ],
      },
    ];
    expect(extractSectionCueTerms(blocks)).toEqual([
      'Core Idea',
      'Eigenvalue',
      'Spectral (Spectral Theorem)',
      'Same',
      'Term Four',
    ]);

    const segments = splitCornellPageSegments([
      { type: 'paragraph', text: 'intro' },
      { type: 'heading', level: 1, text: 'Sec 1' },
      { type: 'heading', level: 2, text: 'Sub 1.1' },
      { type: 'pagebreak' },
      { type: 'heading', level: 1, text: 'Sec 2' },
    ]);
    expect(segments).toHaveLength(2);
    const sections = groupCornellSections(segments[0]!);
    expect(sections).toHaveLength(2);
    expect(sections[0]!.cueHeading).toBe('');
    expect(sections[1]!.cueHeading).toBe('Sec 1');
    expect(sections[1]!.blocks).toHaveLength(1);

    const grid = buildCornellGridTable('Cues', 'Notes', sections, [[], []], 2440, 6946);
    const summary = buildCornellSummaryTable('Summary', 'Write key takeaways:', 9386);
    const full = await renderCornellLayout({
      title: 'Cornell Study',
      subtitle: 'CS 101',
      date: '2026-12-25',
      rawBlocks: [
        { type: 'heading', level: 1, text: 'Topic A', runs: [{ text: 'Topic A', bold: true }] },
        { type: 'paragraph', runs: [{ text: 'Key Concept', bold: true }] },
        { type: 'pagebreak' },
        { type: 'heading', level: 1, text: 'Topic B' },
        { type: 'paragraph', text: 'Notes B' },
      ],
      labels: {
        cuesHeader: 'Cues',
        notesHeader: 'Notes',
        summaryHeader: 'Summary',
        summaryPrompt: 'Recap here:',
      },
      isEnglish: true,
      writer: { generateDocx: async () => new Uint8Array() },
      allocateOrderedInstance: () => 1,
    });

    expect(grid).toBeDefined();
    expect(summary).toBeDefined();
    const { docXml } = await packToXml(full, { cornell: true });
    expect(docXml).toContain('Cornell Study');
    expect(docXml).toContain('Key Concept');
    expect(docXml).toContain('Topic B');
    expect(docXml).toContain('Recap here:');
    expect(docXml).toContain('<w:br w:type="page"/>');
  });
});

describe('docx/media-embed', () => {
  it('resolves local note images, skips remote/explicit data, and warns on failure', async () => {
    const warnings: string[] = [];
    const spec = {
      blocks: [
        { type: 'image', src: 'notes_assets/ok.png' },
        { type: 'image', src: 'https://example.com/remote.png' },
        { type: 'image', src: 'notes_assets/ok.png', data: 'existing' },
        { type: 'image', src: 'notes_assets/missing.png' },
        { type: 'paragraph', src: 'notes_assets/ok.png', text: 'ignored' },
      ],
    };
    await resolveNoteImages(spec, {
      imageAsBase64: async (src) => {
        if (src.includes('missing')) throw new Error('not found');
        return 'data:image/png;base64,AAAA';
      },
      warn: (msg) => warnings.push(msg),
    });

    expect((spec.blocks[0] as { data?: string }).data).toBe('data:image/png;base64,AAAA');
    expect((spec.blocks[1] as { data?: string }).data).toBeUndefined();
    expect((spec.blocks[2] as { data?: string }).data).toBe('existing');
    expect((spec.blocks[3] as { data?: string }).data).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('notes_assets/missing.png');
  });

  it('extracts stored and deflated PNG entries from DOCX zips and scales wide images in renderImageBlock', async () => {
    const rgba = new Uint8Array(12 * 6 * 4).fill(200);
    const png = encodePngRgba(12, 6, rgba);

    const stored = await extractFirstPngFromDocxZip(buildMinimalZip('word/media/img1.png', png, false));
    expect(stored).toMatchObject({ width: 12, height: 6 });

    const deflated = await extractFirstPngFromDocxZip(buildMinimalZip('word/media/img2.png', png, true));
    expect(deflated).toMatchObject({ width: 12, height: 6 });

    expect(await extractFirstPngFromDocxZip(new Uint8Array(10))).toBeNull();
    expect(await extractFirstPngFromDocxZip(buildMinimalZip('word/media/bad.png', new Uint8Array(32), false))).toBeNull();
    expect(await extractFirstPngFromDocxZip(buildMinimalZip('word/document.xml', png, false))).toBeNull();

    const placeholder = await renderImageBlock(
      { type: 'image', alt: 'missing fig', caption: 'Cap 1' },
      4000,
      { generateDocx: async () => new Uint8Array() },
    );
    expect(placeholder).toHaveLength(2);

    const rendered = await renderImageBlock(
      { type: 'image', data: 'data:image/png;base64,abc', caption: 'Scaled Fig' },
      100, // small width triggers downscale clamp
      { generateDocx: async () => buildMinimalZip('word/media/img1.png', png, true) },
    );
    const { docXml } = await packToXml([...placeholder, ...rendered]);
    expect(docXml).toContain('[missing fig]');
    expect(docXml).toContain('Cap 1');
    expect(docXml).toContain('Scaled Fig');
    expect(docXml).toContain('<w:drawing>');
  });
});
