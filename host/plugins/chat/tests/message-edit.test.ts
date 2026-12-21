/** Exercise the registered command at the last point before pipeline execution. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { ChatV2Error, type BackendSendRequest, type EditAndResendResult, type LoadSessionResponse } from '../api.ts';
import plugin from '../index.ts';
import { createBlock } from '../repository/blocks.ts';
import { createCompaction, setSessionLastCompaction } from '../repository/compactions.ts';
import { createMessage } from '../repository/messages.ts';
import { createSession } from '../repository/sessions.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture } from './database-fixture.ts';

const sessionId = 'sess_edit';
const target = { sessionId, messageId: 'msg_question' };
const old = '2025-01-01T00:00:00Z';
const following = ['msg_answer', 'msg_next'];
const newContent = '修改后的问题 🧭';
const ref = { resourceId: 'res_one', hash: 'h', typeId: 'note' };
const options = { modelId: 'model' };

function snapshot(db: SqlExecutor) {
  return {
    sessions: db.all('SELECT * FROM chat_v2_sessions ORDER BY id'),
    messages: db.all<{ id: string }>('SELECT rowid, * FROM chat_v2_messages ORDER BY id'),
    blocks: db.all('SELECT rowid, * FROM chat_v2_blocks ORDER BY id'),
    journal: db.pluck('SELECT COUNT(*) FROM __change_log'),
  };
}

describe('chat_v2_edit_and_resend preparation and commit', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let lookup: () => Promise<void>;
  let restore: () => Promise<void>;
  let failRead: boolean;
  let requests: BackendSendRequest[];
  let workers: string[][];
  let decrements: string[][];

  beforeEach(async () => {
    f = databaseFixture();
    lookup = restore = async () => {};
    failRead = false;
    requests = [];
    workers = [];
    decrements = [];
    host = await createTestHost({ plugins: [plugin], provide: {
      storage: f.storage,
      chatPipeline: { execute: async (_window: unknown, request: BackendSendRequest) => {
        requests.push(request);
        return request.assistantMessageId;
      } },
      llm: { getApiConfigs: async () => {
        await lookup();
        return [{ id: 'model', isMultimodal: false }];
      } },
      vfs: { version: 1, database: { getConnSafe: () => f.db } },
      vfsRepo: { resources: {
        getLiveResource: () => {
          if (failRead) throw new Error('unavailable');
          return { hash: ref.hash, data: JSON.stringify({ refs: [
            { sourceId: 'note', resourceHash: 'h', type: 'note', name: 'Note' },
          ] }) };
        },
        decrementRefs: (_db: unknown, ids: string[]) => decrements.push(ids),
      } },
      agentVfsResolver: { resolveContextRefDataToBlocks: async () => {
        await restore();
        return [{ type: 'text', text: 'original attachment' }];
      } },
      agentSubagent: { cancelWorkersDispatchedIn: (_id: string, ids: string[]) => workers.push(ids) },
    } });
    createSession(f.db, newSession(sessionId, 'chat'));
    createSession(f.db, newSession('sess_other', 'chat'));
    for (const [timestamp, name] of ['before', 'question', 'answer', 'next'].entries()) {
      const id = 'msg_' + name;
      const userRefs = name === 'question' ? [ref] : name === 'next' ? [{ ...ref, resourceId: 'res_next' }] : [];
      createMessage(f.db, { id, sessionId, role: name === 'answer' ? 'assistant' : 'user',
        blockIds: ['blk_' + name], timestamp: Math.min(timestamp, 2),
        ...(userRefs.length ? { _meta: { contextSnapshot: { userRefs } } } : {}) });
      createBlock(f.db, { id: 'blk_' + name, messageId: id, type: 'content', status: 'success', content: name });
    }
    f.db.run('UPDATE chat_v2_blocks SET llm_content = content, updated_at = ?', [old]);
    f.db.run('UPDATE chat_v2_messages SET updated_at = ?', [old]);
  });
  afterEach(async () => { await host.ctx.chatState.shutdownTasks(1000); await host.dispose(); f.dispose(); });

  const edit = (args: Record<string, unknown> = {}) => host.invoke<EditAndResendResult>('chat_v2_edit_and_resend',
    { ...target, options, newContent, expectedFollowingIds: following, ...args });
  const load = () => host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
  function independent(sql?: string) {
    const peer = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try {
      if (sql) peer.exec(sql);
      return snapshot(peer);
    } finally { f.storage.close(peer); }
  }
  function unchanged(before: ReturnType<typeof snapshot>) {
    expect(independent()).toEqual(before);
    expect(requests).toEqual([]);
    expect(workers).toEqual([]);
    expect(decrements).toEqual([]);
    expect(host.ctx.chatState.hasActiveStream(sessionId)).toBe(false);
  }
  function addTail() {
    createBlock(f.db, { id: 'blk_tail', messageId: target.messageId, blockIndex: 1, status: 'success',
      type: 'content', content: 'private tail' });
    f.db.run("UPDATE chat_v2_blocks SET llm_content='stale wrapper', updated_at=? WHERE id='blk_tail'", [old]);
    f.db.run("UPDATE chat_v2_messages SET block_ids_json='[\"blk_question\",\"blk_tail\"]' WHERE id='msg_question'");
  }

  it('edits the complete legacy prompt, removes every stale replay and reopens in the confirmed order', async () => {
    addTail();
    const result = await edit();
    expect(result.deleted_message_ids).toEqual(following);
    const { messages, blocks } = await load();
    expect(messages.map(m => m.id)).toEqual(['msg_before', target.messageId]);
    expect(blocks.filter(b => b.messageId === target.messageId).map(b => b.content).join('')).toBe(newContent);
    const saved = f.db.all<{ llm_content: string | null; updated_at: string }>(
      "SELECT llm_content, updated_at FROM chat_v2_blocks WHERE message_id='msg_question'");
    expect(saved.every(b => b.llm_content === null && Date.parse(b.updated_at) > Date.parse(old))).toBe(true);
    expect(requests).toMatchObject([{ content: newContent, userMessageId: target.messageId,
      assistantMessageId: result.new_message_id, userContextRefs: [{ formattedBlocks: [{ text: 'original attachment' }] }],
      options: { skipUserMessageSave: true } }]);
    expect(workers).toEqual([following]);
    expect(decrements).toEqual([['res_next']]);
  });

  it('repairs an unindexed import and preserves exact numbers and non-text blocks', async () => {
    addTail();
    const meta = '{"opaque":123456789012345678901,"canonicalContent":[{"type":"text","text":"old"}]}';
    f.db.run("UPDATE chat_v2_messages SET block_ids_json='[]', meta_json=? WHERE id='msg_question'", [meta]);
    createBlock(f.db, { id: 'tool', messageId: target.messageId, type: 'mcp_tool', status: 'success',
      blockIndex: 2, toolInput: { name: 'original' } });
    const before = f.db.get("SELECT * FROM chat_v2_blocks WHERE id='tool'");
    await edit({ newContextRefs: [] });
    const question = (await load()).messages.at(-1)!;
    expect(question.blockIds).toEqual(['blk_question', 'blk_tail']);
    expect(question._meta?.canonicalContent).toEqual([{ type: 'text', text: newContent }]);
    expect(f.db.pluck("SELECT meta_json FROM chat_v2_messages WHERE id='msg_question'")).toContain('123456789012345678901');
    expect(f.db.get("SELECT * FROM chat_v2_blocks WHERE id='tool'")).toEqual(before);
  });

  it('does not carry staged paths or compiled file handles across an explicit resource revision', async () => {
    const pathMap = { res_one: 'temp:attachments/old.txt' };
    const canonicalContent = [{ type: 'file_ref', file_id: 'old', resource_id: ref.resourceId,
      deepseek_file_id: 'previous-upload', mime_type: 'text/plain' }];
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_question'",
      [JSON.stringify({ contextSnapshot: { userRefs: [ref], pathMap }, canonicalContent })]);
    const next = { ...ref, hash: 'new' };
    await edit({ newContextRefs: [{ ...next, formattedBlocks: [{ type: 'text', text: 'replacement' }] }] });
    expect(requests[0]?.pathMap).toBeNull();
    const meta = (await load()).messages.at(-1)!._meta;
    expect(meta?.contextSnapshot).toEqual({ userRefs: [next] });
    expect(meta?.canonicalContent).toEqual([{ type: 'text', text: newContent }]);
  });

  it('clears the same fields that history reads when a legacy import has duplicate keys', async () => {
    const saved = JSON.stringify({ userRefs: [ref] });
    const meta = `{"contextSnapshot":{},"contextSnapshot":${saved},
      "canonicalContent":[],"canonicalContent":[{"type":"text","text":"old prompt"}]}`;
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_question'", [meta]);
    await edit({ newContextRefs: [] });
    const edited = (await load()).messages.at(-1)!._meta;
    expect(edited?.contextSnapshot).toBeUndefined();
    expect(edited?.canonicalContent).toEqual([{ type: 'text', text: newContent }]);
  });

  it.each([
    ['missing question block', "DELETE FROM chat_v2_blocks WHERE id='blk_question'"],
    ['blockless import', "DELETE FROM chat_v2_blocks WHERE id='blk_question'; UPDATE chat_v2_messages SET block_ids_json='[]' WHERE id='msg_question'"],
    ['non-content block', "UPDATE chat_v2_blocks SET block_type='thinking' WHERE id='blk_question'"],
    ['session tombstone', "UPDATE chat_v2_sessions SET deleted_at='2026-01-01' WHERE id='sess_edit'"],
    ['trashed session', "UPDATE chat_v2_sessions SET persist_status='deleted' WHERE id='sess_edit'"],
    ['question tombstone', "UPDATE chat_v2_messages SET deleted_at='2026-01-01' WHERE id='msg_question'"],
    ['question block tombstone', "UPDATE chat_v2_blocks SET deleted_at='2026-01-01' WHERE id='blk_question'"],
    ['later block tombstone', "UPDATE chat_v2_blocks SET deleted_at='2026-01-01' WHERE id='blk_next'"],
    ['foreign block reference', "UPDATE chat_v2_messages SET block_ids_json='[\"blk_before\"]' WHERE id='msg_question'"],
  ])('keeps the conversation intact for a %s', async (_, sql) => {
    const before = independent(sql);
    await expect(edit({ newContextRefs: [] })).rejects.toContain('"code"');
    unchanged(before);
  });

  it.each([
    ['model', 'question text', "UPDATE chat_v2_blocks SET content='peer text' WHERE id='blk_question'"],
    ['model', 'stable id', "UPDATE chat_v2_messages SET persistent_stable_id='peer' WHERE id='msg_question'"],
    ['model', 'role', "UPDATE chat_v2_messages SET role='assistant' WHERE id='msg_question'"],
    ['model', 'session', "UPDATE chat_v2_messages SET session_id='sess_other' WHERE id='msg_question'"],
    ['model', 'question block owner', "UPDATE chat_v2_blocks SET message_id='msg_before' WHERE id='blk_question'"],
    ['model', 'row replacement', "UPDATE chat_v2_messages SET rowid=99 WHERE id='msg_question'"],
    ['model', 'answer content', "UPDATE chat_v2_blocks SET content='new answer' WHERE id='blk_answer'"],
    ['model', 'last user message', "UPDATE chat_v2_messages SET rowid=99 WHERE id='msg_next'"],
    ['restore', 'context snapshot', "UPDATE chat_v2_messages SET meta_json='{}' WHERE id='msg_question'"],
    ['restore', 'legacy attachments', "UPDATE chat_v2_messages SET attachments_json='[]' WHERE id='msg_question'"],
    ['restore', 'question block', "UPDATE chat_v2_blocks SET rowid=99 WHERE id='blk_question'"],
    ['restore', 'replay', "UPDATE chat_v2_blocks SET llm_content='peer wrapper' WHERE id='blk_question'"],
    ['restore', 'question visibility', "UPDATE chat_v2_messages SET deleted_at='2026-01-01' WHERE id='msg_question'"],
    ['restore', 'later message', "UPDATE chat_v2_messages SET meta_json='{}' WHERE id='msg_next'"],
    ['restore', 'later message visibility', "UPDATE chat_v2_messages SET deleted_at='2026-01-01' WHERE id='msg_next'"],
    ['restore', 'identical last block reinserted with a reused rowid', `CREATE TEMP TABLE original AS
      SELECT * FROM chat_v2_blocks WHERE id='blk_next';
      DELETE FROM chat_v2_blocks WHERE id='blk_next'; INSERT INTO chat_v2_blocks SELECT * FROM original`],
  ])('rejects a concurrent change to %s preparation (%s) before rewinding', async (phase, _, sql) => {
    let peer: ReturnType<typeof snapshot> | undefined;
    const change = async () => { peer = independent(sql); };
    if (phase === 'model') lookup = change;
    else restore = change;
    await expect(edit()).rejects.toContain('"code"');
    expect(peer).toBeDefined();
    unchanged(peer!);
  });

  it('does not expand a legacy caller’s selection while preparing', async () => {
    let peer: ReturnType<typeof snapshot>;
    lookup = async () => {
      peer = independent("INSERT INTO chat_v2_messages(id,session_id,role,block_ids_json,timestamp) VALUES('msg_new','sess_edit','user','[]',5)");
    };
    await expect(edit({ expectedFollowingIds: undefined })).rejects.toContain('Later messages changed');
    unchanged(peer!);
  });

  it('never edits a summary moved to another session while recovering attachments', async () => {
    createMessage(f.db, { id: 'summary', sessionId, role: 'assistant', blockIds: ['summary_text'], timestamp: 0 });
    createBlock(f.db, { id: 'summary_text', messageId: 'summary', type: 'compaction_summary', status: 'success',
      toolOutput: { isActive: true, compactionId: 'cmp' } });
    createCompaction(f.db, { id: 'cmp', sessionId, summaryMessageId: 'summary', tailStartMessageId: target.messageId,
      tailStartTimeCreated: 1, reason: 'manual', isAuto: false, isOverflow: false, tokensBefore: 100, tokensAfter: 20,
      modelId: 'model', modelConfigId: null, previousCompactionId: null, rangeStartMessageId: 'msg_before',
      rangeEndMessageId: 'msg_before', compactedMessageCount: 1, createdAt: 10 });
    setSessionLastCompaction(f.db, sessionId, 'cmp');
    let peer: ReturnType<typeof snapshot>;
    restore = async () => { peer = independent("UPDATE chat_v2_messages SET session_id='sess_other' WHERE id='summary'"); };
    await expect(edit()).rejects.toContain('VALIDATION_ERROR');
    unchanged(peer!);
  });

  it('matches visible history when a later message is already a tombstone', async () => {
    const hidden = independent("UPDATE chat_v2_messages SET deleted_at='2026-01-01' WHERE id='msg_next'");
    expect((await load()).messages.map(m => m.id)).toEqual(['msg_before', target.messageId, 'msg_answer']);
    expect((await edit({ expectedFollowingIds: ['msg_answer'] })).deleted_message_ids).toEqual(['msg_answer']);
    expect(independent().messages).toContainEqual(hidden.messages.find(row => row.id === 'msg_next'));
    expect(decrements).toEqual([]);
    expect(workers).toEqual([['msg_answer']]);
  });

  it.each([
    ['question', "BEFORE UPDATE OF content ON chat_v2_blocks WHEN OLD.id='blk_question'"],
    ['trailing text', "BEFORE UPDATE OF content ON chat_v2_blocks WHEN OLD.id='blk_tail'"],
    ['unchanged text replay', "BEFORE UPDATE OF llm_content ON chat_v2_blocks WHEN OLD.id='blk_question' AND NEW.llm_content IS NULL"],
    ['context', "BEFORE UPDATE OF meta_json ON chat_v2_messages WHEN OLD.id='msg_question'"],
    ['deleting the last turn', "BEFORE DELETE ON chat_v2_messages WHEN OLD.id='msg_next'"],
  ])('rolls back a silent IGNORE when writing %s', async (what, trigger) => {
    addTail();
    f.db.exec(`CREATE TEMP TRIGGER skip_change ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    const before = independent();
    await expect(edit({ newContent: what === 'unchanged text replay' ? 'question' : newContent,
      newContextRefs: [] })).rejects.toContain('"code"');
    unchanged(before);
  });

  it.each(['content', 'context', 'commit'])('can retry after a rejected %s write without losing any history', async failure => {
    if (failure === 'commit') {
      f.db.exec(`CREATE TABLE edit_check (id TEXT REFERENCES chat_v2_sessions(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER reject_edit AFTER UPDATE OF content ON chat_v2_blocks
        WHEN OLD.id='blk_question' BEGIN INSERT INTO edit_check VALUES ('missing'); END`);
    } else {
      const field = failure === 'context' ? 'meta_json ON chat_v2_messages' : 'content ON chat_v2_blocks';
      f.db.exec(`CREATE TEMP TRIGGER reject_edit BEFORE UPDATE OF ${field} BEGIN SELECT RAISE(ABORT, 'edit refused'); END`);
    }
    const before = independent();
    await expect(edit({ newContextRefs: [] })).rejects.toContain('DATABASE_ERROR');
    unchanged(before);
    f.db.exec('DROP TRIGGER reject_edit');
    expect((await edit({ newContextRefs: [] })).deleted_message_ids).toEqual(following);
    expect((await load()).blocks.find(b => b.id === 'blk_question')?.content).toBe(newContent);
    expect(requests).toHaveLength(1);
  });

  it('does not publish when a trigger silently restores the old context', async () => {
    f.db.exec(`CREATE TEMP TRIGGER undo_context AFTER UPDATE OF meta_json ON chat_v2_messages
      WHEN OLD.id='msg_question' AND json_type(NEW.meta_json, '$.contextSnapshot') IS NULL
      BEGIN UPDATE chat_v2_messages SET meta_json=OLD.meta_json WHERE id=OLD.id; END`);
    const before = independent();
    await expect(edit({ newContextRefs: [] })).rejects.toContain('DATABASE_ERROR');
    unchanged(before);
  });

  it.each(['model', 'restore'])('cancels a stalled %s and never rewinds on late completion or a second click', async phase => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const wait = () => { entered(); return pending; };
    if (phase === 'model') lookup = wait;
    else restore = wait;
    const before = independent();
    const first = edit().catch((error: unknown) => error);
    await started;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(edit({ newContextRefs: [] })).rejects.toContain('active stream');
      await host.invoke('chat_v2_cancel_stream', target);
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('still waiting'), 500); });
      expect(await Promise.race([first, timeout])).toBe(new ChatV2Error('Cancelled').toCommandError());
      unchanged(before);
      expect((await edit({ newContextRefs: [] })).deleted_message_ids).toEqual(following);
    } finally {
      clearTimeout(timer);
      release();
      await first;
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]?.userContextRefs).toEqual([]);
    expect(workers).toEqual([following]);
  });

  it('rejects an obsolete generation even if its provider did not abort', async () => {
    const before = independent();
    let generation: bigint | undefined;
    restore = async () => {
      host.ctx.chatState.removeStream(sessionId);
      generation = host.ctx.chatState.tryRegisterStreamOwned(sessionId)!.generation;
    };
    await expect(edit()).rejects.toBe(new ChatV2Error('Cancelled').toCommandError());
    expect(host.ctx.chatState.registrationGeneration(sessionId)).toBe(generation);
    host.ctx.chatState.cancelStream(sessionId);
    unchanged(before);
  });

  it.each(['lookup', 'parser'])('keeps references on an attachment %s error, then permits another edit', async phase => {
    const before = independent();
    if (phase === 'lookup') failRead = true;
    else restore = async () => { throw new Error('private path'); };
    await expect(edit()).rejects.toContain('VALIDATION_ERROR');
    unchanged(before);
    failRead = false;
    restore = async () => {};
    await edit();
    expect(requests[0]?.userContextRefs?.[0]?.formattedBlocks).toEqual([{ type: 'text', text: 'original attachment' }]);
  });

  it.each([
    ['damaged question references', "UPDATE chat_v2_messages SET meta_json='{\"contextSnapshot\":{\"userRefs\":[null]}}' WHERE id='msg_question'"],
    ['damaged later references', "UPDATE chat_v2_messages SET meta_json='{\"contextSnapshot\":{\"retrievalRefs\":[null]}}' WHERE id='msg_next'"],
    ['malformed later versions', "UPDATE chat_v2_messages SET variants_json='[null]' WHERE id='msg_next'"],
    ['invalid original skill policy', "UPDATE chat_v2_messages SET meta_json='{\"skillRuntimeAfter\":{\"executionAllowedTools\":123}}' WHERE id='msg_question'"],
  ])('returns a recoverable error and preserves all rows for %s', async (_, sql) => {
    const before = independent(sql);
    await expect(edit({ options: { ...options, replayMode: 'original' } })).rejects.toContain('VALIDATION_ERROR');
    unchanged(before);
  });
});
