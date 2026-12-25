import { describe, expect, it, vi } from 'vitest';
import type { MessageBlock } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { VfsFile, VfsReposService } from '../../vfs-repos/api.ts';
import {
  adaptAnkiPreferenceMemory,
  adaptChatSessionBlocks,
  adaptSettingsStore,
  orphanSessionIdForMessage,
  resolveVfsDirectFile,
  toSessionObservation,
  unsupportedChatankiResourceMessage,
  type ChatSessionBlockSource,
} from '../api.ts';
import { buildFeedbackInjection, buildUserReviewProfile, defaultFsrsFeedbackConfig } from '../src/anki-fsrs-feedback.ts';
import { segmentDocument } from '../src/document-processing.ts';
import { defaultAnkiGenerationOptions } from '../src/enhanced-service.ts';

function makeBlock(overrides: Partial<MessageBlock> & { id: string; messageId: string }): MessageBlock {
  return {
    type: 'anki_cards',
    status: 'running',
    content: null,
    toolName: 'chatanki_run',
    toolInput: null,
    toolOutput: null,
    citations: null,
    error: null,
    startedAt: 10,
    endedAt: null,
    firstChunkAt: 10,
    ...overrides,
  };
}

describe('shared host adapters (single source of truth for anki & chatanki)', () => {
  it('orphanSessionIdForMessage mirrors msg_ stripping and 40-code-point truncation', () => {
    expect(orphanSessionIdForMessage('msg_abc')).toBe('sess_abc');
    expect(orphanSessionIdForMessage('custom')).toBe('orphan_sess_custom');
    const long = `msg_${'甲'.repeat(50)}`;
    expect(Array.from(orphanSessionIdForMessage(long))).toHaveLength(40);
    expect(orphanSessionIdForMessage(long)).toBe(`sess_${'甲'.repeat(35)}`);
  });

  it('adaptChatSessionBlocks preserves update metadata, nulls upsert fields, and logs best-effort failures via onDebug', () => {
    const messages = new Map<string, { id: string; sessionId: string; blockIds: string[] }>([
      ['msg_1', { id: 'msg_1', sessionId: 'sess_1', blockIds: ['blk_1'] }],
    ]);
    const blocks = new Map<string, MessageBlock>([
      ['blk_1', makeBlock({
        id: 'blk_1', messageId: 'msg_1', content: 'keep-me', toolInput: { goal: 'g' },
        citations: [{ type: 'rag', title: 'c' }], toolOutput: { cards: [] },
      })],
    ]);
    const debugLogs: string[] = [];

    const session: ChatSessionBlockSource = {
      getMessage: (id) => {
        const row = messages.get(id);
        return row ? { ...row, role: 'assistant', timestamp: 1 } : null;
      },
      getSessionMessages: (sessionId) =>
        [...messages.values()]
          .filter((row) => row.sessionId === sessionId)
          .map((row) => ({ ...row, role: 'assistant' as const, timestamp: 1 })),
      getMessageBlocks: (messageId) =>
        [...blocks.values()].filter((block) => block.messageId === messageId),
      getBlock: (blockId) => blocks.get(blockId) ?? null,
      createBlock: (block) => { blocks.set(block.id, block); },
      updateBlock: (block) => { blocks.set(block.id, block); },
      createMessage: () => { throw new Error('placeholder insert rejected'); },
      database: { getConn: () => ({}) as SqlExecutor },
      appendBlockIdToMessageWithConn: () => { throw new Error('append skipped'); },
    };

    const store = adaptChatSessionBlocks(session, (message) => debugLogs.push(message));
    expect(store.listSessionBlocks('sess_1')).toHaveLength(1);
    expect(store.getBlock('missing')).toBeNull();

    // updateBlock preserves content / toolInput / citations (and keeps existing messageId if updated with '')
    store.updateBlock({
      ...store.getBlock('blk_1')!,
      messageId: '',
      status: 'completed',
      toolOutput: { cards: [{ id: 'c1' }] },
    });
    expect(blocks.get('blk_1')).toMatchObject({
      messageId: 'msg_1',
      status: 'completed',
      content: 'keep-me',
      toolInput: { goal: 'g' },
      citations: [{ type: 'rag', title: 'c' }],
    });

    // upsertBlock clears content/toolInput/citations and routes best-effort errors to onDebug
    store.upsertBlock({
      id: 'blk_orphan',
      sessionId: '',
      messageId: 'msg_orphan',
      type: 'anki_cards',
      status: 'running',
      toolOutput: { cards: [] },
    });
    expect(blocks.get('blk_orphan')).toMatchObject({
      content: null,
      toolInput: null,
      citations: null,
    });
    expect(debugLogs).toHaveLength(2);
    expect(debugLogs[0]).toContain('placeholder message insert skipped');
    expect(debugLogs[1]).toContain('appendBlockId skipped');
  });

  it('adaptSettingsStore bridges both get/save and getSetting/saveSetting and fails closed on empty stores', () => {
    const map = new Map<string, string>();
    const f4 = adaptSettingsStore({
      get: (key) => map.get(key) ?? null,
      save: (key, value) => { map.set(key, value); },
    });
    f4.saveSetting('k', 'v1');
    expect(f4.getSetting('k')).toBe('v1');

    const legacy = adaptSettingsStore({
      getSetting: (key) => map.get(key) ?? null,
      saveSetting: (key, value) => { map.set(key, value); },
    });
    legacy.saveSetting('k', 'v2');
    expect(legacy.getSetting('k')).toBe('v2');

    const empty = adaptSettingsStore({});
    expect(() => empty.getSetting('k')).toThrow('settings store does not expose get/getSetting');
    expect(() => empty.saveSetting('k', 'v')).toThrow('settings store does not expose save/saveSetting');
  });

  it('adaptAnkiPreferenceMemory maps camelCase observations without mutating input arrays', () => {
    const consolidate = vi.fn(() => ({ added: ['a'], reinforced: [], evicted: [] }));
    const memory = adaptAnkiPreferenceMemory(consolidate);
    const store = memory.emptyStore();
    expect(store).toEqual({ entries: [] });

    const obs = {
      extraRequirements: 'use concise answers',
      edits: [{ field: 'front', before: 'old', after: 'new' }],
      deletions: [{ front: 'q', back: 'a' }],
      generatedCount: 5,
      templateUsed: 'design-footnote',
    };
    const snake = toSessionObservation(obs);
    expect(snake).toEqual({
      extra_requirements: 'use concise answers',
      edits: [{ field: 'front', before: 'old', after: 'new' }],
      deletions: [{ front: 'q', back: 'a' }],
      generated_count: 5,
      template_used: 'design-footnote',
    });
    expect(snake.edits[0]).not.toBe(obs.edits[0]);

    expect(memory.consolidateObservation(store, obs, 42n)).toEqual({
      added: ['a'], reinforced: [], evicted: [],
    });
    expect(consolidate).toHaveBeenCalledWith(store, snake, 42n);
  });

  it('resolveVfsDirectFile unifies APKG and ContextRef lookup including throwOnUnknownType', () => {
    expect(unsupportedChatankiResourceMessage('mm_1')).toContain('mindmap resource');
    expect(unsupportedChatankiResourceMessage('file_1')).toBeNull();

    const fileRow: VfsFile = {
      id: 'file_1',
      resourceId: 'res_1',
      fileName: 'deck.apkg',
      fileType: 'document',
      size: 100,
      sha256: 'abc',
      blobHash: 'blob_1',
      originalPath: undefined,
      tags: [],
      isFavorite: false,
      bookmarks: [],
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const repos = {
      files: { getFile: (_conn: SqlExecutor, id: string) => (id === 'file_1' ? fileRow : null) },
      resources: {
        getLiveResource: (_conn: SqlExecutor, id: string) =>
          (id === 'res_1' ? { id: 'res_1', hash: 'hash_1', type: 'file' } : null),
        getResource: (_conn: SqlExecutor, id: string) => {
          if (id === 'res_1') return { id: 'res_1', hash: 'hash_1', type: 'file' };
          if (id === 'res_unknown') return { id: 'res_unknown', hash: 'hash_u', type: 'custom_kind' };
          return null;
        },
      },
      attachments: {
        resolveFileId: (_conn: SqlExecutor, id: string) => (id === 'res_1' ? 'file_1' : null),
      },
    } as unknown as VfsReposService;

    const conn = {} as SqlExecutor;
    expect(resolveVfsDirectFile(repos, conn, 'res_1')).toEqual({
      resourceId: 'file_1',
      file: fileRow,
      resourceHash: 'hash_1',
    });
    expect(resolveVfsDirectFile(repos, conn, 'res_unknown')).toBeNull();
    expect(() => resolveVfsDirectFile(repos, conn, 'res_unknown', { throwOnUnknownType: true }))
      .toThrow("Resource 'res_unknown' exists, but chatanki_run cannot map it");
  });

  it('injected loggers receive segmentation debug logs and FSRS feedback warnings without global state', () => {
    const debugMessages: string[] = [];
    const options = {
      ...defaultAnkiGenerationOptions(),
      max_tokens: 256,
      segment_overlap_size: 20,
    };
    const longContent = Array.from({ length: 80 }, (_, idx) => `第${idx}段测试内容用于触发分段逻辑。`).join('\n\n');
    const segments = segmentDocument(longContent, options, {
      debug: (message) => debugMessages.push(message),
    });
    expect(segments.length).toBeGreaterThan(1);
    expect(debugMessages.some((msg) => msg.includes('[DOCUMENT_DEBUG] 文档分段:'))).toBe(true);

    const warnings: string[] = [];
    const failingDb = {
      all: () => { throw new Error('simulated db error'); },
    } as unknown as SqlExecutor;
    const cfg = defaultFsrsFeedbackConfig();
    const warnLogger = { warn: (message: string) => warnings.push(message) };
    expect(buildUserReviewProfile(failingDb, cfg, warnLogger).totalCards).toBe(0);
    expect(buildFeedbackInjection(failingDb, 'content', cfg, warnLogger)).toBeNull();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('FSRS 反馈回流查询失败');
    expect(warnings[1]).toContain('FSRS 反馈回流查询失败');
  });
});
