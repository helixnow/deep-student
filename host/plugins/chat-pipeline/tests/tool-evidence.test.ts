import { expect, it, vi } from 'vitest';
import { withToolResultBudget, DEFAULT_TOOL_RESULT_CHAR_BUDGET } from '../../../kernel/agent-api.ts';
import { budgetEvidenceRows, projectToolDelivery, type EvidenceAuthority } from '../src/tool-evidence.ts';
import { renderMessagesForPrompt } from '../src/compaction-prompts.ts';
import { allToolResultsToMessages, validateToolChain } from '../src/history-replay.ts';
import { buildRetrievalPageImageMessage } from '../src/retrieval-images.ts';
import { messageForModel2 } from '../src/unified-text-stream.ts';

const sessionId = 'session_a';
const stamp = { resourceId: 'res_local', revision: 'v1', payloadHash: 'bound' };
const shared = { resourceId: 'res_shared', revision: 'v1', payloadHash: 'bound' };
function pair(name: string, output: unknown, id = 'call_1', input: unknown = {}) {
  return allToolResultsToMessages([{ toolCallId: id, blockId: 'blk_' + id, toolName: name, input,
    output, success: true }], new Map(), new Map());
}
function fixture() {
  const current = vi.fn((_session: string, id: string) => id === stamp.resourceId ? stamp : null);
  const memory = vi.fn<EvidenceAuthority['memory']>(() => true);
  return { sessionId, authority: { current, memory, verifyPayload: vi.fn<EvidenceAuthority['verifyPayload']>(() => true) } };
}

it('checks current grants once per source per projection, retains unaffected siblings, and leaves UI receipts intact', () => {
  const options = fixture();
  const history = [
    ...pair('builtin-rag_search', { count: 2, sources: [
      { evidence: stamp, snippet: 'english', citationTag: '[知识库-1]' },
      { evidence: shared, snippet: 'withdrawn' },
    ], preview: 'withdrawn', imageDelivery: ['withdrawn'], routeFailures: ['withdrawn'] }, 'call_1', { query: 'withdrawn' }),
    ...pair('builtin-resource_read', { evidence: stamp, content: 'local note' }, 'call_2'),
    ...pair('mcp_resource_search', { items: [{ evidence: stamp, name: 'local' },
      { name: 'unverified' }], unassignedHint: 'withdrawn' }, 'call_3'),
    ...pair('builtin-resource_list', { items: [{ evidence: shared, name: 'withdrawn' }] }, 'call_4'),
    ...pair('builtin-web_search', { sources: [{ snippet: 'public' }] }, 'call_5'),
  ];
  const delivery = projectToolDelivery(history, { ...options, history: true });
  expect(options.authority.current).toHaveBeenCalledTimes(2);
  expect(validateToolChain(delivery.messages)).toBe(true);
  const body = JSON.stringify(delivery.messages.map(messageForModel2));
  for (const word of ['english', 'local note', 'public', 'requiresReread', '[知识库-1]']) expect(body).toContain(word);
  expect(body).not.toMatch(/withdrawn|unverified|res_shared/);
  expect(JSON.stringify(history)).toContain('withdrawn');
  expect(delivery.isCurrent?.()).toBe(true);
  options.authority.current.mockReturnValue({ ...stamp, revision: 'v2' });
  expect(delivery.isCurrent?.()).toBe(false);
  const retry = projectToolDelivery(delivery.messages, options);
  expect(JSON.stringify(retry.messages)).not.toMatch(/english|local note/);
});

it('rejects wrong entity bindings, missing revisions, flat previews, nested packs and opaque derived output', () => {
  const options = fixture();
  options.authority.current.mockImplementation(() => ({ ...stamp, sourceId: 'note_a' }));
  const original = [
    ...pair('resource_read', { evidence: stamp, resolvedResourceId: 'note_b', content: 'secret' }),
    ...pair('resource_read', { content: 'secret' }, 'call_2'),
    ...pair('unified_search', { truncated: true, preview: 'secret' }, 'call_3'),
    ...pair('builtin-tool_pack', { results: [
      { tool_name: 'resource_read', output: { evidence: shared, content: 'secret' }, error: 'secret' },
      { tool_name: 'settings_get', output: { theme: 'light' } },
    ] }, 'call_4'),
    ...pair('ptc_run', { trace: [{ tool: 'builtin-resource_read' }], result: 'secret' }, 'call_5'),
  ];
  const result = projectToolDelivery(original, { ...options, history: true });
  expect(JSON.stringify(result.messages)).not.toContain('secret');
  expect(JSON.stringify(result.messages)).toContain('light');
  expect(result.isCurrent).toBeUndefined();
  expect(validateToolChain(result.messages)).toBe(true);
});

it('keeps verified current-round study handles and memory while withholding previous proposals and retired reads', () => {
  const options = fixture();
  const original = [
    ...pair('builtin-study_evidence', { handle: 'fresh_handle' }),
    ...pair('study_publish', { id: 'proposal_id' }, 'call_2', { text: 'proposed' }),
    ...pair('memory_read', { note_id: 'n1', content: 'verified note' }, 'call_3'),
    ...pair('memory_update_by_id', { updated: 'old payload' }, 'call_4', { content: 'old payload' }),
    ...pair('unified_search', { sources: [{ source_type: 'memory', snippet: 'remembered' }] }, 'call_5'),
  ];
  const live = projectToolDelivery(original, options);
  for (const word of ['fresh_handle', 'proposal_id', 'verified note', 'remembered']) {
    expect(JSON.stringify(live.messages)).toContain(word);
  }
  const disabled = projectToolDelivery(original, { ...options, memoryEnabled: false });
  expect(JSON.stringify(disabled.messages)).not.toMatch(/fresh_handle|proposal_id|proposed|old payload|verified note|remembered/);
  const previous = projectToolDelivery(original, { ...options, history: true });
  expect(JSON.stringify(previous.messages)).not.toMatch(/fresh_handle|proposal_id|proposed|old payload|remembered/);
  expect(JSON.stringify(previous.messages)).toContain('verified note');
  options.authority.memory.mockReturnValue(false);
  expect(live.isCurrent?.()).toBe(false);
  expect(previous.isCurrent?.()).toBe(false);
  expect(JSON.stringify(projectToolDelivery(previous.messages, options).messages)).not.toContain('verified note');
});

it('drops page labels and pixels when the linked tool result is withdrawn', () => {
  const options = fixture();
  const page = buildRetrievalPageImageMessage([[{
    toolCallId: 'call_1', blobHash: 'h1', citationTag: 'citation', title: 'private label',
    pageIndex: 0, resourceId: stamp.resourceId, sourceId: 'src1',
  }, { mimeType: 'image/png', base64: 'private pixels' }]])!;
  const original = [...pair('multimodal_search', { sources: [{ evidence: stamp, snippet: 'private text' }] }), page];
  const live = projectToolDelivery(original, options);
  expect(JSON.stringify(live.messages)).toContain('private pixels');
  options.authority.current.mockImplementation(() => { throw Error('storage offline'); });
  expect(live.isCurrent?.()).toBe(false);
  expect(JSON.stringify(projectToolDelivery(original, options))).not.toContain('private');
});

it('keeps ordinary dialogue and unrelated tool output out of the redaction scope during compaction', () => {
  const messages = [{ id: 'm', role: 'assistant' as const, blockIds: [], sessionId, timestamp: 0 }];
  const blocks = ['builtin-resource_read', 'unified_search', 'builtin-memory_read', 'study_publish', 'ptc_run',
    'tool_pack', 'folder_list'].map(toolName => ({ id: toolName, messageId: 'm', type: 'mcp_tool', status: 'success',
    toolName, toolInput: { text: 'withdrawn' }, toolOutput: { evidence: stamp, text: 'withdrawn' }, error: 'withdrawn' }));
  const rendered = renderMessagesForPrompt(messages, new Map([['m', [...blocks,
    { id: 'text', messageId: 'm', type: 'content', status: 'success', content: 'dialogue' },
    { id: 'web', messageId: 'm', type: 'web_search', status: 'success', toolName: 'web_search', toolOutput: { text: 'public' } },
  ]]]), 0, 1, 10_000);
  expect(rendered).not.toContain('withdrawn');
  expect(rendered).toContain('dialogue');
  expect(rendered).toContain('public');
});

it('checks each excerpt separately even if the same revision has already passed', () => {
  const options = fixture();
  options.authority.verifyPayload.mockImplementation(row => row.snippet === 'unaltered');
  const receipt = pair('builtin-rag_search', { sources: [
    { evidence: stamp, snippet: 'unaltered' }, { evidence: stamp, snippet: 'substituted' },
    { evidence: { resourceId: stamp.resourceId, revision: stamp.revision }, snippet: 'unsigned' },
  ] });
  const delivery = projectToolDelivery(receipt, { ...options, history: true });
  expect(options.authority.current).toHaveBeenCalledTimes(1);
  expect(options.authority.verifyPayload).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(delivery.messages)).toContain('unaltered');
  expect(JSON.stringify(delivery.messages)).not.toMatch(/substituted|unsigned/);
});

it('budgets full bound rows instead of shortened fields or a raw JSON preview', () => {
  const row = { evidence: stamp, snippet: 'a'.repeat(7_000) };
  const result = withToolResultBudget({
    toolName: 'unified_search', input: {}, output: { sources: Array(8).fill(row) }, success: true,
  }, DEFAULT_TOOL_RESULT_CHAR_BUDGET);
  const bounded = budgetEvidenceRows(result).output as { sources: unknown[] };
  expect(bounded.sources.length).toBeGreaterThan(0);
  expect(bounded.sources.length).toBeLessThan(8);
  expect(bounded.sources.every(source => source === row)).toBe(true);
  expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(DEFAULT_TOOL_RESULT_CHAR_BUDGET);
});

it('sends only current, typed rerank flags, never service diagnostics or history flags', () => {
  const request = (applied: unknown) => pair('unified_search', {
    sources: [{ evidence: stamp, snippet: 'current' }],
    rerank: { requested: true, applied, details: 'private details' },
  });
  const live = JSON.stringify(projectToolDelivery(request(true), fixture()).messages);
  expect(live).toContain('rerank');
  expect(live).not.toContain('private details');
  expect(JSON.stringify(projectToolDelivery(request('private value'), fixture()).messages)).not.toContain('rerank');
  expect(JSON.stringify(projectToolDelivery(request(true), { ...fixture(), history: true }).messages)).not.toContain('rerank');
});
