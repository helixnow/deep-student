import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import native from '../../../platform/native/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import ankiPlugin from '../../anki/index.ts';
import reviewPlugin from '../../review/index.ts';
import chatanki from '../index.ts';
import type { FsrsStats, ToolExecutionContext, ToolResultInfo } from '../api.ts';

function context(events: unknown[] = [], saved: ToolResultInfo[] = []): ToolExecutionContext {
  return {
    sessionId: 'sess-review-tools', messageId: 'msg-review-tools', blockId: 'blk-review-tools',
    emitToolCallStart: (...args) => { events.push(['start', ...args]); },
    emitToolCallEnd: (value) => { events.push(['end', value]); },
    emitToolCallError: (error) => { events.push(['error', error]); },
    saveToolBlock: (value) => { saved.push(value); },
    warn: () => undefined,
  };
}

function stats(): FsrsStats {
  return {
    total: 12, due: 3, newCount: 4, learning: 1, review: 5, relearning: 1,
    suspended: 1, reviewsToday: 7, buried: 0, leech: 0, newRemainingToday: 16,
    reviewsRemainingToday: 193, backlog: 3, backlogReview: 3, backlogNew: 0,
    learningWaiting: 1,
  };
}

it('chatanki_review_stats projects the L15 getStats snapshot', async () => {
  const host = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: { getStats: () => stats() },
      llm: {},
      'anki': {},
    },
  });
  try {
    const events: unknown[] = [];
    const saved: ToolResultInfo[] = [];
    const result = await host.ctx.chatankiTools.execute({
      id: 'call-review-stats', name: 'builtin-chatanki_review_stats', arguments: {},
    }, context(events, saved));
    expect(result.success).toBe(true);
    expect(result.output).toEqual({
      status: 'ok',
      total: 12,
      due: 3,
      new: 4,
      learning: 1,
      review: 5,
      relearning: 1,
      suspended: 1,
      reviews_today: 7,
    });
    expect(saved).toEqual([result]);
    expect(events[0]).toEqual([
      'start', 'builtin-chatanki_review_stats', {}, 'call-review-stats',
    ]);
    expect(events[1]).toEqual(['end', { result: result.output, durationMs: result.durationMs }]);
  } finally { await host.dispose(); }
});

it('chatanki_review_stats rejects unknown fields and missing review service', async () => {
  const host = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: {},
      llm: {},
      'anki': {},
    },
  });
  try {
    const unknown = await host.ctx.chatankiTools.execute({
      id: 'call-review-stats-unknown', name: 'chatanki_review_stats',
      arguments: { scope: 'chat' },
    }, context());
    expect(unknown.success).toBe(false);
    // serde `unknown_field` on an empty FIELDS list (struct ChatAnkiReviewStatsArgs {}, deny_unknown_fields).
    expect(unknown.error).toBe('Invalid chatanki_review_stats arguments: unknown field `scope`, there are no fields');
    for (const [args, text] of [
      ['all', 'invalid type: string "all", expected struct ChatAnkiReviewStatsArgs'],
      [[1], 'invalid length 1, expected fewer elements in array'],
    ] as const) {
      const invalid = await host.ctx.chatankiTools.execute({
        id: 'call-review-stats-invalid', name: 'chatanki_review_stats', arguments: args as never,
      }, context());
      expect(invalid.error).toBe(`Invalid chatanki_review_stats arguments: ${text}`);
    }

    const missing = await host.ctx.chatankiTools.execute({
      id: 'call-review-stats-missing', name: 'chatanki_review_stats', arguments: {},
    }, context());
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('blocks.ankiCards.errors.databaseUnavailable');
  } finally { await host.dispose(); }
});

it('chatanki_set_library_suspended reports partial and complete batches according to persisted review states', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatanki-review-tools-'));
  const storage = createStorageService({ baseDir: dir, dataLocalDir: path.join(dir, 'local') });
  try {
    const migration = await storage.migrations.runAll();
    expect(migration.success).toBe(true);
    const host = await createTestHost({
      app: { dataDir: dir },
      plugins: [native, ankiPlugin, reviewPlugin, chatanki],
      provide: {
        paths: { appDataDir: dir, os: { home: dir, data: dir, temp: os.tmpdir() } },
        storage,
        settings: { get: () => null, save: () => undefined, getSetting: () => null, saveSetting: () => undefined },
        llm: {},
      },
    });
    try {
      const { anki, review } = host.ctx;
      const timestamp = '2026-08-24T00:00:00Z';
      const taskId = 'review-batch-task';
      anki.documents.insertDocumentTask({
        id: taskId, document_id: 'review-batch-document', original_document_name: 'library.md',
        segment_index: 0, content_segment: 'material', status: 'Completed', created_at: timestamp,
        updated_at: timestamp, error_message: null, anki_generation_options_json: '{}',
      });
      const ids = ['already-suspended', 'stale', 'to-suspend'];
      for (const id of ids) {
        expect(anki.cards.insertCard({
          id, task_id: taskId, front: id, back: 'answer', text: null, tags: [], images: [],
          is_error_card: false, error_content: null, created_at: timestamp, updated_at: timestamp,
          extra_fields: {}, template_id: null,
        })).toBe(true);
      }
      expect(review.enqueueCards(ids).enqueued).toBe(ids.length);
      const items = review.getReviewStatesForLibrary('agent', ids).map(state => ({
        cardId: state.ankiCardId, expectedReviewVersion: state.reviewVersion,
      }));
      expect(items).toHaveLength(3);
      const already = items.find(item => item.cardId === 'already-suspended')!;
      const name = 'builtin-chatanki_set_library_suspended';
      const single = await host.ctx.chatankiTools.execute({
        id: 'call-suspend-single', name, arguments: { ...already, suspended: true },
      }, context());
      const read = (id: string) => review.getReviewStatesForLibrary('agent', [id])[0]!;
      expect(single.success, single.error).toBe(true);
      expect(single.output).toEqual({
        status: 'ok', cardId: already.cardId, changed: true, mutationApplied: true,
        retryable: false, reviewState: read(already.cardId),
      });

      const events: unknown[] = [];
      const saved: ToolResultInfo[] = [];
      const changes: unknown[] = [];
      const batch = await host.ctx.chatankiTools.execute({
        id: 'call-suspend-batch', name, arguments: { suspended: true, items: [
          { cardId: 'missing', expectedReviewVersion: 0 },
          { cardId: already.cardId, expectedReviewVersion: read(already.cardId).reviewVersion },
          { cardId: 'stale', expectedReviewVersion: read('stale').reviewVersion + 1n },
          { ...items.find(item => item.cardId === 'to-suspend')!, cardId: ' to-suspend ' },
        ] },
      }, { ...context(events, saved), emitEvent: (event, payload) => { changes.push([event, payload]); } });
      expect(batch.success, batch.error).toBe(true);
      expect(batch.output).toMatchObject({
        status: 'partial', summary: '部分完成（成功 2 / 失败 2）', total: 4, succeeded: 2, failed: 2, results: [
          { status: 'not_found', cardId: 'missing', error: 'card_not_found' },
          { status: 'ok', cardId: already.cardId, changed: false },
          { status: 'conflict', cardId: 'stale', error: 'review_state_conflict', current: read('stale'), retryable: true },
          { status: 'ok', cardId: 'to-suspend', changed: true, reviewState: read('to-suspend') },
        ],
      });
      expect(read('stale').suspended).toBe(false);
      expect(read('to-suspend').suspended).toBe(true);
      expect(changes).toEqual([['fsrs://changed', expect.objectContaining({
        action: 'set_suspended', entityIds: ['to-suspend'],
      })]]);
      expect(events.map(event => (event as [string])[0])).toEqual(['start', 'end']);
      expect(saved).toEqual([batch]);

      const restoreIds = [already.cardId, 'to-suspend'];
      const restored = await host.ctx.chatankiTools.execute({
        id: 'call-resume-batch', name, arguments: { suspended: false,
          items: restoreIds.map(cardId => ({ cardId, expectedReviewVersion: read(cardId).reviewVersion })),
        },
      }, context());
      expect(restored).toMatchObject({
        success: true, output: { status: 'ok', total: 2, succeeded: 2, failed: 0,
          results: restoreIds.map(cardId => ({ status: 'ok', cardId, changed: true })),
        },
      });
      expect(restoreIds.map(cardId => read(cardId).suspended)).toEqual([false, false]);
    } finally { await host.dispose(); }
  } finally {
    storage.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it('chatanki_set_library_suspended rejects invalid input and emits a failed tool block when every card fails', async () => {
  const write = vi.fn(() => ({ status: 'not_found' as const }));
  const host = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: { setSuspendedForLibrary: write }, llm: {}, anki: {},
    },
  });
  try {
    const item = { cardId: 'a', expectedReviewVersion: 1 };
    const run = (args: unknown, ctx = context()) => host.ctx.chatankiTools.execute({
      id: 'call-suspend-batch-validation', name: 'chatanki_set_library_suspended', arguments: args,
    }, ctx);
    const cases: Array<[unknown, string]> = [
      [{ ...item, suspended: true, reason: 'exam' },
        'unknown field `reason`, expected one of `cardId`, `expectedReviewVersion`, `suspended`'],
      [{ items: [item], suspended: true, cardId: 'a' }, 'unknown field `cardId`, expected `items` or `suspended`'],
      [{ items: [item, { ...item, extra: true }], suspended: true }, 'unknown field `extra`, expected `cardId` or `expectedReviewVersion`'],
      [{ items: null, suspended: true }, 'invalid type: null, expected a sequence'],
      [{ items: [], suspended: true }, 'items must contain 1 to 100 entries'],
      [{ items: Array(101).fill(item), suspended: true }, 'items must contain 1 to 100 entries'],
      [{ items: [item, { ...item, cardId: ' a ' }], suspended: true }, 'items must not contain duplicate cardId values'],
      [{ items: [item, { cardId: 'b', expectedReviewVersion: -1 }], suspended: true },
        'cardId and a non-negative expectedReviewVersion are required'],
    ];
    for (const [args, message] of cases) {
      expect(await run(args)).toMatchObject({
        success: false, error: `Invalid chatanki_set_library_suspended arguments: ${message}`,
      });
    }
    expect(write).not.toHaveBeenCalled();

    write.mockImplementationOnce(() => { throw new Error('review write failed'); });
    const exact = 9007199254740993n;
    const events: unknown[] = [];
    const saved: ToolResultInfo[] = [];
    const failure = await run({ items: [item, { cardId: 'b', expectedReviewVersion: exact }], suspended: false }, context(events, saved));
    const summary = '全部失败（成功 0 / 失败 2）。a（review write failed）、b（card_not_found）';
    expect(failure).toMatchObject({
      success: false, error: `[library_suspension_all_failed] ${summary}`,
      output: { status: 'error', errorCode: 'library_suspension_all_failed',
        summary,
        total: 2, succeeded: 0, failed: 2, results: [
        { status: 'error', cardId: 'a', error: 'review write failed' },
        { status: 'not_found', cardId: 'b', error: 'card_not_found' },
      ] },
    });
    expect(events).toEqual([expect.arrayContaining(['start']), ['error', failure.error]]);
    expect(saved).toEqual([failure]);
    expect(write.mock.calls).toEqual([['agent', 'a', 1, false], ['agent', 'b', exact, false]]);
  } finally { await host.dispose(); }
});

it('chatanki_check_anki_connect reports availability and probe failures', async () => {
  const availableHost = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: {},
      llm: {},
      'anki': { checkAnkiConnectAvailability: async () => true },
    },
  });
  try {
    const result = await availableHost.ctx.chatankiTools.execute({
      id: 'call-check-anki', name: 'builtin-chatanki_check_anki_connect', arguments: {},
    }, context());
    expect(result.success).toBe(true);
    expect(result.output).toEqual({ status: 'ok', available: true, error: null });
  } finally { await availableHost.dispose(); }

  const failingHost = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: {},
      llm: {},
      'anki': {
        checkAnkiConnectAvailability: async () => { throw new Error('connection refused'); },
      },
    },
  });
  try {
    const result = await failingHost.ctx.chatankiTools.execute({
      id: 'call-check-anki-failing', name: 'chatanki_check_anki_connect', arguments: {},
    }, context());
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      status: 'ok',
      available: false,
      errorCode: 'anki_connect_offline',
      retryable: true,
    });
    const offlineErr = (result.output as { error: string }).error;
    expect(offlineErr).toContain('[anki_connect_offline]');
    expect(offlineErr).not.toMatch(/[\u3400-\u9fff]/);
  } finally { await failingHost.dispose(); }

  const v5Host = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: {},
      llm: {},
      'anki': {
        checkAnkiConnectAvailability: async () => {
          throw new Error('AnkiConnect 插件版本过旧（API v5，需要 ≥ v6）。请在 Anki 中更新 AnkiConnect 插件（代码：2055492159）后重试');
        },
      },
    },
  });
  try {
    const result = await v5Host.ctx.chatankiTools.execute({
      id: 'call-check-anki-v5', name: 'chatanki_check_anki_connect', arguments: {},
    }, context());
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      status: 'ok',
      available: false,
      errorCode: 'anki_connect_version_unsupported',
      retryable: false,
      detectedVersion: 5,
      requiredVersion: 6,
    });
    const v5Err = (result.output as { error: string }).error;
    expect(v5Err).toContain('[anki_connect_version_unsupported]');
    expect(v5Err).toContain('API v5');
    expect(v5Err).not.toMatch(/[\u3400-\u9fff]/);
  } finally { await v5Host.dispose(); }

  const missingHost = await createTestHost({
    plugins: [chatanki],
    provide: {
      settings: { get: () => null, save: () => undefined },
      review: {},
      llm: {},
      'anki': {},
    },
  });
  try {
    const result = await missingHost.ctx.chatankiTools.execute({
      id: 'call-check-anki-missing', name: 'chatanki_check_anki_connect', arguments: {},
    }, context());
    expect(result.success).toBe(true);
    expect(result.output).toEqual({
      status: 'ok',
      available: false,
      error: 'AnkiConnect service unavailable',
      errorCode: 'anki_connect_unavailable',
      retryable: true,
    });
  } finally { await missingHost.dispose(); }
});
