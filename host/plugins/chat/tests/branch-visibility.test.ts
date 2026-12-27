/** Branch through the registered command. Check both history projections and
 * the stored copy: the IPC projection alone can hide broken references. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';
import type { ChatMessage, ChatSession, LoadMessagesPageResponse, LoadSessionResponse } from '../api.ts';
import { getGoal, insertGoal } from '../repository/goals.ts';
import { createBlock } from '../repository/blocks.ts';
import { createCompaction, getActiveCompaction, setSessionLastCompaction } from '../repository/compactions.ts';
import { getActiveHistoryCompaction, historyDeletionSnapshot } from '../repository/history-replay.ts';
import { readRetryQuestion } from '../repository/variant-retry.ts';
import { createMessage, getSessionMessages } from '../repository/messages.ts';
import { createSession } from '../repository/sessions.ts';
import { saveSessionState } from '../repository/session-state.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture } from './database-fixture.ts';

const source = 'sess_branch';
const deletedAt = '2026-01-01T00:00:00Z';

function persisted(db: SqlExecutor) {
  return {
    sessions: db.all('SELECT * FROM chat_v2_sessions ORDER BY id'),
    messages: db.all('SELECT * FROM chat_v2_messages ORDER BY id'),
    blocks: db.all('SELECT * FROM chat_v2_blocks ORDER BY id'),
    compactions: db.all('SELECT * FROM chat_v2_compactions ORDER BY id'),
    state: db.all('SELECT * FROM chat_v2_session_state ORDER BY session_id'),
    changes: db.pluck('SELECT COUNT(*) FROM __change_log'),
  };
}

describe('branching the visible chat history', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let increments: string[];

  beforeEach(async () => {
    f = databaseFixture();
    increments = [];
    host = await createTestHost({ plugins: [plugin], provide: {
      storage: f.storage, vfs: { version: 1, database: { getConnSafe: () => f.db } },
      vfsRepo: { resources: {
        incrementRef(_conn: unknown, id: string) { increments.push(id); return 1; },
      } },
    } });
    createSession(f.db, newSession(source, 'chat'));
  });
  afterEach(async () => { await host.dispose(); f.dispose(); });

  const branch = (upToMessageId: string, sourceSessionId = source) =>
    host.invoke<ChatSession>('chat_v2_branch_session', { sourceSessionId, upToMessageId });
  const reopen = (sessionId: string, tailLimit?: number) =>
    host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId, tailLimit });
  const page = (sessionId: string, offset = 0, limit = 100) =>
    host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId, offset, limit });

  function text(id: string, content: string, options: Partial<ChatMessage> = {}) {
    const blockId = 'blk_' + id;
    createMessage(f.db, { id, sessionId: source, role: 'user', timestamp: 1, blockIds: [blockId], ...options });
    createBlock(f.db, { id: blockId, messageId: id, type: 'content', status: 'success', content });
  }
  const context = (resourceId: string) => ({ contextSnapshot: { userRefs: [{ resourceId, hash: 'hash', typeId: 'note' }] } });

  function unchanged(before: ReturnType<typeof persisted>) {
    const reader = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try { expect(persisted(reader)).toEqual(before); } finally { f.storage.close(reader); }
    expect(increments).toEqual([]);
  }

  it('does not copy a live goal or its continuation budget into a branch', async () => {
    text('msg_cut', 'original');
    const goal = insertGoal(f.db, { sessionId: source, goalId: 'goal_source', objective: 'finish', status: 'active',
      tokenBudget: 500, tokensUsed: 40, timeUsedSeconds: 5, continuationCount: 1, createdAtMs: 1, updatedAtMs: 1 });
    const copy = await branch('msg_cut');
    expect(getGoal(f.db, copy.id)).toBeNull();
    expect(getGoal(f.db, source)).toEqual(goal);
  });

  it.each(['session', 'cut'])('rejects a retained sync-deleted %s without side effects, then allows explicit recovery', async kind => {
    text('msg_cut', 'original', { _meta: context('res_live') });
    if (kind === 'session') f.db.run('UPDATE chat_v2_sessions SET deleted_at=?', [deletedAt]);
    else f.db.run('UPDATE chat_v2_messages SET deleted_at=?', [deletedAt]);
    const before = persisted(f.db);
    await expect(branch('msg_cut')).rejects.toContain(kind === 'session' ? 'SESSION_NOT_FOUND' : 'MESSAGE_NOT_FOUND');
    unchanged(before);
    if (kind === 'session') await host.invoke('chat_v2_restore_session', { sessionId: source });
    else f.db.run('UPDATE chat_v2_messages SET deleted_at=NULL');
    const copy = await branch('msg_cut');
    expect((await reopen(copy.id)).blocks.map(b => b.content)).toEqual(['original']);
    expect(increments).toEqual(['res_live']);
  });

  it('copies only the live prefix, in insertion order even across equal-time page boundaries', async () => {
    f.db.transaction(tx => {
      for (let i = 0; i < 112; i++) {
        const id = 'msg_' + i;
        createMessage(tx, { id, sessionId: source, role: 'user', timestamp: 7, blockIds: ['blk_' + i],
          _meta: context('res_' + i) });
        createBlock(tx, { id: 'blk_' + i, messageId: id, type: 'content', status: 'success', content: 'line ' + i });
      }
      tx.run("UPDATE chat_v2_messages SET deleted_at=? WHERE id IN ('msg_0','msg_101','msg_104')", [deletedAt]);
    });
    const copy = await branch('msg_105');
    const full = await reopen(copy.id);
    const first = await page(copy.id);
    const tail = await reopen(copy.id, 3);
    const expected = Array.from({ length: 106 }, (_, i) => i).filter(i => ![0, 101, 104].includes(i));
    expect(full.blocks.map(b => b.content)).toEqual(expected.map(i => 'line ' + i));
    expect(first.nextOffset).toBe(100);
    expect(tail.totalMessageCount).toBe(103);
    expect([...first.messages, ...tail.messages]).toEqual(full.messages);
    expect([...first.blocks, ...tail.blocks]).toEqual(full.blocks);
    expect((await page(copy.id, 100)).messages).toEqual(tail.messages);
    expect(increments).toEqual(expected.map(i => 'res_' + i));
    expect(getSessionMessages(f.db, source)).toHaveLength(112);
  });

  it('removes deleted user text from the persisted canonical and compiled snapshots, keeping live citations and replay', async () => {
    const ref = { type: 'citation_ref' as const, citation_id: 'kept' };
    text('msg_partial', 'part one', { blockIds: ['blk_msg_partial', 'blk_gone'],
      _meta: { canonicalContent: [{ type: 'text', text: 'part one PRIVATE' }, ref] } });
    createBlock(f.db, { id: 'blk_gone', messageId: 'msg_partial', type: 'content', status: 'success', content: 'PRIVATE' });
    text('msg_valid', 'part two', { _meta: { canonicalContent: [{ type: 'text', text: 'part two' }] } });
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_gone'", [deletedAt]);
    f.db.run("UPDATE chat_v2_blocks SET llm_content='compiled PRIVATE' WHERE message_id='msg_partial'");
    f.db.run("UPDATE chat_v2_blocks SET llm_content='compiled two' WHERE message_id='msg_valid'");
    const read = (sessionId: string) => f.db.all(`SELECT m.meta_json, b.content, b.llm_content
      FROM chat_v2_messages m JOIN chat_v2_blocks b ON b.message_id=m.id WHERE m.session_id=? ORDER BY m.rowid`, [sessionId]);
    const before = read(source);
    expect(JSON.stringify(await reopen(source))).not.toContain('PRIVATE');
    const copy = await branch('msg_valid');
    const full = await reopen(copy.id);
    expect(JSON.stringify([full, await page(copy.id), read(copy.id)])).not.toContain('PRIVATE');
    expect(full.messages[0]?._meta?.canonicalContent).toEqual([ref]);
    expect(full.blocks.map(b => b.content)).toEqual(['part one', 'part two']);
    expect(read(copy.id)).toMatchObject([{ llm_content: null }, { llm_content: 'compiled two' }]);
    expect(read(source)).toEqual(before);
  });

  it('does not duplicate blocks into another session or beyond the cut, and remaps only owned references', async () => {
    createSession(f.db, newSession('sess_other', 'chat'));
    text('msg_other', 'outside', { sessionId: 'sess_other' });
    text('msg_first', 'original prompt');
    text('msg_next', 'different prompt');
    text('msg_answer', 'answer', { role: 'assistant', parentId: 'msg_first', supersedes: 'msg_next',
      blockIds: ['blk_msg_answer', 'missing', 'blk_msg_first', 'blk_msg_other', 'blk_msg_later'],
      activeVariantId: 'v2', variants: [
        { id: 'v1', status: 'success', createdAt: 1, modelId: 'one', blockIds: ['blk_msg_other', 'blk_msg_answer'] },
        { id: 'v2', status: 'success', createdAt: 2, modelId: 'two', blockIds: ['missing', 'blk_msg_first', 'blk_second'] },
      ], sharedContext: { ragBlockId: 'blk_shared', graphBlockId: 'blk_msg_first', memoryBlockId: 'missing' } });
    for (const id of ['blk_second', 'blk_shared']) {
      createBlock(f.db, { id, messageId: 'msg_answer', type: 'content', status: 'success', content: id });
    }
    text('msg_later', 'after cut');
    const originals = () => f.db.all(`SELECT b.* FROM chat_v2_blocks b JOIN chat_v2_messages m ON m.id=b.message_id
      WHERE m.session_id IN ('sess_other', 'sess_branch') ORDER BY b.id`);
    const before = originals();
    const copy = await branch('msg_answer');
    expect(originals()).toEqual(before);
    const full = await reopen(copy.id);
    const [first, next, answer] = getSessionMessages(f.db, copy.id);
    const id = (content: string) => full.blocks.find(b => b.content === content)!.id;
    expect(full.blocks).toHaveLength(5);
    expect(answer).toMatchObject({ parentId: first!.id, supersedes: next!.id, blockIds: [id('answer')] });
    expect(answer!.variants?.map(v => v.blockIds)).toEqual([[id('answer')], [id('blk_second')]]);
    expect(answer!.activeVariantId).toBe(answer!.variants![1]!.id);
    expect(answer!.sharedContext).toEqual({ ragBlockId: id('blk_shared') });
    expect((await page(copy.id)).messages).toEqual(full.messages);
  });

  it('remaps live tool receipts and removes deleted tool details from stored metadata and variants', async () => {
    const tool = (key: string) => ({ blockId: 'blk_' + key, toolCallId: 'call_' + key, toolName: 'lookup',
      input: null, output: null, success: false, error: 'diagnostic ' + key });
    text('msg_answer', 'reply', { role: 'assistant', blockIds: ['blk_live', 'blk_removed', 'blk_msg_answer'],
      _meta: { toolResults: [tool('live'), tool('removed')], responseReasoningItems: {
        call_live: 'safe', call_removed: 'removed reasoning',
      } }, activeVariantId: 'v1', variants: [
        { id: 'v1', status: 'success', createdAt: 1, modelId: 'one', blockIds: ['blk_live', 'blk_removed'] },
      ] });
    for (const key of ['live', 'removed']) {
      createBlock(f.db, { id: 'blk_' + key, messageId: 'msg_answer', type: 'mcp_tool', toolName: 'lookup', status: 'error' });
      f.db.run('UPDATE chat_v2_blocks SET llm_content=?,tool_call_id=?,round_text=? WHERE id=?',
        ['wire ' + key, 'call_' + key, 'round ' + key, 'blk_' + key]);
    }
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_removed'", [deletedAt]);
    const copy = await branch('msg_answer');
    const [answer] = getSessionMessages(f.db, copy.id);
    const full = await reopen(copy.id);
    const id = full.blocks.find(b => b.type === 'mcp_tool')!.id;
    const replay = f.db.all('SELECT llm_content,tool_call_id,round_text FROM chat_v2_blocks WHERE message_id=? AND tool_name IS NOT NULL', [answer!.id]);
    expect(replay).toEqual([{ llm_content: 'wire live', tool_call_id: 'call_live', round_text: 'round live' }]);
    expect(answer!.variants![0]!.blockIds).toEqual([id]);
    expect(answer!._meta?.toolResults).toEqual([{ ...tool('live'), blockId: id }]);
    expect(answer!._meta?.responseReasoningItems).toEqual({ call_live: 'safe' });
    expect(full.messages[0]!._meta).toEqual(answer!._meta);
    expect(JSON.stringify(await page(copy.id))).not.toContain('removed');
  });

  it.each(['live', 'deleted', 'detached', 'missing'])('keeps tool calls without restoring removed thinking (%s)', async kind => {
    text('msg_reply', 'answer', { role: 'assistant', blockIds: kind === 'detached'
      ? ['blk_call', 'blk_msg_reply'] : ['blk_think', 'blk_call', 'blk_msg_reply'] });
    if (kind !== 'missing') {
      createBlock(f.db, { id: 'blk_think', messageId: 'msg_reply', type: 'thinking', status: 'success', content: 'private-thought' });
    }
    createBlock(f.db, { id: 'blk_call', messageId: 'msg_reply', type: 'mcp_tool', status: 'success',
      toolName: 'lookup', toolInput: { value: 'request' }, toolOutput: { result: 'response' } });
    const peer = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try {
      if (kind === 'deleted' || kind === 'detached') {
        peer.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_think'", [deletedAt]);
      }
      // The whole message update can arrive after the separate block deletion.
      peer.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_reply'", [JSON.stringify({
        toolResults: [{ blockId: 'blk_call', toolCallId: 'call_live', toolName: 'lookup', success: true,
          input: 'stale-input', output: 'stale-output', reasoningContent: 'private-thought', thoughtSignature: 'private-signature' }],
        responseReasoningItems: { call_live: 'private-call', __final_assistant__: 'private-final' },
        skillRuntimeAfter: { activeSkillIds: ['math'], executionAllowedTools: [], skillContents: { math: 'stale-body' } },
      })]);
    } finally { f.storage.close(peer); }
    const copy = await branch('msg_reply');
    const full = await reopen(copy.id);
    const call = full.blocks.find(b => b.type === 'mcp_tool')!;
    expect(call.toolOutput).toEqual({ result: 'response' });
    expect(full.messages[0]?._meta?.toolResults).toMatchObject([{ blockId: call.id, toolCallId: 'call_live', success: true }]);
    expect(full.messages[0]?._meta?.skillRuntimeAfter).toEqual({ activeSkillIds: ['math'], executionAllowedTools: [] });
    const stored = f.db.pluck<string>('SELECT meta_json FROM chat_v2_messages WHERE session_id=?', [copy.id]);
    expect(stored).not.toContain('stale-');
    if (kind === 'live') expect(stored).toContain('private-signature');
    else expect(JSON.stringify([stored, full, await page(copy.id)])).not.toContain('private-');
    expect(f.db.pluck("SELECT meta_json FROM chat_v2_messages WHERE id='msg_reply'")).toContain('private-thought');
  });

  it('keeps the original question binding, including when the question was removed before branching', async () => {
    text('msg_first', 'first');
    text('msg_hidden', 'removed');
    text('msg_implicit', 'implicit reply', { role: 'assistant' });
    text('msg_extra', 'extra instructions');
    text('msg_orphan', 'orphan', { role: 'assistant', parentId: 'msg_hidden' });
    text('msg_bound', 'answer', { role: 'assistant', parentId: 'msg_first' });
    f.db.run("UPDATE chat_v2_messages SET deleted_at=? WHERE id='msg_hidden'", [deletedAt]);
    const copy = await branch('msg_bound');
    const { messages } = await reopen(copy.id);
    expect(messages).toHaveLength(5);
    for (const orphan of [messages[1]!, messages[3]!]) {
      expect(orphan.parentId).not.toBe('msg_hidden');
      expect(() => readRetryQuestion(f.db, orphan)).toThrow(/original question is unavailable/);
    }
    expect(readRetryQuestion(f.db, messages[4]!)).toMatchObject({ content: 'first', message: { id: messages[0]!.id } });
  });

  it('retains an old question without a block index but never substitutes a block for a broken reference', async () => {
    text('msg_legacy', 'first', { blockIds: [] });
    text('msg_bad', 'unreferenced', { blockIds: ['blk_missing'] });
    text('msg_reply', 'reply', { role: 'assistant', parentId: 'msg_legacy' });
    const copy = await branch('msg_reply');
    const { messages, blocks } = await reopen(copy.id);
    expect(blocks.map(b => b.content)).toEqual(['first', 'reply']);
    expect(readRetryQuestion(f.db, messages[2]!)).toMatchObject({ content: 'first' });
    expect(messages[1]!.blockIds).toEqual([]);
  });

  it('retains all large versions, exact numeric metadata, and nested tool identities across two branches', async () => {
    text('msg_ask', 'question');
    text('msg_reply', 'answer', { role: 'assistant', parentId: 'msg_ask', activeVariantId: 'v1' });
    const number = '123456789012345678901';
    const deep = '{"next":'.repeat(180) + '{"n":' + number + ',"block":"blk_msg_reply"}' + '}'.repeat(180);
    const versions = ['one', 'two', 'three'].map((modelId, i) => ({
      id: 'v' + (i + 1), modelId, blockIds: ['blk_msg_reply'], status: 'success', createdAt: i,
      meta: { versioned: true, extra: 'placeholder' }, ...(i === 2 ? { error: '界'.repeat(90_000) } : {}),
    }));
    const original = JSON.stringify(versions).replaceAll('"placeholder"', deep);
    f.db.run("UPDATE chat_v2_messages SET variants_json=?,meta_json=? WHERE id='msg_reply'", [original, deep]);
    f.db.run("UPDATE chat_v2_blocks SET variant_id='v1',tool_input_json=? WHERE id='blk_msg_reply'", [deep]);
    const boundary = { spaceId: 'space', contextGeneration: 2, memoryScope: 'space_isolated',
      excludedMessageIds: ['msg_ask', 'not_in_prefix'], boundaryCreatedAtMs: 1 };
    f.db.run('UPDATE chat_v2_sessions SET metadata_json=?', [
      '{"counter":' + number + ',"sessionInferenceBoundary":' + JSON.stringify(boundary) + '}',
    ]);
    let cut = 'msg_reply', from = source;
    for (let i = 0; i < 2; i++) {
      const copy = await branch(cut, from);
      const { messages, blocks } = await reopen(copy.id);
      const [question, answer] = messages;
      expect(answer!.parentId).toBe(question!.id);
      expect(answer!.variants?.map(v => v.modelId)).toEqual(['one', 'two', 'three']);
      expect(answer!.activeVariantId).toBe(answer!.variants![0]!.id);
      expect(copy.metadata).toMatchObject({ sessionInferenceBoundary: { ...boundary, excludedMessageIds: [question!.id] } });
      const stored = f.db.get<{ variants_json: string; meta_json: string; variant_id: string; tool_input_json: string; metadata_json: string }>(
        `SELECT m.variants_json,m.meta_json,b.variant_id,b.tool_input_json,s.metadata_json FROM chat_v2_messages m
          JOIN chat_v2_sessions s ON s.id=m.session_id JOIN chat_v2_blocks b ON b.message_id=m.id WHERE m.id=?`, [answer!.id])!;
      expect(stored.variants_json.split(number)).toHaveLength(4);
      expect(stored.variant_id).toBe(answer!.activeVariantId);
      expect(stored.meta_json).toBe(deep);
      expect(stored.metadata_json).toContain(number);
      expect(stored.tool_input_json).toBe(deep.replace('blk_msg_reply', blocks[1]!.id));
      cut = answer!.id;
      from = copy.id;
    }
    expect(f.db.pluck("SELECT variants_json FROM chat_v2_messages WHERE id='msg_reply'") === original).toBe(true);
  });

  it('keeps old schemas without sync or replay columns usable', async () => {
    text('msg_old', 'old');
    text('msg_cut', 'cut', { role: 'assistant', parentId: 'msg_old' });
    f.db.exec(`ALTER TABLE chat_v2_sessions RENAME COLUMN deleted_at TO legacy_s;
      ALTER TABLE chat_v2_messages RENAME COLUMN deleted_at TO legacy_m;
      ALTER TABLE chat_v2_blocks RENAME COLUMN deleted_at TO legacy_b;
      ALTER TABLE chat_v2_blocks RENAME COLUMN llm_content TO legacy_replay;
      ALTER TABLE chat_v2_blocks RENAME COLUMN tool_call_id TO legacy_call;
      ALTER TABLE chat_v2_blocks RENAME COLUMN round_text TO legacy_round;`);
    const copy = await branch('msg_cut');
    const full = await reopen(copy.id);
    expect(full.blocks.map(b => b.content)).toEqual(['old', 'cut']);
    expect(full.messages[1]!.parentId).toBe(full.messages[0]!.id);
    expect((await page(copy.id)).messages).toEqual(full.messages);
  });

  function summaryFixture() {
    text('msg_first', 'first');
    text('msg_tail', 'tail');
    text('msg_summary', 'summary of first', { role: 'assistant' });
    text('msg_after', 'last');
    f.db.run("UPDATE chat_v2_blocks SET block_type='compaction_summary' WHERE message_id='msg_summary'");
    createCompaction(f.db, { id: 'cmp_src', sessionId: source, summaryMessageId: 'msg_summary',
      tailStartMessageId: 'msg_tail', tailStartTimeCreated: 1, reason: 'manual', isAuto: false,
      isOverflow: false, tokensBefore: null, tokensAfter: null, modelId: null, modelConfigId: null,
      previousCompactionId: null, rangeStartMessageId: 'msg_first', rangeEndMessageId: 'msg_first',
      compactedMessageCount: 1, createdAt: 1 });
    setSessionLastCompaction(f.db, source, 'cmp_src');
  }

  it.each(['summary', 'source', 'tail'] as const)('only carries summaries with live sources and artifact (%s deleted)', async deleted => {
    summaryFixture();
    f.db.run('UPDATE chat_v2_blocks SET deleted_at=? WHERE message_id=?', [deletedAt, 'msg_' + (deleted === 'source' ? 'first' : deleted)]);
    for (const cut of ['msg_tail', 'msg_after']) {
      const copy = await branch(cut);
      const full = await reopen(copy.id);
      expect(getActiveCompaction(f.db, copy.id) !== null).toBe(deleted === 'tail');
      expect(full.blocks.some(b => b.content === 'summary of first')).toBe(deleted === 'tail');
    }
    expect(getActiveCompaction(f.db, source)?.id).toBe('cmp_src');
  });

  it('rebases a verified post-deletion summary without bringing along later context or the source digest', async () => {
    summaryFixture();
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE message_id='msg_first'", [deletedAt]);
    const digest = historyDeletionSnapshot(f.db, source)('msg_tail', false);
    expect(digest).toBeTruthy();
    f.db.run("UPDATE chat_v2_blocks SET content='safe', tool_output_json=? WHERE message_id='msg_summary'",
      [JSON.stringify({ excludedHistoryDigest: digest })]);
    f.db.run("UPDATE chat_v2_messages SET block_ids_json='[]', meta_json=? WHERE id='msg_summary'",
      [JSON.stringify(context('res_after'))]);
    const copy = await branch('msg_tail');
    const record = getActiveHistoryCompaction(f.db, copy.id, host.ctx.logger);
    const { blocks, messages } = await reopen(copy.id);
    expect(blocks.map(b => b.content)).toEqual(['tail', 'safe']);
    expect(messages.at(-1)).toMatchObject({ id: record!.summaryMessageId, blockIds: [blocks[1]!.id] });
    expect(JSON.stringify([blocks, messages])).not.toContain(digest!);
    expect(JSON.stringify(await reopen(source))).toContain(digest!);
    expect(increments).toEqual([]);
  });

  it.each(['marker', 'missing block', 'foreign block'])('drops an untrusted summary already inside the prefix (%s)', async kind => {
    summaryFixture();
    if (kind === 'marker') {
      f.db.run("UPDATE chat_v2_blocks SET tool_output_json=? WHERE message_id='msg_summary'",
        [JSON.stringify({ excludedHistoryDigest: 'stale' })]);
    } else {
      f.db.run("UPDATE chat_v2_messages SET block_ids_json=? WHERE id='msg_first'",
        [JSON.stringify(['blk_msg_first', kind === 'missing block' ? 'missing' : 'blk_msg_tail'])]);
    }
    const copy = await branch('msg_after');
    expect(getActiveCompaction(f.db, copy.id)).toBeNull();
    expect((await reopen(copy.id)).blocks.map(b => b.content)).toEqual(['first', 'tail', 'last']);
  });

  it.each(['record', 'pointer'])('rolls back an ignored summary %s write', async kind => {
    summaryFixture();
    const before = persisted(f.db);
    const operation = kind === 'record' ? 'INSERT ON chat_v2_compactions' : 'UPDATE OF last_compaction_id ON chat_v2_sessions';
    f.db.exec(`CREATE TRIGGER fail_branch BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    await expect(branch('msg_tail')).rejects.toContain('DATABASE_ERROR');
    unchanged(before);
  });

  it.each(['insert', 'ignored block', 'ignored state', 'commit'])('rolls back on %s failure and permits a clean retry', async kind => {
    text('msg_one', 'one', { _meta: context('res_one') });
    text('msg_two', 'two');
    saveSessionState(f.db, source, { sessionId: source, inputValue: '草稿', updatedAt: deletedAt });
    const before = persisted(f.db);
    if (kind === 'commit') {
      f.db.exec(`CREATE TABLE deferred_failure (id TEXT REFERENCES chat_v2_sessions(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_branch AFTER INSERT ON chat_v2_sessions BEGIN INSERT INTO deferred_failure VALUES ('absent'); END`);
    } else if (kind === 'ignored state') {
      f.db.exec('CREATE TRIGGER fail_branch BEFORE INSERT ON chat_v2_session_state BEGIN SELECT RAISE(IGNORE); END');
    } else {
      f.db.exec(`CREATE TRIGGER fail_branch BEFORE INSERT ON chat_v2_blocks WHEN NEW.content='two'
        BEGIN SELECT RAISE(${kind === 'insert' ? "ABORT,'blocked'" : 'IGNORE'}); END`);
    }
    await expect(branch('msg_two')).rejects.toContain(kind === 'commit' ? 'Failed to commit branch transaction' : 'DATABASE_ERROR');
    unchanged(before);
    f.db.exec('DROP TRIGGER fail_branch');
    const copy = await branch('msg_two');
    const full = await reopen(copy.id);
    expect(full.blocks.map(b => b.content)).toEqual(['one', 'two']);
    expect(full.state?.inputValue).toBeUndefined();
    expect((await reopen(source)).state?.inputValue).toBe('草稿');
    expect(increments).toEqual(['res_one']);
  });
});
