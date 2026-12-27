import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import paths from '../../../platform/paths/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../index.ts';
import { importMarkdownNote } from '../repository/import.ts';
import { noteFormatRepository } from '../repository/format.ts';
import { parseMarkdownExport } from '../repository/archive/markdown-import.ts';
import { renderMarkdownNote } from '../repository/archive/markdown-export.ts';
import { configureNotesRepository, noteRepository } from '../repository/notes.ts';
import {
  cleanupMaterializedImportFiles, decodeMarkdownBytes, deriveMarkdownNoteTitle,
  extractFirstHeading, isGenericNoteTitle, parseMarkdownFrontmatter, splitLeadingHeading,
} from '../src/import-markdown.ts';
import { setNotesLocalRuntime } from '../src/local-runtime.ts';
import { nodeNotesLocalRuntime } from '../src/local-runtime.node.ts';

// The cleanup test drives the module directly instead of installing the plugin.
beforeAll(() => { setNotesLocalRuntime(nodeNotesLocalRuntime); });
afterAll(() => { setNotesLocalRuntime(null); });

describe('cmd/notes.rs::tests', () => {
  it('decode_markdown_bytes_strips_utf8_bom', () => {
    expect(decodeMarkdownBytes(Uint8Array.from([0xef, 0xbb, 0xbf, 35, 32, 72, 105]))).toEqual(['# Hi', 'UTF-8 BOM']);
  });
  it('decode_markdown_bytes_supports_utf16le', () => {
    expect(decodeMarkdownBytes(Uint8Array.from([0xff, 0xfe, 0x23, 0, 0x20, 0, 0x48, 0, 0x69, 0]))).toEqual(['# Hi', 'UTF-16LE']);
  });
  it('derive_markdown_note_title_uses_file_stem', () => {
    expect(deriveMarkdownNoteTitle('/tmp/线代笔记.md')).toBe('线代笔记');
  });
  it('extract_first_heading_finds_h1', () => {
    expect(extractFirstHeading('# 线性代数笔记\n\n内容...')).toBe('线性代数笔记');
  });
  it('split_leading_heading_moves_h1_into_title', () => {
    expect(splitLeadingHeading('\ufeff\n# 线性代数 知识框架 #\n\n> 复习用\n\n- 行列式\n'))
      .toEqual(['线性代数 知识框架', '> 复习用\n\n- 行列式\n']);
    expect(splitLeadingHeading('# 只有标题')).toEqual(['只有标题', '']);
  });
  it('split_leading_heading_requires_leading_h1', () => {
    for (const text of ['前言\n# 标题\n', '## 二级\n正文', '#标签 不是标题', '#   \n正文']) {
      expect(splitLeadingHeading(text)).toBeNull();
    }
  });
  it('keeps title-only validation separate from documents with an oversized first heading', () => {
    const title = '📖'.repeat(500);
    expect(splitLeadingHeading(`# ${title}\n\ntext`)).toEqual([title, 'text']);
    expect(splitLeadingHeading(`# ${title}课\r\n\r\n \t`)?.[0]).toBe(`${title}课`);
    expect(splitLeadingHeading(`# ${title}课\r\n\r\ntext`)).toBeNull();
    expect(extractFirstHeading(`# ${title}课\r\n# Next\n`)).toBe('Next');
  });
  it('preserves literal trailing hashes and ignores indented code when extracting a title', () => {
    expect(splitLeadingHeading('# C# ###\r\n\r\nbody')).toEqual(['C#', 'body']);
    expect(splitLeadingHeading('# C#\n\nbody')).toEqual(['C#', 'body']);
    expect(splitLeadingHeading('    # comment\n    print(1)')).toBeNull();
    expect(splitLeadingHeading('\t# code\n')).toBeNull();
  });
  it('does not discard a Markdown heading between horizontal rules as comment-only YAML', () => {
    const source = '---\r\n# 课程介绍\r\n---\r\n第一章';
    expect(parseMarkdownFrontmatter(source).body).toBe(source);
  });
  it('extract_first_heading_skips_h2', () => {
    expect(extractFirstHeading('## 二级标题\n\n内容')).toBeNull();
  });
  it('extract_first_heading_returns_none_for_no_heading', () => {
    expect(extractFirstHeading('普通文本\n没有标题')).toBeNull();
  });
  it('extract_first_heading_trims_whitespace', () => {
    expect(extractFirstHeading('#   带空格的标题  \n')).toBe('带空格的标题');
  });
  it('is_generic_note_title_detects_placeholder', () => {
    for (const title of ['文件', '  文件  ', '', '   ']) expect(isGenericNoteTitle(title)).toBe(true);
  });
  it('is_generic_note_title_detects_opaque_document_ids', () => {
    for (const title of ['446', '1000019790', 'document:1000019790', 'msf:62', 'image:12345']) {
      expect(isGenericNoteTitle(title)).toBe(true);
    }
  });
  it('is_generic_note_title_allows_real_names', () => {
    for (const title of ['线代笔记', 'notes', 'file:with_colon_text', 'chapter1']) expect(isGenericNoteTitle(title)).toBe(false);
  });
  it('cleanup_materialized_import_files_removes_existing_files', async () => {
    const host = await createTestHost();
    try {
      const first = path.join(host.app.dataDir, 'md_import_cleanup_1.md');
      const second = path.join(host.app.dataDir, 'md_import_cleanup_2.md');
      fs.writeFileSync(first, 'a');
      fs.writeFileSync(second, 'b');
      cleanupMaterializedImportFiles('notes_import_markdown_batch', [first, second]);
      expect(fs.existsSync(first)).toBe(false);
      expect(fs.existsSync(second)).toBe(false);
    } finally {
      await host.dispose();
    }
  });

  it('derive_markdown_note_title_strips_notion_32_hex_suffix', () => {
    expect(deriveMarkdownNoteTitle('/tmp/线性代数笔记 a1b2c3d4e5f678901234567890abcdef.md')).toBe('线性代数笔记');
    expect(deriveMarkdownNoteTitle('/tmp/Eigenvalues_A1B2C3D4E5F678901234567890ABCDEF.md')).toBe('Eigenvalues');
    expect(deriveMarkdownNoteTitle('/tmp/a1b2c3d4e5f678901234567890abcdef.md')).toBe('a1b2c3d4e5f678901234567890abcdef');
  });

  it('parse_markdown_frontmatter_extracts_tags_aliases_scalar_props_and_preserves_hr', () => {
    const raw = [
      '---',
      'title: "特征值与特征向量"',
      'tags: [考研, "数学一", 线代]',
      'tag: 重点, 考研',
      'aliases:',
      '  - 特征根',
      '  - Eigenvalue',
      'favorite: true',
      'folder: 数学/线性代数',
      'course: 线性代数',
      'study_chapter: 第四章',
      'study_mastery: 85',
      'reviewed: false',
      'nested_obj:',
      '  ignored: true',
      '---',
      '# 特征值与特征向量',
      '',
      '正文内容。',
    ].join('\n');

    const parsed = parseMarkdownFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.title).toBe('特征值与特征向量');
    expect(parsed.tags).toEqual(['考研', '数学一', '线代', '重点']);
    expect(parsed.isFavorite).toBe(true);
    expect(parsed.folderPath).toBe('数学/线性代数');
    expect(parsed.props).toEqual({
      aliases: '特征根, Eigenvalue',
      course: '线性代数',
      study_chapter: '第四章',
      study_mastery: 85,
      reviewed: false,
    });
    expect(parsed.body).toBe('# 特征值与特征向量\n\n正文内容。');

    const hrDoc = '---\n\n这是分隔线后的正文，不是 YAML。\n\n---\n结尾';
    const hrParsed = parseMarkdownFrontmatter(hrDoc);
    expect(hrParsed.hasFrontmatter).toBe(false);
    expect(hrParsed.body).toBe(hrDoc);
  });

  it('import_markdown_note_persists_frontmatter_tags_props_favorite_and_strips_header', async () => {
    const host = await createTestHost();
    const root = fs.mkdtempSync(path.join(host.app.dataDir, 'import-md-fm-'));
    const storage = createStorageService({ baseDir: root, dataLocalDir: root });
    try {
      await storage.migrations.runAll();
      host.ctx.provide('storage', storage);
      host.ctx.provide('settings', createSettingsStore({
        db: () => storage.database('mistakes'),
        secureStore: () => null,
        isSensitiveKey: () => false,
      }));
      await host.install(paths, vfsRepos, notes);

      const mdPath = path.join(root, '矩阵特征值 a1b2c3d4e5f678901234567890abcdef.md');
      fs.writeFileSync(mdPath, [
        '---',
        'tags: [数学, 线代]',
        'aliases:',
        '  - 特征向量',
        '  - Eigen',
        'course: 线性代数',
        'study_chapter: 第五章',
        'study_mastery: 92',
        'favorite: true',
        '---',
        '# 矩阵特征值',
        '',
        '设 $Ax = \\lambda x$。',
        '',
      ].join('\n'), 'utf8');

      const db = storage.database('vfs');
      const importedNode = importMarkdownNote(
        db,
        mdPath,
        '矩阵特征值 a1b2c3d4e5f678901234567890abcdef',
        null,
      );
      expect(importedNode.name).toBe('矩阵特征值');
      const imported = noteRepository.getNote(importedNode.id, db)!;
      expect(imported.title).toBe('矩阵特征值');
      expect(imported.isFavorite).toBe(true);
      expect(imported.tags).toEqual(['数学', '线代']);
      expect(imported.props).toEqual({
        aliases: '特征向量, Eigen',
        course: '线性代数',
        study_chapter: '第五章',
        study_mastery: 92,
      });
      expect(noteRepository.getNoteContent(imported.id, db)).toBe('设 $Ax = \\lambda x$。\n');

      const oversized = '# ' + '课'.repeat(501) + '\r\n\r\n' + 'English 文本\r\n'.repeat(2100) + '末尾\r\n';
      const longPath = path.join(root, 'long.md');
      fs.writeFileSync(longPath, oversized, 'utf8');
      const longNote = importMarkdownNote(db, longPath, 'long.md', null);
      expect(longNote.name).toBe('long');
      expect(noteRepository.getNoteContent(longNote.id, db)).toBe(oversized);
    } finally {
      configureNotesRepository(null);
      setNotesLocalRuntime(nodeNotesLocalRuntime);
      await host.dispose();
      storage.dispose();
    }
  }, 120000);
});

describe('large Markdown imports and exports', () => {
  it('preserves mixed line endings after a short header and finds the first eligible title', () => {
    const body = 'line\nline\r\n'.repeat(32_768) + '# 末尾 📚\r\n';
    const parsed = parseMarkdownFrontmatter('\ufeff---\r\ntitle: Field notes\ntags: [one, two]\r\n... \t\n \t\r\n' + body);
    expect(parsed.title).toBe('Field notes');
    expect(parsed.tags).toEqual(['one', 'two']);
    expect(parsed.body).toBe(body);
    expect(extractFirstHeading(parsed.body)).toBe('末尾 📚');
  });

  it('keeps an unclosed header and recognizes a closing delimiter at EOF', () => {
    const open = '---\ntitle: Not a title\n' + '# comment\n'.repeat(8192);
    expect(parseMarkdownFrontmatter(open)).toMatchObject({ hasFrontmatter: false, body: open });
    expect(parseMarkdownFrontmatter(open + '---')).toMatchObject({ hasFrontmatter: true, body: '' });
  });

  it('retains the legacy comment header semantics and normalizes only CRLF in the body', () => {
    const body = '# Title\r\n\r\n' + 'a\rb\r\n'.repeat(65_536) + 'end';
    const parsed = parseMarkdownExport('\ufeff<!-- Note ID: old -->\r\n<!-- Tags: a, b -->\n\n' + body);
    expect(parsed).toMatchObject({ id: 'old', title: 'Title', tags: ['a', 'b'] });
    expect(parsed.body).toBe(body.replaceAll('\r\n', '\n'));
    expect(parseMarkdownExport('<!-- Note ID: old -->\r\n').body).toBe('<!-- Note ID: old -->');
  });

  it('uses the legacy format for ordinary prose while still validating reserved syntax', () => {
    const detect = (text: string) => noteFormatRepository.detect('note_import', text);
    expect(detect('- one\n- two\n'.repeat(32_768))).toMatchObject({
      content_format: 'markdown-legacy', serializer_version: 'markdown-v1',
    });
    expect(detect('```\n:::column\n```').content_format).toBe('markdown-legacy');
    expect(detect('<!-- ds:block-id=ok -->\n\nBody').content_format).toBe('markdown-blocks');
    for (const invalid of ['<!-- ds:unknown -->', ':::ds-columns', ':::column', ':::end-column', ':::end-ds-columns']) {
      expect(() => detect('Body\n\n' + invalid)).toThrow();
    }
  });

  it('exports long contiguous runs with original line endings and literal fenced directives', () => {
    const body = 'line\r\n'.repeat(50_000);
    const literal = '```text\n:::column\n```\n> :::end-column\r\n';
    const content = renderMarkdownNote({
      id: 'note_import', title: 'Field notes', tags: [], created_at: '2024-01-01', updated_at: '2024-01-01',
      is_favorite: false, attachments: [], props: null, format: null, resource_id: null, relations: [],
      content_md: '<!-- ds:block-id=start -->\n' + body + ':::column\r\n' + literal + ':::end-column\nend',
    }, undefined);
    expect(parseMarkdownFrontmatter(content).body).toBe(body + literal + 'end');
  });
});
