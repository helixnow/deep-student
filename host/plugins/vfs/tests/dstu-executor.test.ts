import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createSettingsService } from '../../../platform/settings/index.ts';
import { writeZip } from '../../../platform/util/node.ts';
import { ChatV2Emitter, NoopEventSink } from '../../chat/api.ts';
import { normalizeRuntimeRelativePath } from '../../agent-workspace/api.ts';
import plugin from '../index.ts';
// boundary-allow cross-plugin-impl: real table owners for the executor integration path
import notesPlugin from '../../notes/index.ts';
// boundary-allow cross-plugin-impl: real table owners for the executor integration path
import reposPlugin from '../../vfs-repos/index.ts';
import indexPlugin from '../../vfs-index/index.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
import type { DstuUploadPort, MindmapXmlNode, MindmapXmlParser } from '../api.ts';
import { enforceScopedTargetFolder, resolveTurnScopeWithConn } from '../src/tools/resource-scope.ts';
import { executeFolderList } from '../src/tools/resource-search-folders.ts';
import { executeDirectoryImport } from '../src/tools/directory-import.ts';
import { fs as vfsLocalFs } from '../src/local-runtime.ts';
import { DstuToolExecutor, DSTU_TOOL_NAMES, requiredUploadLocator, mimeTypeFromName,
  invalidArgs, parseTrashPagination, rejectUnknownArgs, requiredString } from '../src/tools/dstu-executor.ts';

const xmlParser: MindmapXmlParser = {
  parse(text) {
    const dom = new JSDOM(text, { contentType: 'text/xml' });
    const convert = (node: Node): MindmapXmlNode => {
      const element = node.nodeType === 1 ? (node as Element) : null;
      return {
        kind: element ? 'element' : node.nodeType === 3 || node.nodeType === 4 ? 'text' : 'other',
        localName: element?.localName ?? '',
        text: node.nodeType === 3 || node.nodeType === 4 ? node.nodeValue : null,
        attributes: element
          ? [...element.attributes].map((attr) => ({
              localName: attr.localName,
              namespace: attr.namespaceURI,
              value: attr.value,
            }))
          : [],
        children: [...node.childNodes].map(convert),
      };
    };
    try {
      return convert(dom.window.document.documentElement);
    } finally {
      dom.window.close();
    }
  },
};

let host: TestHost, root: string, storage: ReturnType<typeof createStorageService>;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dstu-executor-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const result = await storage.migrations.runAll(); expect(result.success, result.error ?? '').toBe(true);
  const settings = createSettingsService({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    secrets: { isSensitiveKey: () => false },
  });
  const memStore = new Map<string, string>();
  const memoryConfig = {
    getRawSetting: (key: string) => settings.get(key),
    get: (key: string) => memStore.get(key) ?? settings.get(key),
    set: (key: string, value: string) => {
      memStore.set(key, value);
    },
  };
  host = await createTestHost({
    plugins: [pathsPlugin, notesPlugin, reposPlugin, indexPlugin, plugin],
    provide: {
      storage,
      settings,
      memoryConfig,
      mindmapXml: xmlParser,
      docs: { isPlainTextCodeExtension: (ext: string) => ['ts', 'py', 'rs'].includes(ext) },
    },
    app: { dataDir: root },
  });
}, 120_000);
afterAll(async () => { await host?.dispose(); storage?.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
const executor = () => new DstuToolExecutor({ database: host.ctx.vfsDatabase, log: host.ctx.logger,
  emit: (name, value) => host.ctx.backendEvents.emit(name, value), index: {
    cleanup: async id => { await host.ctx.vfs.unitIndex.deleteResourceIndexFull(id, host.ctx.vfsIndex.lance); },
    cleanupVectors: async ids => { for (const id of ids) { await host.ctx.vfsIndex.lance.deleteByResource('text', id); await host.ctx.vfsIndex.lance.deleteByResource('multimodal', id); } },
  } });
it('handles_exact_dstu_tool_surface', () => {
  const value = executor();
  for (const name of DSTU_TOOL_NAMES) { expect(value.canHandle(name)).toBe(true); expect(value.canHandle(`builtin-${name}`)).toBe(true); }
  expect(value.canHandle('builtin-resource_read')).toBe(false); expect(value.canHandle('builtin-dstu_empty_trash')).toBe(false);
});
it('risk_levels_match_product_contract', () => {
  const value = executor();
  expect(value.sensitivityLevel('builtin-dstu_list_trash')).toBe('low');
  expect(value.sensitivityLevel('builtin-dstu_set_favorite')).toBe('low');
  expect(value.sensitivityLevel('builtin-dstu_purge')).toBe('high');
  for (const name of DSTU_TOOL_NAMES.filter(name => !['dstu_list_trash', 'dstu_set_favorite', 'dstu_purge'].includes(name))) expect(value.sensitivityLevel(name)).toBe('medium');
});
it('list_trash_is_the_only_parallel_read', () => {
  expect(executor().concurrencyClass('builtin-dstu_list_trash')).toBe('read_only');
  expect(executor().concurrencyClass('builtin-dstu_set_favorite')).toBe('serial');
});
it('secx_08_upload_source_requires_managed_runtime_locator', () => {
  expect(requiredUploadLocator({ root_id: 'temp', relative_path: 'attachments/a.pdf' })).toEqual(['temp', 'attachments/a.pdf']);
  for (const args of [{}, { root_id: 'temp' }, { relative_path: 'a.pdf' }]) expect(() => requiredUploadLocator(args)).toThrow();
  expect(() => normalizeRuntimeRelativePath('/tmp/a.pdf')).toThrow();
  expect(() => normalizeRuntimeRelativePath('../a.pdf')).toThrow();
  expect(() => rejectUnknownArgs({ local_path: '/tmp/a.pdf' }, ['root_id', 'relative_path', 'folder_id', 'name', 'mime_type'])).toThrow();
});
it('mime_inference_covers_primary_document_types', () => {
  expect(mimeTypeFromName('a.pdf')).toBe('application/pdf'); expect(mimeTypeFromName('a.PNG')).toBe('image/png');
  expect(mimeTypeFromName('a.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  expect(mimeTypeFromName('a.unknown')).toBe('application/octet-stream');
});
it('structured_errors_are_machine_readable', () => {
  expect(JSON.parse(invalidArgs('bad', 'fix it'))).toMatchObject({ code: 'INVALID_ARGS', retryable: false });
});
it('trash_pagination_matches_global_read_limit', () => {
  expect(parseTrashPagination({})).toEqual([20, 0]); expect(parseTrashPagination({ limit: 1, offset: 7 })).toEqual([1, 7]);
  for (const args of [{ limit: 0 }, { limit: 21 }, { offset: -1 }, { unknown: true }]) expect(() => parseTrashPagination(args)).toThrow();
  expect(() => rejectUnknownArgs({ title: 'ok', extra: 1 }, ['title'])).toThrow();
  expect(() => requiredString({ title: '  ' }, 'title')).toThrow();
});
it('folder_create_and_trash_listing_use_real_migrated_vfs_repository', async () => {
  const value = executor();
  const context = { message_id: 'm', block_id: 'b', variant_id: null, skill_state_version: null, round_id: null,
    emitter: new ChatV2Emitter(new NoopEventSink(), 'dstu-executor'),
    emitToolCallStart() {}, saveToolBlock() {}, isCancelled: () => false };
  const created = await value.execute({ id: 'c', name: 'dstu_folder_create', arguments: { title: 'Agent repository folder', icon: 'folder', color: '#336699' } }, context);
  expect(created.success).toBe(true);
  const output = created.output as { folder: { id: string; title: string; color: string } };
  const row = storage.database('vfs').get<{ title: string; color: string }>('SELECT title,color FROM folders WHERE id = ?', [output.folder.id]);
  expect(row).toEqual({ title: 'Agent repository folder', color: '#336699' });
  await host.invoke('dstu_folder_delete', { folderId: output.folder.id });
  const listed = await value.execute({ id: 'l', name: 'dstu_list_trash', arguments: {} }, context);
  expect(listed.success).toBe(true);
  expect((listed.output as { items: { id: string; path: string }[] }).items.find(n => n.id === output.folder.id)?.path).toBe(`/_trash/${output.folder.id}`);
});

it('puts a new folder below the Study Space root and accepts it under the unchanged turn snapshot', async () => {
  const { id: spaceRoot } = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Scoped workspace' });
  const context = {
    services: host.ctx, message_id: 'm', block_id: 'b', variant_id: null,
    skill_state_version: null, round_id: null,
    emitter: new ChatV2Emitter(new NoopEventSink(), 'dstu-scope'),
    emitToolCallStart() {}, saveToolBlock() {}, isCancelled: () => false,
    study_context_resolution: {
      kind: 'resolved' as const,
      value: { sessionId: 'sess_res_b', workspaceId: null, runtimeRootId: null,
          spaceRootFolderPath: null, contextLabel: null, memoryScope: 'space_isolated' as const, spaceId: 'space', rootFolderId: spaceRoot, folderIds: [spaceRoot], kbRestricted: true },
    },
  };
  const tool = executor();
  const created = await tool.execute({ id: 'create', name: 'dstu_folder_create', arguments: { title: 'Exercises' } }, context);
  expect(created.success, created.error ?? '').toBe(true);
  const { folder, path: folderPath } = created.output as { folder: { id: string; parentId: string }; path: string };
  expect(folder.parentId).toBe(spaceRoot);
  const scope = resolveTurnScopeWithConn(host.ctx.vfsDatabase.getConnSafe(), context);
  expect(enforceScopedTargetFolder(folder.id, scope)).toBe(folder.id);
  expect(executeFolderList(host.ctx, { parent_id: spaceRoot, include_count: false }, scope))
    .toMatchObject({ folders: [{ id: folder.id, parent_id: spaceRoot }] });
  const deleted = await tool.execute({ id: 'delete', name: 'dstu_delete', arguments: { path: folderPath } }, context);
  expect(deleted.success, deleted.error ?? '').toBe(true);
});

it('imports a Bilibili shortcut with its requested episode intact', async () => {
  const source = path.join(root, 'video-shortcuts');
  fs.mkdirSync(source);
  const url = 'https://www.bilibili.com/video/BV1xx411c7mD/?p=7';
  fs.writeFileSync(path.join(source, 'Lecture.url'), `[InternetShortcut]\nURL=${url}\n`);
  const importer = vi.fn(async () => ({
    status: 'imported' as const, fileId: 'file_episode', resourceId: null,
    placement: 'canonical' as const, subtitleImported: false, subtitleNotice: null,
  }));
  const result = await executeDirectoryImport({
    database: host.ctx.vfsDatabase, repos: host.ctx.vfsRepo, log: host.ctx.logger,
    emit: (name, value) => host.ctx.backendEvents.emit(name, value),
    roots: { rootById: (id) => ({ id, kind: 'authorized', path: source, label: 'Videos', description: '',
      access: 'read_only', session_scoped: false, configured: true }), revalidate: () => fs.realpathSync(source) },
    bilibiliImporter: () => ({ addBilibiliLinkWithReceipt: importer }),
  }, { rootId: 'video-shortcuts', relativePath: '.', mode: 'import', sessionId: 'sess_shortcut' });
  expect(importer).toHaveBeenCalledWith(expect.objectContaining({ input: url, allowWithoutSubtitle: true }));
  expect(result.entries).toContainEqual(expect.objectContaining({
    name: 'Lecture.url', entityId: 'file_episode', disposition: 'imported',
    bookmark: { title: 'Lecture', url, bvid: 'BV1xx411c7mD', page: 7 },
  }));
});

it('imports directory pages without reprocessing earlier APKG or MDX files', async () => {
  const source = path.join(root, 'paged-course');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'a.apkg'), 'Anki package');
  fs.writeFileSync(path.join(source, 'b.mdx'), '# Study guide');
  const importPath = vi.fn(async () => ({ documentId: 'apkg-course', importedCards: 42 }));
  const deps = {
    database: host.ctx.vfsDatabase, repos: host.ctx.vfsRepo, log: host.ctx.logger,
    roots: { rootById: (id: string) => ({ id, kind: 'authorized' as const, path: source, label: 'Course',
      description: '', access: 'read_only' as const, session_scoped: false, configured: true }),
    revalidate: () => fs.realpathSync(source) },
    apkgImporter: () => ({ importPathAsync: importPath, importBytesAsync: importPath }),
  };
  const request = { rootId: 'paged-course', mode: 'import' as const, limit: 1,
    toolContext: { session_id: 'sess_course', isCancelled: () => false } };
  const first = await executeDirectoryImport(deps, request);
  expect(first.nextOffset).toBe(1);
  expect(first.entries).toEqual([expect.objectContaining({ name: 'a.apkg', entityType: 'flashcards', importedCards: 42 })]);
  const second = await executeDirectoryImport(deps, { ...request, offset: first.nextOffset });
  expect(second.nextOffset).toBeNull();
  expect(second.entries).toEqual([expect.objectContaining({ name: 'b.mdx', entityType: 'note', disposition: 'imported' })]);
  expect(second.rootFolderId).toBe(first.rootFolderId);
  expect(importPath).toHaveBeenCalledTimes(1);
});

it('streams local media in dstu_upload_file without readFileBounded and imports a 72-entry mixed directory idempotently', async () => {
  const courseDir = path.join(root, 'course-pack-72');
  fs.mkdirSync(path.join(courseDir, 'lectures'), { recursive: true });
  fs.mkdirSync(path.join(courseDir, 'unit-a'), { recursive: true });
  fs.mkdirSync(path.join(courseDir, 'unit-b'), { recursive: true });
  fs.mkdirSync(path.join(courseDir, 'textbooks'), { recursive: true });
  fs.mkdirSync(path.join(courseDir, 'maps'), { recursive: true });
  fs.mkdirSync(path.join(courseDir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(courseDir, 'bin'), { recursive: true });

  // 1. Streamed lecture video (> 512 KiB multi-chunk payload)
  const videoBytes = Buffer.alloc(600 * 1024, 0x42);
  fs.writeFileSync(path.join(courseDir, 'lectures', 'week01-intro.mp4'), videoBytes);

  // 2 & 3. Equal-name + equal-size + IDENTICAL content in two distinct folders -> canonical + mounted
  const identicalSyllabus = 'Course syllabus v1 — identical bytes across units\n';
  fs.writeFileSync(path.join(courseDir, 'unit-a', 'syllabus.txt'), identicalSyllabus);
  fs.writeFileSync(path.join(courseDir, 'unit-b', 'syllabus.txt'), identicalSyllabus);

  // 4 & 5. Equal-name + equal-size + DISTINCT content in two distinct folders -> both canonical!
  fs.writeFileSync(path.join(courseDir, 'unit-a', 'formulas.txt'), 'E = mc^2 [Unit A]\n');
  fs.writeFileSync(path.join(courseDir, 'unit-b', 'formulas.txt'), 'F = m * a [Unit B]\n');

  // 6. PDF textbook
  fs.writeFileSync(path.join(courseDir, 'textbooks', 'calculus-ch1.pdf'), '%PDF-1.7\nCalculus Chapter 1\n%%EOF\n');

  // 7 & 8. Mindmaps (.xmind and .mm)
  const xmindZip = writeZip([
    {
      name: 'content.json',
      data: Buffer.from(
        JSON.stringify([{ rootTopic: { id: 'r1', title: 'Limits Overview', children: { attached: [{ id: 'c1', title: 'Squeeze Theorem' }] } } }]),
      ),
    },
  ]);
  fs.writeFileSync(path.join(courseDir, 'maps', 'chapter1.xmind'), xmindZip);
  fs.writeFileSync(
    path.join(courseDir, 'maps', 'chapter2.mm'),
    '<map><node TEXT="Derivatives"><node TEXT="Chain Rule"/></node></map>',
  );

  // 9..70. 62 Markdown study notes -> brings regular supported files + 1 unsupported + 1 symlink = 72 entries total!
  for (let i = 1; i <= 62; i += 1) {
    const padded = String(i).padStart(2, '0');
    fs.writeFileSync(path.join(courseDir, 'notes', `note-${padded}.md`), `# Lecture Note ${padded}\n\nKey theorem ${padded}.\n`);
  }

  // 71. Unsupported binary (.exe) -> rejected
  fs.writeFileSync(path.join(courseDir, 'bin', 'installer.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00]));

  // 72. Symlink -> skipped safely without following outside or double-importing
  const outsideTarget = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideTarget, 'outside secret');
  fs.symlinkSync(outsideTarget, path.join(courseDir, 'outside-link.txt'));

  const uploadPort = host.ctx.get('dstuUpload') as DstuUploadPort;
  const fullExecutor = new DstuToolExecutor({
    database: host.ctx.vfsDatabase,
    repos: host.ctx.vfsRepo,
    upload: uploadPort,
    roots: {
      rootById: (rootId) => ({
        id: rootId,
        kind: 'authorized',
        path: fs.realpathSync(courseDir),
        label: 'Course Pack',
        description: 'Authorized course pack directory',
        access: 'read_only',
        session_scoped: false,
        configured: true,
      }),
      revalidate: () => fs.realpathSync(courseDir),
    },
    textbookImporter: () => ({}),
    mindmapXml: () => xmlParser,
    isPlainTextCodeExtension: () => false,
    log: host.ctx.logger,
    emit: (name, value) => host.ctx.backendEvents.emit(name, value),
    index: {
      cleanup: async () => undefined,
      cleanupVectors: async () => undefined,
    },
  });

  expect(fullExecutor.hasDynamicSensitivity('builtin-dstu_import_directory')).toBe(true);
  expect(fullExecutor.sensitivityLevelForCall('builtin-dstu_import_directory', { mode: 'inspect' })).toBe('low');
  expect(fullExecutor.sensitivityLevelForCall('builtin-dstu_import_directory', { mode: 'import' })).toBe('medium');

  const toolCtx = {
    session_id: 'sess_dir_import',
    message_id: 'm_dir',
    block_id: 'b_dir',
    variant_id: null,
    skill_state_version: null,
    round_id: null,
    emitter: new ChatV2Emitter(new NoopEventSink(), 'dstu-executor'),
    emitToolCallStart() {},
    saveToolBlock() {},
    isCancelled: () => false,
  };

  // Part A: Verify dstu_upload_file streams local media WITHOUT calling readFileBounded
  const boundedSpy = vi.spyOn(vfsLocalFs, 'readFileBounded');
  try {
    const directMediaDir = path.join(root, 'direct-media');
    fs.mkdirSync(directMediaDir, { recursive: true });
    fs.writeFileSync(path.join(directMediaDir, 'standalone-lecture.mp4'), Buffer.alloc(300 * 1024, 0x55));
    const mediaExecutor = new DstuToolExecutor({
      database: host.ctx.vfsDatabase,
      repos: host.ctx.vfsRepo,
      upload: uploadPort,
      roots: {
        rootById: (rootId) => ({
          id: rootId,
          kind: 'authorized',
          path: fs.realpathSync(directMediaDir),
          label: 'Direct Media',
          description: 'Authorized direct media directory',
          access: 'read_only',
          session_scoped: false,
          configured: true,
        }),
        revalidate: () => fs.realpathSync(directMediaDir),
      },
      log: host.ctx.logger,
      emit: () => undefined,
      index: { cleanup: async () => undefined, cleanupVectors: async () => undefined },
    });
    const uploadedMedia = await mediaExecutor.execute(
      {
        id: 'up_mp4',
        name: 'builtin-dstu_upload_file',
        arguments: { root_id: 'authorized_media', relative_path: 'standalone-lecture.mp4' },
      },
      toolCtx,
    );
    expect(uploadedMedia.success, uploadedMedia.error ?? '').toBe(true);
    expect(boundedSpy).not.toHaveBeenCalled();
  } finally {
    boundedSpy.mockRestore();
  }

  // Part B: Inspect mode with pagination accounts for all 79 entries (7 dirs + 71 files + 1 symlink) without creating VFS folders
  const foldersBeforeInspect = storage.database('vfs').pluck<number>('SELECT COUNT(*) FROM folders WHERE deleted_at IS NULL');
  const page1 = await fullExecutor.execute(
    { id: 'ins_1', name: 'builtin-dstu_import_directory', arguments: { root_id: 'authorized_course', mode: 'inspect', limit: 30, offset: 0 } },
    toolCtx,
  );
  const page2 = await fullExecutor.execute(
    { id: 'ins_2', name: 'builtin-dstu_import_directory', arguments: { root_id: 'authorized_course', mode: 'inspect', limit: 30, offset: 30 } },
    toolCtx,
  );
  const page3 = await fullExecutor.execute(
    { id: 'ins_3', name: 'builtin-dstu_import_directory', arguments: { root_id: 'authorized_course', mode: 'inspect', limit: 30, offset: 60 } },
    toolCtx,
  );
  expect(page1.success && page2.success && page3.success).toBe(true);
  const out1 = page1.output as { total_entries: number; has_more: boolean; entries: Array<{ relativePath: string }> };
  const out2 = page2.output as { total_entries: number; has_more: boolean; entries: Array<{ relativePath: string }> };
  const out3 = page3.output as { total_entries: number; has_more: boolean; entries: Array<{ relativePath: string }> };
  expect(out1.total_entries).toBe(79);
  expect(out1.has_more).toBe(true);
  expect(out2.has_more).toBe(true);
  expect(out3.has_more).toBe(false);
  expect(out1.entries.length + out2.entries.length + out3.entries.length).toBe(79);
  expect(storage.database('vfs').pluck<number>('SELECT COUNT(*) FROM folders WHERE deleted_at IS NULL')).toBe(foldersBeforeInspect);

  // Part C: Import mode accounts for all 79 entries and preserves both identical-hash mounts & distinct-content files
  const targetParent = await host.invoke<{ id: string }>('dstu_folder_create', { title: 'Semester Space' });
  const imported = await fullExecutor.execute(
    {
      id: 'imp_1',
      name: 'builtin-dstu_import_directory',
      arguments: {
        root_id: 'authorized_course',
        mode: 'import',
        folder_id: targetParent.id,
        create_subfolder: true,
        limit: 500,
        offset: 0,
      },
    },
    toolCtx,
  );
  expect(imported.success, imported.error ?? '').toBe(true);
  const impOut = imported.output as {
    root_folder_id: string;
    total_entries: number;
    summary: {
      total: number;
      fileCount: number;
      directoryCount: number;
      imported: number;
      reused: number;
      skipped: number;
      rejected: number;
      failed: number;
    };
    entries: Array<{
      relativePath: string;
      disposition: string;
      placement?: string;
      entityId?: string | null;
      targetFolderId?: string | null;
    }>;
  };
  expect(impOut.total_entries).toBe(79);
  expect(impOut.summary.directoryCount).toBe(7);
  expect(impOut.summary.fileCount).toBe(71);
  expect(impOut.summary.failed).toBe(0);
  expect(impOut.summary.skipped).toBe(1); // symlink
  expect(impOut.summary.rejected).toBe(1); // .exe
  expect(impOut.summary.imported + impOut.summary.reused + impOut.summary.skipped + impOut.summary.rejected).toBe(79);

  // Equal-name/equal-size IDENTICAL bytes -> first canonical, second mounted in unit-b!
  const syllabusA = impOut.entries.find((e) => e.relativePath === 'unit-a/syllabus.txt')!;
  const syllabusB = impOut.entries.find((e) => e.relativePath === 'unit-b/syllabus.txt')!;
  expect(syllabusA.entityId).toBeTruthy();
  expect(syllabusB.entityId).toBe(syllabusA.entityId);
  expect(syllabusA.placement).toBe('canonical');
  expect(syllabusB.placement).toBe('mounted');
  expect(syllabusA.targetFolderId).not.toBe(syllabusB.targetFolderId);

  // Equal-name/equal-size DISTINCT bytes -> two distinct canonical IDs!
  const formulasA = impOut.entries.find((e) => e.relativePath === 'unit-a/formulas.txt')!;
  const formulasB = impOut.entries.find((e) => e.relativePath === 'unit-b/formulas.txt')!;
  expect(formulasA.entityId).toBeTruthy();
  expect(formulasB.entityId).toBeTruthy();
  expect(formulasA.entityId).not.toBe(formulasB.entityId);
  expect(formulasA.placement).toBe('canonical');
  expect(formulasB.placement).toBe('canonical');

  // Mindmaps (.xmind & .mm), PDF, and video all created canonical records
  expect(impOut.entries.find((e) => e.relativePath === 'maps/chapter1.xmind')?.disposition).toBe('imported');
  expect(impOut.entries.find((e) => e.relativePath === 'maps/chapter2.mm')?.disposition).toBe('imported');
  expect(impOut.entries.find((e) => e.relativePath === 'textbooks/calculus-ch1.pdf')).toMatchObject({ disposition: 'imported', entityType: 'file' });
  expect(impOut.entries.find((e) => e.relativePath === 'lectures/week01-intro.mp4')?.disposition).toBe('imported');
  expect(impOut.entries.find((e) => e.relativePath === 'bin/installer.exe')?.disposition).toBe('rejected');
  expect(impOut.entries.find((e) => e.relativePath === 'outside-link.txt')?.disposition).toBe('skipped');

  // Part D: Retry idempotency — re-running import reuses notes, mindmaps, files, and folders without duplicating!
  const vfsConn = storage.database('vfs');
  const countsAfterFirst = {
    notes: vfsConn.pluck<number>('SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL'),
    mindmaps: vfsConn.pluck<number>('SELECT COUNT(*) FROM mindmaps WHERE deleted_at IS NULL'),
    files: vfsConn.pluck<number>('SELECT COUNT(*) FROM files WHERE status = \'active\''),
  };
  const retried = await fullExecutor.execute(
    {
      id: 'imp_retry',
      name: 'builtin-dstu_import_directory',
      arguments: {
        root_id: 'authorized_course',
        mode: 'import',
        folder_id: targetParent.id,
        create_subfolder: true,
        limit: 500,
        offset: 0,
      },
    },
    toolCtx,
  );
  expect(retried.success, retried.error ?? '').toBe(true);
  const retryOut = retried.output as typeof impOut;
  expect(retryOut.root_folder_id).toBe(impOut.root_folder_id);
  expect({
    notes: vfsConn.pluck<number>('SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL'),
    mindmaps: vfsConn.pluck<number>('SELECT COUNT(*) FROM mindmaps WHERE deleted_at IS NULL'),
    files: vfsConn.pluck<number>('SELECT COUNT(*) FROM files WHERE status = \'active\''),
  }).toEqual(countsAfterFirst);

  // Part E: Native drag-drop grant gates vfs_import_directory(droppedDirectoryPath)
  await expect(
    host.invoke('vfs_import_directory', {
      mode: 'inspect',
      droppedDirectoryPath: courseDir,
    }),
  ).rejects.toThrow();

  host.emitNative('host://drag-drop-grant', { entries: [{ path: courseDir, kind: 'directory' }] });
  const grantedInspect = await host.invoke<{ totalEntries: number }>('vfs_import_directory', {
    mode: 'inspect',
    droppedDirectoryPath: courseDir,
  });
  expect(grantedInspect.totalEntries).toBe(79);
});
