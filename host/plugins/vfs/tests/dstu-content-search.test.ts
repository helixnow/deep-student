import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createSettingsService } from '../../../platform/settings/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { getContentByType, type DstuNode, type VfsFolder } from '../api.ts';
import plugin from '../index.ts';
import indexPlugin from '../../vfs-index/index.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
// boundary-allow cross-plugin-impl: 安装真实 L10 notes 插件，验证 notes 表只经其写入
import notesPlugin from '../../notes/index.ts';
// boundary-allow cross-plugin-impl: 安装真实 L11 vfs-repos 插件，验证 resources 只经其写入
import reposPlugin from '../../vfs-repos/index.ts';
// boundary-allow cross-plugin-impl: exercise the default, untagged memory_write producer through IPC.
import memoryPlugin from '../../memory/index.ts';
import { notesRepository } from '../repository/services.ts';

describe('dstu_get_content, dstu_search and dstu_search_in_folder', { timeout: 30_000 }, () => {
  let root: string;
  let storage: ReturnType<typeof createStorageService>;
  let host: TestHost;
  let conn: DatabaseHandle;
  let template: string;

  beforeAll(async () => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-content-schema-'));
    const source = createStorageService({ baseDir: template, dataLocalDir: template });
    try {
      const report = await source.migrations.runAll();
      expect(report.success, report.error ?? '').toBe(true);
    } finally { source.dispose(); }
  }, 120_000);
  afterAll(() => fs.rmSync(template, { recursive: true, force: true }), 120_000);
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-content-'));
    fs.cpSync(template, root, { recursive: true });
    storage = createStorageService({ baseDir: root, dataLocalDir: root });
    host = await createTestHost({ plugins: [pathsPlugin, notesPlugin, reposPlugin, indexPlugin, plugin], provide: { storage }, app: { dataDir: root } });
    conn = host.ctx.vfsDatabase.getConn();
  }, 60_000);
  afterEach(async () => {
    await host?.dispose();
    storage?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  const invoke = <T>(cmd: string, args: Record<string, unknown> = {}) => host.invoke<T>(cmd, args);
  const create = (title: string) => invoke<VfsFolder>('dstu_folder_create', { title });
  const iso = (day: number) => `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;

  it('note_prop_and_folder_filters_are_applied_before_limit', async () => {
    const folder = await create('Target folder');
    const repo = notesRepository();
    const target = repo.createNote({ title: 'Old target', content: 'body', tags: [] }, conn);
    repo.setNoteProps(target.id, { status: 'done' }, conn);
    await invoke('dstu_folder_add_item', { folderId: folder.id, itemType: 'note', itemId: target.id });
    for (let index = 0; index < 55; index++) {
      const note = repo.createNote({ title: `New outside ${String(index).padStart(2, '0')}`, content: 'body', tags: [] }, conn);
      repo.setNoteProps(note.id, { status: 'done' }, conn);
    }
    conn.run("UPDATE notes SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1", [target.id]);
    const results = await invoke<DstuNode[]>('dstu_search', { query: '', options: {
      folderId: folder.id, types: ['note', 'mindmap'], propFilters: [{ key: 'status', value: 'done' }], limit: 1,
    } });
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe(target.id);
  });
  const seedResource = (
    id: string,
    data: string,
    options: { type?: string; sourceId?: string | null; sourceTable?: string | null } = {},
  ) => conn.run(
    `INSERT INTO resources (id, hash, type, source_id, source_table, storage_mode, data, ref_count, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'inline', ?6, 0, 1, 1)`,
    [id, `hash_${id}`, options.type ?? 'note', options.sourceId ?? null, options.sourceTable ?? null, data],
  );
  const seedNote = (
    id: string,
    title: string,
    options: { content?: string; updatedAt?: string; deletedAt?: string | null } = {},
  ) => {
    seedResource(`res_${id}`, options.content ?? '');
    conn.run(
      `INSERT INTO notes (id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props)
       VALUES (?1, ?2, ?3, '[]', 0, ?4, ?4, ?5, NULL)`,
      [id, `res_${id}`, title, options.updatedAt ?? iso(1), options.deletedAt ?? null],
    );
  };
  const seedFile = (
    id: string,
    fileName: string,
    options: {
      type?: string; mime?: string | null; updatedAt?: string; extractedText?: string | null;
      ocrPages?: string | null; status?: string;
    } = {},
  ) => conn.run(
    `INSERT INTO files (id, sha256, file_name, size, type, mime_type, tags_json, bookmarks_json, status,
                        created_at, updated_at, extracted_text, ocr_pages_json)
     VALUES (?1, ?2, ?3, 4, ?4, ?5, '[]', '[]', ?6, ?7, ?7, ?8, ?9)`,
    [
      id, `sha_${id}`, fileName, options.type ?? 'document', options.mime ?? null,
      options.status ?? 'active', options.updatedAt ?? iso(1),
      options.extractedText ?? null, options.ocrPages ?? null,
    ],
  );
  const seedExam = (id: string, name: string | null, updatedAt = iso(1)) => conn.run(
    `INSERT INTO exam_sheets (id, resource_id, exam_name, status, temp_id, metadata_json, preview_json,
                              linked_mistake_ids, is_favorite, created_at, updated_at)
     VALUES (?1, NULL, ?2, 'completed', 'temp', '{}', ?3, NULL, 0, ?4, ?4)`,
    [id, name, JSON.stringify({ pages: [{ cards: [{ questionLabel: '1', ocrText: '题目一', status: 'new' }] }] }), updatedAt],
  );
  const seedTranslation = (id: string, title: string | null, content: string, updatedAt = iso(1)) => {
    seedResource(`res_${id}`, content);
    conn.run(
      `INSERT INTO translations (id, resource_id, title, src_lang, tgt_lang, engine, model, is_favorite,
                                 quality_rating, created_at, updated_at, metadata_json)
       VALUES (?1, ?2, ?3, 'en', 'zh', NULL, NULL, 0, NULL, ?4, ?4, NULL)`,
      [id, `res_${id}`, title, updatedAt],
    );
  };
  const seedSession = (id: string, title: string, updatedAt = iso(1)) => conn.run(
    `INSERT INTO essay_sessions (id, title, essay_type, grade_level, custom_prompt, total_rounds,
                                 latest_score, is_favorite, created_at, updated_at)
     VALUES (?1, ?2, 'argument', NULL, NULL, 2, NULL, 0, ?3, ?3)`,
    [id, title, updatedAt],
  );
  const seedEssay = (id: string, sessionId: string, round: number, content: string) => {
    seedResource(`res_${id}`, content, { type: 'essay' });
    conn.run(
      `INSERT INTO essays (id, resource_id, title, essay_type, grading_result_json, score, session_id,
                           round_number, grade_level, custom_prompt, dimension_scores_json, is_favorite,
                           created_at, updated_at, deleted_at)
       VALUES (?1, ?2, NULL, NULL, NULL, NULL, ?3, ?4, NULL, NULL, NULL, 0, ?5, ?5, NULL)`,
      [id, `res_${id}`, sessionId, round, iso(1)],
    );
  };
  const seedMindmap = (id: string, title: string, content: string, updatedAt = iso(1)) => {
    seedResource(`res_${id}`, content, { type: 'mindmap' });
    conn.run(
      `INSERT INTO mindmaps (id, resource_id, title, description, is_favorite, default_view, theme,
                             settings, created_at, updated_at)
       VALUES (?1, ?2, ?3, NULL, 0, 'mindmap', NULL, NULL, ?4, ?4)`,
      [id, `res_${id}`, title, updatedAt],
    );
  };
  const seedMembership = (folderId: string | null, itemType: string, itemId: string) => conn.run(
    `INSERT INTO folder_items (id, folder_id, item_type, item_id, sort_order, created_at)
     VALUES (?1, ?2, ?3, ?4, 0, 1)`,
    [`fi_${itemId}`, folderId, itemType, itemId],
  );
  const seedIndexSegment = (resourceId: string, content: string) => {
    conn.run(
      `INSERT INTO vfs_index_units (id, resource_id, unit_index, created_at, updated_at)
       VALUES (?1, ?2, 0, 1, 1)`,
      [`unit_${resourceId}`, resourceId],
    );
    conn.run(
      `INSERT INTO vfs_index_segments (id, unit_id, segment_index, modality, embedding_dim,
                                       lance_row_id, content_text, created_at, updated_at)
       VALUES (?1, ?2, 0, 'text', 3, 'row', ?3, 1, 1)`,
      [`seg_${resourceId}`, `unit_${resourceId}`, content],
    );
  };

  it('gets note, translation, mindmap, essay and exam content with Rust formatting', async () => {
    seedNote('note_1', '笔记', { content: '正文内容' });
    expect(await invoke('dstu_get_content', { path: '/note_1' })).toBe('正文内容');
    await expect(invoke('dstu_get_content', { path: '/note_missing' }))
      .rejects.toBe('Resource not found: note_missing');

    seedTranslation('tr_1', null, '{"source":"hello","translated":"你好"}');
    expect(await invoke('dstu_get_content', { path: '/tr_1' }))
      .toBe('{"source":"hello","translated":"你好"}');

    seedMindmap('mm_1', '导图', '{"root":1}');
    expect(await invoke('dstu_get_content', { path: '/mm_1' })).toBe('{"root":1}');

    seedExam('exam_1', '试卷');
    expect(await invoke('dstu_get_content', { path: '/exam_1' })).toBe(
      '# 题目集结构化摘要\n统计：页数=1，题目数=1，含 OCR 题目=1\n\n## 第 1 页（1 题）\n- 1 [new] 题目一',
    );

    seedEssay('essay_1', 'essay_session_1', 1, '单篇正文');
    expect(await invoke('dstu_get_content', { path: '/essay_1' })).toBe('单篇正文');

    seedSession('essay_session_1', '会话');
    seedEssay('essay_2', 'essay_session_1', 2, '第二篇');
    expect(await invoke('dstu_get_content', { path: '/essay_session_1' })).toBe(
      '# 作文会话: 会话\n类型: argument, 总轮次: 2\n\n## 第 1 轮\n单篇正文\n\n## 第 2 轮\n第二篇',
    );

    await expect(invoke('dstu_get_content', { path: '/@trash' }))
      .rejects.toBe('Invalid DSTU path: Path must contain a resource ID: /@trash');
  });

  it('gets file and image content through OCR, extracted text and fallbacks', async () => {
    seedFile('file_1', 'notes.txt', { extractedText: '提取的正文' });
    expect(await invoke('dstu_get_content', { path: '/file_1' })).toBe('提取的正文');

    seedFile('file_2', 'scan.pdf');
    expect(await invoke('dstu_get_content', { path: '/file_2' })).toBe('[文档: scan.pdf]');

    seedFile('file_3', 'ocr.pdf', { ocrPages: '["第一页文字",""]' });
    expect(await invoke('dstu_get_content', { path: '/file_3' })).toBe('--- 第 1 页 ---\n第一页文字');

    seedFile('img_1', '图片.png', { type: 'image' });
    seedResource('res_img_1', '', { type: 'file' });
    conn.run("UPDATE files SET resource_id = 'res_img_1' WHERE id = 'img_1'");
    conn.run("UPDATE resources SET ocr_text = '识别文字' WHERE id = 'res_img_1'");
    // `img_` is inferred as `files` by extract_resource_info, so the command uses the
    // file branch; the internal `images` branch keeps the Rust OCR-first behavior.
    expect(await invoke('dstu_get_content', { path: '/img_1' })).toBe('[文档: 图片.png]');
    expect(getContentByType({ database: host.ctx.vfsDatabase }, 'images', 'img_1'))
      .toBe('<image_ocr id="img_1">识别文字</image_ocr>');
    // Rust uses the default "document.pdf" hint when the file row is missing.
    expect(await invoke('dstu_get_content', { path: '/img_2' })).toBe('[文档: document.pdf]');
  });

  it('searches every resource type, adds snippets, filters hidden names and sorts by updatedAt', async () => {
    seedNote('note_title', '微积分笔记', { content: '导数的定义', updatedAt: iso(3) });
    seedNote('note_body', '其他标题', { content: '微积分基本定理', updatedAt: iso(2) });
    seedNote('note_hidden', '__sys__', { content: '微积分', updatedAt: iso(11) });
    seedExam('exam_1', '微积分试卷', iso(4));
    seedTranslation('tr_1', '微积分翻译', '{"source":"微积分"}', iso(5));
    seedFile('tb_1', '微积分教材.pdf', { mime: 'application/pdf', updatedAt: iso(6) });
    seedSession('essay_session_1', '微积分作文', iso(7));
    seedFile('file_1', '微积分资料.txt', { updatedAt: iso(8) });
    seedFile('img_1', '微积分图.png', { type: 'image', updatedAt: iso(9) });
    seedMindmap('mm_1', '微积分导图', '{}', iso(10));

    const results = await invoke<DstuNode[]>('dstu_search', { query: '微积分' });
    // PDF matches both title projections but represents one resource.
    expect(results.map(node => node.id)).toEqual([
      'mm_1', 'img_1', 'file_1', 'essay_session_1', 'tb_1', 'tr_1', 'exam_1',
      'note_title', 'note_body',
    ]);
    expect(results.find(node => node.id === 'note_title')!.metadata).not.toHaveProperty('snippet');
    expect(results.find(node => node.id === 'note_body')!.metadata).toMatchObject({
      snippet: '微积分基本定理',
    });

    const notesOnly = await invoke<DstuNode[]>('dstu_search', {
      query: '微积分', options: { types: ['note'] },
    });
    expect(notesOnly.map(node => node.id).sort()).toEqual(['note_body', 'note_title']);

    const typed = await invoke<DstuNode[]>('dstu_search', {
      query: '微积分', options: { typeFilter: 'translation' },
    });
    expect(typed.map(node => node.id)).toEqual(['tr_1']);
  });

  it('recalls content matches through vfs_index_segments with snippet and matchSource', async () => {
    seedNote('note_indexed', '无关标题', { content: '普通正文' });
    seedResource('res_indexed', '索引召回的正文', {
      sourceId: 'note_indexed', sourceTable: 'notes',
    });
    seedIndexSegment('res_indexed', '这里包含索引召回的正文片段');

    const results = await invoke<DstuNode[]>('dstu_search', { query: '索引召回' });
    expect(results.map(node => node.id)).toEqual(['note_indexed']);
    expect(results[0]!.metadata).toMatchObject({
      snippet: '这里包含索引召回的正文片段', matchSource: 'index',
    });
  });

  it('groups distinct, current PDF pages inside the selected folder without reviving stale or deleted documents', async () => {
    const folder = await create('Physics');
    for (const id of ['file_v3', 'file_outside', 'file_deleted', 'file_replaced']) {
      seedFile(id, id + '.pdf', { mime: 'application/pdf' });
      seedResource('res_' + id, '', { sourceId: id, sourceTable: 'files', type: 'file' });
      conn.run('UPDATE files SET resource_id = ?1 WHERE id = ?2', ['res_' + id, id]);
      if (id !== 'file_outside') seedMembership(folder.id, 'file', id);
      for (const page of [63, 8, 11]) {
        const unit = id + page;
        const content = id + ' entropy ' + page;
        conn.run(`INSERT INTO vfs_index_units (id, resource_id, unit_index, text_content, created_at, updated_at)
          VALUES (?1, ?2, ?3, ?4, 1, 1)`, [unit, 'res_' + id, page - 1, page === 11 ? 'edited' : content]);
        for (const i of [0, 1]) conn.run(`INSERT INTO vfs_index_segments
          (id, unit_id, segment_index, modality, embedding_dim, lance_row_id, content_text, created_at, updated_at)
          VALUES (?1, ?2, ?3, 'text', 3, 'row', ?4, 1, 1)`, [unit + '_' + i, unit, i, content]);
      }
    }
    conn.run("UPDATE files SET deleted_at = '2026-03-01' WHERE id = 'file_deleted'");
    seedResource('res_active', 'other text');
    conn.run("UPDATE files SET resource_id = 'res_active' WHERE id = 'file_replaced'");
    const hits = await invoke<DstuNode[]>('dstu_search_in_folder', { folderId: folder.id, query: 'entropy' });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: 'file_v3', metadata: { searchLocations: [
      { page: 8, snippet: 'file_v3 entropy 8' }, { page: 63, snippet: 'file_v3 entropy 63' },
    ] } });
    const all = await invoke<DstuNode[]>('dstu_search', { query: 'entropy' });
    expect(all.map(hit => hit.id).sort()).toEqual(['file_outside', 'file_v3']);
  });

  it('builds excerpts from the visible PDF attribution before clipping long destinations', async () => {
    const folder = await create('Readings');
    const query = 'normal_reading_questions.pdf';
    const label = `—— 摘自《${query}》第 1 页`;
    const href = `ds-anchor://v1/pdf/file_book?page=1&rect=0.08,0.78,0.82,0.01&quote=${query.repeat(12)}`;
    const content = `[${label}](${href})\n[第二处 **${query}**](${href}) 完`;
    seedNote('note_pdf', 'Attributions', { content });
    seedMembership(folder.id, 'note', 'note_pdf');
    for (const results of [
      await invoke<DstuNode[]>('dstu_search', { query }),
      await invoke<DstuNode[]>('dstu_search_in_folder', { folderId: folder.id, query }),
    ]) {
      expect(results).toHaveLength(1);
      expect(results[0]!.metadata).toMatchObject({
        noteLinksProjected: true, snippet: `${label}\n第二处 ${query} 完`,
        searchLocations: [
          { snippet: label, offset: '—— 摘自《'.length, before: '—— 摘自《', after: '》第 1 页' },
          { snippet: `第二处 ${query} 完`, offset: '第二处 '.length, before: '第二处 ', after: ' 完' },
        ],
      });
      expect(results[0]!.metadata).not.toHaveProperty('moreLocations');
    }
    expect(await invoke('dstu_get_content', { path: '/note_pdf' })).toBe(content);
  });

  it('keeps literal links in code and excludes hidden-only hits before paging and index fallback', async () => {
    const query = 'hiddenanchor';
    const link = `[Alias](ds-anchor://v1/pdf/${query})`;
    seedNote('note_hidden', 'Link', { content: link, updatedAt: iso(4) });
    seedNote('note_code', 'Code', { content: '`' + link + '`\n\n~~~\n' + link + '\n~~~', updatedAt: iso(2) });
    seedNote('note_stale', 'Old', { content: 'Other' });
    seedResource('res_old', '', { sourceId: 'note_stale', sourceTable: 'notes' });
    seedIndexSegment('res_old', link);
    const hits = await invoke<DstuNode[]>('dstu_search', { query });
    expect(hits.map(node => node.id)).toEqual(['note_code']);
    expect(hits[0]!.metadata).toMatchObject({
      noteLinksProjected: true, searchLocations: [{ snippet: '`' + link + '`' }, { snippet: link }],
    });
    const page = await invoke<DstuNode[]>('dstu_search', { query, options: { typeFilter: 'note', limit: 1 } });
    expect(page.map(node => node.id)).toEqual(['note_code']);
  });

  it('finds rendered filenames with raw, escaped and mixed underscores before paging', async () => {
    const folder = await create('Readings');
    const query = 'normal_reading_answers.pdf';
    const raw = String.raw`normal\_reading\_answers.pdf`;
    seedFile('tb_answers', query, { mime: 'application/pdf' });
    for (const [id, content] of [
      ['note_plain', query],
      ['note_mixed', String.raw`normal_reading\_answers.pdf`],
      ['note_escaped', `📚 ${raw} here\n2. ${raw} again`],
      ['note_unrelated', 'normal _reading _answers.pdf'],
      ['note_code', '`' + raw + '`'],
    ] as const) {
      seedNote(id, 'Lecture', { content });
      seedMembership(folder.id, 'note', id);
    }
    const all = await invoke<DstuNode[]>('dstu_search', { query });
    expect(all.map(node => node.id).sort()).toEqual(['note_escaped', 'note_mixed', 'note_plain', 'tb_answers']);
    const folderHits = await invoke<DstuNode[]>('dstu_search_in_folder', { folderId: folder.id, query });
    expect(folderHits.map(node => node.id).sort()).toEqual(['note_escaped', 'note_mixed', 'note_plain']);
    const escaped = await invoke<DstuNode[]>('dstu_search', { query: raw });
    expect(escaped.map(node => node.id).sort()).toEqual(['note_code', 'note_escaped']);
    for (const nodes of [all, folderHits, escaped]) {
      expect(nodes.find(node => node.id === 'note_escaped')?.metadata).toMatchObject({
        snippet: `📚 ${query} here\n2. ${query} again`,
        searchLocations: [
          { snippet: `📚 ${query} here`, offset: 3, before: '📚 ', after: ' here' },
          { snippet: `2. ${query} again`, offset: 3, before: '2. ', after: ' again' },
        ],
      });
    }
    expect(escaped.find(node => node.id === 'note_code')?.metadata).toMatchObject({ snippet: '`' + raw + '`' });
    const pages = await Promise.all([0, 1, 2].map(offset =>
      invoke<DstuNode[]>('dstu_search', { query, options: { typeFilter: 'note', offset, limit: 1 } })));
    expect(pages.flat().map(node => node.id).sort()).toEqual(['note_escaped', 'note_mixed', 'note_plain']);
  });

  it('keeps the same source across a full FTS page and across LIKE fallback pages', async () => {
    const query = 'normal_reading_answers.pdf';
    for (let i = 49; i >= 0; i--) {
      seedNote(`note_${String(i).padStart(2, '0')}`, 'Notes', {
        content: String.raw`normal\_reading\_answers.pdf`, updatedAt: iso(1),
      });
    }
    for (let i = 0; i < 3; i++) {
      seedNote(`note_decoy_${i}`, 'Notes', {
        content: 'normalXYZ_readingXYZ_answers.pdf', updatedAt: iso(2),
      });
    }
    const page = (offset: number) => invoke<DstuNode[]>('dstu_search', {
      query, options: { typeFilter: 'note', limit: 1, offset },
    });
    const checkPages = async () => {
      expect(await page(0)).toMatchObject([{ id: 'note_00' }]);
      expect(await page(49)).toMatchObject([{ id: 'note_49' }]);
      expect(await page(50)).toEqual([]);
    };
    await checkPages();
    conn.exec('ALTER TABLE notes_fts RENAME TO offline_notes_fts');
    await checkPages();
    conn.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, content='', tokenize='trigram')");
    await checkPages();
  });

  it('preserves literal slashes in code, escaped paths, short queries and titles', async () => {
    seedNote('note_short', 'Short', { content: String.raw`x\_y` });
    seedNote('note_real', 'Path', { content: String.raw`C:\docs\a\\_file` });
    seedNote('note_title', String.raw`C:\docs\a\_file`);
    seedNote('note_code', 'Code', { content: '~~~\n' + String.raw`C:\docs\a\_file` + '\n~~~' });
    seedNote('note_decoy', 'Other', { content: String.raw`xtra_y, C:\docs\a_file` });
    const search = (query: string) => invoke<DstuNode[]>('dstu_search', { query, options: { typeFilter: 'note' } });
    expect(await search('x_y')).toMatchObject([{ id: 'note_short', metadata: { snippet: 'x_y' } }]);
    const hits = await search(String.raw`C:\docs\a\_file`);
    expect(hits.map(node => node.id).sort()).toEqual(['note_code', 'note_real', 'note_title']);
    expect(hits.find(node => node.id === 'note_real')?.metadata).toMatchObject({ snippet: String.raw`C:\docs\a\_file` });
    expect((await search('a_file')).map(node => node.id)).toEqual(['note_decoy']);
  });

  it('keeps a bounded set of literal note passages and marks truncation', async () => {
    seedNote('note_focus', 'Lesson', { content: 'x_%[x] y\n'.repeat(12) });
    const results = await invoke<DstuNode[]>('dstu_search', { query: '_%[x]' });
    const meta = results[0]?.metadata as { searchLocations: unknown[]; moreLocations: boolean };
    expect(meta.searchLocations).toHaveLength(8);
    expect(meta.moreLocations).toBe(true);
    expect(meta.searchLocations[1]).toMatchObject({ before: 'x', after: ' y', offset: 1 });
  });

  it('identifies memory by active folder membership, including default facts and space roots', async () => {
    host.ctx.provide('settings', createSettingsService({
      db: () => storage.database('mistakes'), secureStore: () => null,
      secrets: { isSensitiveKey: () => false },
    }));
    const quiet = () => undefined;
    host.ctx.provide('log', {
      logger: (target: string) => ({ target, error: quiet, warn: quiet, info: quiet, debug: quiet, trace: quiet }),
      write: quiet,
    });
    await host.install(memoryPlugin);
    const fact = await invoke<{ noteId: string }>('memory_write', {
      title: '偏好', content: '复习喜欢用图解', folderPath: '经历/学科状态',
    });
    const repo = notesRepository();
    const ordinary = await create('同名目录');
    const other = repo.createNoteInFolder({ title: '课堂', content: '复习喜欢用图解', tags: ['_type:study'] }, ordinary.id, conn);
    const root = await create('空间');
    const space = await create('独立记忆');
    host.ctx.vfsRepo.studySpaces.upsertProfile(conn, {
      spaceId: 'grp_search', rootFolderId: root.id, memoryFolderId: space.id, memoryScope: 'space_isolated',
    });
    const study = repo.createNoteInFolder({ title: '空间图解', content: '课程', tags: ['_type:study'] }, space.id, conn);
    const query = '图解';
    const hits = await invoke<DstuNode[]>('dstu_search', { query });
    expect(hits.find(item => item.id === fact.noteId)?.metadata).toMatchObject({ tags: [], isMemory: true });
    expect(hits.find(item => item.id === other.id)?.metadata).toMatchObject({ tags: ['_type:study'], isMemory: false });
    expect(hits.find(item => item.id === study.id)?.metadata).toMatchObject({ isMemory: true });
    const folderHits = await invoke<DstuNode[]>('dstu_search_in_folder', { folderId: space.id, query });
    expect(folderHits[0]?.metadata).toMatchObject({ isMemory: true });
    conn.run("UPDATE vfs_study_space_profiles SET deleted_at = 1 WHERE memory_folder_id = ?1", [space.id]);
    const after = await invoke<DstuNode[]>('dstu_search', { query, options: { typeFilter: 'note' } });
    expect(after.find(item => item.id === study.id)?.metadata).toMatchObject({ isMemory: false });
  });

  it('finds live folder bodies before paging and keeps matches even when the title also matches', async () => {
    const folder = await create('课堂');
    for (const [id, title, content, day] of [
      ['note_title', 'ATP', '另一段', 1],
      ['note_both', 'ATP 标题', '正文也有 atp', 2],
      ['note_body', '正文命中', '光反应 ATP 和 NADPH', 3],
      ['note_hidden', '__hidden__', 'ATP', 4],
    ] as const) {
      seedNote(id, title, { content, updatedAt: iso(day) });
      seedMembership(folder.id, 'note', id);
    }
    seedNote('note_outside', '其他课', { content: 'ATP' });
    const search = (options = {}) => invoke<DstuNode[]>('dstu_search_in_folder', {
      folderId: folder.id, query: 'ATP', options,
    });
    const hits = await search();
    expect(hits.map(node => node.id)).toEqual(['note_body', 'note_both', 'note_title']);
    expect(hits[0]!.metadata).toMatchObject({ snippet: '光反应 ATP 和 NADPH' });
    expect(hits[1]!.metadata).toMatchObject({ snippet: '正文也有 atp' });
    expect(hits[2]!.metadata).not.toHaveProperty('snippet');
    expect((await search({ limit: 1, offset: 1 })).map(node => node.id)).toEqual(['note_both']);
    expect(await search({ types: ['file'] })).toEqual([]);
  });

  it('keeps a long pasted match intact when it fits the snippet, with literal LIKE characters', async () => {
    const folder = await create('长句');
    const query = '温度提高了10%_'.repeat(12) + '🧪';
    const prefix = '观测记录'.repeat(30);
    for (const [id, text] of [['note_target', query], ['note_other', query.replaceAll('%_', 'xx')]] as const) {
      seedNote(id, '观测', { content: prefix + text + '后续'.repeat(90) });
      seedMembership(folder.id, 'note', id);
    }
    const hits = await invoke<DstuNode[]>('dstu_search_in_folder', { folderId: folder.id, query });
    expect(hits).toMatchObject([{ id: 'note_target', metadata: { snippet: expect.stringContaining(query) } }]);
  });

  it('scopes index recall before any limit, even past 50 outside matches', async () => {
    const folder = await create('课程');
    for (let i = 0; i < 55; i++) {
      const resourceId = 'res_aa' + i;
      seedResource(resourceId, '', { sourceId: 'file_aa' + i, sourceTable: 'files' });
      seedIndexSegment(resourceId, '光合作用');
    }
    seedFile('file_zz', 'lecture.txt');
    seedMembership(folder.id, 'file', 'file_zz');
    seedResource('res_zz', '', { sourceId: 'file_zz', sourceTable: 'files' });
    seedIndexSegment('res_zz', '课件里的光合作用');
    for (const options of [{}, { limit: 1 }]) {
      const hits = await invoke<DstuNode[]>('dstu_search_in_folder', { folderId: folder.id, query: '光合作用', options });
      expect(hits).toMatchObject([{ id: 'file_zz', metadata: { snippet: '课件里的光合作用', matchSource: 'index' } }]);
    }
  });

  it('searches inside a folder by title, ignores essay members and applies limit', async () => {
    const folder = await create('资料');
    seedNote('note_member', '微积分成员', { updatedAt: iso(2) });
    seedSession('essay_session_1', '微积分会话');
    seedMembership(folder.id, 'note', 'note_member');
    seedMembership(folder.id, 'essay', 'essay_session_1');
    seedNote('note_outside', '微积分外部', { updatedAt: iso(3) });

    const results = await invoke<DstuNode[]>('dstu_search_in_folder', {
      folderId: folder.id, query: '微积分',
    });
    expect(results.map(node => node.id)).toEqual(['note_member']);

    expect(await invoke<DstuNode[]>('dstu_search_in_folder', {
      folderId: folder.id, query: '微积分', options: { limit: 0 },
    })).toEqual([]);

    const global = await invoke<DstuNode[]>('dstu_search_in_folder', { query: '微积分' });
    expect(global.map(node => node.id).sort())
      .toEqual(['essay_session_1', 'note_member', 'note_outside']);

    await expect(invoke('dstu_search_in_folder', { folderId: 'fld_missing', query: 'x' }))
      .rejects.toBe('Folder not found: fld_missing');
  });

  it('restricts indexed recall to the searched folder', async () => {
    const folder = await create('索引文件夹');
    seedNote('note_member', '成员', { content: '' });
    seedNote('note_outside', '外部', { content: '' });
    seedMembership(folder.id, 'note', 'note_member');
    seedResource('res_member', '索引召回内容', {
      sourceId: 'note_member', sourceTable: 'notes',
    });
    seedResource('res_outside', '索引召回内容', {
      sourceId: 'note_outside', sourceTable: 'notes',
    });
    seedIndexSegment('res_member', '索引召回内容 A');
    seedIndexSegment('res_outside', '索引召回内容 B');

    const results = await invoke<DstuNode[]>('dstu_search_in_folder', {
      folderId: folder.id, query: '索引召回',
    });
    expect(results.map(node => node.id)).toEqual(['note_member']);
    expect(results[0]!.metadata).toMatchObject({ matchSource: 'index' });
  });
});
