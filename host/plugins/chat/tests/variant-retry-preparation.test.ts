/** Actual IPC and migrated SQLite. Stop at the L03 entry to inspect the committed reservation. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { ChatV2Error, type ChatMessage, type Variant } from '../api.ts';
import plugin from '../index.ts';
import { createBlock, getBlock } from '../repository/blocks.ts';
import { createMessage, getMessage } from '../repository/messages.ts';
import { createSession } from '../repository/sessions.ts';
import { KILL_SWITCH_BLOCKED_MESSAGE } from '../src/state.ts';
import { newSession } from '../src/types.ts';
import type { VariantRetrySpec } from '../src/variant-retry.ts';
import { databaseFixture } from './database-fixture.ts';

const sessionId = 'sess_retry';
const messageId = 'msg_reply';
const variantId = 'var_b';
const target = { sessionId, messageId };
const variants = (): Variant[] => ['a', 'b', 'c'].map((id, createdAt) => ({
  id: 'var_' + id, createdAt, status: id === 'b' ? 'error' : 'success', modelId: 'model_' + id,
  configId: 'cfg_' + id, blockIds: ['blk_' + id], ...(id === 'b' ? { error: 'interrupted' } : {}),
}));

function persisted(db: SqlExecutor) {
  return {
    messages: db.all('SELECT * FROM chat_v2_messages ORDER BY id'),
    blocks: db.all('SELECT * FROM chat_v2_blocks ORDER BY id'),
    changes: db.pluck('SELECT COUNT(*) FROM __change_log'),
  };
}

describe('retry preparation through registered chat commands', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let lookups: number;
  let prepare: () => Promise<void>;
  let resolveRef: () => Promise<void>;
  let calls: { ids: string[]; content: string }[];

  beforeEach(async () => {
    f = databaseFixture();
    calls = [];
    lookups = 0;
    prepare = async () => {};
    resolveRef = async () => {};
    host = await createTestHost({ plugins: [plugin], provide: {
      storage: f.storage, vfs: { version: 1, database: { getConnSafe: () => f.db } },
      chatPipeline: {
        executeVariantRetry: async (_w: unknown, _s: string, _m: string, id: string, _model: string, content: string) => {
          calls.push({ ids: [id], content });
        },
        executeVariantsRetryBatch: async (_w: unknown, _s: string, _m: string, specs: VariantRetrySpec[], content: string) => {
          calls.push({ ids: specs.map(spec => spec.variantId), content });
        },
      },
      llm: { getApiConfigs: async () => { if (++lookups === 1) await prepare(); return []; } },
      vfsRepo: { resources: { getByHash: () => ({
        data: JSON.stringify({ refs: [{ sourceId: 'n1', resourceHash: 'rh', type: 'note', name: 'N' }] }),
      }) } },
      agentVfsResolver: { resolveContextRefDataToContent: async () => {
        await resolveRef();
        return { textContents: ['context'], imageBase64List: [] };
      } },
    } });
    createSession(f.db, newSession(sessionId, 'chat'));
    for (const [timestamp, id] of ['earlier', 'question'].entries()) {
      createMessage(f.db, { id: 'msg_' + id, sessionId, role: 'user', blockIds: ['blk_' + id], timestamp });
      createBlock(f.db, { id: 'blk_' + id, messageId: 'msg_' + id, type: 'content', status: 'success', content: id });
    }
    createMessage(f.db, { id: messageId, sessionId, role: 'assistant', blockIds: ['blk_a', 'blk_b', 'blk_c'],
      timestamp: 1, activeVariantId: 'var_a', variants: variants() });
    for (const [blockIndex, id] of ['blk_a', 'blk_b', 'blk_c'].entries()) {
      createBlock(f.db, { id, messageId, type: 'content', status: 'success', content: id, blockIndex });
    }
  });
  afterEach(async () => { await host.dispose(); f.dispose(); });

  const single = () => host.invoke('chat_v2_retry_variant', { ...target, variantId });
  const batch = () => host.invoke('chat_v2_retry_variants', { ...target, variantIds: [variantId, 'var_a'] });
  const setVersions = (versions: Variant[]) => f.db.run(
    'UPDATE chat_v2_messages SET variants_json=? WHERE id=?', [JSON.stringify(versions), messageId]);
  function referenceQuestion() {
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_question'", [
      JSON.stringify({ contextSnapshot: { userRefs: [{ typeId: 'note', resourceId: 'res_test', hash: 'hash_test' }] } }),
    ]);
  }

  function checkUnchanged(before: ReturnType<typeof persisted>) {
    const reader = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try { expect(persisted(reader)).toEqual(before); } finally { f.storage.close(reader); }
    expect(calls).toEqual([]);
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
  }

  for (const [kind, retry] of [['single', single], ['batch', batch]] as const) {
    it(`${kind} preserves oversized history, exact unknown fields and shared blocks`, async () => {
      const versions = variants();
      versions[2]!.error = '界'.repeat(90_000);
      versions[2]!.blockIds.push('blk_a');
      const raw = JSON.stringify(versions).replaceAll('"createdAt":', '"future":123456789012345678901,"createdAt":');
      const meta = '{"opaque":{"n":123456789012345678901}}';
      f.db.run('UPDATE chat_v2_messages SET variants_json=?,meta_json=?,shared_context_json=? WHERE id=?',
        [raw, meta, '{"ragBlockId":"blk_b"}', messageId]);
      await expect(retry()).resolves.toBeNull();
      expect(calls).toEqual([{ ids: kind === 'single' ? [variantId] : [variantId, 'var_a'], content: 'question' }]);
      const reply = getMessage(f.db, messageId)!;
      expect(reply.variants?.map(v => v.id)).toEqual(['var_a', 'var_b', 'var_c']);
      expect(reply.variants![1]).toMatchObject({ status: 'pending', blockIds: [] });
      expect(reply.variants![1]!.error).toBeUndefined();
      expect(reply.blockIds).toEqual(['blk_a', 'blk_b', 'blk_c']);
      expect(getBlock(f.db, 'blk_a')?.content).toBe('blk_a');
      expect(getBlock(f.db, 'blk_b')?.content).toBe('blk_b');
      expect(f.db.pluck('SELECT meta_json FROM chat_v2_messages WHERE id=?', [messageId])).toBe(meta);
      const saved = f.db.pluck<string>('SELECT variants_json FROM chat_v2_messages WHERE id=?', [messageId])!;
      expect(saved.match(/123456789012345678901/g)).toHaveLength(3);
    });

    it.each([
      ['session', 'chat_v2_sessions', sessionId, 'MESSAGE_NOT_FOUND'],
      ['reply', 'chat_v2_messages', messageId, 'MESSAGE_NOT_FOUND'],
      ['question', 'chat_v2_messages', 'msg_question', 'VALIDATION_ERROR'],
      ['question block', 'chat_v2_blocks', 'blk_question', 'VALIDATION_ERROR'],
    ])(`${kind} refuses a deleted %s without falling back to earlier text`, async (_, table, id, code) => {
      f.db.run(`UPDATE ${table} SET deleted_at='2026-10-10' WHERE id=?`, [id]);
      const before = persisted(f.db);
      await expect(retry()).rejects.toContain(code);
      checkUnchanged(before);
      expect(lookups).toBe(0);
    });

    it(`${kind} leaves a tombstoned old answer block intact`, async () => {
      f.db.run("UPDATE chat_v2_blocks SET deleted_at='2026-10-10' WHERE id='blk_b'");
      const before = f.db.get("SELECT * FROM chat_v2_blocks WHERE id='blk_b'");
      await expect(retry()).resolves.toBeNull();
      expect(f.db.get("SELECT * FROM chat_v2_blocks WHERE id='blk_b'")).toEqual(before);
      expect(getMessage(f.db, messageId)?.blockIds).not.toContain('blk_b');
    });

    it.each([
      ['model', "UPDATE chat_v2_messages SET variants_json=json_set(variants_json,'$[1].modelId','new') WHERE id='msg_reply'"],
      ['configuration', "UPDATE chat_v2_messages SET variants_json=json_set(variants_json,'$[1].configId','new') WHERE id='msg_reply'"],
      ['reply identity', "UPDATE chat_v2_messages SET persistent_stable_id='replacement' WHERE id='msg_reply'"],
      ['reply lineage', "UPDATE chat_v2_messages SET supersedes='msg_other' WHERE id='msg_reply'"],
      ['question text', "UPDATE chat_v2_blocks SET content='edited' WHERE id='blk_question'"],
      ['partial answer', "UPDATE chat_v2_blocks SET content='synced answer' WHERE id='blk_b'"],
      ['question visibility', "UPDATE chat_v2_messages SET deleted_at='2026-10-10' WHERE id='msg_question'"],
    ])(`${kind} refuses changed %s during asynchronous preparation`, async (_, sql) => {
      let edited: ReturnType<typeof persisted>;
      prepare = async () => { f.db.run(sql); edited = persisted(f.db); };
      await expect(retry()).rejects.toContain('VALIDATION_ERROR');
      checkUnchanged(edited!);
    });

    it(`${kind} checks the question again after resolving references on a separate connection`, async () => {
      referenceQuestion();
      let edited: ReturnType<typeof persisted>;
      resolveRef = async () => {
        const other = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
        try {
          other.run("UPDATE chat_v2_blocks SET deleted_at='2026-10-10' WHERE id='blk_question'");
          edited = persisted(other);
        } finally { f.storage.close(other); }
      };
      await expect(retry()).rejects.toContain('VALIDATION_ERROR');
      checkUnchanged(edited!);
    });

    it(`${kind} rolls back an error on the second block and can retry again`, async () => {
      const versions = variants();
      versions[1]!.blockIds.push('blk_b2');
      setVersions(versions);
      createBlock(f.db, { id: 'blk_b2', messageId, type: 'content', status: 'success', content: 'second', blockIndex: 3 });
      const before = persisted(f.db);
      f.db.exec(`CREATE TEMP TRIGGER refuse_delete BEFORE DELETE ON chat_v2_blocks
        WHEN OLD.id='blk_b2' BEGIN SELECT RAISE(ABORT,'block refused'); END`);
      await expect(retry()).rejects.toBe(new ChatV2Error('Database', 'block refused').toCommandError());
      checkUnchanged(before);
      f.db.exec('DROP TRIGGER refuse_delete');
      await expect(retry()).resolves.toBeNull();
      expect(getBlock(f.db, 'blk_b2')).toBeNull();
      expect(calls).toHaveLength(1);
    });

    it(`${kind} reports a stopped agent instead of a busy conversation`, async () => {
      host.ctx.chatState.killSwitch.trip('test');
      const before = persisted(f.db);
      await expect(retry()).rejects.toContain(KILL_SWITCH_BLOCKED_MESSAGE);
      checkUnchanged(before);
    });
  }

  it.each([
    ['msg_earlier', 'earlier'], ['msg_prior_answer', 'question'],
  ])('uses remapped parent %s correctly in a branched conversation', async (parent, expected) => {
    createMessage(f.db, { id: 'msg_prior_answer', sessionId, role: 'assistant', timestamp: 0, blockIds: [] });
    f.db.run('UPDATE chat_v2_messages SET parent_id=? WHERE id=?', [parent, messageId]);
    const branch = await host.invoke<{ id: string }>('chat_v2_branch_session', {
      sourceSessionId: sessionId, upToMessageId: messageId,
    });
    const { messages } = await host.invoke<{ messages: ChatMessage[] }>('chat_v2_load_session', { sessionId: branch.id });
    const answer = messages.find(m => m.variants?.length)!;
    expect(messages.some(m => m.id === answer.parentId)).toBe(true);
    await host.invoke('chat_v2_retry_variant', { sessionId: branch.id, messageId: answer.id, variantId: answer.variants![1]!.id });
    expect(calls[0]?.content).toBe(expected);
    expect(getBlock(f.db, 'blk_b')?.content).toBe('blk_b');
  });

  it('never substitutes another question for a deleted explicit parent', async () => {
    f.db.run("UPDATE chat_v2_messages SET parent_id='msg_earlier' WHERE id='msg_reply'");
    f.db.run("UPDATE chat_v2_messages SET deleted_at='2026-10-10' WHERE id='msg_earlier'");
    const before = persisted(f.db);
    await expect(single()).rejects.toContain('VALIDATION_ERROR');
    checkUnchanged(before);
  });

  it('keeps the chosen configuration on an explicit model change and preserves other versions', async () => {
    await host.invoke('chat_v2_retry_variant', { ...target, variantId, modelOverride: 'cfg_override' });
    const reply = getMessage(f.db, messageId)!;
    expect(reply.variants?.[1]).toMatchObject({ modelId: 'cfg_override', configId: 'cfg_override', createdAt: 1 });
    expect(reply.variants?.[0]).toEqual(variants()[0]);
  });

  it.each([
    ['attachment', "UPDATE chat_v2_messages SET attachments_json='[null]' WHERE id='msg_question'"],
    ['block references', "UPDATE chat_v2_messages SET block_ids_json='invalid' WHERE id='msg_question'"],
    ['duplicate version', "UPDATE chat_v2_messages SET variants_json=json_set(variants_json,'$[0].id','var_b') WHERE id='msg_reply'"],
    ['null version', "UPDATE chat_v2_messages SET variants_json='[null]' WHERE id='msg_reply'"],
    ['old tool metadata', `UPDATE chat_v2_messages SET meta_json='{"toolResults":[null]}' WHERE id='msg_reply'`],
  ])('rejects invalid %s without an IPC panic', async (_, sql) => {
    f.db.run(sql);
    const before = persisted(f.db);
    await expect(single()).rejects.toContain('VALIDATION_ERROR');
    checkUnchanged(before);
  });

  it('keeps the old reply on a reference lookup failure and allows a new attempt', async () => {
    referenceQuestion();
    const before = persisted(f.db);
    resolveRef = async () => { throw new Error('offline'); };
    await expect(batch()).rejects.toContain('Check the attachments and retry');
    checkUnchanged(before);
    resolveRef = async () => {};
    await batch();
    expect(calls[0]?.content).toBe('context\n\n---\n\nquestion');
  });

  it('releases the session while a stopped reference lookup is still pending', async () => {
    referenceQuestion();
    const before = persisted(f.db);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    resolveRef = async () => { enter(); await gate; };
    const stopped = expect(single()).rejects.toBe(new ChatV2Error('Cancelled').toCommandError());
    await entered;
    try {
      await host.invoke('chat_v2_cancel_variant', { sessionId, variantId });
      await new Promise<void>(resolve => setImmediate(resolve));
      checkUnchanged(before);
    } finally { release(); }
    await stopped;
    checkUnchanged(before);
  });

  it('stops a single version during preparation before replacing the original reply', async () => {
    const before = persisted(f.db);
    prepare = async () => { await host.invoke('chat_v2_cancel_variant', { sessionId, variantId }); };
    await expect(single()).rejects.toBe(new ChatV2Error('Cancelled').toCommandError());
    checkUnchanged(before);
  });

  it('admits only the remaining version after one batch member is stopped during lookup', async () => {
    prepare = async () => { await host.invoke('chat_v2_cancel_variant', { sessionId, variantId }); };
    await batch();
    expect(calls).toEqual([{ ids: ['var_a'], content: 'question' }]);
    expect(getBlock(f.db, 'blk_b')?.content).toBe('blk_b');
    expect(getMessage(f.db, messageId)?.variants?.[1]).toEqual(variants()[1]);
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
  });
});
