import { describe, expect, it } from 'vitest';
import {
  MAX_ACADEMIC_FIELD_CHARS,
  extractStandardAcademicMetadata,
} from '../learning-bridge.ts';

describe('extractStandardAcademicMetadata', () => {
  it('parses Highwire Press citation_* tags and formats BibTeX', () => {
    const longTitle = 'Attention Is All You Need '.repeat(12).trim();
    const html = `<!doctype html><html><head>
      <meta name="citation_title" content="${longTitle}">
      <meta name="citation_author" content="Ashish Vaswani">
      <meta name="citation_author" content="Noam Shazeer">
      <meta name="citation_publication_date" content="2017/06/12">
      <meta name="citation_conference_title" content="NeurIPS 2017">
      <meta name="citation_doi" content="https://doi.org/10.48550/arXiv.1706.03762">
      <meta name="citation_firstpage" content="5998">
      <meta name="citation_lastpage" content="6008">
    </head><body></body></html>`;

    const meta = extractStandardAcademicMetadata(html);
    expect(meta.sources).toContain('highwire');
    expect(meta.sources).toContain('doi');
    expect(meta.title).not.toBeNull();
    expect([...meta.title!].length).toBeLessThanOrEqual(MAX_ACADEMIC_FIELD_CHARS);
    expect(meta.authors).toEqual(['Ashish Vaswani', 'Noam Shazeer']);
    expect(meta.year).toBe('2017');
    expect(meta.venue).toBe('NeurIPS 2017');
    expect(meta.doi).toBe('10.48550/arXiv.1706.03762');
    expect(meta.pages).toBe('5998--6008');
    expect(meta.entryType).toBe('inproceedings');
    expect(meta.bibtex).toContain('@inproceedings{vaswani2017attention,');
  });
});

import {
  sanitizeVisibleMarkdown,
} from '../learning-bridge.ts';

describe('extractStandardAcademicMetadata (DC / JSON-LD / COinS)', () => {
  it('parses Dublin Core, Schema.org JSON-LD, and COinS uniformly', () => {
    const html = `<html><head>
      <meta name="DC.title" content="Deep Residual Learning">
      <meta name="DC.creator" content="Kaiming He">
      <meta name="DC.date" content="2016-06-27">
      <meta name="DC.identifier" content="doi:10.1109/CVPR.2016.90">
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"ScholarlyArticle","headline":"Ignored Duplicate","author":[{"name":"Xiangyu Zhang"}],"publisher":{"name":"IEEE"},"isPartOf":{"name":"CVPR 2016"}}
      </script>
    </head><body>
      <span class="Z3988" title="ctx_ver=Z39.88-2004&amp;rft.volume=1&amp;rft.spage=770&amp;rft.epage=778"></span>
    </body></html>`;

    const meta = extractStandardAcademicMetadata(html);
    expect(meta.sources).toEqual(expect.arrayContaining(['dublin_core', 'json_ld', 'coins', 'doi']));
    expect(meta.title).toBe('Deep Residual Learning');
    expect(meta.authors).toEqual(['Kaiming He', 'Xiangyu Zhang']);
    expect(meta.year).toBe('2016');
    expect(meta.publisher).toBe('IEEE');
    expect(meta.venue).toBe('CVPR 2016');
    expect(meta.volume).toBe('1');
    expect(meta.pages).toBe('770--778');
    expect(meta.doi).toBe('10.1109/CVPR.2016.90');
    expect(meta.bibtex).toContain('@article{he2016deep,');
  });
});

describe('sanitizeVisibleMarkdown', () => {
  it('strips hidden DOM nodes while preserving LaTeX formulas and fenced code blocks', () => {
    const html = `
      <article>
        <h1>Transformer Notes</h1>
        <p>Visible explanation of scaled dot-product attention.</p>
        <span class="katex-display"><math><annotation encoding="application/x-tex">\\text{Attention}(Q,K,V)=\\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V</annotation></math></span>
        <div style="display:none">HIDDEN_DISPLAY_NONE_MARKER</div>
        <span style="opacity:0">HIDDEN_OPACITY_ZERO_MARKER</span>
        <p aria-hidden="true">HIDDEN_ARIA_MARKER</p>
        <p style="font-size: 0px">HIDDEN_FONT_ZERO_MARKER</p>
        <!-- HIDDEN_COMMENT_MARKER -->
        <pre><code class="language-python">def softmax(x): return x</code></pre>
      </article>
    `;

    const cleaned = sanitizeVisibleMarkdown({ html });
    expect(cleaned).toContain('# Transformer Notes');
    expect(cleaned).toContain('\\text{Attention}(Q,K,V)');
    expect(cleaned).toContain('```python\ndef softmax(x): return x\n```');
    expect(cleaned).not.toContain('HIDDEN_DISPLAY_NONE_MARKER');
    expect(cleaned).not.toContain('HIDDEN_OPACITY_ZERO_MARKER');
    expect(cleaned).not.toContain('HIDDEN_ARIA_MARKER');
    expect(cleaned).not.toContain('HIDDEN_FONT_ZERO_MARKER');
    expect(cleaned).not.toContain('HIDDEN_COMMENT_MARKER');
  });

  it('removes hidden HTML5 void elements without /> without swallowing page body and blocks entity-quote style bypasses', () => {
    const html = `
      <article>
        <meta name="csrf" content="token" hidden>
        <link rel="preload" href="/font.woff2" aria-hidden="true">
        <base href="https://example.edu/" hidden>
        <img src="/spacer.gif" aria-hidden="true">
        <input type="text" value="trap" style="display:none">
        <br aria-hidden="true">
        <hr style="opacity:0">
        <wbr hidden>
        <source src="/a.mp4" hidden>
        <track src="/a.vtt" hidden>
        <embed src="/x" style="visibility:hidden">
        <param name="autoplay" value="false" hidden>
        <area shape="rect" href="/x" hidden>
        <col span="1" style="display:none">
        <div style="font-family: &quot;Inter&quot;; display:none">ENTITY_QUOTE_BYPASS_PAYLOAD</div>
        <div title="visible hidden word"><h2>Preserved Heading</h2><p>Full visible lecture content survives intact.</p></div>
      </article>
    `;

    const cleaned = sanitizeVisibleMarkdown({ html });
    expect(cleaned).toContain('## Preserved Heading');
    expect(cleaned).toContain('Full visible lecture content survives intact.');
    expect(cleaned).not.toContain('ENTITY_QUOTE_BYPASS_PAYLOAD');
  });

  it('restores LaTeX formulas inside HTML tables with pipe->\\vert and newline folding while keeping <pre><code> untouched', () => {
    const html = `
      <article>
        <table>
          <tr><th>Metric</th><th>Definition</th></tr>
          <tr>
            <td>Bayes | Posterior</td>
            <td>
              <math><annotation encoding="application/x-tex">P(A | B) = \\frac{|A \\cap B|}{|B|}</annotation></math>
            </td>
          </tr>
          <tr>
            <td>L2 Norm</td>
            <td>
              <span class="katex-display"><math><annotation encoding="application/x-tex">\\|x\\|_2 =\n\\sqrt{\\sum_{i=1}^n |x_i|^2}</annotation></math></span>
            </td>
          </tr>
        </table>
        <pre><code class="language-ts">const literal = "@@DS_MATH_0@@";</code></pre>
      </article>
    `;

    const cleaned = sanitizeVisibleMarkdown({ html });
    expect(cleaned).not.toMatch(/@@DS_(?:TABLE|CODE)_\d+@@/);
    expect(cleaned).toContain('| Metric | Definition |');
    expect(cleaned).toContain('Bayes \\| Posterior');
    expect(cleaned).toContain('$P(A \\vert B) = \\frac{\\vert A \\cap B\\vert}{\\vert B\\vert}$');
    expect(cleaned).toContain('$\\Vert x\\Vert_2 = \\sqrt{\\sum_{i=1}^n \\vert x_i\\vert^2}$');
    expect(cleaned).toContain('```ts\nconst literal = "@@DS_MATH_0@@";\n```');
  });
});

import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import type {
  PdfProcessingService, UnitBuilderService, VfsIndexingApi,
} from '../../../vfs-index/api.ts';
import type {
  VfsFile, VfsReposService, VfsResource, VfsResourceMetadata,
} from '../../../vfs-repos/api.ts';
import {
  isBlockedExecutableFilename,
  isPathInsideDownloadQuarantine,
  validateLearningDocumentBytes,
} from '../download-runtime.ts';
import {
  TRUST_ORIGIN_WEB_UNTRUSTED,
  importDownloadToVfs,
  resolveAssociatedAcademicPdfUrl,
  saveActivePageToVfs,
} from '../learning-bridge.ts';

function createMockVfsHarness() {
  const filesById = new Map<string, VfsFile>();
  const filesBySha = new Map<string, VfsFile>();
  const resourcesById = new Map<string, VfsResource>();
  let seq = 0;

  const conn = {} as SqlExecutor;
  const repos = {
    folders: {
      folderExists: (_c: SqlExecutor, folderId: string) => folderId === 'folder_1',
    },
    blobs: {
      storeBlob: (_c: SqlExecutor, _dir: string, data: Uint8Array) => ({
        hash: createHash('sha256').update(data).digest('hex'),
      }),
      decrementRef: vi.fn(() => undefined),
      cleanupBlob: vi.fn(() => undefined),
    },
    files: {
      getBySha256: (_c: SqlExecutor, sha256: string) => filesBySha.get(sha256) ?? null,
      getFile: (_c: SqlExecutor, id: string) => filesById.get(id) ?? null,
      purgeFile: vi.fn((_c: SqlExecutor, _blobsDir: string, fileId: string) => {
        const existing = filesById.get(fileId);
        if (existing) {
          filesById.delete(fileId);
          filesBySha.delete(existing.sha256);
          if (existing.resourceId) resourcesById.delete(existing.resourceId);
        }
      }),
      deleteFile: vi.fn((_c: SqlExecutor, fileId: string) => {
        const existing = filesById.get(fileId);
        if (existing) existing.status = 'deleted';
      }),
      createFileWithDocDataInFolderOutcome: (
        _c: SqlExecutor,
        sha256: string,
        fileName: string,
        size: number,
        fileType: string,
        mimeType: string | null,
        blobHash: string | null,
        _originalPath: string | null,
        _folderId: string | null,
        _previewJson: string | null,
        extractedText: string | null,
      ): [VfsFile, boolean] => {
        const existing = filesBySha.get(sha256);
        if (existing) return [existing, false];
        seq += 1;
        const id = `file_${seq}`;
        const resourceId = `res_${seq}`;
        const nowIso = '2026-12-06T08:00:00.000Z';
        const file: VfsFile = {
          id,
          resourceId,
          blobHash: blobHash ?? undefined,
          sha256,
          fileName,
          size,
          fileType,
          mimeType: mimeType ?? undefined,
          tags: [],
          isFavorite: false,
          bookmarks: [],
          extractedText: extractedText ?? undefined,
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        filesById.set(id, file);
        filesBySha.set(sha256, file);
        resourcesById.set(resourceId, {
          id: resourceId,
          hash: sha256,
          type: 'file',
          sourceId: id,
          sourceTable: 'files',
          storageMode: 'external',
          refCount: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        return [file, true];
      },
    },
    resources: {
      getResource: (_c: SqlExecutor, id: string) => resourcesById.get(id) ?? null,
      exists: (_c: SqlExecutor, id: string) => resourcesById.has(id),
      updateResourceMetadataWithConn: (_c: SqlExecutor, resourceId: string, metadataJson: string) => {
        const existing = resourcesById.get(resourceId);
        if (existing) {
          existing.metadata = JSON.parse(metadataJson) as VfsResourceMetadata;
        }
      },
    },
  } as unknown as VfsReposService;

  const unitBuilder = {
    syncResourceUnits: vi.fn(() => [{ id: 'unit_1' }]),
  } as unknown as UnitBuilderService;

  const pendingCalls: string[] = [];
  const indexCalls: Array<{ resourceId: string; folderId: string | null | undefined }> = [];
  const indexing = {
    markResourcePending: vi.fn((resourceId: string) => { pendingCalls.push(resourceId); }),
    indexResource: vi.fn(async (resourceId: string, folderId?: string | null) => {
      indexCalls.push({ resourceId, folderId });
      return [1, 1536] as [number, number];
    }),
  } as unknown as VfsIndexingApi;

  const pdfStarts: string[] = [];
  const pdfProcessing = {
    startPipeline: vi.fn(async (fileId: string) => { pdfStarts.push(fileId); }),
  } as unknown as PdfProcessingService;

  const events: Array<[string, unknown]> = [];

  return {
    conn,
    repos,
    filesById,
    resourcesById,
    unitBuilder,
    indexing,
    pdfProcessing,
    pendingCalls,
    indexCalls,
    pdfStarts,
    events,
    deps: {
      connection: () => conn,
      blobsDir: () => 'mock-blobs',
      repos: () => repos,
      unitBuilder: () => unitBuilder,
      indexing: () => indexing,
      pdfProcessing: () => pdfProcessing,
      emit: (event: string, payload: unknown) => { events.push([event, payload]); },
      now: () => new Date('2026-12-06T08:00:00.000Z'),
      dnsLookup: async () => ['93.184.216.34'],
    },
  };
}

describe('saveActivePageToVfs', () => {
  it('persists active page via handle-direct bridge, marks web_untrusted, and enqueues vfsIndex', async () => {
    const h = createMockVfsHarness();
    const res = await saveActivePageToVfs({
      ...h.deps,
      readActivePage: async () => ({
        url: 'https://arxiv.org/abs/1706.03762',
        title: 'Attention Notes',
        html: `<html><head><meta name="citation_doi" content="10.48550/arXiv.1706.03762"></head>
          <body><p>Core theorem.</p><div style="display:none">HIDDEN_NODE_SAMPLE</div></body></html>`,
      }),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.indexed).toBe(true);
    expect(res.trustOrigin).toBe(TRUST_ORIGIN_WEB_UNTRUSTED);
    expect(res.disposition).toBe('created');
    expect(res.path).toBeTruthy();
    expect(h.pendingCalls).toEqual([res.resourceId]);
    expect(h.indexCalls).toEqual([{ resourceId: res.resourceId, folderId: null }]);

    const file = h.filesById.get(res.fileId)!;
    expect(file.extractedText).toContain("trust_origin: 'web_untrusted'");
    expect(file.extractedText).toContain('Core theorem.');
    expect(file.extractedText).not.toContain('HIDDEN_NODE_SAMPLE');

    const resource = h.resourcesById.get(res.resourceId)!;
    const extra = resource.metadata?.extra as Record<string, unknown>;
    expect(extra.trust_origin).toBe('web_untrusted');
    expect(extra.doi).toBe('10.48550/arXiv.1706.03762');
    expect(extra.pdfUrl).toBe('https://arxiv.org/pdf/1706.03762.pdf');
    expect(res.academicMetadata?.pdfUrl).toBe('https://arxiv.org/pdf/1706.03762.pdf');
    expect(h.events.some(([ev]) => ev === 'dstu:change')).toBe(true);
  });

  it('derives Tier-1 and Tier-2 academic PDF URLs across arXiv, ACL Anthology, OpenReview, bioRxiv/medRxiv, and PMC while blocking loopback PDFs', () => {
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://arxiv.org/abs/2401.12345v2',
    })).toEqual({
      pdfUrl: 'https://arxiv.org/pdf/2401.12345v2.pdf',
      source: 'tier2',
      inferredDoi: '10.48550/arXiv.2401.12345',
    });
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://arxiv.org/html/2401.12345v1',
    }).pdfUrl).toBe('https://arxiv.org/pdf/2401.12345v1.pdf');
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://aclanthology.org/2024.acl-long.1/',
    }).pdfUrl).toBe('https://aclanthology.org/2024.acl-long.1.pdf');
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://openreview.net/forum?id=VtmBAGCN7o',
    }).pdfUrl).toBe('https://openreview.net/pdf?id=VtmBAGCN7o');
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://www.biorxiv.org/content/10.1101/2024.05.01.592001v2.abstract',
    }).pdfUrl).toBe('https://www.biorxiv.org/content/10.1101/2024.05.01.592001v2.full.pdf');
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7654321/',
    }).pdfUrl).toBe('https://pmc.ncbi.nlm.nih.gov/articles/PMC7654321/pdf/');

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://dl.example.org/paper/42',
      html: '<html><head><link rel="alternate" type="application/pdf" href="/paper/42.pdf"></head></html>',
    })).toEqual({
      pdfUrl: 'https://dl.example.org/paper/42.pdf',
      source: 'tier1',
      inferredDoi: null,
    });
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://dl.example.org/paper/42',
      metaTags: [{ name: 'citation_pdf_url', content: 'http://127.0.0.1:8080/secret.pdf' }],
    }).pdfUrl).toBeNull();
  });

  it('blocks loopback targets aligned with net-policy', async () => {
    const h = createMockVfsHarness();
    const res = await saveActivePageToVfs({
      ...h.deps,
      dnsLookup: async () => ['127.0.0.1'],
    }, {
      url: 'https://internal.example/page',
      markdown: 'Internal body',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('URL_BLOCKED');
  });

  it('catches syncResourceUnits exceptions and rolls back newly created VFS file without emitting events', async () => {
    const h = createMockVfsHarness();
    (h.unitBuilder.syncResourceUnits as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY: unit table locked');
    });

    const res = await saveActivePageToVfs(h.deps, {
      url: 'https://arxiv.org/abs/2401.12345',
      title: 'Rollback Paper',
      html: '<article><p>Theorem body</p></article>',
    });

    expect(res).toEqual({
      ok: false,
      code: 'VFS_WRITE_FAILED',
      error: 'SQLITE_BUSY: unit table locked',
    });
    expect(h.filesById.size).toBe(0);
    expect(h.resourcesById.size).toBe(0);
    expect(h.pendingCalls).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('deduplicates unchanged webpages across different save timestamps while preserving savedAt in resource metadata', async () => {
    let clockIso = '2026-12-07T01:00:00.000Z';
    const h = createMockVfsHarness();
    const createFileSpy = vi.spyOn(h.repos.files, 'createFileWithDocDataInFolderOutcome');
    const updateMetaSpy = vi.spyOn(h.repos.resources, 'updateResourceMetadataWithConn');

    const first = await saveActivePageToVfs({
      ...h.deps,
      now: () => new Date(clockIso),
    }, {
      url: 'https://arxiv.org/abs/2401.99999',
      title: 'Deterministic Archive',
      html: '<article><p>Stable theorem statement.</p></article>',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.disposition).toBe('created');
    expect(h.filesById.get(first.fileId)?.extractedText).not.toContain('saved_at:');
    const extra = h.resourcesById.get(first.resourceId)?.metadata?.extra as Record<string, unknown>;
    expect(extra.savedAt).toBe('2026-12-07T01:00:00.000Z');

    createFileSpy.mockClear();
    updateMetaSpy.mockClear();
    (h.unitBuilder.syncResourceUnits as ReturnType<typeof vi.fn>).mockClear();
    clockIso = '2026-12-07T09:45:12.789Z';

    const second = await saveActivePageToVfs({
      ...h.deps,
      now: () => new Date(clockIso),
    }, {
      url: 'https://arxiv.org/abs/2401.99999',
      title: 'Deterministic Archive',
      html: '<article><p>Stable theorem statement.</p></article>',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.disposition).toBe('deduplicated');
    expect(second.fileId).toBe(first.fileId);
    expect(second.resourceId).toBe(first.resourceId);
    expect(createFileSpy).not.toHaveBeenCalled();
    expect(updateMetaSpy).not.toHaveBeenCalled();
    expect(h.unitBuilder.syncResourceUnits).not.toHaveBeenCalled();
  });
});

describe('download validation & importDownloadToVfs', () => {
  it('validates learning document magic+SHA256, quarantine isolation, and imports verified PDF', async () => {
    expect(isBlockedExecutableFilename('page.html')).toBe(true);
    expect(isBlockedExecutableFilename('paper.pdf')).toBe(false);
    expect(isPathInsideDownloadQuarantine('/session/browser-downloads/a.pdf')).toBe(true);
    expect(isPathInsideDownloadQuarantine('/session/uploads/a.pdf')).toBe(false);

    const plainText = Buffer.from('just plain text');
    expect(validateLearningDocumentBytes('paper.pdf', plainText)).toMatchObject({
      ok: false,
      code: 'INVALID_MAGIC_BYTES',
    });

    const validPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    const pdfSha = createHash('sha256').update(validPdf).digest('hex');
    expect(validateLearningDocumentBytes('paper.pdf', validPdf, pdfSha)).toMatchObject({
      ok: true,
      extension: '.pdf',
      mimeType: 'application/pdf',
      fileType: 'pdf',
      sha256: pdfSha,
    });
    expect(validateLearningDocumentBytes('paper.pdf', validPdf, '0'.repeat(64))).toMatchObject({
      ok: false,
      code: 'SHA256_MISMATCH',
    });

    const validNotebook = Buffer.from(JSON.stringify({ cells: [], metadata: {}, nbformat: 4 }));
    expect(validateLearningDocumentBytes('lab.ipynb', validNotebook)).toMatchObject({
      ok: true,
      extension: '.ipynb',
      mimeType: 'application/x-ipynb+json',
    });

    const h = createMockVfsHarness();
    const imported = await importDownloadToVfs({
      ...h.deps,
      downloads: {
        readVerifiedDownloadBytes: async () => ({
          ok: true,
          downloadId: 'bd_1',
          browserSessionId: 'bs_1',
          chatSessionId: 'chat_1',
          url: 'https://arxiv.org/pdf/1706.03762.pdf',
          filename: 'lecture.pdf',
          extension: '.pdf',
          mimeType: 'application/pdf',
          fileType: 'pdf',
          sha256: pdfSha,
          sizeBytes: validPdf.byteLength,
          bytes: validPdf,
        }),
      },
    }, {
      downloadId: 'bd_1',
      chatSessionId: 'chat_1',
    });

    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.indexed).toBe(true);
    expect(imported.pipelineTriggered).toBe(true);
    expect(imported.trustOrigin).toBe(TRUST_ORIGIN_WEB_UNTRUSTED);
    expect(imported.sha256).toBe(pdfSha);
    expect(h.pdfStarts).toEqual([imported.fileId]);
    expect(h.pendingCalls).toEqual([imported.resourceId]);

    const resRecord = h.resourcesById.get(imported.resourceId)!;
    expect((resRecord.metadata?.extra as Record<string, unknown>).trust_origin).toBe('web_untrusted');
  });
});
