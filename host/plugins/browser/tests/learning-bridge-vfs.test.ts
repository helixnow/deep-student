import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { PdfProcessingService, UnitBuilderService, VfsIndexingApi } from '../../vfs-index/api.ts';
import type { VfsFile, VfsReposService, VfsResource, VfsResourceMetadata } from '../../vfs-repos/api.ts';
import {
  TRUST_ORIGIN_WEB_UNTRUSTED,
  importDownloadToVfs,
  sanitizeVisibleMarkdown,
  saveActivePageToVfs,
} from '../src/learning-bridge.ts';

function createInMemoryVfs(options: { inTransaction?: boolean } = {}) {
  const filesById = new Map<string, VfsFile>();
  const filesBySha = new Map<string, VfsFile>();
  const resourcesById = new Map<string, VfsResource>();
  const sqlExecs: string[] = [];
  let seq = 0;

  const conn = {
    inTransaction: options.inTransaction === true,
    ...(options.inTransaction ? { exec: vi.fn((sql: string) => { sqlExecs.push(sql); }) } : {}),
  } as unknown as SqlExecutor;

  const repos = {
    folders: {
      folderExists: (_c: SqlExecutor, folderId: string) => folderId === 'folder_ok',
    },
    blobs: {
      blobExists: (_c: SqlExecutor, sha: string) => filesBySha.has(sha),
      storeBlob: (_c: SqlExecutor, _dir: string, data: Uint8Array) => ({
        hash: createHash('sha256').update(data).digest('hex'),
      }),
      removeUnregisteredBlobFile: vi.fn(),
      decrementRef: vi.fn(),
      cleanupBlob: vi.fn(),
    },
    files: {
      getBySha256: (_c: SqlExecutor, sha: string) => filesBySha.get(sha) ?? null,
      deleteFile: vi.fn((_c: SqlExecutor, id: string) => {
        const f = filesById.get(id);
        if (f) f.status = 'deleted';
      }),
      createFileWithDocDataInFolderOutcome: (
        _c: SqlExecutor,
        sha256: string,
        fileName: string,
        size: number,
        fileType: string,
        mimeType: string | null,
        blobHash: string | null,
        _orig: string | null,
        _folderId: string | null,
        _preview: string | null,
        extractedText: string | null,
      ): [VfsFile, boolean] => {
        const existing = filesBySha.get(sha256);
        if (existing) {
          existing.status = 'active';
          return [existing, false];
        }
        seq += 1;
        const id = `file_${seq}`;
        const resourceId = `res_${seq}`;
        const file: VfsFile = {
          id, resourceId, blobHash: blobHash ?? undefined, sha256, fileName, size, fileType,
          mimeType: mimeType ?? undefined, tags: [], isFavorite: false, bookmarks: [],
          extractedText: extractedText ?? undefined, status: 'active',
          createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z',
        };
        filesById.set(id, file);
        filesBySha.set(sha256, file);
        resourcesById.set(resourceId, {
          id: resourceId, hash: sha256, type: 'file', sourceId: id, sourceTable: 'files',
          storageMode: 'external', refCount: 1, createdAt: 1, updatedAt: 1,
        });
        return [file, true];
      },
    },
    resources: {
      getResource: (_c: SqlExecutor, id: string) => resourcesById.get(id) ?? null,
      updateResourceMetadataWithConn: vi.fn((_c: SqlExecutor, resourceId: string, metadataJson: string) => {
        const res = resourcesById.get(resourceId);
        if (res) res.metadata = JSON.parse(metadataJson) as VfsResourceMetadata;
      }),
    },
  } as unknown as VfsReposService;

  const unitBuilder = {
    syncResourceUnits: vi.fn(() => [{ id: 'u1' }]),
  } as unknown as UnitBuilderService;

  const indexing = {
    markResourcePending: vi.fn(),
    indexResource: vi.fn(async () => [1, 1536] as [number, number]),
  } as unknown as VfsIndexingApi;

  const pdfProcessing = {
    startPipeline: vi.fn(async () => {}),
  } as unknown as PdfProcessingService;

  return {
    conn,
    repos,
    filesById,
    resourcesById,
    sqlExecs,
    unitBuilder,
    indexing,
    pdfProcessing,
    deps: {
      connection: () => conn,
      blobsDir: () => 'blobs',
      repos: () => repos,
      unitBuilder: () => unitBuilder,
      indexing: () => indexing,
      pdfProcessing: () => pdfProcessing,
      now: () => new Date('2026-12-10T00:00:00.000Z'),
      dnsLookup: async () => ['93.184.216.34'],
    },
  };
}

describe('visible-markdown sanitization edge cases', () => {
  it('preserves fenced code blocks in markdown mode while stripping hidden inline HTML and comments', () => {
    const md = [
      '# Lecture',
      '```html',
      '<div style="display:none">KEEP_LITERAL_CODE_EXAMPLE</div>',
      '```',
      '<div style="width:0px;height:0px">HIDDEN_ZERO_BOX</div>',
      '<span style="text-indent: -9999px">HIDDEN_INDENT</span>',
      '<p style="clip-path: inset(100%)">HIDDEN_CLIP</p>',
      '<div hidden="false">VISIBLE_EXPLICIT_FALSE</div>',
      '<!-- HIDDEN_COMMENT -->',
    ].join('\n');

    const cleaned = sanitizeVisibleMarkdown({ markdown: md });
    expect(cleaned).toContain('KEEP_LITERAL_CODE_EXAMPLE');
    expect(cleaned).toContain('VISIBLE_EXPLICIT_FALSE');
    expect(cleaned).not.toContain('HIDDEN_ZERO_BOX');
    expect(cleaned).not.toContain('HIDDEN_INDENT');
    expect(cleaned).not.toContain('HIDDEN_CLIP');
    expect(cleaned).not.toContain('HIDDEN_COMMENT');
  });

  it('preserves MathML alttext and data-tex attributes while stripping nested same-tag hidden blocks', () => {
    const html = [
      '<section>',
      '<div style="visibility: collapse"><div>NESTED_SECRET</div></div>',
      '<math display="block" alttext="E = mc^2"><mi>E</mi></math>',
      '<span data-tex="a^2 + b^2 = c^2">rendered</span>',
      '<a href="https://example.edu/ref">Reference</a>',
      '</section>',
    ].join('');

    const cleaned = sanitizeVisibleMarkdown({ html });
    expect(cleaned).not.toContain('NESTED_SECRET');
    expect(cleaned).toContain('$$\nE = mc^2\n$$');
    expect(cleaned).toContain('$a^2 + b^2 = c^2$');
    expect(cleaned).toContain('[Reference](https://example.edu/ref)');
  });
});

describe('unified learning-bridge VFS commit pipeline', () => {
  it('handles missing dependencies, missing reader, empty content, invalid folder, and allowLoopback rules', async () => {
    const h = createInMemoryVfs();
    const unavail = await saveActivePageToVfs({ ...h.deps, repos: () => null }, { url: 'https://example.edu' });
    expect(unavail).toMatchObject({ ok: false, code: 'DEPENDENCY_UNAVAILABLE' });

    const noPage = await saveActivePageToVfs(h.deps, {});
    expect(noPage).toMatchObject({ ok: false, code: 'ACTIVE_PAGE_UNAVAILABLE' });

    const readFail = await saveActivePageToVfs({
      ...h.deps,
      readActivePage: async () => { throw new Error('tab closed'); },
    }, {});
    expect(readFail).toMatchObject({ ok: false, code: 'ACTIVE_PAGE_READ_FAILED' });

    const badFolder = await saveActivePageToVfs(h.deps, {
      url: 'https://example.edu/a',
      markdown: 'Body',
      folderId: 'missing_folder',
    });
    expect(badFolder).toMatchObject({ ok: false, code: 'FOLDER_NOT_FOUND' });

    const emptyVisible = await saveActivePageToVfs(h.deps, {
      url: 'https://example.edu/a',
      html: '<div style="display:none">only hidden</div>',
    });
    expect(emptyVisible).toMatchObject({ ok: false, code: 'EMPTY_CONTENT' });

    const badSchemeLoopback = await saveActivePageToVfs(h.deps, {
      url: 'file:///tmp/local.html',
      markdown: 'Local',
      allowLoopback: true,
    });
    expect(badSchemeLoopback).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const allowedLoopback = await saveActivePageToVfs(h.deps, {
      url: 'http://127.0.0.1:4000/notes',
      markdown: 'Local lecture notes',
      allowLoopback: true,
    });
    expect(allowedLoopback.ok).toBe(true);
  });

  it('restores soft-deleted files and upgrades deduplicated metadata lacking trust_origin', async () => {
    const h = createInMemoryVfs();
    const first = await saveActivePageToVfs(h.deps, {
      url: 'https://example.edu/lesson',
      title: 'Lesson',
      markdown: 'Content v1',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Strip trust_origin from existing resource metadata -> second save upgrades metadata instead of fast-dedupe
    const res = h.resourcesById.get(first.resourceId)!;
    res.metadata = { name: 'Lesson', extra: { customTag: 'keep' } };
    const upgraded = await saveActivePageToVfs(h.deps, {
      url: 'https://example.edu/lesson',
      title: 'Lesson',
      markdown: 'Content v1',
    });
    expect(upgraded.ok).toBe(true);
    if (!upgraded.ok) return;
    expect(upgraded.disposition).toBe('deduplicated');
    expect((h.resourcesById.get(first.resourceId)!.metadata?.extra as Record<string, unknown>)).toMatchObject({
      customTag: 'keep',
      trust_origin: TRUST_ORIGIN_WEB_UNTRUSTED,
    });

    // Soft-delete file -> third save restores it
    h.filesById.get(first.fileId)!.status = 'deleted';
    const restored = await saveActivePageToVfs(h.deps, {
      url: 'https://example.edu/lesson',
      title: 'Lesson',
      markdown: 'Content v1',
    });
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.disposition).toBe('restored');
  });

  it('uses SAVEPOINT rollback when conn.inTransaction is true and imports UTF-8 downloads without PDF pipeline', async () => {
    const h = createInMemoryVfs({ inTransaction: true });
    (h.unitBuilder.syncResourceUnits as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('unit boom');
    });

    const failed = await saveActivePageToVfs(h.deps, {
      url: 'https://example.edu/sp',
      markdown: 'Savepoint test',
    });
    expect(failed).toMatchObject({ ok: false, code: 'VFS_WRITE_FAILED', error: 'unit boom' });
    expect(h.sqlExecs).toEqual([
      'SAVEPOINT browser_save_page_tx',
      'ROLLBACK TO SAVEPOINT browser_save_page_tx',
      'RELEASE SAVEPOINT browser_save_page_tx',
    ]);
    expect(h.repos.blobs.removeUnregisteredBlobFile).toHaveBeenCalledTimes(1);

    const csvBytes = new TextEncoder().encode('x,y\n1,2\n');
    const csvSha = createHash('sha256').update(csvBytes).digest('hex');
    const imported = await importDownloadToVfs({
      ...h.deps,
      downloads: {
        readVerifiedDownloadBytes: async () => ({
          ok: true,
          downloadId: 'dl_csv',
          browserSessionId: 'bs_1',
          chatSessionId: 'chat_1',
          url: 'https://example.edu/data.csv',
          filename: 'data.csv',
          extension: '.csv',
          mimeType: 'text/csv',
          fileType: 'document',
          sha256: csvSha,
          sizeBytes: csvBytes.byteLength,
          bytes: csvBytes,
        }),
      },
    }, { downloadId: 'dl_csv', folderId: 'folder_ok' });

    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.pipelineTriggered).toBe(false);
    expect(h.pdfProcessing.startPipeline).not.toHaveBeenCalled();
    expect(h.filesById.get(imported.fileId)?.extractedText).toBe('x,y\n1,2\n');
  });
});
