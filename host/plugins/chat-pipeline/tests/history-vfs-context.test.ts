import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPipelineHost } from './chat-host.ts';
import { historyStorePort } from './history-store-port.ts';
import { persistenceStorePort } from './persistence-store-port.ts';
import type { ChatMessage, ContextRef } from '../../chat/api.ts';
import type { VfsContextRefData } from '../../agent-workspace/api.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
beforeAll(async () => { host = await createPipelineHost({ vfs: true }); }, 60_000);
afterAll(async () => { await host?.dispose(); });
const message = (refs: ContextRef[]): ChatMessage => ({ id: 'msg_history_vfs', sessionId: 'sess_history',
  role: 'user', blockIds: [], timestamp: 0, _meta: { contextSnapshot: { userRefs: refs, retrievalRefs: [] } } });
function resource(data: string, typeId = 'file', title?: string): ContextRef {
  const result = host.ctx.vfsRepo.resources.createOrReuse(host.ctx.vfs.database.getConnSafe(),
    'file', data, null, null, title === undefined ? null : { title });
  return { resourceId: result.resourceId, hash: result.hash, typeId };
}
function resolve(original: string, msg: ChatMessage) {
  return host.ctx.chatPipeline.resolveHistoryContextSnapshot(original, msg, host.ctx.vfs.database.getConnSafe());
}

describe('history.rs:578–712 injected L05 VFS resolver', () => {
  it('test_resolved_content: no user refs preserves original content without invoking the resolver', async () => {
    const resolver = host.ctx.agentVfsResolver;
    const spy = vi.spyOn(resolver, 'resolveContextRefDataToContent');
    try {
      await expect(resolve('unchanged', message([]))).resolves.toEqual(['unchanged', []]);
      await expect(resolve('no meta', { ...message([]), _meta: undefined })).resolves.toEqual(['no meta', []]);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('test_resolved_content: restores original image bytes from an old OCR-only turn through L05', async () => {
    const { vfs, vfsRepo } = host.ctx;
    const db = vfs.database.getConnSafe();
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'image/png', 'png');
    const file = vfsRepo.files.createFile(db, blob.hash, 'original.png', bytes.length, 'image', 'image/png', blob.hash);
    const data: VfsContextRefData = { refs: [{ sourceId: file.id, resourceHash: blob.hash,
      type: 'image', name: 'original.png', injectModes: { image: ['ocr'] } }] };
    const ref = resource(JSON.stringify(data));
    const resolver = host.ctx.agentVfsResolver;
    const spy = vi.spyOn(resolver, 'resolveContextRefDataToContent');
    try {
      await expect(resolve('look at it', message([ref]))).resolves.toEqual(['look at it', [bytes.toString('base64')]]);
      expect(spy).toHaveBeenCalledExactlyOnceWith({ ...data, truncated: false, totalCount: 0,
        refs: [{ ...data.refs[0], injectModes: { image: ['image'], pdf: null } }] }, true);
      expect(JSON.parse(vfsRepo.resources.getResource(db, ref.resourceId)!.data!)).toEqual(data);
    } finally { spy.mockRestore(); }
  });

  it.each(['note', 'translation', 'essay', 'container'])('skips deleted and replaced %s references without dropping other material', async kind => {
    const db = host.ctx.vfs.database.getConnSafe();
    const marker = `Reference body ${kind}`;
    const ref = kind === 'container'
      ? resource(JSON.stringify({ refs: [{ type: 'retrieval', sourceId: 'frozen', resourceHash: 'original',
          name: 'Reference', snippet: marker }] }))
      : resource(marker, kind);
    const other = resource('Other material', 'note');
    const msg = message([ref, other]);
    const [visible] = await resolve('question', msg);
    expect(visible).toContain(marker);
    expect(visible).toContain('Other material');
    db.run('UPDATE resources SET deleted_at = ? WHERE id = ?', ['2026-08-12T14:35:00Z', ref.resourceId]);
    const [hidden] = await resolve('question', msg);
    expect(hidden).not.toContain(marker);
    expect(hidden).toContain('Other material');
    expect(hidden).toMatch(/question$/);
    db.run('UPDATE resources SET deleted_at = NULL WHERE id = ?', [ref.resourceId]);
    expect((await resolve('question', msg))[0]).toBe(visible);
    const changed = message([{ ...ref, hash: 'different-version' }, other]);
    expect((await resolve('question', changed))[0]).toBe(hidden);
    const legacy = message([{ ...ref, hash: '' }, other]);
    expect((await resolve('question', legacy))[0]).toBe(visible);
  });

  it('keeps live members in place when a later document read invalidates other containers and sources', async () => {
    const { vfs, vfsRepo, docs } = host.ctx;
    const db = vfs.database.getConnSafe();
    const file = (name: string, text: string) => {
      const bytes = Buffer.from(text);
      const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'text/plain', 'txt');
      const row = vfsRepo.files.createFile(db, blob.hash, name, bytes.length, 'document', 'text/plain', blob.hash);
      return { type: 'file', name, sourceId: row.id, resourceHash: blob.hash };
    };
    const earlier = file('earlier.txt', 'earlier source');
    const group = (...refs: unknown[]) => resource(JSON.stringify({ refs }));
    const inline = resource('earlier inline', 'note');
    const removed = group(file('removed.txt', 'removed container'));
    const other = group(file('other.txt', 'visible document'));
    const snippet = group({ type: 'retrieval', name: 'selected', resourceHash: 'old',
      sourceId: 'frozen', snippet: 'selected passage' });
    const parse = docs.extractTextFromBase64.bind(docs);
    const extract = vi.spyOn(docs, 'extractTextFromBase64').mockImplementation(async (...args) => {
      const text = await parse(...args);
      if (args[0] === 'other.txt') {
        db.run('UPDATE files SET deleted_at = ? WHERE id = ?', ['2026-08-12T14:35:00Z', earlier.sourceId]);
        db.run('UPDATE resources SET deleted_at = ? WHERE id = ?', ['2026-08-12T14:35:00Z', removed.resourceId]);
        db.run('UPDATE resources SET data = ? WHERE id = ?', ['replacement inline', inline.resourceId]);
      }
      return text;
    });
    try {
      const [text] = await resolve('question', message([inline, group(earlier), removed, other, snippet]));
      expect(extract).toHaveBeenCalledTimes(3);
      expect(text).not.toContain('earlier source');
      expect(text).not.toContain('removed container');
      expect(text).not.toContain('inline');
      expect(text).toMatch(/visible document[\s\S]+selected passage[\s\S]+question$/);
    } finally { extract.mockRestore(); }
  });

  it.each(['inline', 'vfs'])('rechecks the first question after parsing a later %s upload', async kind => {
    const { vfs, vfsRepo, docs, chatSession: owner, chatPipeline } = host.ctx;
    const sessionId = `history_later_${kind}`;
    const db = vfs.database.getConnSafe();
    const now = '2026-08-12T14:35:00Z';
    owner.createSession({ id: sessionId, mode: 'chat', titleLocked: false, persistStatus: 'active',
      createdAt: now, updatedAt: now });
    const add = (time: number, refs: ContextRef[], attachments: ChatMessage['attachments'] = []) => {
      const id = `${sessionId}_question_${time}`;
      const block = `content_${id}`;
      owner.createMessage({ ...message(refs), id, sessionId, timestamp: time, attachments, blockIds: [block] });
      owner.createBlockWithConn(owner.database.getConnSafe(), {
        id: block, messageId: id, type: 'content', blockIndex: 0, status: 'success', content: `question ${time}`,
      });
    };
    const first = resource(`no longer visible ${kind}`, 'note');
    add(1, [first, resource('still visible', 'note')]);
    const bytes = Buffer.from(`second document ${kind}`);
    if (kind === 'vfs') {
      const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'text/plain', 'txt');
      const file = vfsRepo.files.createFile(db, blob.hash, 'later.txt', bytes.length, 'document', 'text/plain', blob.hash);
      add(2, [resource(JSON.stringify({ refs: [
        { type: 'file', name: 'later.txt', sourceId: file.id, resourceHash: blob.hash },
      ] }))]);
    } else {
      add(2, [], [{ id: 'legacy', type: 'document', name: 'later.pdf', mimeType: 'application/pdf',
        status: 'ready', size: bytes.length, previewUrl: `data:application/pdf;base64,${bytes.toString('base64')}` }]);
    }
    const extract = vi.spyOn(docs, 'extractTextFromBase64').mockImplementation(async () => {
      db.run('UPDATE resources SET deleted_at = ? WHERE id = ?', [now, first.resourceId]);
      return bytes.toString();
    });
    try {
      const loader = chatPipeline.createHistoryLoader(historyStorePort(owner, persistenceStorePort()));
      const ctx = chatPipeline.createPipelineContext({ sessionId, content: 'next' });
      await loader.loadChatHistory(ctx);
      expect(extract).toHaveBeenCalledOnce();
      expect(ctx.chatHistory[0]!.content).toContain('still visible');
      expect(ctx.chatHistory[0]!.content).not.toContain('no longer visible');
      expect(ctx.chatHistory[1]!.content).toContain('question 2');
      expect(JSON.stringify(ctx.chatHistory[1])).toContain(bytes.toString());
    } finally { extract.mockRestore(); }
  });

  it('test_escape_xml_attr: file/textbook modes are reset and XML escaping stays in L05', async () => {
    const { vfs, vfsRepo } = host.ctx;
    const db = vfs.database.getConnSafe();
    const name = 'a"<&.txt';
    const file = vfsRepo.files.createFileWithDocDataInFolder(db, 'history-native-text', name, 4,
      'document', 'text/plain', null, null, null, null, 'native <& text', null);
    const data: VfsContextRefData = { refs: [{ sourceId: file.id, resourceHash: file.sha256,
      type: 'file', name, injectModes: { pdf: ['ocr'] } },
    { sourceId: 'missing-textbook', resourceHash: 'missing', type: 'textbook', name: 'book', injectModes: { pdf: [] } }] };
    const ref = resource(JSON.stringify(data));
    const resolver = host.ctx.agentVfsResolver;
    const spy = vi.spyOn(resolver, 'resolveContextRefDataToContent');
    try {
      const [text] = await resolve('question', message([ref]));
      expect(text).toContain('<file name="a&quot;&lt;&amp;.txt">native &lt;&amp; text</file>');
      expect(text.endsWith('\n\n---\n\nquestion')).toBe(true);
      expect(spy.mock.calls[0]![0].refs.map(r => r.injectModes)).toEqual([
        { image: null, pdf: ['text', 'image'] }, { image: null, pdf: ['text', 'image'] },
      ]);
      expect(spy.mock.calls[0]![1]).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it('preserves inline fallback order and logs missing/failed/unknown resource branches', async () => {
    const first = resource('raw <note>', 'note', 'Title<&');
    const second = resource('{"refs":[{"sourceId":"invalid"}]}', 'translation');
    const unknown = resource('plain unknown', 'unsupported');
    const noData = host.ctx.vfsRepo.resources.createOrReuseExternal(host.ctx.vfs.database.getConnSafe(),
      'file', 'external-history', 'external-blob', null, null, null);
    const failing: ContextRef = { resourceId: 'read-error', hash: '', typeId: 'file' };
    const missing: ContextRef = { resourceId: 'absent', hash: '', typeId: 'file' };
    const repo = host.ctx.vfsRepo.resources;
    const get = repo.getLiveResource.bind(repo);
    const lookup = vi.spyOn(repo, 'getLiveResource').mockImplementation((conn, id) => {
      if (id === failing.resourceId) throw new Error('read failed');
      return get(conn, id);
    });
    const warn = vi.spyOn(host.ctx.logger, 'warn');
    const info = vi.spyOn(host.ctx.logger, 'info');
    const debug = vi.spyOn(host.ctx.logger, 'debug');
    try {
      await expect(resolve('user', message([first, missing, failing, second, unknown,
        { resourceId: noData.resourceId, hash: noData.hash, typeId: 'file' }]))).resolves.toEqual([
        '<injected_context>\n[Title<&]\nraw <note>\n</injected_context>\n\n'
        + '<injected_context>\n[translation]\n{"refs":[{"sourceId":"invalid"}]}\n</injected_context>\n\n---\n\nuser', [],
      ]);
      expect(warn).toHaveBeenCalledWith('[ChatV2::pipeline] Resource not found: absent');
      expect(warn).toHaveBeenCalledWith('[ChatV2::pipeline] Failed to get resource read-error: read failed');
      expect(info).toHaveBeenCalledWith('[ChatV2::pipeline] Resolved 2 context items and 0 images for message msg_history_vfs');
      expect(debug).toHaveBeenCalledWith(`[ChatV2::pipeline] Resource ${noData.resourceId} has no data`);
      expect(debug).toHaveBeenCalledWith(`[ChatV2::pipeline] Unknown type_id for resource ${unknown.resourceId}: unsupported`);
    } finally { lookup.mockRestore(); warn.mockRestore(); info.mockRestore(); debug.mockRestore(); }
  });

  it('keeps non-image modes and rejects malformed serde reference containers before resolver dispatch', async () => {
    const resolver = host.ctx.agentVfsResolver;
    const spy = vi.spyOn(resolver, 'resolveContextRefDataToContent');
    const valid = { refs: [{ sourceId: 'retrieval_1', resourceHash: 'h', type: { retrieval: null },
      name: 'retrieved', snippet: 'source text', injectModes: { pdf: [{ ocr: null }] } }],
    truncated: true, totalCount: 9 };
    const bad = [
      { refs: [], truncated: null }, { refs: [], totalCount: -1 },
      { refs: [{ sourceId: 'x', resourceHash: 'h', type: 'image', name: 'x', injectModes: { image: ['unknown'] } }] },
      { refs: [{ sourceId: 'x', resourceHash: 'h', type: 'image', name: 'x', snippet: 1 }] },
    ];
    try {
      for (const input of bad) {
        const raw = JSON.stringify(input);
        const [text, images] = await resolve('user', message([resource(raw, 'note')]));
        expect(text).toBe(`<injected_context>\n[note]\n${raw}\n</injected_context>\n\n---\n\nuser`);
        expect(images).toEqual([]);
      }
      expect(spy).not.toHaveBeenCalled();
      const [text] = await resolve('user', message([resource(JSON.stringify(valid))]));
      expect(text).toContain('<retrieval source="retrieval_1">source text</retrieval>');
      expect(spy).toHaveBeenCalledExactlyOnceWith({ ...valid, refs: [{ ...valid.refs[0],
        type: 'retrieval', injectModes: { pdf: ['ocr'] } }] }, true);
    } finally { spy.mockRestore(); }
  });
});
