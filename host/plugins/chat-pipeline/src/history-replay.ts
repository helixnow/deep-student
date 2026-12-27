/** history.rs:828–1119 and context.rs:638–752 — shared live/replay data shaping. */
import type { CanonicalContentPart, ChatMessage, MessageBlock, MessageMeta, ToolResultInfo } from '../../chat/api.ts';
import type { BlockReplayData, JsonValue } from '../api.ts';
import { decodeToolBlockReplay, type WireToolReplayEnvelope } from './deferred-tool-contracts.ts';
import { sanitizeRetrievalOutputForLlm } from './citations.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import { nowEpochNanos, toRfc3339Opts } from '../../../platform/time/index.ts';
import { applyToolResultBudget, cloneAgentJson, DEFAULT_TOOL_RESULT_CHAR_BUDGET, isRawJsonAtom, type AgentJson } from '../../../kernel/agent-api.ts';
import { needsToolEvidence } from './tool-evidence.ts';
import { screenshotErrorForModel, screenshotOutputForModel, workspaceScreenshotsForModel } from './screenshot-output.ts';

export function historyMessage(role: string, content: string): LegacyChatMessage {
  return { role, content, timestamp: toRfc3339Opts(nowEpochNanos(), 'AutoSi', true),
    thinking_content: null, thought_signature: null, image_base64: null, doc_attachments: null,
    multimodal_content: null, tool_call: null, tool_result: null, persistent_stable_id: null, metadata: null,
    rag_sources: null, memory_sources: null, graph_sources: null, web_search_sources: null,
    image_paths: null, overrides: null, relations: null };
}

export function filterBlocksForActiveVariant(message: ChatMessage, blocks: MessageBlock[]): MessageBlock[] {
  if (!message.variants?.length) return blocks;
  const owned = new Set(message.variants.flatMap(variant => variant.blockIds));
  const active = new Set(message.variants.find(variant => variant.id === message.activeVariantId)?.blockIds ?? message.blockIds);
  return blocks.filter(block => !owned.has(block.id) || active.has(block.id));
}

export interface PartitionedWorkspaceInjections {
  /** Legacy blocks without an explicit `afterToolCallId` anchor (restored before turn user). */
  legacy: LegacyChatMessage[];
  /** Idle tail injections persisted with `afterToolCallId: null` (restored right after turn user). */
  afterUser: LegacyChatMessage[];
  /** Mid-loop injections anchored to a specific `toolCallId` (restored right after that tool result). */
  byToolCallId: Map<string, LegacyChatMessage[]>;
}

function buildWorkspaceInjectionMessage(block: MessageBlock): LegacyChatMessage {
  const message = historyMessage('user', workspaceScreenshotsForModel(block.content!));
  const meta = block.toolOutput as Record<string, unknown> | null | undefined;
  message.metadata = { workspace_injection: true, workspace_id: meta?.workspace_id ?? null };
  return message;
}

export function partitionWorkspaceInjections(blocks: readonly MessageBlock[]): PartitionedWorkspaceInjections {
  const legacy: LegacyChatMessage[] = [];
  const afterUser: LegacyChatMessage[] = [];
  const byToolCallId = new Map<string, LegacyChatMessage[]>();
  for (const block of blocks) {
    if (block.type !== 'workspace_injection' || block.content == null || block.content === '') continue;
    const message = buildWorkspaceInjectionMessage(block);
    const meta = block.toolOutput !== null && typeof block.toolOutput === 'object' && !Array.isArray(block.toolOutput)
      ? block.toolOutput as Record<string, unknown>
      : null;
    const hasAnchor = meta !== null
      && (Object.hasOwn(meta, 'afterToolCallId') || Object.hasOwn(meta, 'after_tool_call_id'));
    if (!hasAnchor) {
      legacy.push(message);
      continue;
    }
    const rawAnchor = Object.hasOwn(meta, 'afterToolCallId') ? meta.afterToolCallId : meta.after_tool_call_id;
    if (typeof rawAnchor === 'string' && rawAnchor !== '') {
      const bucket = byToolCallId.get(rawAnchor);
      if (bucket !== undefined) bucket.push(message);
      else byToolCallId.set(rawAnchor, [message]);
    } else {
      afterUser.push(message);
    }
  }
  return { legacy, afterUser, byToolCallId };
}

export function isToolCallBlock(block: MessageBlock): boolean {
  return block.toolName != null && ['mcp_tool', 'ask_user', 'memory', 'web_search', 'graph', 'rag',
    'insight_recall', 'academic_search', 'sleep', 'subagent_embed', 'workbench_ops'].includes(block.type);
}

/** Project protocol fields on a copy. The stored receipt remains available for audit. */
export function modelToolOutput(name: string, output: unknown): unknown {
  const projected = cloneAgentJson(sanitizeRetrievalOutputForLlm(name, output as JsonValue) ?? output);
  function prune(value: unknown): void {
    if (value === null || typeof value !== 'object' || isRawJsonAtom(value)) return;
    if (Array.isArray(value)) { value.forEach(prune); return; }
    const record = value as Record<string, unknown>;
    if (typeof record.mutationApplied === 'boolean') record.writeOutcome = record.mutationApplied ? 'applied' : 'unchanged';
    if (typeof record.enqueued === 'boolean') record.queueOutcome = record.enqueued ? 'added' : 'not_added';
    for (const key of ['reviewVersion', 'mutationApplied', 'enqueued', 'subtitleState']) delete record[key];
    for (const [key, child] of Object.entries(record)) {
      if (!['content', 'text', 'sources', 'citations'].includes(key)) prune(child);
    }
  }
  prune(projected);
  if (name === 'builtin-resource_read' && projected !== null && typeof projected === 'object') {
    const record = projected as Record<string, unknown>;
    if (Array.isArray(record.previewImages) && record.content === '' && record.hint != null) {
      record.hint = '是否可观察原图，以本次请求实际附带的图片和送达回执为准。';
    }
  }
  return screenshotOutputForModel(name, projected);
}

function toolPair(id: string, name: string, input: unknown, output: unknown, success: boolean,
  error: string | null, roundText: string, reasoning: string | null, signature: string | null,
  reasoningItem: unknown, sourceBlockId?: string | null, wire?: WireToolReplayEnvelope | null,
  toolRoundId?: string | null): [LegacyChatMessage, LegacyChatMessage] {
  const assistant = historyMessage('assistant', roundText);
  assistant.thinking_content = reasoning;
  assistant.thought_signature = signature;
  assistant.tool_call = { id, tool_name: wire?.wireToolName ?? name, args_json: cloneAgentJson(wire ? wire.wireToolInput : input) };
  const assistantMeta: Record<string, unknown> = {};
  if (reasoningItem !== undefined) assistantMeta.openai_responses_reasoning_item = structuredClone(reasoningItem);
  if (toolRoundId != null && toolRoundId !== '') assistantMeta.tool_round_id = toolRoundId;
  assistant.metadata = Object.keys(assistantMeta).length > 0 ? assistantMeta : null;
  const projected = modelToolOutput(name, output);
  error = screenshotErrorForModel(name, error);
  const content = !success && error != null && error !== '' ? `Error: ${error}` : JSON.stringify(projected) ?? '';
  const tool = historyMessage('tool', content);
  tool.tool_result = { call_id: id, ok: success, error, error_details: null,
    data_json: projected, usage: null, citations: null };
  if (sourceBlockId != null && sourceBlockId !== '') {
    tool.metadata = { sourceBlockId };
  }
  if (needsToolEvidence(name)) assistant.evidenceTool = tool.evidenceTool = name;
  return [assistant, tool];
}

export function buildToolRoundMessages(meta: MessageMeta | null | undefined, replay: BlockReplayData | undefined,
  block: MessageBlock, entryThinking: string | null, replayReasoning = true): [LegacyChatMessage, LegacyChatMessage] {
  const id = replay?.toolCallId == null || replay.toolCallId === '' ? `tc_${block.id.replaceAll('blk_', '')}` : replay.toolCallId;
  const result = meta?.toolResults?.find(value => value.blockId === block.id || value.toolCallId === id);
  const { wire, toolRoundId, budgetedOutput } = decodeToolBlockReplay(replay?.llmContent);
  // Legacy catalogs have no stored view. Keep their original budget behavior.
  const unreadable = replay?.llmContent != null && !wire && !toolRoundId && budgetedOutput === undefined;
  const output = unreadable ? { requiresReread: true }
    : budgetedOutput !== undefined ? budgetedOutput : block.toolName === 'builtin-load_skills'
    ? applyToolResultBudget((block.toolOutput ?? null) as AgentJson, DEFAULT_TOOL_RESULT_CHAR_BUDGET)
    : block.toolOutput ?? null;
  return toolPair(id, block.toolName ?? '', block.toolInput ?? null, output,
    block.status === 'success', block.error ?? null, replay?.roundText ?? '',
    replayReasoning ? result?.reasoningContent ?? entryThinking : null, replayReasoning ? result?.thoughtSignature ?? null : null,
    replayReasoning ? meta?.responseReasoningItems?.[id] : undefined, block.id, wire, toolRoundId);
}

export function allToolResultsToMessages(results: readonly ToolResultInfo[], roundTexts: ReadonlyMap<string, string>,
  reasoningItems: ReadonlyMap<string, unknown>, wireReplays?: ReadonlyMap<string, WireToolReplayEnvelope>,
  toolRoundIds?: ReadonlyMap<string, string>): LegacyChatMessage[] {
  return results.flatMap(result => toolPair(result.toolCallId ?? '', result.toolName, result.input, result.output,
    result.success, result.error ?? null, result.toolCallId == null ? '' : roundTexts.get(result.toolCallId) ?? '',
    result.reasoningContent ?? null, result.thoughtSignature ?? null,
    result.toolCallId == null ? undefined : reasoningItems.get(result.toolCallId), result.blockId ?? null,
    result.toolCallId == null ? null : wireReplays?.get(result.toolCallId) ?? null,
    result.toolCallId == null ? null : toolRoundIds?.get(result.toolCallId) ?? null));
}

export function activeVariantArtifactsByUser(messages: readonly ChatMessage[]): Map<string, CanonicalContentPart[]> {
  const result = new Map<string, CanonicalContentPart[]>();
  for (let i = 0; i + 1 < messages.length; i++) {
    const user = messages[i]!, assistant = messages[i + 1]!;
    if (user.role !== 'user' || assistant.role !== 'assistant') continue;
    const artifacts = assistant.variants?.find(v => v.id === assistant.activeVariantId)?.meta?.canonicalArtifacts;
    if (artifacts?.length) result.set(user.id, structuredClone(artifacts));
  }
  return result;
}

export function canonicalContentForHistory(message: ChatMessage, artifacts?: CanonicalContentPart[]): CanonicalContentPart[] | null {
  let canonical = structuredClone(message._meta?.canonicalContent ?? []);
  if (artifacts !== undefined) canonical = [...canonical.filter(part => part.type !== 'derived_artifact_ref'), ...structuredClone(artifacts)];
  return canonical.length ? canonical : null;
}

type Log = { warn(message: string): void };
export function validateToolChain(messages: readonly LegacyChatMessage[], logger?: Log): boolean {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.tool_call != null) pending.add(message.tool_call.id);
    if (message.tool_result != null) {
      if (!pending.delete(message.tool_result.call_id)) {
        logger?.warn(`[ChatV2::pipeline] Invalid tool chain detected: unexpected, out-of-order, or duplicate tool result for call_id ${JSON.stringify(message.tool_result.call_id)}`);
        return false;
      }
    }
  }
  if (pending.size) {
    logger?.warn(`[ChatV2::pipeline] Incomplete tool chain detected: ${pending.size} pending call(s): ${JSON.stringify([...pending])}`);
  }
  return pending.size === 0;
}

export function repairToolChain(messages: LegacyChatMessage[], logger?: Log): LegacyChatMessage[] {
  const pendingCalls = new Map<string, LegacyChatMessage>();
  const kept: LegacyChatMessage[] = [];
  let dropped = 0;
  for (const message of messages) {
    if (message.tool_call != null) {
      pendingCalls.set(message.tool_call.id, message);
    }
    if (message.tool_result != null) {
      if (!pendingCalls.delete(message.tool_result.call_id)) {
        if (message.tool_call == null) {
          dropped++;
          continue;
        }
        message.tool_result = null;
        dropped++;
      }
    }
    kept.push(message);
  }
  messages.splice(0, messages.length, ...kept);
  const dangling = [...pendingCalls.keys()];
  let synthesized = 0;
  for (const [id, callMessage] of pendingCalls) {
    const index = messages.indexOf(callMessage);
    if (index < 0) continue;
    let at = index + 1;
    while (at < messages.length && messages[at]!.tool_result != null) at++;
    const placeholder = 'Error: tool result unavailable (execution was interrupted before a result was recorded)';
    const message = historyMessage('tool', placeholder);
    message.tool_result = { call_id: id, ok: false, error: placeholder, error_details: null, data_json: null, usage: null, citations: null };
    messages.splice(at, 0, message);
    synthesized++;
  }
  if (dropped || synthesized) {
    logger?.warn(`[ChatV2::pipeline] Repaired broken tool chain: dropped ${dropped} orphan/out-of-order/duplicate tool result(s), synthesized ${synthesized} placeholder result(s) for dangling call(s): ${JSON.stringify(dangling)}`);
  }
  return messages;
}
