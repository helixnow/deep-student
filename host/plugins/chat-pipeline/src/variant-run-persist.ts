/** The variant pipeline's writes: multi_variant.rs:3297 save_multi_variant_results and
 * :3193 update_variant_after_retry.
 */
import {
  ChatV2Error, variantRetryResult, type CanonicalContentPart, type ChatMessage, type ChatV2Emitter, type ContextSnapshot,
  type SharedContext, type Variant,
} from '../../chat/api.ts';
import type { PipelineContext } from './pipeline-context.ts';
import type { PersistenceBlock } from './persistence-port.ts';
import { encodeToolBlockReplay } from './deferred-tool-contracts.ts';
import { buildReplaySkillPayloadSnapshot } from './persistence.ts';
import { errorMessage } from './tool-loop.ts';
import { StorageError, type SqlExecutor } from '../../../platform/storage/api.ts';
import type { VariantDependencies, VariantExecution } from './variant-run-ports.ts';

type PersistDeps = Pick<VariantDependencies,
  'owner' | 'log' | 'connection' | 'incrementResourceRefsWithinSave'>;

export type VariantReservation = variantRetryResult.Reservation;

function transaction<T>(deps: PersistDeps, fn: (tx: SqlExecutor) => T, behavior: 'deferred' | 'immediate' = 'immediate'): T {
  try { return deps.connection().transaction(fn, { behavior }); }
  catch (error) {
    if (error instanceof StorageError) throw new ChatV2Error('Database', error.message);
    throw error;
  }
}

/** The version records cancellation. Text received before Stop remains readable. */
function variantBlocks(ctx: VariantExecution, messageId: string): PersistenceBlock[] {
  const blocks = ctx.getInterleavedBlocks();
  for (const block of blocks) {
    block.messageId = messageId;
    if (block.type !== 'content') continue;
    const status = ctx.status();
    block.status = status === 'success' || status === 'cancelled' ? 'success' : status === 'error' ? 'error' : 'running';
    const error = ctx.error();
    if (error === null) delete block.error; else block.error = error;
  }
  return blocks;
}

/** Capture the command's existing reservation before the first await. */
export function captureRetry(deps: PersistDeps, sessionId: string, messageId: string,
  ids: readonly string[], direct = false): VariantReservation {
  return transaction(deps, tx => variantRetryResult.capture(tx, sessionId, messageId, ids, { direct }), 'deferred');
}

/** Keep terminal events in completion order while results are written in request
 * order. A scoped Stop can replace an unpublished result without moving it. */
export function variantEndQueue(deps: PersistDeps, emitter: ChatV2Emitter) {
  const pending = new Map<string, Pick<Variant, 'status' | 'error' | 'usage'>>();
  const record: ChatV2Emitter['emitVariantEnd'] = (id, status, error, usage) => {
    pending.set(id, { status, error, usage });
  };
  function publish() {
    for (const [id, end] of pending) emitter.emitVariantEnd(id, end.status, end.error, end.usage);
    pending.clear();
  }
  function settle(reserved: VariantReservation | null, cause: unknown, cancelled: boolean,
    writeErrors?: ReadonlyMap<string, unknown>) {
    if (!reserved?.versions.size) return;
    const groups = new Map<string | null, Map<string, string>>();
    for (const [id, identity] of reserved.versions) {
      const end = pending.get(id);
      const error = cancelled || end?.status === 'cancelled' ? null : errorMessage(writeErrors?.get(id) ?? cause);
      const versions = groups.get(error) ?? new Map<string, string>();
      versions.set(id, identity);
      groups.set(error, versions);
      if (end) {
        end.status = error === null ? 'cancelled' : 'error';
        end.error = error;
      }
    }
    // A scoped Stop remains local even when a sibling's write rolls back.
    // A second write failure must never release a speculative success event.
    for (const [error, versions] of groups) {
      try {
        try {
          transaction(deps, tx => variantRetryResult.settle(tx, { ...reserved, versions }, error));
        } catch (orderError) {
          if (![...versions.keys()].some(id => (reserved.tools.get(id)?.size ?? 0) > 1)) throw orderError;
          // Storage may have rolled back the entire transaction. Reload the
          // original identities under a fresh lock before marking them done.
          transaction(deps, tx => variantRetryResult.settle(tx, { ...reserved, versions, tools: new Map() }, error));
          deps.log.warn('[ChatV2::pipeline] Failed to restore tool call order during settlement');
        }
      } catch (saveError) {
        deps.log.warn(`[ChatV2::pipeline] Failed to settle variants after error: ${errorMessage(saveError)}`);
      }
    }
  }
  return { record, publish, settle };
}

function writeBlocks(owner: PersistDeps['owner'], tx: SqlExecutor, messageId: string, blocks: PersistenceBlock[]): void {
  if (!blocks.length) return;
  const ids = blocks.map(b => b.id);
  variantRetryResult.checkNewBlocks(tx, ids);
  for (const block of blocks) owner.createBlockWithConn(tx, block);
  variantRetryResult.checkSavedBlocks(tx, messageId, ids);
}

/** Only the receipts verified by this variant's commit can receive a model view. */
function persistToolViews(owner: PersistDeps['owner'], tx: SqlExecutor, reserved: VariantReservation, ctx: VariantExecution) {
  const receipts = reserved.tools.get(ctx.variantId());
  for (const [id, view] of ctx.budgetedToolViews ?? []) {
    const receipt = receipts?.get(id);
    // Only a verified provisional guard can be cleared. Explicit null is a
    // real model result and is encoded as such.
    if (!receipt || (view.output === undefined && !receipt.pending)) continue;
    owner.updateBlockReplayWithConn(tx, id, { toolCallId: view.toolCallId, roundText: null,
      llmContent: encodeToolBlockReplay(null, null, view.output) });
  }
}

/** Persist the question exactly once. Rebuilding it at completion would
 * overwrite edits, change its ordering and recreate a deleted question. */
export function reserveParallel(deps: PersistDeps, skeleton: ChatMessage, prior: VariantReservation | null,
  userMessageId: string, content: string, options: PipelineContext['options'], contextSnapshot: ContextSnapshot,
  canonicalContent: CanonicalContentPart[], checkEdit?: (tx: SqlExecutor, replyId: string) => void): VariantReservation {
  const { sessionId, id, variants } = skeleton;
  if (!variants?.length) throw new ChatV2Error('Validation', 'No models were selected for this reply.');
  if (id === userMessageId) throw new ChatV2Error('Validation', 'The question and reply must have different message IDs.');
  return transaction(deps, tx => {
    if (prior) return variantRetryResult.append(tx, prior, variants.slice(1));
    variantRetryResult.checkNewMessage(tx, sessionId, id);
    if (!options.skipUserMessageSave) {
      variantRetryResult.checkNewMessage(tx, sessionId, userMessageId);
      const user = deps.owner.buildUserMessage({ id: userMessageId, sessionId, content, attachments: [],
        contextSnapshot, canonicalContent, executionSnapshot: null, timestamp: skeleton.timestamp });
      if (options.userMessageOrigin != null) {
        user.message._meta ??= {};
        user.message._meta.inboundOrigin = structuredClone(options.userMessageOrigin);
      }
      deps.owner.createMessageWithConn(tx, user.message);
      writeBlocks(deps.owner, tx, userMessageId, [user.block]);
    }
    deps.owner.createMessageWithConn(tx, skeleton);
    checkEdit?.(tx, id);
    return variantRetryResult.capture(tx, sessionId, id, variants.map(v => v.id),
      options.skipUserMessageSave ? {} : { freshUserId: userMessageId });
  });
}

/** multi_variant.rs:3297 save_multi_variant_results — one IMMEDIATE transaction. */
export function saveMultiVariantResults(deps: PersistDeps, reserved: VariantReservation,
  options: PipelineContext['options'], shared: SharedContext, contexts: readonly VariantExecution[],
  active: string | null, snapshot: ContextSnapshot | null): void {
  const { owner, log } = deps;
  const { sessionId, messageId: assistantMessageId } = reserved;
  const now = Date.now();
  try {
    transaction(deps, tx => {
      const ids: string[] = [];
      const pending: PersistenceBlock[] = [];
      let index = 0;
      const retrieval = (blockId: string | null | undefined, sources: unknown[] | null | undefined, type: string) => {
        if (blockId == null || sources == null || sources.length === 0) return;
        pending.push({ id: blockId, messageId: assistantMessageId, type, status: 'success', toolOutput: { sources },
          startedAt: now, endedAt: now, firstChunkAt: now, blockIndex: index++ });
        ids.push(blockId);
      };
      retrieval(shared.ragBlockId, shared.ragSources, 'rag');
      retrieval(shared.memoryBlockId, shared.memorySources, 'memory');
      retrieval(shared.webSearchBlockId, shared.webSearchSources, 'web_search');
      log.debug(`[ChatV2::pipeline] Multi-variant retrieval blocks saved: ${index} blocks`);
      const variants: Variant[] = [];
      for (const ctx of contexts) {
        for (const block of variantBlocks(ctx, assistantMessageId)) {
          ids.push(block.id);
          pending.push(block);
        }
        variants.push(ctx.toVariant());
        log.debug(`[ChatV2::pipeline] Saved blocks for variant ${ctx.variantId()}: status=${ctx.status()}`);
      }
      const hasSources = [shared.ragSources, shared.memorySources, shared.graphSources, shared.webSearchSources,
        shared.multimodalSources].some(list => (list?.length ?? 0) > 0);
      const runtime = buildReplaySkillPayloadSnapshot(options);
      const assistant: ChatMessage = { id: assistantMessageId, sessionId, role: 'assistant', blockIds: ids, timestamp: now,
        _meta: { chatParams: { temperature: options.temperature ?? null, maxTokens: options.maxTokens ?? null,
          enableThinking: options.enableThinking ?? null, reasoningEffort: options.reasoningEffort ?? null,
          thinkingBudget: options.thinkingBudget ?? null, multiVariantMode: true },
        ...(hasSources ? { sources: { rag: shared.ragSources ?? null, memory: shared.memorySources ?? null,
          graph: shared.graphSources ?? null, webSearch: shared.webSearchSources ?? null, multimodal: shared.multimodalSources ?? null } } : {}),
        ...(snapshot === null ? {} : { contextSnapshot: snapshot }),
        ...(runtime === null ? {} : { skillRuntimeBefore: runtime, skillRuntimeAfter: runtime }) },
        activeVariantId: active, variants, sharedContext: structuredClone(shared) };
      variantRetryResult.commit(tx, reserved, variants, ids, active, assistant);
      writeBlocks(owner, tx, assistantMessageId, pending);
      for (const ctx of contexts) persistToolViews(owner, tx, reserved, ctx);
    });
  } catch (error) {
    log.warn(`[ChatV2::pipeline] Multi-variant save rolled back: ${errorMessage(error)}`);
    throw error instanceof ChatV2Error ? error : new ChatV2Error('Database', errorMessage(error));
  }
  log.info(`[ChatV2::pipeline] Multi-variant results saved: assistant_msg=${assistantMessageId}, variants=${contexts.length}`);
  // The VFS connection is independent. A rolled-back chat transaction must not leak references.
  if (snapshot !== null && ((snapshot.userRefs?.length ?? 0) + (snapshot.retrievalRefs?.length ?? 0)) > 0) {
    deps.incrementResourceRefsWithinSave([...(snapshot.userRefs ?? []), ...(snapshot.retrievalRefs ?? [])].map(ref => ref.resourceId));
  }
}

/** multi_variant.rs:3193 update_variant_after_retry */
export function updateVariantAfterRetry(deps: PersistDeps, messageId: string, ctx: VariantExecution,
  reservation?: VariantReservation): void {
  const sessionId = ctx.emitter().sessionId();
  if (ctx.messageId() !== messageId || (reservation && (reservation.sessionId !== sessionId || reservation.messageId !== messageId))) {
    throw new ChatV2Error('MessageNotFound', messageId);
  }
  const result = ctx.toVariant();
  const blocks = variantBlocks(ctx, messageId);
  const selected = transaction(deps, tx => {
    const reserved = reservation ?? variantRetryResult.capture(tx, sessionId, messageId, [result.id]);
    const activate = result.status === 'success' && (reservation || !reserved.activeId || reserved.activeId === result.id)
      ? result.id : null;
    const applied = variantRetryResult.commit(tx, reserved, [result], blocks.map(b => b.id), activate);
    writeBlocks(deps.owner, tx, messageId, blocks);
    persistToolViews(deps.owner, tx, reserved, ctx);
    return applied;
  });
  // A later batch failure can settle only the reservations still outstanding.
  reservation?.versions.delete(result.id);
  // The next batch member may follow this selection, never one made by another writer.
  if (selected && reservation) reservation.activeId = result.id;
  deps.log.debug(`[ChatV2::pipeline] Updated variant after retry: variant=${result.id}, blocks=${blocks.length}`);
}
