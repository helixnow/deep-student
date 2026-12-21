/**
 * sessionExport —— 会话导出落盘流程单元测试
 *
 * 覆盖：
 * - 默认 markdown 导出：文件名 = 清洗后的标题 + .md，Markdown 过滤器
 * - json 导出：扩展名/过滤器切到 JSON
 * - 标题缺省 / 清洗后为空时回退到 sessionId
 * - 文件名清洗：路径分隔符等非法字符替换为下划线
 * - 用户取消保存对话框时静默返回（无通知）
 * - 导出成功 → success 通知；后端失败 → error 通知且不弹保存框
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('i18next', () => {
  // 实现不再携带 defaultValue，直接使用 chatV2 命名空间 key；
  // 这里按 zh-CN/chatV2.json 提供模板，保证插值断言确定性。
  const templates: Record<string, string> = {
    'chatV2:browser.exportSession': '导出会话',
    'chatV2:browser.exportSuccess': '已导出 {{messageCount}} 条消息到 {{path}}',
    'chatV2:browser.exportFailed': '导出失败：{{error}}',
  };
  const t = (_key: string, arg?: unknown) => {
    if (typeof arg === 'string') return arg;
    if (arg && typeof arg === 'object') {
      const opts = arg as Record<string, unknown>;
      let text = String(opts.defaultValue ?? templates[_key] ?? _key);
      for (const [k, v] of Object.entries(opts)) {
        if (k === 'defaultValue') continue;
        text = text.replace(`{{${k}}}`, String(v));
      }
      return text;
    }
    return templates[_key] ?? _key;
  };
  // src/i18n.ts 会对 i18next 实例做 use().use().init() 链式初始化，
  // mock 需保持链式接口可用（errorUtils → src/i18n.ts 传递依赖）
  const instance = {
    t,
    isInitialized: true,
    use: () => instance,
    init: async () => t,
    on: () => instance,
    language: 'zh',
  };
  return { default: instance };
});

vi.mock('@/utils/fileManager', () => ({
  fileManager: { saveTextFile: vi.fn(), pickSingleFile: vi.fn(), readTextFile: vi.fn() },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/features/chat/api/sessionBrowserApi', () => ({
  exportChatSession: vi.fn(),
  exportConversationSnapshotMeta: vi.fn(),
  exportConversationSnapshotMessages: vi.fn(),
  importConversationSnapshot: vi.fn(),
}));

import { fileManager } from '@/utils/fileManager';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  exportChatSession, exportConversationSnapshotMeta, exportConversationSnapshotMessages,
  importConversationSnapshot, type ConversationSnapshotMeta, type ConversationSnapshotChunk,
} from '@/features/chat/api/sessionBrowserApi';
import {
  exportSessionToFile, exportConversationSnapshotToFile, importConversationSnapshotFromFile,
} from '@/features/chat/components/session-browser/sessionExport';

const mockedExport = vi.mocked(exportChatSession);
const mockedSave = vi.mocked(fileManager.saveTextFile);
const mockedNotify = vi.mocked(showGlobalNotification);

const exportResponse = (overrides: Partial<Awaited<ReturnType<typeof exportChatSession>>> = {}) => ({
  sessionId: 'sess-1',
  format: 'markdown' as const,
  content: '# Hello',
  messageCount: 4,
  ...overrides,
});

describe('exportSessionToFile', () => {
  beforeEach(() => {
    mockedExport.mockReset();
    mockedSave.mockReset();
    mockedNotify.mockReset();
  });

  it('exports markdown by default with sanitized title as file name', async () => {
    mockedExport.mockResolvedValue(exportResponse());
    mockedSave.mockResolvedValue({ canceled: false, path: '/tmp/out.md' });

    await exportSessionToFile({ sessionId: 'sess-1', title: 'My Session' });

    expect(mockedExport).toHaveBeenCalledWith({ sessionId: 'sess-1', format: 'markdown' });
    expect(mockedSave).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultFileName: 'My Session.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        content: '# Hello',
      })
    );
    expect(mockedNotify).toHaveBeenCalledWith('success', expect.stringContaining('/tmp/out.md'));
  });

  it('exports json with .json extension and JSON filter', async () => {
    mockedExport.mockResolvedValue(exportResponse({ format: 'json', content: '{"messages":[]}' }));
    mockedSave.mockResolvedValue({ canceled: false, path: '/tmp/out.json' });

    await exportSessionToFile({ sessionId: 'sess-1', title: 'Data', format: 'json' });

    expect(mockedExport).toHaveBeenCalledWith({ sessionId: 'sess-1', format: 'json' });
    expect(mockedSave).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultFileName: 'Data.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
        content: '{"messages":[]}',
      })
    );
  });

  it('sanitizes illegal filename characters into underscores', async () => {
    mockedExport.mockResolvedValue(exportResponse());
    mockedSave.mockResolvedValue({ canceled: false, path: '/tmp/x.md' });

    await exportSessionToFile({ sessionId: 'sess-1', title: 'a/b\\c:d*e?f"g<h>i|j' });

    expect(mockedSave).toHaveBeenCalledWith(
      expect.objectContaining({ defaultFileName: 'a_b_c_d_e_f_g_h_i_j.md' })
    );
  });

  it('falls back to sessionId when title is missing or sanitizes to empty', async () => {
    mockedExport.mockResolvedValue(exportResponse());
    mockedSave.mockResolvedValue({ canceled: false, path: '/tmp/x.md' });

    await exportSessionToFile({ sessionId: 'sess-1' });
    expect(mockedSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultFileName: 'sess-1.md' })
    );

    // 纯空白标题 trim 后为空 → 回退 sessionId
    mockedExport.mockResolvedValue(exportResponse({ sessionId: 'sess-3' }));
    await exportSessionToFile({ sessionId: 'sess-3', title: '   ' });
    expect(mockedSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultFileName: 'sess-3.md' })
    );
  });

  it('silently returns when the user cancels the save dialog', async () => {
    mockedExport.mockResolvedValue(exportResponse());
    mockedSave.mockResolvedValue({ canceled: true });

    await exportSessionToFile({ sessionId: 'sess-1', title: 'T' });

    expect(mockedNotify).not.toHaveBeenCalled();
  });

  it('shows error notification and skips save dialog when export fails', async () => {
    mockedExport.mockRejectedValue(new Error('db locked'));

    await exportSessionToFile({ sessionId: 'sess-1', title: 'T' });

    expect(mockedSave).not.toHaveBeenCalled();
    expect(mockedNotify).toHaveBeenCalledWith('error', expect.stringContaining('db locked'));
  });

  it('shows error notification when writing the file fails after dialog', async () => {
    mockedExport.mockResolvedValue(exportResponse());
    mockedSave.mockRejectedValue(new Error('disk full'));

    await exportSessionToFile({ sessionId: 'sess-1', title: 'T' });

    expect(mockedNotify).toHaveBeenCalledWith('error', expect.stringContaining('disk full'));
  });

  it.each([{ sessionId: 'other' }, { format: 'json' as const }, { content: '' }, { messageCount: -1 }])(
    'does not save a mismatched or incomplete reply %j', async (reply) => {
      mockedExport.mockResolvedValue(exportResponse(reply));
      mockedSave.mockResolvedValue({ canceled: false, path: '/tmp/out.md' });
      await exportSessionToFile({ sessionId: 'sess-1' });
      expect(mockedSave).not.toHaveBeenCalled();
      expect(mockedNotify).toHaveBeenCalledWith('error', expect.any(String));
    },
  );

  it('binds the name and bytes to the request, isolates other sessions, and allows retry after cancellation', async () => {
    let release!: (value: ReturnType<typeof exportResponse>) => void;
    mockedExport.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockImplementation(async ({ sessionId }) => exportResponse({ sessionId, content: sessionId }));
    mockedSave.mockResolvedValue({ canceled: true });
    const request = { sessionId: 'sess-1', title: 'First' };
    const first = exportSessionToFile(request);
    const duplicate = exportSessionToFile(request);
    request.sessionId = 'sess-2';
    request.title = 'Second';
    await exportSessionToFile(request);
    release(exportResponse({ content: 'first body' }));
    await Promise.all([first, duplicate]);
    expect(mockedSave.mock.calls.map(([file]) => [file.defaultFileName, file.content])).toEqual([
      ['Second.md', 'sess-2'], ['First.md', 'first body'],
    ]);
    expect(mockedNotify).not.toHaveBeenCalled();
    await exportSessionToFile({ sessionId: 'sess-1' });
    expect(mockedSave).toHaveBeenCalledTimes(3);
  });

  it('keeps long Unicode filenames valid, protects the extension and sanitizes fallback IDs', async () => {
    const id = '../unsafe\\id';
    mockedExport.mockResolvedValue(exportResponse({ sessionId: id }));
    mockedSave.mockResolvedValue({ canceled: true });
    for (const title of ['题🙂'.repeat(120), 'CON', '.\n.\u0000danger\u202E', '...']) {
      await exportSessionToFile({ sessionId: id, title });
      const name = mockedSave.mock.lastCall![0].defaultFileName!;
      expect(name).toMatch(/\.md$/);
      expect(name).not.toMatch(/^\.|^CON\.|[\\/\p{Cc}\u202E\uFFFD]/u);
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255);
      expect(() => encodeURIComponent(name)).not.toThrow();
    }
  });

  it('does not report success when the save API returns no path', async () => {
    mockedExport.mockResolvedValue(exportResponse());
    mockedSave.mockResolvedValue({ canceled: false });
    await exportSessionToFile({ sessionId: 'sess-1' });
    expect(mockedNotify).toHaveBeenCalledWith('error', expect.any(String));
  });
});

const meta: ConversationSnapshotMeta = {
  format: 'deepstudent-conversation-snapshot', version: 1, appVersion: '1', exportedAt: 'now',
  session: { id: 'sess-1', mode: 'chat', persistStatus: 'active', createdAt: 'then', updatedAt: 'now' },
  sessionState: null, messageCount: 2, pageSize: 1,
};
function page(id: string, nextOffset: number | null) {
  return {
    messages: [{ id, sessionId: 'sess-1', role: 'user' as const, blockIds: ['blk-' + id], timestamp: 1 }],
    blocks: [{ id: 'blk-' + id, messageId: id, type: 'content', status: 'success', content: 'text ' + id }],
    nextOffset,
  };
}

describe('conversation snapshots', () => {
  const readMeta = vi.mocked(exportConversationSnapshotMeta);
  const readPage = vi.mocked(exportConversationSnapshotMessages);
  beforeEach(() => {
    vi.resetAllMocks();
    readMeta.mockResolvedValue(meta);
    mockedSave.mockResolvedValue({ canceled: false, path: '/tmp/out.deepstudent.json' });
  });

  it('writes a complete migration file in page order and counts even tied timestamps correctly', async () => {
    readPage.mockResolvedValueOnce(page('one', 1)).mockResolvedValueOnce(page('two', null));
    await exportConversationSnapshotToFile({ sessionId: 'sess-1', title: '数学' });
    expect(readPage.mock.calls).toEqual([['sess-1', 0, 1], ['sess-1', 1, 1]]);
    const saved = mockedSave.mock.calls[0]![0];
    expect(saved.defaultFileName).toBe('数学.deepstudent.json');
    expect(JSON.parse(saved.content)).toMatchObject({
      format: meta.format, version: 1, session: meta.session,
      messages: [{ id: 'one' }, { id: 'two' }], blocks: [{ messageId: 'one' }, { messageId: 'two' }],
    });
    expect(mockedNotify).toHaveBeenCalledWith('success', expect.stringContaining('2'));
  });

  it('exports an empty conversation with an explicit zero count', async () => {
    readMeta.mockResolvedValue({ ...meta, messageCount: 0 });
    readPage.mockResolvedValue({ messages: [], blocks: [], nextOffset: null });
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(JSON.parse(mockedSave.mock.calls[0]![0].content)).toMatchObject({ messages: [], blocks: [] });
    expect(mockedNotify).toHaveBeenCalledWith('success', expect.stringContaining('0'));
  });

  it.each([
    ['early end', page('one', null), page('two', null)],
    ['backwards offset', page('one', 0), page('two', null)],
    ['skipped offset', page('one', 2), page('two', null)],
    ['stalled empty page', { messages: [], blocks: [], nextOffset: 0 }, page('two', null)],
    ['duplicate message', page('one', 1), page('one', null)],
    ['missing block', page('one', 1), { ...page('two', null), blocks: [] }],
    ['reused block ID', page('one', 1), { ...page('two', null), blocks: [{ ...page('two', null).blocks[0]!, id: 'blk-one' }] }],
    ['orphan block', page('one', 1), { ...page('two', null), blocks: page('other', null).blocks }],
    ['wrong session', page('one', 1), { ...page('two', null), messages: [{ ...page('two', null).messages[0]!, sessionId: 'other' }] }],
  ] satisfies [string, ConversationSnapshotChunk, ConversationSnapshotChunk][])('does not save a partial or mixed conversation on %s', async (_, first, second) => {
    readPage.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(mockedSave).not.toHaveBeenCalled();
    expect(mockedNotify).toHaveBeenCalledWith('error', expect.any(String));
    if (first.nextOffset !== 1) expect(readPage).toHaveBeenCalledTimes(1);
  });

  it('rejects a conversation changed during pagination, even when the row count stays the same', async () => {
    readMeta.mockResolvedValueOnce(meta).mockResolvedValueOnce({ ...meta, session: { ...meta.session, updatedAt: 'later' } });
    readPage.mockResolvedValueOnce(page('one', 1)).mockResolvedValueOnce(page('two', null));
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(mockedSave).not.toHaveBeenCalled();
    expect(mockedNotify).toHaveBeenCalledWith('error', expect.any(String));
  });

  it('rejects an oversized snapshot before saving, including UTF-8 exceeding the import limit', async () => {
    readMeta.mockResolvedValueOnce({ ...meta, messageCount: 100_001 });
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(readPage).not.toHaveBeenCalled();
    const large = page('long', null);
    large.blocks[0]!.content = '题'.repeat(Math.ceil(50 * 1024 * 1024 / 3));
    readMeta.mockResolvedValueOnce({ ...meta, messageCount: 1 });
    readPage.mockResolvedValueOnce(large);
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(mockedSave).not.toHaveBeenCalled();
    expect(mockedNotify.mock.calls.map(([type]) => type)).toEqual(['error', 'error']);
  });

  it('restarts at page zero after failure and stays silent when the snapshot dialog is canceled', async () => {
    readPage.mockResolvedValueOnce(page('one', 1)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('one', 1)).mockResolvedValueOnce(page('two', null));
    mockedSave.mockResolvedValueOnce({ canceled: true });
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(mockedSave).not.toHaveBeenCalled();
    expect(mockedNotify).toHaveBeenCalledWith('error', expect.stringContaining('offline'));
    await exportConversationSnapshotToFile({ sessionId: 'sess-1' });
    expect(readPage.mock.calls.map(([, offset]) => offset)).toEqual([0, 1, 0, 1]);
    expect(mockedSave).toHaveBeenCalledOnce();
    expect(mockedNotify).toHaveBeenCalledOnce();
  });

  it('does not discard import warnings or announce unqualified success for a partial import', async () => {
    vi.mocked(fileManager.pickSingleFile).mockResolvedValue('/tmp/partial.deepstudent.json');
    vi.mocked(fileManager.readTextFile).mockResolvedValue('{}');
    vi.mocked(importConversationSnapshot).mockResolvedValue({
      sessionId: 'imported', messageCount: 1, blockCount: 1, warnings: ['1 skipped block'],
    });
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    try {
      await importConversationSnapshotFromFile();
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat-v2:sessions-updated' }));
      expect(mockedNotify).toHaveBeenCalledWith('warning', expect.stringContaining('1 skipped block'));
    } finally {
      dispatch.mockRestore();
    }
  });
});
