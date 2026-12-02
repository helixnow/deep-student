import { describe, expect, it } from 'vitest';
import { readZip } from '../../util/node.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import native from '../index.ts';

describe('docx_handout.rs production generator', () => {
  it('writes editable Word equations for display blocks and inline study text', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'math', text: '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}' },
        { type: 'paragraph', text: 'A matrix satisfies $AA^T \\succeq 0$ in this example.' },
        { type: 'table', rows: [['Use $pK_a \\approx 3.9$ here.']] },
        { type: 'heading', level: 2, text: 'Limits $$\\lim_{x\\to 0} x$$' },
        { type: 'list', items: ['$\\left[\\sum_{i=1}^n x_i^2+\\int_0^1 t\\,dt+\\sqrt[3]{x}\\right]$'] },
      ] });
      const xml = readZip(bytes).read('word/document.xml').toString();
      expect(xml.match(/<m:oMath>/g)).toHaveLength(5);
      for (const tag of ['f', 'rad', 'sSup', 'sSub', 'sSubSup', 'limLow', 'nary', 'd']) {
        expect(xml).toContain('<m:' + tag + '>');
      }
      expect(xml).toContain('w:jc w:val="center"');
      expect(xml).toMatch(/<w:t[^>]*>A matrix satisfies <\/w:t>.*?<m:oMath>.*?<\/m:oMath>.*?<w:t[^>]*> in this example\.<\/w:t>/);
      expect(xml).toMatch(/<w:tc>.*?<w:t[^>]*>Use <\/w:t>.*?<m:oMath>.*?<\/m:oMath>.*?<w:t[^>]*> here\.<\/w:t>.*?<\/w:tc>/);
    } finally { await host.dispose(); }
  });

  it('keeps currency, escaped dollars, and code literal', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'paragraph', text: 'Price is $100' },
        { type: 'paragraph', text: 'Prices are $100 and $200.' },
        { type: 'paragraph', text: 'Escaped \\$x\\$ remains text.' },
        { type: 'code', text: '$HOME and $PATH$' },
      ] });
      const xml = readZip(bytes).read('word/document.xml').toString();
      expect(xml).not.toContain('<m:oMath>');
      expect(xml).toContain('>Price is $100</w:t>');
      expect(xml).toContain('>Prices are $100 and $200.</w:t>');
      expect(xml).toContain('>Escaped \\$x\\$ remains text.</w:t>');
      expect(xml).toContain('>$HOME and $PATH$</w:t>');
    } finally { await host.dispose(); }
  });

  it('preserves malformed or unsupported LaTeX in readable math runs', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [
        { type: 'math', text: '\\frac{a}{b' },
        { type: 'paragraph', text: 'Unknown $\\notARealCommand{x}$' },
        { type: 'math', text: '\\Alpha + \\Omega + \\varepsilon + \\varphi + \\boxed{\\operatorname{rank}}' },
      ] });
      const xml = readZip(bytes).read('word/document.xml').toString();
      expect(xml.match(/<m:oMath>/g)).toHaveLength(3);
      for (const literal of ['\\frac{a}{b', '\\notARealCommand{x}', 'Α', 'Ω', 'ε', 'φ', 'rank']) {
        expect(xml).toContain(literal);
      }
      expect(xml).not.toContain('\\boxed');
    } finally { await host.dispose(); }
  });

  it('embeds a fixed PNG input instead of silently replacing it with an image placeholder', async () => {
    // Independent input: one red RGBA pixel with alpha 0, not produced by nativeImage.encode.
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DAAAAEAQEARwbK3gAAAABJRU5ErkJggg==';
    const host = await createTestHost({ plugins: [native] });
    try {
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [{ type: 'image', data, caption: 'fixed PNG' }] });
      const zip = readZip(output), xml = zip.read('word/document.xml').toString();
      const media = zip.entries.filter(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'));
      expect(media).toHaveLength(1);
      expect(xml).toContain('<w:drawing');
      expect(xml).toContain('fixed PNG');
      expect(xml).not.toContain('[image]');
      expect(await host.ctx.nativeImage.decodeRgba(zip.read(media[0]!)))
        .toEqual({ width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 0]) });
    } finally { await host.dispose(); }
  });

  it('default_spec_renders_image_block', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const data = await host.ctx.nativeImage.encode({ width: 32, height: 16, rgba: new Uint8Array(32 * 16 * 4).fill(128) }, { format: 'jpeg', quality: 80 });
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ title: 'T', blocks: [
        { type: 'paragraph', text: 'hello' },
        { type: 'image', data: `data:image/jpeg;base64,${Buffer.from(data).toString('base64')}`, caption: 'Figure 1' },
      ] });
      const zip = readZip(output), xml = zip.read('word/document.xml').toString();
      expect(zip.entries.some(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'))).toBe(true);
      expect(xml).toContain('<w:drawing');
      expect(xml).toContain('Figure 1');
      expect(xml).not.toContain('仿宋');
      expect(xml).not.toContain('w:lineRule="exact"');
    } finally { await host.dispose(); }
  });

  it('broken_image_degrades_to_placeholder', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ blocks: [{ type: 'image', data: 'bm90LWFuLWltYWdl', alt: 'slide' }] });
      const zip = readZip(output);
      expect(zip.read('word/document.xml').toString()).toContain('[slide]');
      expect(zip.entries.some(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'))).toBe(false);
    } finally { await host.dispose(); }
  });

  it('handout_template_applies_official_layout', async () => {
    const host = await createTestHost({ plugins: [native] });
    try {
      const bytes = await host.ctx.nativeImage.encode({ width: 2400, height: 1200, rgba: new Uint8Array(2400 * 1200 * 4).fill(128) }, { format: 'jpeg', quality: 80 });
      const output = await host.ctx.nativeOfficeWriter.generateDocx({ title: '讲义', template: 'handout', subtitle: '课程：测试', blocks: [
        { type: 'heading', level: 1, text: '一、概述' },
        { type: 'paragraph', text: '正文' }, { type: 'paragraph', role: 'note', text: '注意' },
        { type: 'table', header: true, caption: '表 1', rows: [['A', 'B'], ['1', '2']] },
        { type: 'image', data: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`, caption: '图 1 课件' },
      ] });
      const zip = readZip(output), xml = zip.read('word/document.xml').toString();
      expect(zip.entries.some(e => e.name.startsWith('word/media/') && !e.isDirectory)).toBe(true);
      for (const expected of ['w:lineRule="exact"', 'w:line="560"', 'w:eastAsia="仿宋"',
        'w:eastAsia="黑体"', 'w:firstLine="640"', 'w:left="1587"', 'w:top="2098"',
        '图 1 课件', 'cx="5616575"']) expect(xml).toContain(expected);
      const media = zip.entries.find(e => e.name.startsWith('word/media/') && e.name.endsWith('.png'))!;
      expect(await host.ctx.nativeImage.dimensions(zip.read(media))).toEqual({ width: 2000, height: 1000 });
    } finally { await host.dispose(); }
  });

  it('settings_omit_even_and_odd_headers_like_docx_rs', async () => {
    // docx-rs Settings::build: `.apply_if(self.even_and_odd_headers, ..)`, default false.
    const host = await createTestHost({ plugins: [native] });
    try {
      for (const spec of [
        { title: 'T', blocks: [{ type: 'paragraph', text: 'hello' }] },
        { title: '讲义', template: 'handout', blocks: [{ type: 'paragraph', text: '正文' }] },
      ]) {
        const zip = readZip(await host.ctx.nativeOfficeWriter.generateDocx(spec));
        const settings = zip.read('word/settings.xml').toString();
        expect(settings).toContain('<w:settings');
        expect(settings).toContain('w:defaultTabStop');
        expect(settings).not.toContain('evenAndOddHeaders');
        expect(zip.read('word/document.xml').toString()).not.toContain('w:titlePg');
      }
    } finally { await host.dispose(); }
  });
});
