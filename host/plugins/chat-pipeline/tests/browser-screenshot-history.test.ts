import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createPipelineHost } from './chat-host.ts';
import { createCompactionSession, seedMessage } from './compaction-fixture.ts';
import { renderMessagesForPrompt, unverifiedHistory } from '../src/compaction-prompts.ts';
import { resolveExecutionOwnerStore } from '../src/execution-runtime.ts';
import { collectBrowserScreenshotCandidate } from '../src/retrieval-images.ts';
import { modelToolOutput, partitionWorkspaceInjections } from '../src/history-replay.ts';
import { screenshotTextDigest } from '../src/screenshot-output.ts';
import { messageForModel2 } from '../src/unified-text-stream.ts';

it('replays old screenshot receipts without disclosing local paths or changing stored reads', async () => {
  const host = await createPipelineHost({ llm: true });
  try {
    const { chatSession: owner, chatPipeline: pipeline, llm, llmModel2Messages } = host.ctx;
    await llm.saveApiConfigurations([{ id: 'local', name: 'local', apiKey: '', authMode: 'none',
      baseUrl: 'https://example.invalid', model: 'chat', apiProtocol: 'openai_chat_completions',
      modelAdapter: 'general', supportsTools: true, enabled: true, isMultimodal: true, isReasoning: false,
      isEmbedding: false, isReranker: false }]);
    const config = (await llm.getApiConfigs())[0]!;
    const sessionId = createCompactionSession(owner, 'screenshot_history');
    const privateDir = 'private-capture-directory';
    const capture = { ok: true, available: true, action: 'screenshot',
      artifact_path: join(tmpdir(), privateDir, 'current.png'), locator: 'runtime://artifacts/current.png' };
    const legacy = { ...capture, artifact_path: win32.join(privateDir, 'older.png') };
    const name = 'builtin-browser_screenshot';
    const error = 'Failed to open\n' + capture.artifact_path;
    const waiting = { waiting_user: true, waiting_user_reason: { kind: 'browser_takeover', message: error } };
    const hostFacts = { latestScreenshot: { path: win32.join(privateDir, 'browser.png'), locator: capture.locator } };
    seedMessage(owner, sessionId, 'question', 'user', 1, { content: 'Continue' });
    seedMessage(owner, sessionId, 'shot', 'assistant', 2, { toolName: name, toolOutput: capture });
    seedMessage(owner, sessionId, 'pack', 'assistant', 3, {
      toolName: 'builtin-tool_pack', toolOutput: { status: 'ok', succeeded: 1, failed: 0, results: [
        { tool_name: 'browser_capture_region', success: true, output: legacy },
      ] },
    });
    seedMessage(owner, sessionId, 'other', 'assistant', 4, {
      toolName: 'unrelated', toolOutput: { artifact_path: 'unchanged/record.txt' },
    });
    seedMessage(owner, sessionId, 'agent', 'assistant', 5, {
      toolName: 'builtin-subagent_call', toolOutput: { host_facts: hostFacts },
    });
    seedMessage(owner, sessionId, 'takeover', 'assistant', 6, { toolName: name, toolOutput: waiting });
    owner.createMessage({ id: 'cancelled', sessionId, role: 'assistant', blockIds: ['interrupted'], timestamp: 7 });
    owner.createBlock({ id: 'interrupted', messageId: 'cancelled', type: 'mcp_tool', toolName: 'browser_screenshot',
      status: 'error', error, toolOutput: { code: 'ABORTED', receipt: { ...legacy, error, result: waiting } } });
    const loader = pipeline.createHistoryLoader(resolveExecutionOwnerStore(owner));
    const ctx = pipeline.createPipelineContext({ sessionId, content: 'next' });
    await loader.loadChatHistory(ctx);
    for (const history of [ctx.chatHistory, await loader.loadVariantChatHistory(sessionId, null)]) {
      const wire = llmModel2Messages.build(config, history.map(messageForModel2), '', true, []);
      const tools = wire.filter(message => message !== null && typeof message === 'object'
        && 'role' in message && message.role === 'tool');
      expect(tools).toHaveLength(6);
      expect(JSON.stringify(tools)).toContain('browser.png');
      expect(JSON.stringify(tools)).toContain('browser_takeover');
      expect(JSON.stringify([history, wire])).not.toContain(privateDir);
      expect(JSON.stringify(tools)).toContain('current.png');
      expect(JSON.stringify(tools)).toContain('older.png');
      expect(JSON.stringify(tools)).toContain('unchanged/record.txt');
      expect(history.filter(row => row.tool_result).at(-1)).toMatchObject({
        metadata: { sourceBlockId: 'interrupted' }, tool_result: { ok: false },
      });
    }
    const messages = owner.getSessionMessages(sessionId);
    const blocks = new Map(messages.map(message => [message.id, message.blockIds.map(id => owner.getBlock(id)!)]));
    const prompt = renderMessagesForPrompt(messages, blocks, 0, messages.length, 8192);
    expect(prompt).toContain('current.png');
    expect(prompt).toContain('unchanged/record.txt');
    expect(prompt).not.toContain(privateDir);
    const stored = owner.getBlock('blk_shot')!.toolOutput;
    expect(stored).toEqual(capture);
    expect(owner.getBlock('interrupted')!.error).toBe(error);
    expect(owner.getBlock('blk_agent')!.toolOutput).toEqual({ host_facts: hostFacts });
    expect(owner.getBlock('blk_takeover')!.toolOutput).toEqual(waiting);
    expect(collectBrowserScreenshotCandidate([{ toolCallId: 'reader', toolName: name, success: true,
      input: {}, output: stored }])?.artifactPath).toBe(capture.artifact_path);

    seedMessage(owner, sessionId, 'tail', 'user', 8, { content: 'next step' });
    const db = owner.database.getConnSafe();
    const summary = 'Discussed the diagram in current.png';
    owner.createMessage({ id: 'summary', sessionId, role: 'assistant', blockIds: ['digest'], timestamp: 9 });
    owner.createBlock({ id: 'digest', messageId: 'summary', type: 'compaction_summary', status: 'success',
      content: summary, toolOutput: { toolEvidenceFiltered: true, screenshotTextDigest: screenshotTextDigest(summary) } });
    owner.createCompactionWithConn(db, { id: 'compact', sessionId, summaryMessageId: 'summary',
      tailStartMessageId: 'tail', tailStartTimeCreated: 8, reason: 'manual', isAuto: false, isOverflow: false,
      tokensBefore: 10, tokensAfter: 5, modelId: null, modelConfigId: null, previousCompactionId: null,
      rangeStartMessageId: 'question', rangeEndMessageId: 'tail', compactedMessageCount: 7, createdAt: 9 });
    owner.setSessionLastCompactionWithConn(db, sessionId, 'compact');
    const histories = async () => {
      const next = pipeline.createPipelineContext({ sessionId, content: 'follow up' });
      await loader.loadChatHistory(next);
      return [next.chatHistory, await loader.loadVariantChatHistory(sessionId, null)];
    };
    for (const history of await histories()) expect(history[0]!.content).toContain(summary);
    db.run("UPDATE chat_v2_blocks SET content=? WHERE id='digest'", [error]);
    for (const legacyFlagOnly of [false, true]) {
      if (legacyFlagOnly) db.run("UPDATE chat_v2_blocks SET tool_output_json=? WHERE id='digest'",
        [JSON.stringify({ toolEvidenceFiltered: true })]);
      for (const history of await histories()) {
        expect(JSON.stringify(history)).not.toContain(privateDir);
        expect(history.at(-1)?.content).toContain('next step');
      }
      expect(owner.getBlock('digest')!.content).toBe(error);
    }
  } finally { await host.dispose(); }
}, 60_000);

it('projects only workspace completion screenshot paths, including a partially stored filename', () => {
  const prefix = '来自 worker: [result] ';
  const path = win32.join('private-capture-directory', 'shot.png');
  const envelope = JSON.stringify({ type: 'agent_completion', workspace_id: 'work',
    final_output: 'Keep user/docs', host_facts: { latestScreenshot: { path, locator: 'runtime://artifacts/shot.png' } } });
  const truncated = envelope.slice(0, envelope.indexOf('shot.png')) + '…[truncated]';
  const content = ['[工作区消息]', prefix + envelope, prefix + truncated, prefix + 'ordinary/path', ''].join('\n');
  const block = { id: 'workspace', messageId: 'answer', type: 'workspace_injection', content, status: 'success' };
  const result = partitionWorkspaceInjections([block]).legacy[0]!.content;
  expect(result).not.toContain('private-capture-directory');
  expect(result).toContain('"path":"shot.png"');
  expect(result).toContain('runtime://artifacts/shot.png');
  expect(result).toContain('Keep user/docs');
  expect(result).toContain('ordinary/path');
  expect(block.content).toBe(content);
});

it('preserves neighboring workspace messages while projecting legacy completion envelopes in any key order', () => {
  const prefix = '来自 worker: [result] ';
  const name = 'lesson notes.png';
  const privateDir = 'local capture directory';
  const path = win32.join(privateDir, 'a "quoted" folder', name);
  const text = 'Keep notes/a.md\n' + JSON.stringify({ latestScreenshot: { path: 'user/docs' } });
  const receipt = { final_output: text,
    host_facts: { visitedOrigins: [], latestScreenshot: { width: 120, path, height: 80 } }, type: 'agent_completion' };
  const spaced = JSON.stringify(receipt, null, 2);
  const escaped = JSON.stringify(receipt).replace('latestScreenshot', 'latest\\u0053creenshot');
  const cut = escaped.slice(0, escaped.indexOf('quoted')) + '…[truncated]';
  const ordinary = JSON.stringify({ type: 'note', host_facts: { latestScreenshot: { path: 'notes/user.png' } } });
  const content = ['[工作区消息]', ...[spaced, escaped, cut, ordinary].map(data => prefix + data), ''].join('\n');
  const block = { id: 'workspace', messageId: 'answer', type: 'workspace_injection', content, status: 'success' };
  const result = partitionWorkspaceInjections([block]).legacy[0]!.content;
  expect(result).not.toContain(privateDir);
  expect(result.split(name)).toHaveLength(3);
  expect(result).toContain(JSON.stringify(text));
  expect(result).toContain(ordinary);
  expect(block.content).toBe(content);
});

it('withholds incomplete screenshot previews and links to them without changing other tools', () => {
  const output = { truncated: true, preview: '{"latestScreenshot":{"path":"private', spill: { id: 'old' } };
  for (const name of ['builtin-browser_screenshot', 'subagent_call', 'tool_pack']) {
    expect(modelToolOutput(name, output)).toEqual({ truncated: true, requiresReread: true });
  }
  expect(modelToolOutput('other_tool', output)).toEqual(output);
});

it('withholds a legacy summary when one indexed receipt is gone but its sibling is still visible', async () => {
  const host = await createPipelineHost();
  try {
    const { chatSession: owner, chatPipeline: pipeline } = host.ctx;
    const sessionId = createCompactionSession(owner, 'receipt_gap');
    const db = owner.database.getConnSafe();
    seedMessage(owner, sessionId, 'question', 'user', 1, { content: 'Explain the figure' });
    owner.createMessage({ id: 'answer', sessionId, role: 'assistant', blockIds: ['missing', 'peer'], timestamp: 2 });
    owner.createBlock({ id: 'peer', messageId: 'answer', type: 'content', status: 'success', content: 'kept' });
    seedMessage(owner, sessionId, 'tail', 'user', 3, { content: 'follow up' });
    owner.createMessage({ id: 'summary', sessionId, role: 'assistant', blockIds: ['legacy'], timestamp: 4 });
    owner.createBlock({ id: 'legacy', messageId: 'summary', type: 'compaction_summary', status: 'success',
      content: 'unverifiable screenshot directory', toolOutput: { toolEvidenceFiltered: true } });
    owner.createCompactionWithConn(db, { id: 'compact', sessionId, summaryMessageId: 'summary',
      tailStartMessageId: 'tail', tailStartTimeCreated: 3, reason: 'manual', isAuto: false, isOverflow: false,
      tokensBefore: 10, tokensAfter: 5, modelId: null, modelConfigId: null, previousCompactionId: null,
      rangeStartMessageId: 'question', rangeEndMessageId: 'tail', compactedMessageCount: 2, createdAt: 4 });
    owner.setSessionLastCompactionWithConn(db, sessionId, 'compact');
    const loader = pipeline.createHistoryLoader(resolveExecutionOwnerStore(owner));
    const ctx = pipeline.createPipelineContext({ sessionId, content: 'next' });
    await loader.loadChatHistory(ctx);
    for (const history of [ctx.chatHistory, await loader.loadVariantChatHistory(sessionId, null)]) {
      expect(JSON.stringify(history)).not.toContain('unverifiable screenshot directory');
      expect(history.at(-1)?.content).toContain('follow up');
    }
    expect(owner.getBlock('legacy')!.content).toBe('unverifiable screenshot directory');
  } finally { await host.dispose(); }
}, 60_000);

it('accepts reformatted study dates and division in old summaries without treating them as paths', () => {
  const message = { id: 'm1', sessionId: 's1', role: 'user' as const, blockIds: ['b1'], timestamp: 1 };
  const blocks = new Map([['m1', [{ id: 'b1', messageId: 'm1', type: 'content', status: 'success',
    content: '2025年3月15日 复习 a÷b÷c。' }]]]);
  for (const summary of ['2025/03/15', 'a/b/c', '2025/03/15 复习 a/b/c。']) {
    expect(unverifiedHistory({}, [message], blocks, summary)).toBe(false);
  }
  for (const path of ['notes/slide.png', 'files/browser-screenshots/partial', join(tmpdir(), 'local', 'partial')]) {
    expect(unverifiedHistory({}, [message], blocks, path)).toBe(true);
  }
});

it('checks a legacy image path against the same visible sources as compaction', () => {
  const message = { id: 'm1', sessionId: 's1', role: 'assistant' as const, blockIds: ['b1'], timestamp: 1,
    attachments: [{ id: 'a1', name: 'lesson/slide.png', type: 'image', mimeType: 'image/png', size: 1, status: 'success' }],
    _meta: { canonicalContent: [{ type: 'file_ref' as const, file_id: 'f1', name: 'lesson/chart.png', mime_type: 'image/png' }] } };
  const block = { id: 'b1', messageId: 'm1', type: 'mcp_tool', status: 'success',
    toolName: 'course_schedule', toolOutput: { date: '2025/03/15', file: 'lesson/task.png' } };
  const ordinary = new Map([['m1', [block]]]);
  expect(unverifiedHistory({}, [message], ordinary, 'lesson/slide.png lesson/chart.png lesson/task.png')).toBe(false);
  const thinking = new Map([['m1', [{ ...block, type: 'thinking', content: 'Review lesson/notes.png' }]]]);
  expect(unverifiedHistory({}, [message], thinking, 'lesson/notes.png')).toBe(false);
  const restricted = new Map([['m1', [{ ...block, toolName: 'builtin-resource_read' }]]]);
  expect(unverifiedHistory({}, [message], restricted, 'lesson/task.png')).toBe(true);
});

it('checks legacy summary sources after deletion, replacement and restart, including a summary-only range', async () => {
  let reopen!: () => void;
  const host = await createPipelineHost({ llm: true, setupStorage: storage => { reopen = () => storage.dispose(); } });
  try {
    const { chatSession: owner, chatPipeline: pipeline } = host.ctx;
    const loader = pipeline.createHistoryLoader(resolveExecutionOwnerStore(owner));
    for (const mode of ['variant', 'message', 'soft', 'missing', 'replacement', 'rewrite', 'ordinary']) {
      const sessionId = createCompactionSession(owner, 'sess_' + mode);
      const db = owner.database.getConnSafe();
      const head = 'msg_question_' + mode, messageId = 'msg_reply_' + mode, tail = 'msg_tail_' + mode;
      const summaryMessageId = 'msg_summary_' + mode, summaryBlock = 'blk_summary_' + mode;
      const shot = 'blk_shot_' + mode, peer = 'blk_peer_' + mode, variantId = 'var_old_' + mode;
      const path = join(tmpdir(), 'lecture notes', 'diagram.png');
      const ordinary = mode === 'ordinary';
      const old = mode === 'missing' ? 'An old observation' : 'Slide ' + path;
      seedMessage(owner, sessionId, head, 'user', 1, { content: 'Look at the slide' });
      if (ordinary) seedMessage(owner, sessionId, messageId, 'assistant', 2, { content: old });
      else {
        owner.createMessage({ id: messageId, sessionId, role: 'assistant', blockIds: [shot, peer], timestamp: 2 });
        owner.createBlock({ id: shot, messageId, type: 'mcp_tool', status: 'success',
          toolName: 'builtin-browser_screenshot', toolOutput: { artifact_path: path } });
        owner.createBlock({ id: peer, messageId, type: 'content', status: 'success', content: 'surviving answer' });
        const variants = [shot, peer].map((id, i) => ({ id: i ? 'var_peer_' + mode : variantId,
          blockIds: [id], status: 'success', modelId: 'model', createdAt: i + 1 }));
        db.run('UPDATE chat_v2_messages SET variants_json=?,active_variant_id=? WHERE id=?',
          [JSON.stringify(variants), variantId, messageId]);
        for (const v of variants) db.run('UPDATE chat_v2_blocks SET variant_id=? WHERE id=?', [v.id, v.blockIds[0]!]);
      }
      seedMessage(owner, sessionId, tail, 'user', 3, { content: 'What next?' });
      owner.createMessage({ id: summaryMessageId, sessionId, role: 'assistant', blockIds: [summaryBlock], timestamp: 4 });
      owner.createBlock({ id: summaryBlock, messageId: summaryMessageId, type: 'compaction_summary',
        status: 'success', content: old, toolOutput: { toolEvidenceFiltered: true } });
      const id = 'cmp_' + mode;
      owner.createCompactionWithConn(db, { id, sessionId, summaryMessageId,
        tailStartMessageId: ordinary ? summaryMessageId : tail, tailStartTimeCreated: 3, reason: 'manual',
        isAuto: false, isOverflow: false, tokensBefore: 10, tokensAfter: 5, modelId: null, modelConfigId: null,
        previousCompactionId: null, rangeStartMessageId: head, rangeEndMessageId: tail,
        compactedMessageCount: ordinary ? 3 : 2, createdAt: 4 });
      owner.setSessionLastCompactionWithConn(db, sessionId, id);
      if (mode === 'variant') {
        await host.invoke('chat_v2_delete_variant', { sessionId, messageId, variantId });
        expect(owner.getBlock(shot)).toBeNull();
        expect(owner.getMessage(messageId)?.blockIds).toEqual([peer]);
      } else if (mode === 'message') {
        await host.invoke('chat_v2_delete_message', { sessionId, messageId });
        expect(owner.getActiveCompactionWithConn(db, sessionId)).toBeNull();
      } else if (mode === 'soft') {
        db.run('UPDATE chat_v2_blocks SET deleted_at=? WHERE id=?', [new Date().toISOString(), shot]);
      } else if (mode === 'missing' || mode === 'replacement') {
        db.run('DELETE FROM chat_v2_blocks WHERE message_id=?', [messageId]);
        db.run('DELETE FROM chat_v2_messages WHERE id=?', [messageId]);
        if (mode === 'replacement') seedMessage(owner, sessionId, 'msg_new', 'assistant', 2, { content: 'A new reply' });
      } else if (mode === 'rewrite') {
        db.run("UPDATE chat_v2_blocks SET block_type='content',tool_name=NULL,tool_output_json=NULL,content='new' WHERE id=?", [shot]);
      }
      reopen();
      const ctx = pipeline.createPipelineContext({ sessionId, content: 'next' });
      await loader.loadChatHistory(ctx);
      for (const history of [ctx.chatHistory, await loader.loadVariantChatHistory(sessionId, null)]) {
        expect(history.some(row => row.content?.includes(old)), mode).toBe(ordinary);
        if (!ordinary) expect(history.at(-1)?.content, mode).toContain('What next?');
      }
      expect(owner.getBlock(summaryBlock)?.content, mode).toBe(old);
    }
  } finally { await host.dispose(); }
}, 60_000);
