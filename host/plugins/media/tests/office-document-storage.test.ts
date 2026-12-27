import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import JSZip from 'jszip';
import { expect, it, type TestContext, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import { createOfficeWriter } from '../../../platform/native/office/writer.ts';
import { ZipFileWriter } from '../../../platform/zip/index.ts';
import vfs from '../../vfs/index.ts';
import media from '../index.ts';
import { prepareOfficeSource } from '../src/office-document-source.ts';

const MiB = 1024 * 1024;
const command = 'office_document';
const writer = createOfficeWriter(() => {});
type Preview = { pdfstreamUrl: string; pageCount: number };

async function setup(context: TestContext, limits: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'office-source-'));
  const files = createNodeFiles({ roots: [{ name: 'appData', path: root }] });
  const streamRoots = [root];
  const host = await createTestHost({
    shell(op) {
      if (op === 'app.pdfStreamAllowedDirs') return [...streamRoots];
      throw new Error(`Unexpected shell request: ${op}`);
    },
    plugins: [vfs, media], app: { dataDir: root },
    provide: {
      settings: { get: (key: string) => limits[key] ?? null },
      paths: { appDataDir: root }, files, notes: {}, vfsRepo: {}, vfsIndex: {},
      storage: {
        locations: { activeDir: root }, pathOf: () => join(root, 'vfs.db'),
        database: () => ({
          pluck(query: string | { sql: string }, [id]: string[] = []) {
            const sql = typeof query === 'string' ? query : query.sql;
            if (sql.includes('sqlite_master') || sql.includes('pragma_table_info')) return 0;
            if (sql.includes('FROM files')) return id === 'slides' || id === 'outside' ? id : null;
            if (sql.includes('FROM blobs')) return id === 'outside' ? '../outside.pptx' : 'slides.bin';
            if (sql.includes('foreign_keys')) return 1;
            throw new Error('Unexpected query: ' + sql);
          },
        }),
      },
    },
  });
  context.onTestFinished(async () => {
    await host.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { host, root, blobs: host.ctx.vfsDatabase.blobsDir(), files, streamRoots };
}

async function largeDocument(path: string, format: 'docx' | 'pptx' | 'xlsx', mediaMiB: number) {
  const document = format === 'docx'
    ? await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Document' }] })
    : format === 'xlsx'
      ? await writer.generateXlsx({ sheets: [{ name: 'Data', headers: ['Name'], rows: [['Value']] }] })
      : await writer.generatePptx({ slides: [{ type: 'content', title: 'Slides', bullets: ['Text'] }] });
  const source = await JSZip.loadAsync(document);
  const zip = await ZipFileWriter.create(path);
  try {
    for (const entry of Object.values(source.files)) {
      if (!entry.dir) await zip.addBuffer(entry.name, await entry.async('uint8array'));
    }
    // Store the synthetic payload uncompressed, reusing one block throughout.
    const block = new Uint8Array(MiB);
    await zip.addStream(({ docx: 'word', pptx: 'ppt', xlsx: 'xl' }[format]) + '/media/data.bin',
      Array<Uint8Array>(mediaMiB).fill(block), { compression: 'stored' });
    return await zip.finish();
  } finally { await zip.abort(); }
}

it.for([['docx', 60], ['docx', 114], ['pptx', 114], ['xlsx', 114]] as const)(
  'streams a %s source of %i MiB from disk into a range-readable PDF',
  { timeout: 120_000 },
  async ([format, mediaMiB], context) => {
    const { host, root, blobs, files, streamRoots } = await setup(context);
    const path = format === 'pptx' ? join(blobs, 'slides.bin') : join(root, 'document.' + format);
    const size = await largeDocument(path, format, mediaMiB);
    expect(size).toBeGreaterThan(mediaMiB * MiB);
    const reads: number[] = [];
    const open = files.openFile.bind(files);
    files.openFile = async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      handle.read = async (offset, length) => {
        reads.push(length);
        return read(offset, length);
      };
      return handle;
    };
    const source = format === 'pptx' ? { fileId: 'slides' } : { path };
    const start = performance.now();
    const request = { op: 'convert', format, ...source };
    const preview = await host.invoke<Preview>(command, { request });
    const elapsedMs = Math.round(performance.now() - start);
    expect(preview).toEqual({ pdfstreamUrl: expect.stringMatching(/^pdfstream:\/\/localhost\//), pageCount: 1 });
    if (format !== 'pptx') {
      expect(reads.length).toBeGreaterThan(mediaMiB);
      expect(Math.max(...reads)).toBeLessThanOrEqual(MiB);
    }
    const pdfPath = decodeURIComponent(new URL(preview.pdfstreamUrl).pathname.slice(1));
    expect(await readdir(dirname(pdfPath))).toEqual(['preview.pdf']);
    const readRange = () => host.protocol('pdfstream', preview.pdfstreamUrl, { headers: { Range: 'bytes=0-4' } });
    // The preview is in the shell's temporary directory, outside app data.
    const temp = await realpath(tmpdir());
    expect(dirname(dirname(await realpath(pdfPath)))).toBe(temp);
    const denied = await readRange();
    expect(denied.status).toBe(403);
    expect(denied.body.byteLength).toBe(0);
    streamRoots.push(temp);
    const range = await readRange();
    expect(host.shellRequests.filter(request => request.op === 'app.pdfStreamAllowedDirs')).toHaveLength(2);
    expect(range.status).toBe(206);
    expect(Buffer.from(range.body).toString()).toBe('%PDF-');
    expect(range.headers['Content-Range']).toBe('bytes 0-4/' + (await stat(pdfPath)).size);
    console.info('Office conversion', {
      format, size, elapsedMs, pdfBytes: (await stat(pdfPath)).size, hostPeakKiB: process.resourceUsage().maxRSS,
    });
  },
);

it('reuses identical content across sources, refreshing the preview on a file change', async context => {
  const { host, root, blobs } = await setup(context);
  const path = join(root, 'slides.pptx');
  const bytes = await writer.generatePptx({ slides: [{ type: 'content', title: 'First', bullets: ['One'] }] });
  await Promise.all([writeFile(path, bytes), writeFile(join(blobs, 'slides.bin'), bytes)]);
  const preview = (source: object) => host.invoke<Preview>(command, {
    request: { op: 'convert', format: 'pptx', ...source },
  });
  const [first, second] = await Promise.all([preview({ path }), preview({ fileId: 'slides' })]);
  expect(first).toEqual(second);
  const next = await writer.generatePptx({ slides: [{ type: 'content', title: 'Other', bullets: ['Two'] }] });
  await writeFile(path, next);
  expect((await preview({ path })).pdfstreamUrl).not.toBe(first.pdfstreamUrl);
  expect(await preview({ fileId: 'slides' })).toEqual(first);
  const cached = decodeURIComponent(new URL(first.pdfstreamUrl).pathname.slice(1));
  await rm(cached);
  expect((await preview({ fileId: 'slides' })).pdfstreamUrl).not.toBe(first.pdfstreamUrl);
});

it('confines sources before resolution and rejects remote file references, ambiguous requests and oversized files', async context => {
  const { host, root, blobs } = await setup(context);
  const path = join(root, 'source.docx');
  const outside = join(tmpdir(), randomUUID() + '.docx');
  await writeFile(outside, await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Private' }] }));
  context.onTestFinished(() => rm(outside, { force: true }));
  await writeFile(path, 'PK\x03\x04');
  await truncate(path, 256 * MiB + 1);
  const request = { op: 'convert', format: 'docx', path };
  for (const extras of [
    {}, { op: 'open' }, { op: 'open', readOnly: false }, { fileId: 'slides' },
    { base64: 'UEsDBA==' }, { path: 'other.docx' }, { path: outside }, { path: blobs },
    { priority: 'high' }, { outputPath: 'result.pdf' },
  ]) {
    await expect(host.invoke(command, { request: { ...request, ...extras } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/^OFFICE_(INVALID_REQUEST|OPERATION_FAILED)$/) });
  }
  if (process.platform !== 'win32') {
    const link = join(root, 'linked.docx');
    await symlink(outside, link);
    await expect(host.invoke(command, { request: { ...request, path: link } }))
      .rejects.toMatchObject({ message: 'OFFICE_OPERATION_FAILED' });
  }
  for (const fileId of ['outside', 'missing']) {
    await expect(host.invoke(command, { request: { op: 'convert', format: 'pptx', fileId } }))
      .rejects.toMatchObject({ message: 'OFFICE_INVALID_REQUEST' });
  }
  const response = await host.runtime.dispatchInvoke({
    id: randomUUID(), cmd: command, source: { window: 'main', webview: 'main' },
    args: { request }, headers: { 'x-dstu-office-client': 'web-1' },
  });
  expect(response).toMatchObject({ error: { message: 'OFFICE_UNAUTHORIZED' } });
});

it('enforces the configured byte limits for both open and convert', async context => {
  const { host, root } = await setup(context, { 'office.maxInputBytes': '32' });
  const path = join(root, 'source.docx');
  await writeFile(path, await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Word' }] }));
  for (const op of ['open', 'convert']) {
    await expect(host.invoke(command, { request: { op, format: 'docx', path } }))
      .rejects.toMatchObject({ message: 'OFFICE_INVALID_REQUEST' });
  }
});

it('opens confined sources read-only on editor platforms and rejects unsupported editor requests elsewhere', async context => {
  const { host, root } = await setup(context);
  const path = join(root, 'preview.docx');
  await writeFile(path, await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Read only' }] }));
  const { native } = await host.invoke<{ native: boolean }>(command, { request: { op: 'capabilities' } });
  const opened = host.invoke<{ sessionId: string }>(command, { request: { op: 'open', format: 'docx', path } });
  if (!native) {
    await expect(opened).rejects.toMatchObject({ message: 'OFFICE_OPERATION_FAILED' });
    return;
  }
  const { sessionId } = await opened;
  await expect(host.invoke(command, { request: { op: 'snapshot', sessionId } }))
    .rejects.toMatchObject({ message: 'OFFICE_READ_ONLY' });
  await host.invoke(command, { request: { op: 'close', sessionId } });
});

it('protects slide equations in disk and VFS previews before either engine runs', async context => {
  const { host, root, blobs } = await setup(context);
  const path = join(root, 'slides.pptx');
  const archive = new JSZip();
  archive.file('ppt/slides/slide1.xml', '<p:sld><a14:m><m:oMath><m:t>x</m:t></m:oMath></a14:m></p:sld>');
  const data = await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await Promise.all([writeFile(path, data), writeFile(join(blobs, 'slides.bin'), data)]);
  for (const op of ['open', 'convert']) {
    for (const source of [{ path }, { fileId: 'slides' }]) {
      const request = { op, format: 'pptx', ...source };
      await expect(host.invoke(command, { request })).rejects.toMatchObject({ message: 'OFFICE_UNSUPPORTED_CONTENT' });
    }
  }
});

it('reads only metadata before admission and hashes the operation, format and exact source bytes', async context => {
  const { host, root, files } = await setup(context);
  const path = join(root, 'source.docx');
  const bytes = await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'First' }] });
  await writeFile(path, bytes);
  const opened = vi.spyOn(files, 'openFile');
  const signal = new AbortController().signal;
  const request = { op: 'convert', format: 'docx', path } as const;
  const input = await prepareOfficeSource(host.ctx, request, MiB, signal);
  if (input instanceof Uint8Array) throw new Error('Expected a deferred conversion.');
  expect(opened).not.toHaveBeenCalled();
  const file = await input.prepare(signal);
  try {
    expect(opened).toHaveBeenCalledOnce();
    expect(file.key).toBe(createHash('sha256').update('docx\0convert\0').update(bytes).digest('hex'));
  } finally { await rm(file.directory, { recursive: true, force: true }); }
  await truncate(path, 4);
  await expect(input.prepare(signal)).rejects.toMatchObject({ message: 'OFFICE_INVALID_REQUEST' });
});

it('allows background conversion while all five editor openings are occupied', async context => {
  const { host, root, files } = await setup(context);
  const path = join(root, 'input.docx');
  await writeFile(path, await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Document' }] }));
  const open = files.openFile.bind(files);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let reads = 0;
  files.openFile = async (...args) => {
    if (++reads <= 5) await gate;
    return open(...args);
  };
  const request = { op: 'open', format: 'docx', path };
  const editors = Array.from({ length: 5 }, () => host.startInvoke(command, { request }));
  try {
    await vi.waitFor(() => expect(reads).toBe(5));
    await expect(host.invoke(command, { request })).rejects.toMatchObject({ message: 'OFFICE_BUSY' });
    const preview = { ...request, op: 'convert', priority: 'background' };
    await expect(host.invoke(command, { request: preview })).resolves.toMatchObject({ pageCount: 1 });
  } finally {
    for (const editor of editors) editor.abandon();
    resume();
    await Promise.all(editors.map(editor => expect(editor.result).rejects.toMatchObject({ message: 'OFFICE_CANCELLED' })));
  }
});
