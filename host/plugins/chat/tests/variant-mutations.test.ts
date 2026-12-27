import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';
import { ChatV2Error, type ChatMessage, type LoadSessionResponse, type Variant } from '../api.ts';
import { createBlock, getBlock, type BlockInput } from '../repository/blocks.ts';
import { createMessage, getMessage } from '../repository/messages.ts';
import { saveSessionState } from '../repository/session-state.ts';
import { createSession } from '../repository/sessions.ts';
import { capture, commit, settle, toolRound } from '../repository/variant-retry-result.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

const sessionId = 'sess_answers';
const messageId = 'msg_answers';
const event = `chat_v2_session_${sessionId}`;

function variant(id: string, blockIds: string[], status = 'success'): Variant {
  return { id, blockIds, status, modelId: `model_${id}`, createdAt: 1 };
}

function persisted(db: SqlExecutor) {
  return {
    message: db.get('SELECT * FROM chat_v2_messages WHERE id=?', [messageId]),
    blocks: db.all('SELECT * FROM chat_v2_blocks ORDER BY id'),
    state: db.get('SELECT * FROM chat_v2_session_state WHERE session_id=?', [sessionId]),
    changes: db.pluck('SELECT COUNT(*) FROM __change_log'),
  };
}

describe('variant deletion and selection through the chat host', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  beforeEach(async () => {
    f = databaseFixture();
    host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
    createSession(f.db, newSession(sessionId, 'chat'));
  });
  afterEach(async () => { await host.dispose(); f.dispose(); });

  function seed(variants: Variant[], overrides: Partial<ChatMessage> = {}) {
    const blockIds = [...new Set(variants.flatMap(v => v.blockIds))];
    createMessage(f.db, { id: messageId, sessionId, role: 'assistant', timestamp: 5,
      activeVariantId: variants[0]?.id, variants, blockIds, ...overrides });
    for (const [blockIndex, id] of blockIds.entries()) {
      createBlock(f.db, { id, messageId, type: 'content', blockIndex, status: 'success', content: `正文 ${id}` });
    }
  }
  function remove(variantId: string) {
    return host.invoke('chat_v2_delete_variant', { sessionId, messageId, variantId });
  }
  function select(variantId: string) {
    return host.invoke('chat_v2_switch_variant', { sessionId, messageId, variantId });
  }

  it('keeps shared references in order and only deletes the owned private blocks once', async () => {
    seed([variant('var_a', ['blk_common', 'blk_a']),
      variant('var_b', ['blk_b', 'blk_common', 'blk_b', 'blk_rag']),
      variant('var_c', ['blk_c'])], { activeVariantId: 'var_c', sharedContext: { ragBlockId: 'blk_rag' } });
    await expect(remove('var_b')).resolves.toEqual({
      deletedVariantId: 'var_b', remainingCount: 2, newActiveVariantId: null,
    });
    const loaded = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(loaded.messages[0]).toMatchObject({ activeVariantId: 'var_c',
      blockIds: ['blk_common', 'blk_a', 'blk_rag', 'blk_c'],
      variants: [{ id: 'var_a', blockIds: ['blk_common', 'blk_a'] }, { id: 'var_c', blockIds: ['blk_c'] }],
    });
    expect(loaded.blocks.map(b => b.content)).toEqual(['正文 blk_common', '正文 blk_a', '正文 blk_rag', '正文 blk_c']);
    expect(getBlock(f.db, 'blk_b')).toBeNull();
    await expect(remove('var_b')).rejects.toBe(new ChatV2Error('VariantNotFound', 'var_b').toCommandError());
    expect(host.eventsNamed(event)).toHaveLength(1);
  });

  it('unlinks stale and foreign references without touching another message or session', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b', 'blk_other', 'blk_local', 'blk_missing'])]);
    createSession(f.db, newSession('sess_other', 'chat'));
    for (const [owner, id] of [['sess_other', 'blk_other'], [sessionId, 'blk_local']] as const) {
      const parent = `msg_${id}`;
      createMessage(f.db, { id: parent, sessionId: owner, role: 'user', timestamp: 1, blockIds: [id] });
      createBlock(f.db, { id, messageId: parent, type: 'content', status: 'success', content: 'Original question' });
    }
    f.db.run("DELETE FROM chat_v2_blocks WHERE id='blk_missing'");
    await expect(remove('var_b')).resolves.toMatchObject({ remainingCount: 1, newActiveVariantId: null });
    expect(getMessage(f.db, messageId)?.blockIds).toEqual(['blk_a']);
    expect(getBlock(f.db, 'blk_b')).toBeNull();
    for (const id of ['blk_other', 'blk_local']) {
      expect(getBlock(f.db, id)).toMatchObject({ messageId: `msg_${id}`, content: 'Original question' });
    }
  });

  it.each([
    ['second block', "BEFORE DELETE ON chat_v2_blocks WHEN OLD.id='blk_b2'"],
    ['message', 'BEFORE UPDATE OF variants_json ON chat_v2_messages'],
    ['skill state', 'BEFORE UPDATE OF skill_state_json ON chat_v2_session_state'],
  ])('rolls back the deletion and sync journal on a refused %s write', async (_, trigger) => {
    seed([variant('var_b', ['blk_b', 'blk_b2']), { ...variant('var_a', ['blk_a']),
      meta: { skillSnapshotAfter: { manualPinnedSkillIds: ['saved'], version: 3 } } }]);
    saveSessionState(f.db, sessionId, { sessionId, updatedAt: '2026-12-01T00:00:00Z', inputValue: 'draft' });
    const before = persisted(f.db);
    f.db.exec(`CREATE TEMP TRIGGER reject_variant ${trigger} BEGIN SELECT RAISE(ABORT,'write refused'); END`);
    await expect(remove('var_b')).rejects.toBe(new ChatV2Error('Database', 'write refused').toCommandError());
    const reader = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try { expect(persisted(reader)).toEqual(before); } finally { f.storage.close(reader); }
    expect(host.eventsNamed(event)).toEqual([]);
  });

  it('retains the current answer on a failed selection skill-state save', async () => {
    seed([variant('var_a', ['blk_a']), { ...variant('var_b', ['blk_b']),
      meta: { skillSnapshotBefore: { agenticSessionSkillIds: ['new'], version: 9 } } }]);
    const before = persisted(f.db);
    f.db.exec(`CREATE TEMP TRIGGER reject_skill BEFORE INSERT ON chat_v2_session_state
      BEGIN SELECT RAISE(ABORT,'skill refused'); END`);
    await expect(select('var_b')).rejects.toBe(new ChatV2Error('Database', 'skill refused').toCommandError());
    expect(persisted(f.db)).toEqual(before);
  });

  it('applies the new skills without rewriting a draft or unknown session fields', async () => {
    seed([variant('var_a', ['blk_a']), { ...variant('var_b', [], 'cancelled'),
      meta: { skillSnapshotAfter: { manualPinnedSkillIds: ['b'], version: 3 } } }]);
    const chatParams = '{"modelId":"model_a","futureOption":{"keep":true}}';
    const panelStates = '{"futurePanel":true}';
    f.db.run(`INSERT INTO chat_v2_session_state(session_id,input_value,chat_params_json,panel_states_json,updated_at)
      VALUES (?, '未发送', ?, ?, '2026-01-01T00:00:00Z')`, [sessionId, chatParams, panelStates]);
    await expect(select('var_b')).resolves.toBeNull();
    expect(f.db.get(`SELECT input_value,chat_params_json,panel_states_json,active_skill_ids_json
      FROM chat_v2_session_state WHERE session_id=?`, [sessionId])).toEqual({
      input_value: '未发送', chat_params_json: chatParams, panel_states_json: panelStates, active_skill_ids_json: '["b"]',
    });
    const before = persisted(f.db);
    await expect(select('var_b')).resolves.toBeNull();
    expect(persisted(f.db)).toEqual(before);
  });

  it('does not acknowledge a selection if SQLite skips the corresponding skill change', async () => {
    seed([variant('var_a', ['blk_a']), { ...variant('var_b', ['blk_b']),
      meta: { skillSnapshotAfter: { manualPinnedSkillIds: ['b'], version: 2 } } }]);
    const before = persisted(f.db);
    f.db.exec('CREATE TEMP TRIGGER skip_skill BEFORE INSERT ON chat_v2_session_state BEGIN SELECT RAISE(IGNORE); END');
    await expect(select('var_b')).rejects.toContain('DATABASE_ERROR');
    expect(persisted(f.db)).toEqual(before);
  });

  function reversedReceipts() {
    seed([variant('var_a', ['blk_a']), variant('var_b', [], 'pending')]);
    const reservation = f.db.transaction(tx => capture(tx, sessionId, messageId, ['var_b']));
    const round = toolRound(reservation, 'var_b', 0);
    const results = ['first', 'second', 'third'].map((name, index) => ({
      blockId: 'blk_' + name, toolName: name, input: {}, success: index !== 1,
      output: index === 1 ? { code: 'ABORTED_BEFORE_DISPATCH' } : { answer: name },
    }));
    for (const [blockIndex, result] of [...results].reverse().entries()) {
      const block: BlockInput = { id: result.blockId, messageId, blockIndex, type: 'mcp_tool',
        status: result.success ? 'success' : 'error', toolName: result.toolName,
        toolInput: result.input, toolOutput: result.output };
      round.save(f.db, block);
    }
    round.verify();
    round.close(results);
    return { reservation, results };
  }

  it.each([null, 'write failed'])('restores call order after the final reply rolls back (%s)', async error => {
    const { reservation, results } = reversedReceipts();
    const ids = results.map(r => r.blockId);
    const before = getBlock(f.db, 'blk_a');
    f.db.exec(`CREATE TEMP TRIGGER fail_reply BEFORE UPDATE OF block_ids_json ON chat_v2_messages
      BEGIN SELECT RAISE(ABORT, 'reply write failed'); END`);
    expect(() => f.db.transaction(tx => commit(tx, reservation, [variant('var_b', [])], [], 'var_b')))
      .toThrow('reply write failed');
    expect(getMessage(f.db, messageId)?.variants?.[1]?.blockIds).toEqual([...ids].reverse());
    f.db.transaction(tx => settle(tx, reservation, error));
    expect(getMessage(f.db, messageId)?.activeVariantId).toBe('var_a');
    expect(getBlock(f.db, 'blk_a')).toEqual(before);
    if (error) await expect(select('var_b')).rejects.toContain('VARIANT_CANNOT_ACTIVATE');
    else await expect(select('var_b')).resolves.toBeNull();
    const loaded = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(loaded.messages[0]?.activeVariantId).toBe(error ? 'var_a' : 'var_b');
    expect(loaded.messages[0]?.variants?.[1]).toMatchObject({ status: error ? 'error' : 'cancelled', blockIds: ids });
    expect(f.db.all('SELECT id, block_index FROM chat_v2_blocks WHERE message_id=? AND id<>? ORDER BY block_index',
      [messageId, 'blk_a'])).toEqual(ids.map((id, block_index) => ({ id, block_index })));
    expect(ids.map(id => getBlock(f.db, id)?.toolOutput)).toEqual(results.map(r => r.output));
  });

  it.each(['peer', 'shared', 'index', 'ABORT', 'ROLLBACK'])('leaves all positions intact when recovery is unsafe (%s)', fault => {
    const { reservation, results } = reversedReceipts();
    if (fault === 'peer') f.db.run("UPDATE chat_v2_blocks SET llm_content='edited' WHERE id='blk_first'");
    if (fault === 'shared') f.db.run(`UPDATE chat_v2_messages SET variants_json =
      json_insert(variants_json, '$[0].blockIds[#]', 'blk_first') WHERE id=?`, [messageId]);
    if (fault === 'index') f.db.run(`UPDATE chat_v2_messages SET block_ids_json =
      json_remove(block_ids_json, '$[#-1]') WHERE id=?`, [messageId]);
    const failed = fault === 'ABORT' || fault === 'ROLLBACK';
    if (failed) f.db.exec(`CREATE TEMP TRIGGER fail_position BEFORE UPDATE OF block_index ON chat_v2_blocks
      WHEN NEW.id='blk_third' BEGIN SELECT RAISE(${fault}, 'position write failed'); END`);
    const before = persisted(f.db).blocks;
    if (failed) {
      expect(() => f.db.transaction(tx => settle(tx, reservation, null))).toThrow('position write failed');
      expect(getMessage(f.db, messageId)?.variants?.[1]?.status).toBe('pending');
      expect(persisted(f.db).blocks).toEqual(before);
      f.db.transaction(tx => settle(tx, { ...reservation, tools: new Map() }, null));
    } else {
      f.db.transaction(tx => settle(tx, reservation, null));
    }
    expect(persisted(f.db).blocks).toEqual(before);
    expect(getMessage(f.db, messageId)?.variants?.[1]).toMatchObject({
      status: 'cancelled', blockIds: results.map(r => r.blockId).reverse(),
    });
  });

  it('protects the retry reservation while keeping a newer selection through final commit and reload', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', [], 'pending'), variant('var_c', ['blk_c'])]);
    const before = persisted(f.db);
    const reservation = f.db.transaction(tx => capture(tx, sessionId, messageId, ['var_b']));
    await expect(remove('var_b')).rejects.toContain('wait');
    await expect(remove('var_a')).rejects.toContain('wait');
    expect(persisted(f.db)).toEqual(before);
    expect(host.eventsNamed(event)).toEqual([]);
    await expect(select('var_c')).resolves.toBeNull();
    f.db.transaction(tx => {
      commit(tx, reservation, [variant('var_b', ['blk_new'])], ['blk_new'], 'var_b');
      createBlock(tx, { id: 'blk_new', messageId, type: 'content', status: 'success', content: 'new answer' });
    }, { behavior: 'immediate' });
    const loaded = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(loaded.messages[0]?.activeVariantId).toBe('var_c');
    expect(loaded.messages[0]?.variants?.[1]).toMatchObject({ status: 'success', blockIds: ['blk_new'] });
    expect(loaded.blocks.find(b => b.id === 'blk_new')?.content).toBe('new answer');
  });

  it('keeps single-model history selectable while a new version streams, without permitting deletion', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', [], 'streaming')].map(v => ({
      ...v, meta: { versioned: true },
    })), { activeVariantId: 'var_b' });
    await expect(select('var_a')).resolves.toBeNull();
    await expect(remove('var_a')).rejects.toContain('wait');
    expect(getMessage(f.db, messageId)?.activeVariantId).toBe('var_a');
    expect(getBlock(f.db, 'blk_a')?.content).toBe('正文 blk_a');
  });

  it('preserves oversized legacy versions, unknown metadata and large numbers on switch and delete', async () => {
    const versions = [variant('var_a', ['blk_a']), variant('var_b', ['blk_b']), variant('var_c', ['blk_c'])];
    seed(versions);
    const legacy = JSON.stringify(versions.map(v => v.id !== 'var_c' ? v : {
      ...v, meta: { future: '界'.repeat(90_000), sequence: 'large-int' },
    })).replace('"large-int"', '18446744073709551615');
    const meta = '{"opaque":{"keep":true},"toolResults":[{"blockId":"blk_a","input":{"original":1}}]}';
    f.db.run('UPDATE chat_v2_messages SET variants_json=?, meta_json=? WHERE id=?', [legacy, meta, messageId]);
    const read = () => f.db.get<{ variants_json: string; meta_json: string; active_variant_id: string }>(
      'SELECT variants_json,meta_json,active_variant_id FROM chat_v2_messages WHERE id=?', [messageId])!;
    await expect(select('var_b')).resolves.toBeNull();
    expect(read()).toEqual({ active_variant_id: 'var_b', meta_json: meta, variants_json: legacy });
    await expect(remove('var_b')).resolves.toEqual({
      deletedVariantId: 'var_b', remainingCount: 2, newActiveVariantId: 'var_a',
    });
    expect(read()).toEqual({ active_variant_id: 'var_a', meta_json: meta,
      variants_json: legacy.replace(JSON.stringify(versions[1]) + ',', '') });
  });

  it('rejects malformed or ambiguous versions without a partial mutation or an internal error', async () => {
    const a = variant('var_a', ['blk_a']);
    const b = variant('var_b', ['blk_b']);
    seed([a, b]);
    for (const versions of ['{bad', '{}', '[null]', JSON.stringify([a, b, { ...b, blockIds: ['blk_a'] }]),
      JSON.stringify([a, { ...b, blockIds: 'blk_b' }]), JSON.stringify([{ ...a, blockIds: [null] }, b])]) {
      f.db.run('UPDATE chat_v2_messages SET variants_json=? WHERE id=?', [versions, messageId]);
      const before = persisted(f.db);
      await expect(select('var_b')).rejects.toContain('VALIDATION_ERROR');
      await expect(remove('var_b')).rejects.toContain('VALIDATION_ERROR');
      expect(persisted(f.db)).toEqual(before);
    }
    expect(host.eventsNamed(event)).toEqual([]);
  });

  it('does not update a user message, a read-only session or deleted history', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b'])]);
    for (const [change, error] of [
      ["UPDATE chat_v2_messages SET role='user'", 'VALIDATION_ERROR'],
      ["UPDATE chat_v2_messages SET role='assistant'; UPDATE chat_v2_sessions SET mode='subagent'", 'VALIDATION_ERROR'],
      ["UPDATE chat_v2_sessions SET mode='chat', persist_status='deleted'", 'MESSAGE_NOT_FOUND'],
      ["UPDATE chat_v2_sessions SET persist_status='active', deleted_at='2026-01-01'", 'MESSAGE_NOT_FOUND'],
      ["UPDATE chat_v2_sessions SET deleted_at=NULL; UPDATE chat_v2_messages SET deleted_at='2026-01-01'", 'MESSAGE_NOT_FOUND'],
    ] as const) {
      f.db.exec(change);
      const before = persisted(f.db);
      await expect(select('var_b')).rejects.toContain(error);
      await expect(remove('var_b')).rejects.toContain(error);
      expect(persisted(f.db)).toEqual(before);
    }
    expect(host.eventsNamed(event)).toEqual([]);
  });

  it('leaves retained block tombstones intact and chooses a visible alternative on active deletion', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b']), variant('var_c', ['blk_c'], 'cancelled')]);
    f.db.run("UPDATE chat_v2_blocks SET deleted_at='2026-01-01' WHERE id='blk_b'");
    await expect(select('var_b')).rejects.toContain('VALIDATION_ERROR');
    await expect(remove('var_a')).resolves.toMatchObject({ newActiveVariantId: 'var_c' });
    const cursor = f.db.pluck<number>('SELECT MAX(id) FROM __change_log')!;
    await expect(remove('var_b')).resolves.toMatchObject({ newActiveVariantId: null });
    expect(f.db.all('SELECT table_name,record_id,operation FROM __change_log WHERE id>?', [cursor]))
      .toEqual([{ table_name: 'chat_v2_messages', record_id: messageId, operation: 'UPDATE' }]);
    expect(getBlock(f.db, 'blk_b')?.content).toBe('正文 blk_b');
    const loaded = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(loaded.messages[0]).toMatchObject({ activeVariantId: 'var_c', blockIds: ['blk_c'] });
    expect(loaded.blocks.map(b => b.id)).toEqual(['blk_c']);
  });

  it('repairs a stale selection with the latest available historical version and broadcasts the choice', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', []), variant('var_c', ['blk_c'])].map(v => ({
      ...v, meta: { versioned: true },
    })), { activeVariantId: 'var_missing' });
    await expect(remove('var_b')).resolves.toMatchObject({ newActiveVariantId: 'var_c' });
    expect(getMessage(f.db, messageId)?.activeVariantId).toBe('var_c');
    expect(host.eventsNamed(event)).toEqual([{
      eventType: 'variant_deleted', messageId, variantId: 'var_b', newActiveVariantId: 'var_c', remainingCount: 2,
    }]);
  });

  it('does not restore the removed answer’s stop flag, failure or token count on the sole successful reply', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b'], 'cancelled')], { activeVariantId: 'var_b' });
    const meta = { stoppedByUser: true, terminalError: 'previous error', usage: { totalTokens: 50 }, future: { keep: 1 } };
    f.db.run('UPDATE chat_v2_messages SET meta_json=? WHERE id=?', [JSON.stringify(meta), messageId]);
    await expect(remove('var_b')).resolves.toMatchObject({ newActiveVariantId: 'var_a' });
    const loaded = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(loaded.messages[0]?.variants?.[0]?.status).toBe('success');
    expect(loaded.messages[0]?._meta?.stoppedByUser).toBeUndefined();
    expect(loaded.messages[0]?._meta?.terminalError).toBeUndefined();
    expect(loaded.messages[0]?._meta?.usage).toBeUndefined();
    expect(f.db.pluck('SELECT meta_json FROM chat_v2_messages WHERE id=?', [messageId])).toBe('{"future":{"keep":1}}');
  });

  it('updates the synced row clock for both selection and deletion, without extra change records', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b'])]);
    const old = '2025-01-01T00:00:00Z';
    for (const mutate of [select, remove]) {
      f.db.run('UPDATE chat_v2_messages SET updated_at=? WHERE id=?', [old, messageId]);
      const cursor = f.db.pluck<number>('SELECT MAX(id) FROM __change_log')!;
      await mutate('var_b');
      const updated = f.db.pluck<string>('SELECT updated_at FROM chat_v2_messages WHERE id=?', [messageId])!;
      expect(Date.parse(updated)).toBeGreaterThan(Date.parse(old));
      expect(f.db.pluck("SELECT COUNT(*) FROM __change_log WHERE id>? AND table_name='chat_v2_messages'", [cursor])).toBe(1);
    }
  });

  it('does not emit or partially commit if the transaction fails at COMMIT', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b'])]);
    f.db.exec(`CREATE TABLE reject_commit (session_id TEXT REFERENCES chat_v2_sessions(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER enforce_commit AFTER UPDATE ON chat_v2_messages
      BEGIN INSERT INTO reject_commit VALUES ('no_parent'); END`);
    const before = persisted(f.db);
    for (const mutate of [select, remove]) {
      await expect(mutate('var_b')).rejects.toContain('FOREIGN KEY constraint failed');
      expect(persisted(f.db)).toEqual(before);
    }
    expect(host.eventsNamed(event)).toEqual([]);
  });

  it('allows retry after writer contention and respects the other writer’s newly shared block', async () => {
    seed([variant('var_a', ['blk_a']), variant('var_b', ['blk_b'])]);
    const writer = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    f.db.exec('PRAGMA busy_timeout=1');
    try {
      writer.exec('BEGIN IMMEDIATE');
      writer.run(`UPDATE chat_v2_messages SET variants_json=json_insert(variants_json,'$[0].blockIds[#]','blk_b')
        WHERE id=?`, [messageId]);
      await expect(remove('var_b')).rejects.toContain('DATABASE_ERROR');
      await expect(select('var_b')).rejects.toContain('DATABASE_ERROR');
      expect(host.eventsNamed(event)).toEqual([]);
      writer.exec('COMMIT');
      await expect(select('var_b')).resolves.toBeNull();
      await expect(remove('var_b')).resolves.toMatchObject({ remainingCount: 1, newActiveVariantId: 'var_a' });
      expect(getMessage(writer, messageId)?.variants?.[0]?.blockIds).toEqual(['blk_a', 'blk_b']);
      expect(getBlock(writer, 'blk_b')?.content).toBe('正文 blk_b');
      expect(host.eventsNamed(event)).toHaveLength(1);
    } finally { f.storage.close(writer); }
  });
});
