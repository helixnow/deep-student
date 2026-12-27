/** persistence.rs:860–1549. Transaction/ordering belongs to L03; all chat writes use L04 ports. */
import type { Context } from '@deepseek-ai/cordis';
import { ChatV2Error, GoalRuntime, streamingRetry, type ChatMessage, type MessageMeta, type MessageBlock } from '../../chat/api.ts';
import type { AsyncTransaction, DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { utf8ByteLength } from '../../../platform/util/index.ts';
import type { PipelineContext } from './pipeline-context.ts';
import type { PersistenceBlock, PipelineFinalStore, PipelinePostCommitEffects } from './persistence-port.ts';
import { existingUserContentBlockId, persistReplaySidecar } from './replay-persistence.ts';
import { retryWrite, saveRetry } from './incremental-persistence.ts';
import { buildReplaySkillPayloadSnapshot } from './persistence.ts';
import { isConfigIdFormat } from './constants.ts';
import { toWireTokenUsage } from './token-usage.ts';
import { cloneAgentJson } from '../../../kernel/agent-api.ts';

type Log = Pick<Context['logger'], 'debug' | 'info' | 'warn' | 'error'>;
const text = (error: unknown) => error instanceof Error ? error.message : String(error);
const debugError = (error: unknown) => error instanceof ChatV2Error
  ? `${error.kind}${error.data === undefined ? '' : `(${JSON.stringify(error.data)})`}` : JSON.stringify(text(error));
const blockId = () => `blk_${globalThis.crypto.randomUUID()}`;

/** pipeline.rs:495 differs from context.rs static mapping; preserve the final-save branch. */
function savedToolType(tool: string): string {
  const name = tool.replace(/^(?:builtin-|mcp_)/, '');
  if (name.startsWith('workbench_') || ['note_append', 'note_replace', 'note_set', 'mindmap_edit_nodes'].includes(name)) return 'workbench_ops';
  switch (name) {
    case 'rag_search': case 'multimodal_search': case 'unified_search': return 'rag';
    case 'memory_search': return 'memory';
    case 'web_search': return 'web_search';
    case 'insight_recall': return 'insight_recall';
    case 'graph_search': return 'graph';
    case 'image_generate': return 'image_gen';
    case 'render_generative_ui': return 'generative_ui';
    case 'ask_user': return 'ask_user';
    default: return 'mcp_tool';
  }
}

export interface SaveResultsOptions {
  readonly skipAutoMemoryExtraction?: boolean;
}

export class PipelineFinalPersistence {
  private readonly connection: () => DatabaseHandle;
  private readonly store: PipelineFinalStore;
  private readonly effects: PipelinePostCommitEffects;
  private readonly log: Log;
  constructor(connection: () => DatabaseHandle, store: PipelineFinalStore, effects: PipelinePostCommitEffects, log: Log) {
    this.connection = connection; this.store = store; this.effects = effects; this.log = log;
  }

  async saveResults(ctx: PipelineContext, options?: SaveResultsOptions): Promise<void> {
    this.log.debug(`[ChatV2::pipeline] Saving results for session=${ctx.sessionId}`);
    const db = this.connection();
    let tx: AsyncTransaction;
    try { tx = await db.begin({ behavior: 'immediate' }); }
    catch (error) {
      this.log.error(`[ChatV2::pipeline] Failed to begin transaction for save_results: ${text(error)}`);
      throw new ChatV2Error('Database', `Failed to begin transaction: ${text(error)}`);
    }
    let retry: ReturnType<typeof retryWrite>;
    let settled = false;
    try {
      // The owner may have changed while waiting for the immediate transaction.
      if (!GoalRuntime.replyCurrent(ctx.cancellationToken?.(), tx)) throw new ChatV2Error('Cancelled');
      retry = retryWrite(tx, ctx);
      if (retry) {
        if (retry.failed && (ctx.failed || ctx.aborted)) {
          streamingRetry.settle(tx, retry.checkpoint, ctx.aborted ? null : ctx.terminalError ?? 'Could not save the reply.');
          settled = true;
        } else if (!retry.committed) {
          const blocks = this.collectBlocks(ctx);
          const direct = !ctx.options.skipUserMessageSave && !ctx.intermediateSaveCommitted && !ctx.toolResults.length
            ? streamingRetry.directTurn(tx, retry.checkpoint, blocks) : undefined;
          if (direct) this.saveInner(tx, ctx, { ...direct, blocks });
          else {
            const { meta, resolvedVariantStatus } = this.resultMeta(ctx);
            saveRetry(tx, this.store, ctx, retry, blocks, {
              meta, status: resolvedVariantStatus, ...(ctx.failed && !ctx.aborted && ctx.terminalError ? { error: ctx.terminalError } : {}),
            });
          }
        }
      } else this.saveInner(tx, ctx);
    } catch (error) {
      try { await tx.rollback(); this.log.warn(`[ChatV2::pipeline] Transaction rolled back for session=${ctx.sessionId}: ${debugError(error)}`); }
      catch (rollback) { this.log.error(`[ChatV2::pipeline] Failed to rollback transaction: ${text(rollback)} (original error: ${debugError(error)})`); }
      this.afterRollback(db, ctx, retry);
      throw error;
    }
    try { await tx.commit(); }
    catch (error) {
      this.log.error(`[ChatV2::pipeline] Failed to commit transaction: ${text(error)}`);
      if (tx.active) {
        try { await tx.rollback(); }
        catch (rollback) { this.log.error(`[ChatV2::pipeline] Rollback after COMMIT failure: ${text(rollback)}`); }
      }
      this.afterRollback(db, ctx, retry);
      throw new ChatV2Error('Database', `Failed to commit transaction: ${text(error)}`);
    }
    if (retry?.committed) return;
    if (retry) retry.committed = true;
    if (settled) return;
    this.log.debug(`[ChatV2::pipeline] Transaction committed for session=${ctx.sessionId}`);
    const ids = [...ctx.contextSnapshot.userRefs, ...ctx.contextSnapshot.retrievalRefs].map(ref => ref.resourceId);
    if (ids.length) {
      await this.effects.incrementResourceRefs(ids);
      this.log.debug(`[ChatV2::pipeline] Incremented refs for ${ids.length} resources after message save`);
    }
    if (!options?.skipAutoMemoryExtraction && !ctx.cancellationToken?.()?.aborted) {
      this.effects.triggerAutoMemoryExtraction(ctx);
    }
    this.effects.onTurnCommitted(ctx);
  }

  private afterRollback(db: DatabaseHandle, ctx: PipelineContext, retry: ReturnType<typeof retryWrite>): void {
    if (!retry || retry.committed) return;
    retry.failed = true;
    // execute() already handles a failed normal save by requesting a partial
    // save. If the partial save itself failed there is no further callback.
    if (!ctx.failed && !ctx.aborted) return;
    try {
      db.transaction(tx => streamingRetry.settle(tx, retry.checkpoint,
        ctx.aborted ? null : ctx.terminalError ?? 'Could not save the reply.'), { behavior: 'immediate' });
      retry.committed = true;
    } catch (error) {
      this.log.warn(`[ChatV2::pipeline] Could not settle retry after rollback: ${debugError(error)}`);
    }
  }

  private collectBlocks(ctx: PipelineContext): PersistenceBlock[] {
    const now = Date.now(), start = now - ctx.elapsedMs();
    const blocks: PersistenceBlock[] = [];
    const append = (block: MessageBlock) => { blocks.push({ ...cloneAgentJson(block), blockIndex: blocks.length }); };
    const retrievals = () => {
      for (const [key, type] of [['rag', 'rag'], ['memory', 'memory'], ['webSearch', 'web_search']] as const) {
        const sources = ctx.retrievedSources[key];
        if (!sources?.length) continue;
        append({ id: ctx.streamingRetrievalBlockIds.get(type) ?? blockId(), messageId: ctx.assistantMessageId,
          type, status: 'success', toolOutput: { sources: structuredClone(sources) }, startedAt: start, endedAt: now, firstChunkAt: start });
      }
    };
    if (ctx.interleavedBlockIds.length) {
      this.log.info(`[ChatV2::pipeline] Using interleaved blocks for save: count=${ctx.interleavedBlockIds.length}`);
      retrievals(); ctx.interleavedBlocks.forEach(append);
      return blocks;
    }
    if (ctx.generatedBlocks.length) {
      ctx.generatedBlocks.filter(b => b.type === 'thinking').forEach(append);
      retrievals(); ctx.generatedBlocks.filter(b => b.type !== 'thinking').forEach(append);
    } else if (ctx.finalContent !== '' || (ctx.finalReasoning != null && ctx.finalReasoning !== '')) {
      this.log.info(`[ChatV2::pipeline] save_results priority 3: final_content_len=${utf8ByteLength(ctx.finalContent)}, final_reasoning=${ctx.finalReasoning == null ? 'None' : `Some("${utf8ByteLength(ctx.finalReasoning)}chars")`}`);
      const hasContent = ctx.finalContent !== '';
      const hasReasoning = ctx.finalReasoning != null && ctx.finalReasoning !== '';
      const isFailedPartial = ctx.failed && !ctx.aborted;
      const terminalErrorField = isFailedPartial && ctx.terminalError ? { error: ctx.terminalError } : {};
      if (hasReasoning) {
        const thinkingFailed = isFailedPartial && !hasContent;
        append({
          id: ctx.streamingThinkingBlockId ?? blockId(),
          messageId: ctx.assistantMessageId,
          type: 'thinking',
          status: thinkingFailed ? 'error' : 'success',
          content: ctx.finalReasoning!,
          ...(thinkingFailed ? terminalErrorField : {}),
          startedAt: start,
          endedAt: now,
          firstChunkAt: start,
        });
      }
      retrievals();
      if (hasContent) {
        append({
          id: ctx.streamingContentBlockId ?? blockId(),
          messageId: ctx.assistantMessageId,
          type: 'content',
          status: isFailedPartial ? 'error' : 'success',
          content: ctx.finalContent,
          ...terminalErrorField,
          startedAt: start,
          endedAt: now,
          firstChunkAt: start,
        });
      }
    }
    for (const result of ctx.toolResults) {
      const startedAt = now - (result.durationMs ?? 0);
      append({ id: result.blockId ?? blockId(), messageId: ctx.assistantMessageId, type: savedToolType(result.toolName),
        status: result.success ? 'success' : 'error', toolName: result.toolName, toolInput: result.input,
        toolOutput: result.output, ...(result.success || result.error == null ? {} : { error: result.error }),
        startedAt, endedAt: now, firstChunkAt: startedAt });
    }
    return blocks;
  }

  private resultMeta(ctx: PipelineContext, existingMessage?: ChatMessage | null) {
    const options = ctx.options;
    const chatParams: Record<string, unknown> = {};
    for (const key of ['modelId', 'temperature', 'contextLimit', 'maxTokens', 'enableThinking', 'reasoningEffort', 'thinkingBudget', 'disableTools', 'model2OverrideId'] as const) {
      chatParams[key] = options[key] ?? null;
    }
    const model = ctx.modelDisplayName ?? [options.model2OverrideId, options.modelId].find(id => id != null && !isConfigIdFormat(id));
    const skillSnapshot = buildReplaySkillPayloadSnapshot(options);
    const anchors = options.skillInjectionAnchors;
    const previousMeta = options.isContinue === true ? { ...existingMessage?._meta } : {};
    delete previousMeta.stoppedByUser;
    delete previousMeta.terminalError;
    const previousParams = previousMeta.chatParams as { roundTimings?: unknown } | null | undefined;
    if (ctx.roundTimings.length) {
      chatParams.roundTimings = [...(Array.isArray(previousParams?.roundTimings) ? previousParams.roundTimings : []), ...ctx.roundTimings];
    }
    const meta = {
      ...previousMeta,
      ...(model == null ? {} : { modelId: model }),
      ...(ctx.executionSnapshot === null ? {} : { executionSnapshot: structuredClone(ctx.executionSnapshot) }),
      chatParams, usage: toWireTokenUsage(ctx.tokenUsage),
      ...([ctx.retrievedSources.rag, ctx.retrievedSources.memory, ctx.retrievedSources.webSearch].some(v => v != null)
        ? { sources: structuredClone(ctx.retrievedSources) } : {}),
      ...(ctx.toolResults.length ? { toolResults: [...(previousMeta.toolResults ?? []), ...cloneAgentJson(ctx.toolResults)] } : {}),
      ...(ctx.contextSnapshot.userRefs.length || ctx.contextSnapshot.retrievalRefs.length ? { contextSnapshot: structuredClone(ctx.contextSnapshot) } : {}),
      ...(skillSnapshot === null ? {} : { skillRuntimeBefore: structuredClone(skillSnapshot), skillRuntimeAfter: structuredClone(skillSnapshot) }),
      ...(ctx.responseReasoningByToolCallId.size ? { responseReasoningItems: { ...previousMeta.responseReasoningItems, ...Object.fromEntries(ctx.responseReasoningByToolCallId) } } : {}),
      ...(anchors != null && ((anchors.turnSkillIds?.length ?? 0) || (anchors.toolAnchored?.length ?? 0)) ? { skillInjectionAnchors: structuredClone(anchors) } : {}),
      ...(ctx.responseWebSearchItems.length ? { openai_responses_web_search_items: structuredClone(ctx.responseWebSearchItems) } : {}),
      ...(ctx.aborted ? { stoppedByUser: true } : {}),
      ...(ctx.failed && !ctx.aborted && ctx.terminalError ? { terminalError: ctx.terminalError } : {}),
    } as MessageMeta;
    const resolvedVariantStatus = (ctx.aborted ? 'cancelled' : ctx.failed ? 'error' : 'success') as NonNullable<ChatMessage['variants']>[number]['status'];
    return { meta, model, skillSnapshot, resolvedVariantStatus };
  }

  private saveInner(conn: SqlExecutor, ctx: PipelineContext, direct?: {
    userTime: number; assistantTime: number; blocks: PersistenceBlock[];
  }): void {
    let userBlock: string | null;
    if (!(ctx.options.skipUserMessageSave ?? false)) {
      const user = this.store.buildUserMessage({ id: ctx.userMessageId, sessionId: ctx.sessionId, content: ctx.userContent,
        attachments: structuredClone(ctx.attachments), contextSnapshot: structuredClone(ctx.contextSnapshot),
        canonicalContent: structuredClone(ctx.canonicalContent), executionSnapshot: structuredClone(ctx.executionSnapshot), timestamp: direct?.userTime ?? Date.now() });
      if (ctx.options.userMessageOrigin != null) { user.message._meta ??= {}; user.message._meta.inboundOrigin = structuredClone(ctx.options.userMessageOrigin); }
      // A model selection error can precede the normal early reservation.
      if (!direct && ctx.options.streamGeneration != null) {
        streamingRetry.checkNewTurn(conn, ctx.sessionId, ctx.assistantMessageId, ctx.userMessageId, user.block.id);
      }
      this.store.createMessageWithConn(conn, user.message); this.store.createBlockWithConn(conn, user.block);
      userBlock = user.block.id;
      this.log.debug(`[ChatV2::pipeline] Saved user message: id=${ctx.userMessageId}, content_len=${utf8ByteLength(ctx.userContent)}`);
    } else {
      userBlock = existingUserContentBlockId(conn, (c, id) => this.store.getMessageBlocksWithConn(c, id), ctx.userMessageId);
      this.log.debug(`[ChatV2::pipeline] Skipped user message save (skip_user_message_save=true): id=${ctx.userMessageId}, existing_content_block=${userBlock === null ? 'None' : `Some(${JSON.stringify(userBlock)})`}`);
    }
    const options = ctx.options;
    const targetVariantId = options.targetVariantId ?? null;
    const isVariantOrSkipUpdate = targetVariantId !== null || (options.skipAssistantMessageSave ?? false);
    const existingMessage = isVariantOrSkipUpdate
      ? (() => {
          try { return this.store.getMessageWithConn(conn, ctx.assistantMessageId); }
          catch (error) {
            this.log.warn(`[ChatV2::pipeline] Failed to read existing assistant message during final save (id=${ctx.assistantMessageId}): ${debugError(error)}`);
            return null;
          }
        })()
      : null;
    const blocks = direct?.blocks ?? this.collectBlocks(ctx);
    streamingRetry.checkToolOwners(conn, ctx.assistantMessageId, blocks);
    const ids = blocks.map(b => b.id);
    const siblingVariantBlockIds = new Set(
      targetVariantId !== null && existingMessage
        ? (existingMessage.variants && existingMessage.variants.length > 0
            ? existingMessage.variants.filter(v => v.id !== targetVariantId).flatMap(v => v.blockIds)
            : existingMessage.blockIds.filter(id => !ids.includes(id)))
        : [],
    );
    const preserved = this.store.getMessageBlocksWithConn(conn, ctx.assistantMessageId)
      .filter(b => b.type === 'anki_cards' && !siblingVariantBlockIds.has(b.id));
    const preservedIds = new Set(preserved.map(b => b.id));
    const existingIds = existingMessage?.blockIds
      ?? (() => {
        try { return this.store.getMessageWithConn(conn, ctx.assistantMessageId)?.blockIds ?? []; }
        catch { return []; } // Rust optional query/JSON errors ignored at persistence.rs:1301–1325.
      })();
    const originalIds = options.isContinue === true
      ? existingMessage?.variants?.find(variant => variant.id === targetVariantId)?.blockIds ?? existingIds
      : existingIds;
    const continuedIds: string[] = [];
    for (const id of originalIds) {
      if (preservedIds.has(id) || siblingVariantBlockIds.has(id) || ids.includes(id)) continue;
      this.log.info(`[ChatV2::pipeline] Preserving existing block_id: ${id}`);
      if (options.isContinue === true) continuedIds.push(id);
      else ids.push(id);
    }
    ids.unshift(...continuedIds);
    for (const block of preserved.filter(b => !ids.includes(b.id)).sort((a, b) => a.blockIndex - b.blockIndex)) {
      if (!ids.includes(block.id)) ids.splice(Math.min(block.blockIndex, ids.length), 0, block.id);
    }
    const positions = new Map(ids.map((id, index) => [id, index]));
    const { meta, model, skillSnapshot, resolvedVariantStatus } = this.resultMeta(ctx, existingMessage);
    const buildUpdatedTargetVariant = (
      base?: NonNullable<ChatMessage['variants']>[number],
    ): NonNullable<ChatMessage['variants']>[number] => ({
      ...(base ?? {
        id: targetVariantId!,
        modelId: model ?? existingMessage?.variants?.at(-1)?.modelId ?? existingMessage?._meta?.modelId ?? 'default',
        createdAt: Date.now(),
      }),
      blockIds: [...ids],
      status: resolvedVariantStatus,
      ...(model == null ? {} : { modelId: model }),
      usage: toWireTokenUsage(ctx.tokenUsage),
      meta: {
        ...(base?.meta ?? {}),
        ...(ctx.executionSnapshot === null ? {} : { executionSnapshot: structuredClone(ctx.executionSnapshot) }),
        ...(skillSnapshot === null ? {} : { skillRuntimeBefore: structuredClone(skillSnapshot), skillRuntimeAfter: structuredClone(skillSnapshot) }),
        versioned: true,
      },
    });
    const targetVariants = targetVariantId !== null
      ? (existingMessage?.variants?.some(v => v.id === targetVariantId)
          ? existingMessage.variants.map(variant => (variant.id !== targetVariantId
              ? { ...variant, meta: { ...(variant.meta ?? {}), versioned: true } }
              : buildUpdatedTargetVariant(variant)))
          : existingMessage?.variants && existingMessage.variants.length > 0
            ? [
                ...existingMessage.variants.map(variant => ({
                  ...variant,
                  meta: { ...(variant.meta ?? {}), versioned: true },
                })),
                buildUpdatedTargetVariant(),
              ]
            : [
                ...(existingMessage
                  ? (() => {
                      const priorV1Blocks = existingMessage.blockIds.filter(id => !ids.includes(id));
                      return priorV1Blocks.length > 0
                        ? [{
                            id: `var_v1_${ctx.assistantMessageId}`,
                            modelId: existingMessage._meta?.modelId ?? 'default',
                            blockIds: priorV1Blocks,
                            status: (existingMessage._meta?.stoppedByUser
                              ? 'cancelled'
                              : existingMessage._meta?.terminalError
                                ? 'error'
                                : 'success') as NonNullable<ChatMessage['variants']>[number]['status'],
                            ...(existingMessage._meta?.usage ? { usage: toWireTokenUsage(existingMessage._meta.usage) } : {}),
                            createdAt: existingMessage.timestamp,
                            meta: {
                              ...(existingMessage._meta?.executionSnapshot ? { executionSnapshot: structuredClone(existingMessage._meta.executionSnapshot) } : {}),
                              ...(existingMessage._meta?.skillSnapshotBefore ? { skillSnapshotBefore: structuredClone(existingMessage._meta.skillSnapshotBefore) } : {}),
                              ...(existingMessage._meta?.skillSnapshotAfter ? { skillSnapshotAfter: structuredClone(existingMessage._meta.skillSnapshotAfter) } : {}),
                              ...(existingMessage._meta?.skillRuntimeBefore ? { skillRuntimeBefore: structuredClone(existingMessage._meta.skillRuntimeBefore) } : {}),
                              ...(existingMessage._meta?.skillRuntimeAfter ? { skillRuntimeAfter: structuredClone(existingMessage._meta.skillRuntimeAfter) } : {}),
                              versioned: true,
                            },
                          }]
                        : [];
                    })()
                  : []),
                buildUpdatedTargetVariant(),
              ])
      : null;
    const preservedVariants = targetVariants ?? existingMessage?.variants;
    const preservedActiveVariantId = targetVariantId ?? existingMessage?.activeVariantId;
    const message: ChatMessage = {
      ...(existingMessage?.persistentStableId !== undefined ? { persistentStableId: existingMessage.persistentStableId } : {}),
      ...(ctx.retrySourceUserId ? { parentId: ctx.retrySourceUserId } : {}),
      ...(existingMessage?.parentId !== undefined ? { parentId: existingMessage.parentId } : {}),
      ...(existingMessage?.supersedes !== undefined ? { supersedes: existingMessage.supersedes } : {}),
      ...(existingMessage?.attachments !== undefined ? { attachments: existingMessage.attachments } : {}),
      ...(existingMessage?.sharedContext !== undefined ? { sharedContext: existingMessage.sharedContext } : {}),
      id: ctx.assistantMessageId,
      sessionId: ctx.sessionId,
      role: 'assistant' as const,
      blockIds: ids,
      timestamp: existingMessage?.timestamp ?? direct?.assistantTime ?? Date.now(),
      _meta: meta,
      ...(preservedActiveVariantId !== undefined ? { activeVariantId: preservedActiveVariantId } : {}),
      ...(preservedVariants !== undefined ? { variants: preservedVariants } : {}),
    };
    if ((options.skipAssistantMessageSave ?? false) || (targetVariants !== null && existingMessage !== null)) {
      this.log.debug(`[ChatV2::pipeline] Updating existing assistant message for retry: id=${ctx.assistantMessageId}`);
      this.store.updateMessageWithConn(conn, message);
    } else this.store.createMessageWithConn(conn, message);
    for (const block of blocks) this.store.createBlockWithConn(conn, { ...block, messageId: ctx.assistantMessageId, blockIndex: positions.get(block.id) ?? block.blockIndex });
    if (direct) streamingRetry.checkDirectSave(conn, message);
    const pipelineIds = new Set(blocks.map(b => b.id));
    for (const block of preserved) {
      if (pipelineIds.has(block.id)) continue;
      try { this.store.createBlockWithConn(conn, { ...block, messageId: ctx.assistantMessageId, blockIndex: positions.get(block.id) ?? block.blockIndex }); }
      catch (error) { this.log.error(`[ChatV2::pipeline] Failed to re-insert preserved anki_cards block: message_id=${ctx.assistantMessageId}, block_id=${block.id}, err=${debugError(error)}`); }
    }
    conn.run('UPDATE chat_v2_sessions SET updated_at = ?1 WHERE id = ?2', [new Date().toISOString(), ctx.sessionId]);
    persistReplaySidecar(conn, ctx, userBlock, null, this.store);
    this.log.info(`[ChatV2::pipeline] Results saved: session=${ctx.sessionId}, user_msg=${ctx.userMessageId}, assistant_msg=${ctx.assistantMessageId}, blocks=${ctx.generatedBlocks.length}, content_len=${utf8ByteLength(ctx.finalContent)}`);
  }
}
