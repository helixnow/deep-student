/**
 * `docx_handout.rs` tests 3-5 and `handout.rs::notes_export_docx`, all through the
 * production `notes_export_docx` command with the real F7 `nativeOfficeWriter`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { image as nativeImage } from '../../../platform/native/image/index.ts';
import { sniffImageDimensions } from '../../../platform/native/office/docx.ts';
import { createOfficeWriter } from '../../../platform/native/office/writer.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import media from '../index.ts';
import {
  extractFirstPngFromDocxZip, notesExportDocx, sanitizeXml10Text,
} from '../src/notes-export-docx.ts';
import { unusedStorage } from './helpers/storage-double.ts';
import { EMU_PER_TWIP, HANDOUT_CONTENT_W } from '../src/docx-handout.ts';
import { readZipEntries } from '../src/zip.ts';
import { encodePngRgba } from './helpers/png.ts';

let root: string;
let host: TestHost;

function settings() {
  const values = new Map<string, string>();
  return {
    get: (key: string) => values.get(key) ?? null,
    save: (key: string, value: string) => { values.set(key, value); },
  };
}

function rgba(w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      out[i] = x % 255; out[i + 1] = y % 255; out[i + 2] = 128; out[i + 3] = 255;
    }
  }
  return out;
}

/** Rust `tiny_png`: an RGB JPEG (quality 80) as a data URL. */
async function tinyPng(w: number, h: number): Promise<string> {
  const jpeg = await nativeImage.encode({ width: w, height: h, rgba: rgba(w, h) }, { format: 'jpeg', quality: 80 });
  return `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`;
}

function unzip(base64: string): [string, string[]] {
  const entries = readZipEntries(Buffer.from(base64, 'base64'));
  expect(entries).not.toBeNull();
  const names = entries!.map(entry => entry.name);
  const document = entries!.find(entry => entry.name === 'word/document.xml');
  expect(document).toBeDefined();
  return [document!.bytes.toString('utf8'), names];
}

const hasPngMedia = (names: string[]) =>
  names.some(name => name.startsWith('word/media/') && name.endsWith('.png'));

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-notes-docx-')));
  fs.mkdirSync(path.join(root, 'notes_assets'));
  host = await createTestHost({
    plugins: [media],
    provide: { storage: unusedStorage(),
      settings: settings(),
      paths: { appDataDir: root },
      nativeOfficeWriter: createOfficeWriter(() => {}),
    },
  });
});
afterEach(async () => {
  await host?.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

it('default_spec_renders_image_block', async () => {
  const spec = {
    title: 'T',
    blocks: [
      { type: 'paragraph', text: 'hello' },
      { type: 'image', data: await tinyPng(32, 16), caption: 'Figure 1' },
    ],
  };
  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec }) as string);
  expect(hasPngMedia(names)).toBe(true);
  expect(xml.includes('<w:drawing>') || xml.includes('<w:drawing')).toBe(true);
  expect(xml).toContain('Figure 1');
  // 默认版式不受讲义样式影响
  expect(xml).not.toContain('仿宋');
  expect(xml).not.toContain('w:lineRule="exact"');
});

it('broken_image_degrades_to_placeholder', async () => {
  const spec = { blocks: [{ type: 'image', data: 'bm90LWFuLWltYWdl', alt: 'slide' }] };
  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec }) as string);
  expect(xml).toContain('[slide]');
  expect(hasPngMedia(names)).toBe(false);
});

it('handout_template_applies_official_layout', async () => {
  const spec = {
    title: '讲义',
    template: 'handout',
    subtitle: '课程：测试',
    blocks: [
      { type: 'heading', level: 1, text: '一、概述' },
      { type: 'paragraph', text: '正文' },
      { type: 'paragraph', role: 'note', text: '注意' },
      { type: 'table', header: true, caption: '表 1', rows: [['A', 'B'], ['1', '2']] },
      { type: 'image', data: await tinyPng(2400, 1200), caption: '图 1 课件' },
    ],
  };
  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec }) as string);
  expect(names.some(name => name.startsWith('word/media/'))).toBe(true);
  expect(xml).toContain('w:lineRule="exact"');
  expect(xml).toContain('w:line="560"');
  expect(xml).toContain('w:eastAsia="仿宋"');
  expect(xml).toContain('w:eastAsia="黑体"');
  expect(xml).toContain('w:firstLine="640"');
  expect(xml).toContain('w:left="1587"');
  expect(xml).toContain('w:top="2098"');
  expect(xml).toContain('图 1 课件');
  // 大图被约束在版心宽内
  const maxEmu = String(HANDOUT_CONTENT_W * EMU_PER_TWIP);
  expect(xml).toContain(`cx="${maxEmu}"`);
}, 60_000);

// handout.rs:151-182 — command-level contract (Rust has no test for this branch).
it('notes_export_docx resolves notes_assets src, skips remote and keeps explicit data', async () => {
  const png = encodePngRgba(4, 2, rgba(4, 2));
  fs.writeFileSync(path.join(root, 'notes_assets', 'pic.png'), png);
  const spec = {
    blocks: [
      { type: 'image', src: 'notes_assets/pic.png', caption: 'local' },
      { type: 'image', src: 'https://example.com/a.png', alt: 'remote' },
      { type: 'image', src: 'notes_assets/missing.png', alt: 'gone' },
      { type: 'image', data: 'bm90LWFuLWltYWdl', src: 'notes_assets/pic.png', alt: 'explicit' },
      { type: 'paragraph', src: 'notes_assets/pic.png', text: 'not an image' },
    ],
  };
  const before = JSON.stringify(spec);
  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec }) as string);
  // Exactly one image resolved from notes_assets; the rest degrade to placeholders.
  expect(names.filter(name => name.startsWith('word/media/')).length).toBe(1);
  expect(xml).toContain('local');
  expect(xml).toContain('[remote]');
  expect(xml).toContain('[gone]');
  expect(xml).toContain('[explicit]');
  expect(xml).toContain('not an image');
  // Caller input is not mutated.
  expect(JSON.stringify(spec)).toBe(before);
});

it('notes_export_docx without a blocks array still generates a document', async () => {
  const [xml] = unzip(await host.invoke('notes_export_docx', { spec: { title: 'only title' } }) as string);
  expect(xml).toContain('only title');
});

it('v2_rich_spec_preserves_inline_marks_callouts_code_lines_and_omml_math', async () => {
  const spec = {
    formatVersion: 2,
    layout: 'standard',
    locale: 'zh-CN',
    title: '多元微积分精读',
    blocks: [
      {
        type: 'paragraph',
        text: '掌握 偏导数、方向导数、过时记法、grad(f)、核心定理、论文 与 链式法则，满足 x^2 + y^2 = 1。',
        runs: [
          { text: '掌握 ' },
          { text: '偏导数', bold: true },
          { text: '、' },
          { text: '方向导数', italic: true },
          { text: '、' },
          { text: '过时记法', strike: true },
          { text: '、' },
          { text: 'grad(f)', code: true },
          { text: '、' },
          { text: '核心定理', highlight: true },
          { text: '、' },
          { text: '论文', link: 'https://arxiv.org/abs/1706.03762' },
          { text: ' 与 ' },
          { text: '链式法则', wikilink: '多元微分#链式法则' },
          { text: '，满足 ' },
          { text: 'x^2 + y^2 = 1', math: true },
          { text: '。' },
        ],
      },
      {
        type: 'callout',
        calloutType: 'warning',
        title: '可微性易错点',
        text: '偏导存在不一定连续可微。',
        runs: [{ text: '偏导存在不一定' }, { text: '连续可微', bold: true }, { text: '。' }],
      },
      {
        type: 'code',
        lang: 'python',
        text: 'def grad(x):\n    return 2 * x',
      },
      {
        type: 'math',
        text: '\\nabla f(x, y) = \\left(\\frac{\\partial f}{\\partial x}, \\frac{\\partial f}{\\partial y}\\right)',
      },
      {
        type: 'image',
        data: await tinyPng(40, 20),
        caption: '图 1 等高线与梯度正交',
      },
    ],
  };

  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec }) as string);
  expect(hasPngMedia(names)).toBe(true);
  expect(xml).toContain('多元微积分精读');
  expect(xml).toContain('<w:b/>');
  expect(xml).toContain('<w:i/>');
  expect(xml).toContain('<w:strike/>');
  expect(xml).toContain('F4F4F5'); // inline code shading
  expect(xml).toContain('FEF08A'); // ==highlight== shading
  expect(xml).toContain('1D4ED8'); // wikilink / hyperlink ink
  expect(xml).toContain('<w:hyperlink');
  expect(xml).toContain('D97706'); // warning callout accent border
  expect(xml).toContain('FFFBEB'); // warning callout fill
  expect(xml).toContain('可微性易错点');
  expect(xml).toContain('def grad(x):');
  expect(xml).toContain('return 2 * x');
  expect(xml).toContain('<m:oMath');
  expect(xml).toContain('图 1 等高线与梯度正交');
});

it('v2_cornell_handout_renders_two_column_cue_notes_grid_and_summary_box', async () => {
  const spec = {
    formatVersion: 2,
    layout: 'cornell',
    locale: 'zh-CN',
    template: 'handout',
    title: '线性代数讲义：特征值分解',
    date: '2026年12月6日',
    blocks: [
      { type: 'heading', level: 1, text: '一、特征方程' },
      {
        type: 'paragraph',
        text: '由 det(A - λI) = 0 求解特征根。',
        runs: [
          { text: '由 ' },
          { text: '\\det(A - \\lambda I) = 0', math: true },
          { text: ' 求解' },
          { text: '特征根', bold: true },
          { text: '，关联 ' },
          { text: '谱定理', wikilink: '实对称矩阵谱定理' },
          { text: '。' },
        ],
      },
      {
        type: 'image',
        data: await tinyPng(1600, 800),
        caption: '图 1 特征向量几何拉伸',
      },
    ],
  };

  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec }) as string);
  expect(hasPngMedia(names)).toBe(true);
  expect(xml).toContain('线性代数讲义：特征值分解');
  expect(xml).toContain('线索与疑问');
  expect(xml).toContain('课堂与精读笔记');
  expect(xml).toContain('一、特征方程');
  expect(xml).toContain('实对称矩阵谱定理');
  expect(xml).toContain('核心总结与复盘');
  expect(xml).toContain('w:w="2440"');
  expect(xml).toContain('w:w="6946"');
  // 康奈尔讲义版式不再套用旧红头公文仿宋固定行距
  expect(xml).not.toContain('w:eastAsia="仿宋"');
  expect(xml).not.toContain('w:lineRule="exact"');
}, 60_000);

it('[P0-1] resolves active slot notes_assets and vfs://<fileId> images while confining subtree and extensions', async () => {
  const spaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-docx-active-slot-')));
  const storage = createStorageService({ baseDir: spaceRoot, dataLocalDir: spaceRoot });
  let slotHost: TestHost | undefined;
  try {
    await storage.migrations.runAll();
    const activeDir = storage.locations.activeDir;
    expect(activeDir).not.toBe(spaceRoot);

    const png = encodePngRgba(4, 2, rgba(4, 2));
    fs.mkdirSync(path.join(activeDir, 'notes_assets', '_global', 'note_1'), { recursive: true });
    fs.writeFileSync(path.join(activeDir, 'notes_assets', '_global', 'note_1', 'slot.png'), png);

    // Non-image / root-level files inside activeDir must NOT be readable via notes_export_docx
    fs.writeFileSync(path.join(activeDir, 'vfs-secret.png'), png);
    fs.writeFileSync(path.join(activeDir, 'notes_assets', 'evil.svg'), '<svg/>');

    // External file + symlink inside notes_assets must be rejected by realpathSync confinement
    const outsidePng = path.join(os.tmpdir(), `outside-${path.basename(spaceRoot)}.png`);
    fs.writeFileSync(outsidePng, png);
    const symlinkPath = path.join(activeDir, 'notes_assets', 'escape-link.png');
    fs.symlinkSync(outsidePng, symlinkPath);

    // VFS browser screenshot image (`vfs://file_browser_01`) + non-image (`vfs://file_pdf_01`)
    const vfsPng = encodePngRgba(6, 3, rgba(6, 3));
    const blobsDir = path.join(activeDir, 'vfs_blobs');
    const hash = 'cd0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd';
    fs.mkdirSync(path.join(blobsDir, 'cd'), { recursive: true });
    fs.writeFileSync(path.join(blobsDir, 'cd', `${hash}.png`), vfsPng);

    const vfsConn = storage.database('vfs');
    vfsConn.run(
      `INSERT INTO blobs (hash, relative_path, size, mime_type, ref_count, created_at)
       VALUES (?1, ?2, ?3, 'image/png', 1, ?4)`,
      [hash, `cd/${hash}.png`, vfsPng.byteLength, Date.now()],
    );
    vfsConn.run(
      `INSERT INTO files (id, sha256, blob_hash, file_name, original_path, size, "type", mime_type, tags_json, is_favorite, status, created_at, updated_at)
       VALUES ('file_browser_01', ?1, ?1, 'shot.png', '', ?2, 'image', 'image/png', '[]', 0, 'active', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
      [hash, vfsPng.byteLength],
    );
    vfsConn.run(
      `INSERT INTO files (id, sha256, blob_hash, file_name, original_path, size, "type", mime_type, tags_json, is_favorite, status, created_at, updated_at)
       VALUES ('file_pdf_01', 'deadbeef11111111111111111111111111111111111111111111111111111111', NULL, 'doc.pdf', '', 32, 'pdf', 'application/pdf', '[]', 0, 'active', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
      [],
    );

    slotHost = await createTestHost({
      plugins: [media],
      provide: {
        storage,
        settings: settings(),
        // Intentionally point paths.appDataDir to spaceRoot so activeDir != appDataDir!
        paths: { appDataDir: spaceRoot },
        vfsDatabase: {
          getConnSafe: () => vfsConn,
          blobsDir: () => blobsDir,
        },
        nativeOfficeWriter: createOfficeWriter(() => {}),
      },
    });

    const spec = {
      formatVersion: 2,
      layout: 'standard',
      title: '活动槽与 VFS 截图回归测试',
      blocks: [
        { type: 'image', src: 'notes_assets/_global/note_1/slot.png', caption: 'Slot Asset OK' },
        { type: 'image', src: 'vfs://file_browser_01', caption: 'VFS Shot OK' },
        { type: 'image', src: 'vfs://file_pdf_01', alt: 'blocked-pdf' },
        { type: 'image', src: 'vfs-secret.png', alt: 'blocked-root' },
        { type: 'image', src: 'notes_assets/evil.svg', alt: 'blocked-svg' },
        { type: 'image', src: 'notes_assets/escape-link.png', alt: 'blocked-symlink' },
      ],
    };

    try {
      const [xml, names] = unzip(await slotHost.invoke('notes_export_docx', { spec }) as string);
      const mediaEntries = names.filter((n) => n.startsWith('word/media/') && n.endsWith('.png'));
      expect(mediaEntries.length).toBe(2);
      expect(xml).toContain('Slot Asset OK');
      expect(xml).toContain('VFS Shot OK');
      expect(xml).toContain('[blocked-pdf]');
      expect(xml).toContain('[blocked-root]');
      expect(xml).toContain('[blocked-svg]');
      expect(xml).toContain('[blocked-symlink]');
    } finally {
      fs.rmSync(outsidePng, { force: true });
    }
  } finally {
    await slotHost?.dispose();
    storage.dispose();
    fs.rmSync(spaceRoot, { recursive: true, force: true });
  }
}, 60_000);

it('[P0-1] rejects 25000x25000 pixel-bomb image headers before RGBA allocation', async () => {
  // Construct a minimal PNG header (IHDR width=25000, height=25000 -> 625 MP / 2.5 GB RGBA if decoded!)
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(25_000, 16);
  header.writeUInt32BE(25_000, 20);
  header[24] = 8; // bit depth
  header[25] = 6; // RGBA

  expect(sniffImageDimensions(header)).toEqual({ width: 25_000, height: 25_000 });

  const dataUrl = `data:image/png;base64,${header.toString('base64')}`;
  const v2Spec = {
    formatVersion: 2,
    layout: 'standard',
    title: 'Pixel Bomb Guard',
    blocks: [{ type: 'image', data: dataUrl, alt: 'pixel-bomb' }],
  };
  const [xml, names] = unzip(await host.invoke('notes_export_docx', { spec: v2Spec }) as string);
  expect(hasPngMedia(names)).toBe(false);
  expect(xml).toContain('[pixel-bomb]');
});

it('[P0-1] sanitizeXml10Text strips 0x00-0x1F, 0x7F, U+FFFE/U+FFFF, and lone surrogates across all DOCX text nodes', async () => {
  const dirty = 'A\u0000B\u0007C\u000bD\u001fE\u007fF\ufffeG\uffffH\ud800I\udfffJ\uD83E\uDDEAK';
  expect(sanitizeXml10Text(dirty)).toBe('ABCDEFGHIJ\uD83E\uDDEAK');

  const spec = {
    formatVersion: 2,
    layout: 'cornell',
    locale: 'zh-CN',
    title: `标题\u0000\u0008\uffff安全`,
    subtitle: `副标题\u000b\u001f净化`,
    labels: {
      pageFooterTemplate: `第 {{current}} 页\u0000\ufffe`,
    },
    blocks: [
      {
        type: 'heading',
        level: 1,
        text: '一、含公式线索标题\u0000',
        runs: [
          { text: '一、线索\u0000 ' },
          { text: 'E = mc^2\u0000', math: true },
        ],
      },
      {
        type: 'paragraph',
        text: '正文\u0001\uffff',
        runs: [{ text: `段落\u0000\u001b\ufffe文本`, bold: true }],
      },
      {
        type: 'callout',
        calloutType: 'tip',
        title: `提示\u0000标题`,
        text: `提示\u0007内容\u007f`,
      },
      {
        type: 'code',
        lang: `ts\u0000`,
        text: `const x = 1;\u0000\u0007\nconst y = 2;\uffff`,
      },
      {
        type: 'table',
        header: true,
        caption: `表\u00001`,
        rows: [[`列A\u0000`, `列B\ufffe`], [`值1\u001f`, `值2\u007f`]],
      },
    ],
  };

  const b64 = await host.invoke('notes_export_docx', { spec }) as string;
  const entries = readZipEntries(Buffer.from(b64, 'base64'))!;
  for (const entry of entries) {
    if (!entry.name.endsWith('.xml')) continue;
    const xmlText = entry.bytes.toString('utf8');
    // Zero XML 1.0 illegal control characters or U+FFFE/FFFF in any emitted XML entry
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/.test(xmlText)).toBe(false);
  }
  const docXml = entries.find((e) => e.name === 'word/document.xml')!.bytes.toString('utf8');
  expect(docXml).toContain('标题安全');
  expect(docXml).toContain('段落文本');
  expect(docXml).toContain('<m:oMath');

  // Direct in-memory call also strips lone UTF-16 surrogates (`\ud800`, `\udfff`) before Packer runs
  const loneSurrogateB64 = await notesExportDocx(
    {
      formatVersion: 2,
      layout: 'standard',
      title: `孤立代理\ud800标题\udfff完成`,
      blocks: [{ type: 'paragraph', text: `正文\ud800片段\udfff正常` }],
    },
    {
      imageAsBase64: async () => '',
      writer: () => createOfficeWriter(() => {}),
      warn: () => undefined,
    },
  );
  const [loneXml] = unzip(loneSurrogateB64);
  expect(loneXml).toContain('孤立代理标题完成');
  expect(loneXml).toContain('正文片段正常');
});

it('[§0.3 P3] v2 lists emit standard OOXML word/numbering.xml and <w:numPr> with per-list ordered restart', async () => {
  const spec = {
    formatVersion: 2,
    layout: 'standard',
    locale: 'zh-CN',
    title: 'OOXML 列表协议测试',
    blocks: [
      {
        type: 'list',
        ordered: false,
        richItems: [
          { text: '一级要点', depth: 0, ordered: false },
          { text: '二级补充', depth: 1, ordered: false },
        ],
      },
      {
        type: 'list',
        ordered: true,
        richItems: [
          { text: '第一步推导', depth: 0, ordered: true, index: 1 },
          { text: '第二步验证', depth: 0, ordered: true, index: 2 },
        ],
      },
      {
        type: 'paragraph',
        text: '分隔段落',
      },
      {
        type: 'list',
        ordered: true,
        richItems: [
          { text: '新列表重排第一步', depth: 0, ordered: true, index: 1 },
          { text: '待办复选框保持显式标记', depth: 0, ordered: false, checked: true },
        ],
      },
    ],
  };

  const b64 = await host.invoke('notes_export_docx', { spec }) as string;
  const entries = readZipEntries(Buffer.from(b64, 'base64'))!;
  const numberingEntry = entries.find((e) => e.name === 'word/numbering.xml');
  expect(numberingEntry).toBeDefined();
  const numberingXml = numberingEntry!.bytes.toString('utf8');
  expect(numberingXml).toContain('<w:abstractNum');
  expect(numberingXml).toContain('<w:num ');

  const docXml = entries.find((e) => e.name === 'word/document.xml')!.bytes.toString('utf8');
  expect(docXml).toContain('<w:numPr>');
  expect(docXml).toContain('<w:ilvl w:val="0"/>');
  expect(docXml).toContain('<w:ilvl w:val="1"/>');
  // Literal fake bullet text runs are no longer emitted for standard bullets
  expect(docXml).not.toContain('>• <');
  // Two distinct ordered list instances produce separate w:numId values so numbering restarts
  const numIds = [...docXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
  expect(new Set(numIds).size).toBeGreaterThanOrEqual(3);
  // Checklist items still preserve visible check state
  expect(docXml).toContain('☑ ');
});

it('[§0.2 P2] extractFirstPngFromDocxZip handles GP Bit 3 (0x0008) streaming Data Descriptor archives and rejects encrypted Bit 0', async () => {
  const png = encodePngRgba(8, 5, rgba(8, 5));
  const nameBuf = Buffer.from('word/media/image1.png', 'utf8');

  const buildStreamingDataDescriptorZip = (options: { includeCentralDir: boolean; encrypted?: boolean }): Uint8Array => {
    const flags = (options.encrypted ? 0x0001 : 0) | 0x0008;
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x0403_4b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(0, 8); // method 0 (store)
    localHeader.writeUInt32LE(0, 14); // crc32 = 0 in local header under bit 3
    localHeader.writeUInt32LE(0, 18); // compressedSize = 0 in local header under bit 3
    localHeader.writeUInt32LE(0, 22); // uncompressedSize = 0 in local header under bit 3
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const dataDescriptor = Buffer.alloc(16);
    dataDescriptor.writeUInt32LE(0x0807_4b50, 0);
    dataDescriptor.writeUInt32LE(0x1234_5678, 4);
    dataDescriptor.writeUInt32LE(png.byteLength, 8);
    dataDescriptor.writeUInt32LE(png.byteLength, 12);

    if (!options.includeCentralDir) {
      return new Uint8Array(Buffer.concat([localHeader, Buffer.from(png), dataDescriptor]));
    }

    const centralOffset = localHeader.length + png.byteLength + dataDescriptor.length;
    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x0201_4b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(0, 10);
    // Intentionally leave central compressedSize = 0 as well to exercise Data Descriptor resolution
    centralHeader.writeUInt32LE(0, 20);
    centralHeader.writeUInt32LE(png.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(0, 42);
    nameBuf.copy(centralHeader, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x0605_4b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralHeader.length, 12);
    eocd.writeUInt32LE(centralOffset, 16);

    return new Uint8Array(Buffer.concat([localHeader, Buffer.from(png), dataDescriptor, centralHeader, eocd]));
  };

  const withCd = await extractFirstPngFromDocxZip(buildStreamingDataDescriptorZip({ includeCentralDir: true }));
  expect(withCd).not.toBeNull();
  expect(withCd!.width).toBe(8);
  expect(withCd!.height).toBe(5);

  const localOnly = await extractFirstPngFromDocxZip(buildStreamingDataDescriptorZip({ includeCentralDir: false }));
  expect(localOnly).not.toBeNull();
  expect(localOnly!.width).toBe(8);
  expect(localOnly!.height).toBe(5);

  const encrypted = await extractFirstPngFromDocxZip(
    buildStreamingDataDescriptorZip({ includeCentralDir: true, encrypted: true }),
  );
  expect(encrypted).toBeNull();

  // End-to-end through notesExportDocx when writer emits a GP Bit 3 DOCX ZIP
  const streamingDocxB64 = await notesExportDocx(
    {
      formatVersion: 2,
      layout: 'standard',
      title: 'Data Descriptor Image',
      blocks: [{ type: 'image', data: `data:image/png;base64,${Buffer.from(png).toString('base64')}`, caption: 'Streamed PNG' }],
    },
    {
      imageAsBase64: async () => '',
      writer: () => ({
        generateDocx: async () => buildStreamingDataDescriptorZip({ includeCentralDir: true }),
      }),
      warn: () => undefined,
    },
  );
  const [streamedXml, streamedNames] = unzip(streamingDocxB64);
  expect(hasPngMedia(streamedNames)).toBe(true);
  expect(streamedXml).toContain('Streamed PNG');
});
