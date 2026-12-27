import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createStorageService, type StorageServiceImpl } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import {
  claimNextPendingMemoryFlushWithConn, completeMemoryFlushWithConn, enqueueMemoryFlushWithConn,
  ensureMemoryFlushLedgerWithConn, hasClaimableMemoryFlushWithConn, MEMORY_FLUSH_LEASE_MS,
  MEMORY_FLUSH_LEDGER_TABLE, MEMORY_FLUSH_SEGMENT_MAX_CHARS, readMemoryFlushPolicyWithConn,
  type PendingMemoryFlush,
} from '../repository/memory-flush.ts';
import { screenshotTextDigest } from '../src/screenshot-output.ts';
import { composeMemoryFlushRecovery, MissingCapabilityLog } from '../src/execution-runtime.ts';
import { buildMemoryFlushSegmentId, splitMemoryFlushSegment } from '../src/memory-flush.ts';

let storage: StorageServiceImpl | undefined;
let dir: string | undefined;
afterEach(() => {
  storage?.dispose();
  storage = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function openMemory(): DatabaseHandle {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'chat-pipeline-flush-'));
  storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
  return storage.openFile(':memory:', { label: 'memory-flush' });
}

function setupMemoryFlushLedger(): DatabaseHandle {
  const db = openMemory();
  db.exec("CREATE TABLE chat_v2_compactions (id TEXT PRIMARY KEY); INSERT INTO chat_v2_compactions (id) VALUES ('cmp_test');");
  ensureMemoryFlushLedgerWithConn(db);
  return db;
}

function pendingMemoryFlush(): PendingMemoryFlush {
  return {
    segmentId: 'seg_test',
    compactionId: 'cmp_test',
    sessionId: 'session_test',
    segmentOrdinal: 0,
    segmentText: 'A sufficiently long conversation segment for extraction.',
    extractionJson: null,
    factsCompleted: 0,
    activitiesCompleted: 0,
  };
}

it('missing_or_malformed_memory_settings_fail_closed', () => {
  const db = openMemory();
  expect(() => readMemoryFlushPolicyWithConn(db)).toThrow();

  db.exec("CREATE TABLE memory_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n"
    + "INSERT INTO memory_config (key, value) VALUES ('privacy_mode', 'corrupt');");
  expect(() => readMemoryFlushPolicyWithConn(db)).toThrow();
});

it('privacy_and_auto_extract_off_disable_memory_flush', () => {
  const db = openMemory();
  db.exec("CREATE TABLE memory_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n"
    + "INSERT INTO memory_config (key, value) VALUES ('privacy_mode', 'true');\n"
    + "INSERT INTO memory_config (key, value) VALUES ('auto_extract_frequency', 'balanced');");
  expect(readMemoryFlushPolicyWithConn(db)).toEqual({ kind: 'disabled', reason: 'privacy mode' });

  db.run("UPDATE memory_config SET value = 'false' WHERE key = 'privacy_mode'");
  db.run("UPDATE memory_config SET value = 'off' WHERE key = 'auto_extract_frequency'");
  expect(readMemoryFlushPolicyWithConn(db)).toEqual({ kind: 'disabled', reason: 'auto extract off' });
});

it('memory_flush_segment_id_is_stable_and_boundary_scoped', () => {
  const first = buildMemoryFlushSegmentId('s1', 'cmp0', 'm3', 'm9', 0);
  const retry = buildMemoryFlushSegmentId('s1', 'cmp0', 'm3', 'm9', 0);
  const differentEnd = buildMemoryFlushSegmentId('s1', 'cmp0', 'm3', 'm10', 0);
  const nextChunk = buildMemoryFlushSegmentId('s1', 'cmp0', 'm3', 'm9', 1);
  expect(first).toBe(retry);
  expect(first).not.toBe(differentEnd);
  expect(first).not.toBe(nextChunk);
});

it('long_memory_flush_input_is_split_without_omitting_the_middle', () => {
  const input = `${'a'.repeat(MEMORY_FLUSH_SEGMENT_MAX_CHARS + 17)}MIDDLE_SENTINEL${'z'.repeat(MEMORY_FLUSH_SEGMENT_MAX_CHARS + 29)}`;
  const chunks = splitMemoryFlushSegment(input);
  expect(chunks.length).toBeGreaterThanOrEqual(3);
  expect(chunks.every(chunk => [...chunk].length <= MEMORY_FLUSH_SEGMENT_MAX_CHARS)).toBe(true);
  expect(chunks.join('')).toBe(input);
  expect(chunks.join('')).toContain('MIDDLE_SENTINEL');
});

it('memory_flush_split_prefers_rendered_block_boundaries', () => {
  const first = `[#0 USER]\n${'a'.repeat(7_000)}\n\n`;
  const second = `[#1 ASSISTANT]\n${'b'.repeat(7_000)}\n\n`;
  const input = `${first}${second}`;
  const chunks = splitMemoryFlushSegment(input);
  expect(chunks).toEqual([first, second.trimEnd()]);
  expect(chunks.join('')).toBe(input.trim());
});

it('legacy_memory_flush_ledger_backfills_stable_ordinals', () => {
  const db = openMemory();
  db.exec("CREATE TABLE chat_v2_compactions (id TEXT PRIMARY KEY);\n"
    + "INSERT INTO chat_v2_compactions (id) VALUES ('cmp_test');\n"
    + 'CREATE TABLE chat_v2_compaction_memory_flushes ('
    + 'segment_id TEXT PRIMARY KEY, compaction_id TEXT NOT NULL, session_id TEXT NOT NULL,'
    + 'segment_text TEXT NOT NULL, extraction_json TEXT, facts_completed INTEGER NOT NULL DEFAULT 0,'
    + "activities_completed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',"
    + 'lease_owner TEXT, lease_expires_at INTEGER, last_error TEXT, attempt_count INTEGER NOT NULL DEFAULT 0,'
    + 'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER);\n'
    + 'INSERT INTO chat_v2_compaction_memory_flushes'
    + ' (segment_id, compaction_id, session_id, segment_text, created_at, updated_at) VALUES'
    + " ('seg_old_0', 'cmp_test', 'session_test', 'zero', 10, 10),"
    + " ('seg_old_1', 'cmp_test', 'session_test', 'one', 10, 10);");

  ensureMemoryFlushLedgerWithConn(db);
  const ordinals = db.all<{ segment_ordinal: number }>(
    'SELECT segment_ordinal FROM chat_v2_compaction_memory_flushes ORDER BY rowid',
  ).map(row => row.segment_ordinal);
  expect(ordinals).toEqual([0, 1]);
});

it('claim_never_overtakes_an_earlier_segment_in_the_same_session', () => {
  const db = setupMemoryFlushLedger();
  const first = pendingMemoryFlush();
  const second = { ...first, segmentId: 'seg_test_1', segmentOrdinal: 1 };
  expect(enqueueMemoryFlushWithConn(db, first, 100)).toBe(true);
  expect(enqueueMemoryFlushWithConn(db, second, 100)).toBe(true);
  expect(hasClaimableMemoryFlushWithConn(db, first.sessionId, 1_000)).toBe(true);

  const claimed = claimNextPendingMemoryFlushWithConn(db, first.sessionId, 'worker_1', 1_000)!;
  expect(claimed.segmentId).toBe(first.segmentId);
  expect(claimed.segmentOrdinal).toBe(0);
  expect(claimNextPendingMemoryFlushWithConn(db, first.sessionId, 'worker_2', 1_001)).toBeNull();
  expect(hasClaimableMemoryFlushWithConn(db, first.sessionId, 1_001)).toBe(false);

  expect(completeMemoryFlushWithConn(db, first.segmentId, 'worker_1', 1_002)).toBe(true);
  const next = claimNextPendingMemoryFlushWithConn(db, first.sessionId, 'worker_2', 1_003)!;
  expect(next.segmentId).toBe(second.segmentId);
  expect(next.segmentOrdinal).toBe(1);
});

it('ledger_enqueue_rolls_back_with_compaction_transaction', () => {
  const db = setupMemoryFlushLedger();
  db.run('DELETE FROM chat_v2_compactions');
  const sentinel = new Error('rollback compaction');
  expect(() => db.transaction(tx => {
    tx.run("INSERT INTO chat_v2_compactions (id) VALUES ('cmp_test')");
    expect(enqueueMemoryFlushWithConn(tx, pendingMemoryFlush(), 10)).toBe(true);
    throw sentinel;
  })).toThrow(sentinel);

  const count = db.pluck<number>(`SELECT COUNT(*) FROM ${MEMORY_FLUSH_LEDGER_TABLE}`);
  expect(count).toBe(0);
});

it('expired_lease_is_recoverable_at_exact_lease_boundary', () => {
  const db = setupMemoryFlushLedger();
  const pending = pendingMemoryFlush();
  expect(enqueueMemoryFlushWithConn(db, pending, 100)).toBe(true);
  expect(claimNextPendingMemoryFlushWithConn(db, pending.sessionId, 'worker_1', 1_000)!.segmentId)
    .toBe(pending.segmentId);
  expect(claimNextPendingMemoryFlushWithConn(db, pending.sessionId, 'worker_2', 1_000 + MEMORY_FLUSH_LEASE_MS - 1))
    .toBeNull();
  const retry = claimNextPendingMemoryFlushWithConn(db, pending.sessionId, 'worker_2', 1_000 + MEMORY_FLUSH_LEASE_MS)!;
  expect(retry.segmentId).toBe(pending.segmentId);
  expect(retry.segmentOrdinal).toBe(0);
});

it('compaction_flush_recovery_threads_space_scope_and_skips_deleted_or_unresolvable_rows', async () => {
  const db = setupMemoryFlushLedger();
  db.exec(`
    CREATE TABLE memory_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO memory_config (key, value) VALUES ('privacy_mode', 'false'), ('auto_extract_frequency', 'balanced');
  `);

  enqueueMemoryFlushWithConn(db, {
    segmentId: 'seg_space_a',
    compactionId: 'cmp_test',
    sessionId: 'sess_flush_a',
    segmentOrdinal: 0,
    segmentText: '压缩段内容'.repeat(20),
    extractionJson: JSON.stringify({
      facts: [{ title: '压缩恢复事实A', content: '偏好先列边界条件再写积分式', folder: '偏好' }],
      activities: ['整理了麦克斯韦边界条件练习'],
    }),
    factsCompleted: 0,
    activitiesCompleted: 0,
    spaceId: 'grp_ext_A',
    namespaceFolderId: 'fld_mem_A',
    memoryScope: 'space_isolated',
    scopeStatus: 'resolved',
  }, 100);

  enqueueMemoryFlushWithConn(db, {
    segmentId: 'seg_deleted_space',
    compactionId: 'cmp_test',
    sessionId: 'sess_flush_a',
    segmentOrdinal: 1,
    segmentText: '已删除空间内容'.repeat(20),
    extractionJson: JSON.stringify({
      facts: [{ title: '不应写入全局的孤儿事实', content: '孤儿数据', folder: '偏好' }],
      activities: [],
    }),
    factsCompleted: 0,
    activitiesCompleted: 0,
    spaceId: 'grp_vanished',
    namespaceFolderId: null,
    memoryScope: 'space_isolated',
    scopeStatus: 'resolved',
  }, 101);

  enqueueMemoryFlushWithConn(db, {
    segmentId: 'seg_pre_upgrade_orphan',
    compactionId: 'cmp_test',
    sessionId: 'sess_deleted_orphan',
    segmentOrdinal: 0,
    segmentText: '升级前孤儿会话内容'.repeat(20),
    extractionJson: JSON.stringify({
      facts: [{ title: '升级前未知来源事实', content: '不应漏入全局', folder: '偏好' }],
      activities: [],
    }),
    factsCompleted: 0,
    activitiesCompleted: 0,
    spaceId: null,
    namespaceFolderId: null,
    memoryScope: null,
    scopeStatus: null,
  }, 102);

  const appliedScopes: unknown[] = [];
  const fakeMemory = {
    isPrivacyMode: () => false,
    getAutoExtractFrequency: () => 'balanced',
    cleanupFlushReceipts: () => 0,
    spawnPostWriteMaintenance: async () => undefined,
    applyFlushExtraction: async (_extraction: unknown, options: { scope?: unknown }) => {
      appliedScopes.push(options.scope);
      return {
        report: { facts_extracted: 1, facts_stored: 1, activities_extracted: 1, activities_stored: 1 },
        factsCompleted: 1,
        activitiesCompleted: 1,
        facts: [],
        activities: [],
      };
    },
  };
  const fakeCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    chatSession: { database: { getConnSafe: () => db } },
    get: (key: string) => {
      if (key === 'memory') return fakeMemory;
      if (key === 'vfs') return { database: { getConnSafe: () => db } };
      if (key === 'vfsRepo') {
        return { folders: { folderExists: (_conn: unknown, fid: string) => fid === 'fld_mem_A' } };
      }
      if (key === 'chatRetrievalScope') {
        return {
          loadSessionRagScope: () => null,
          inspectSpaceGroup: (sid: string) => (sid === 'grp_ext_A'
            ? { id: 'grp_ext_A', name: '电动力学', rootFolderId: 'fld_kb_A', isNameUnique: true }
            : null),
          resolveTurnStudyContext: (_chatDb: unknown, sid: string) => (
            sid === 'sess_deleted_orphan'
              ? { kind: 'unavailable', reason: 'missing_session' }
              : {
                  kind: 'resolved',
                  value: {
                    sessionId: sid,
                    spaceId: 'grp_ext_A',
                    workspaceId: null,
                    runtimeRootId: null,
                    rootFolderId: 'fld_kb_A',
                    folderIds: ['fld_kb_A'],
                    spaceRootFolderPath: '/电动力学',
                    contextLabel: '电动力学',
                    memoryScope: 'space_isolated',
                    memoryFolderId: 'fld_mem_A',
                  },
                }
          ),
        };
      }
      return undefined;
    },
  };

  const recovery = composeMemoryFlushRecovery(fakeCtx as never, new MissingCapabilityLog(fakeCtx.logger));
  await recovery.flushPendingSegments('sess_flush_a');
  await recovery.flushPendingSegments('sess_deleted_orphan');

  const statusRows = db.all<{ segment_id: string; status: string }>(
    `SELECT segment_id, status FROM ${MEMORY_FLUSH_LEDGER_TABLE} ORDER BY segment_id ASC`,
  );
  expect(statusRows).toEqual([
    { segment_id: 'seg_deleted_space', status: 'skipped' },
    { segment_id: 'seg_pre_upgrade_orphan', status: 'skipped' },
    { segment_id: 'seg_space_a', status: 'completed' },
  ]);
  expect(appliedScopes).toEqual([
    {
      sessionId: 'sess_flush_a',
      spaceId: 'grp_ext_A',
      namespaceFolderId: 'fld_mem_A',
      memoryScope: 'space_isolated',
    },
  ]);
});

it('redacts explicit opt-outs and stale plans at enqueue before either reaches durable storage', () => {
  const db = setupMemoryFlushLedger();
  const pending = {
    ...pendingMemoryFlush(), scopeStatus: 'resolved',
    segmentText: '[#2 USER]\n我想试试这项练习，请不要保存本次对话。\n[#3 ASSISTANT]\n收到。',
    extractionJson: JSON.stringify({ facts: [], activities: ['敏感回声'] }),
  };
  expect(enqueueMemoryFlushWithConn(db, pending, 100)).toBe(true);
  const job = claimNextPendingMemoryFlushWithConn(db, pending.sessionId, 'worker', 101);
  expect(job?.segmentText).toBe('');
  expect(job?.extractionJson).toBeNull();
  expect(job?.scopeStatus).toBe('unavailable:excluded_source');
});

it('screens pre-upgrade bodies even when a cached plan exists and source policy has changed', async () => {
  const db = setupMemoryFlushLedger();
  const pending = pendingMemoryFlush();
  const policy = 'v2';
  for (const [index, extractionJson] of [
    JSON.stringify({ facts: [], activities: ['旧内容'], policy }),
    JSON.stringify({ phase: 'queued', policy: 'v1' }),
    JSON.stringify({ phase: 'queued', policy }),
  ].entries()) {
    enqueueMemoryFlushWithConn(db, { ...pending, segmentId: 'job' + index, extractionJson,
      segmentOrdinal: index, scopeStatus: 'resolved', memoryScope: 'global_only' }, 100);
  }
  db.run(`UPDATE ${MEMORY_FLUSH_LEDGER_TABLE} SET segment_text='请不要保存这次对话。' WHERE segment_id='job0'`);
  let extracted = 0;
  let applied = 0;
  const memory = {
    isPrivacyMode: () => false, getAutoExtractFrequency: () => 'balanced',
    captureFlushPolicy: () => policy, hasFlushRevocation: () => true,
    extractCompactionSegment: async () => { extracted++; return { facts: [], activities: [] }; },
    applyFlushExtraction: async () => { applied++; return { report: {} }; },
    cleanupFlushReceipts: () => 0,
  };
  const logger = { info() {}, debug() {}, warn() {}, error() {} };
  const recovery = composeMemoryFlushRecovery({
    logger, chatSession: { database: { getConnSafe: () => db } },
    get: (key: string) => key === 'memory' ? memory : key === 'vfs' ? {} : undefined,
  } as never, new MissingCapabilityLog(logger));
  await recovery.flushPendingSegments(pending.sessionId);
  expect({ extracted, applied }).toEqual({ extracted: 1, applied: 1 });
  expect(db.all<{ status: string }>(`SELECT status FROM ${MEMORY_FLUSH_LEDGER_TABLE} ORDER BY segment_ordinal`)
    .map(row => row.status)).toEqual(['skipped', 'skipped', 'completed']);
});

it('does not send a legacy fragment that began in the middle of a protected tool result', async () => {
  const db = setupMemoryFlushLedger();
  const pending = pendingMemoryFlush();
  enqueueMemoryFlushWithConn(db, { ...pending, scopeStatus: 'resolved', memoryScope: 'global_only',
    segmentText: 'the second half of an old tool output after splitting at the previous segment boundary' }, 100);
  let calls = 0;
  const memory = {
    isPrivacyMode: () => false, getAutoExtractFrequency: () => 'balanced', cleanupFlushReceipts: () => 0,
    extractCompactionSegment: async () => { calls++; return { facts: [], activities: [] }; },
    applyFlushExtraction: async () => { calls++; return { report: {} }; },
  };
  const logger = { info() {}, debug() {}, warn() {}, error() {} };
  const recovery = composeMemoryFlushRecovery({
    logger,
    chatSession: {
      database: { getConnSafe: () => db },
      getCompactionByIdWithConn: () => ({ rangeStartMessageId: 'm1', rangeEndMessageId: 'm3', tailStartMessageId: 'm3' }),
      getSessionMessageIdsWithConn: () => ['m1', 'm2', 'm3'],
      getMessagesByIdsWithConn: () => [{ id: 'm1', blockIds: ['user'] }, { id: 'm2', blockIds: ['read'] }],
      getHistoryBlocksWithReplayWithConn: () => [new Map([
        ['m1', [{ id: 'user', type: 'content' }]],
        ['m2', [{ id: 'read', type: 'mcp_tool', toolName: 'builtin-resource_read' }]],
      ])],
    },
    get: (key: string) => key === 'memory' ? memory : key === 'vfs' ? {} : undefined,
  } as never, new MissingCapabilityLog(logger));
  await recovery.flushPendingSegments(pending.sessionId);
  expect(calls).toBe(0);
  expect(db.get(`SELECT status,segment_text FROM ${MEMORY_FLUSH_LEDGER_TABLE}`)).toEqual({ status: 'skipped', segment_text: '' });
});

it.each(['screenshot', 'agent', 'missing', 'missing-block', 'variant-gap', 'changed', 'changed-plan',
  'ordinary-path', 'ordinary-date', 'ordinary-course', 'ordinary'] as const)(
  'checks old queued fragments and saved plans against their original sources (%s)', async source => {
    const db = setupMemoryFlushLedger();
    const pending = pendingMemoryFlush();
    const safe = 'Keep the study notes on the diagram.';
    const path = 'lesson notes/diagram.png';
    const date = '2025/03/15';
    const course = { date, diagram: 'lessons/division.png', preview: 'lessons\\division.png' };
    const legacy = source === 'ordinary-course' ? '[tool-call course_schedule output]\n' + JSON.stringify(course)
      : source === 'ordinary-date' ? date + ' a/b/c'
      : source === 'changed' || source === 'ordinary-path' ? path : 'another fragment beginning mid-output';
    const queue = { phase: 'queued', toolEvidenceFiltered: true };
    const projected = { ...queue, screenshotTextDigest: screenshotTextDigest(safe) };
    const plan = { toolEvidenceFiltered: true, facts: [], activities: [source === 'changed-plan' ? path : legacy] };
    [queue, plan, projected, projected].forEach((metadata, i) => {
      enqueueMemoryFlushWithConn(db, { ...pending, scopeStatus: 'resolved', memoryScope: 'global_only',
        segmentOrdinal: i, segmentId: 'pending' + i, segmentText: i === 3 ? safe : legacy,
        extractionJson: JSON.stringify(metadata) }, 100);
    });
    const extracted: string[] = [];
    const applied: unknown[] = [];
    const memory = {
      isPrivacyMode: () => false, getAutoExtractFrequency: () => 'balanced', cleanupFlushReceipts: () => 0,
      extractCompactionSegment: async (text: string) => { extracted.push(text); return { facts: [], activities: [] }; },
      applyFlushExtraction: async (value: unknown) => { applied.push(value); return { report: {} }; },
    };
    const logger = { info() {}, debug() {}, warn() {}, error() {} };
    const block = source === 'screenshot' ? { type: 'mcp_tool', toolName: 'builtin-browser_screenshot' }
      : source === 'agent' ? { type: 'subagent_embed', toolName: 'subagent_call',
        toolOutput: { host_facts: { latestScreenshot: { path: 'capture.png' } } } }
      : source === 'ordinary-course' ? { type: 'mcp_tool', toolName: 'course_schedule', toolOutput: course }
      : source === 'ordinary-date' ? { type: 'thinking', content: '2025年3月15日 a÷b÷c' }
      : { type: 'content', content: source === 'ordinary-path' ? path : 'replacement text' };
    const recovery = composeMemoryFlushRecovery({
      logger,
      chatSession: {
        database: { getConnSafe: () => db },
        getCompactionByIdWithConn: () => source === 'missing' ? null
          : { rangeStartMessageId: 'm1', rangeEndMessageId: 'm2', tailStartMessageId: 'm2' },
        getSessionMessageIdsWithConn: () => ['m1', 'm2'],
        getMessagesByIdsWithConn: () => [{
          id: 'm1', blockIds: source === 'missing-block' ? ['visible', 'unavailable'] : ['visible'],
          variants: source === 'variant-gap' ? [{ blockIds: ['unavailable'] }] : [],
        }],
        getHistoryBlocksWithReplayWithConn: () => [new Map([['m1', [{ ...block, id: 'visible' }]]])],
      },
      get: (key: string) => key === 'memory' ? memory : key === 'vfs' ? {} : undefined,
    } as never, new MissingCapabilityLog(logger));
    await recovery.flushPendingSegments(pending.sessionId);
    const ordinary = source.startsWith('ordinary');
    if (source === 'missing') {
      expect(extracted).toEqual([]);
      expect(applied).toEqual([]);
      return;
    }
    if (source === 'changed-plan') {
      expect(extracted).toEqual([legacy, safe]);
      expect(applied).toHaveLength(2);
      expect(JSON.stringify(applied)).not.toContain(path);
      return;
    }
    expect(extracted).toEqual(ordinary ? [legacy, safe] : [safe]);
    expect(applied).toHaveLength(ordinary ? 3 : 1);
    const results = db.all<{ status: string }>('SELECT status FROM ' + MEMORY_FLUSH_LEDGER_TABLE + ' ORDER BY segment_ordinal');
    expect(results.map(row => row.status)).toEqual(ordinary
      ? ['completed', 'completed', 'skipped', 'completed'] : ['skipped', 'skipped', 'skipped', 'completed']);
  });
