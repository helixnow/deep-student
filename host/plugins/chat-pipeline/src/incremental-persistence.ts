/** persistence.rs:552–849 — L03 orchestration, L04 message/block ownership, F3 transactions. */
import { ChatV2Error, GoalRuntime, lookupToolDescriptor, streamingRetry, type ExecutionContext, type MessageBlock } from '../../chat/api.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { AsyncTransaction, DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type { PipelineContext } from './pipeline-context.ts';
import type { PipelinePersistenceStore } from './persistence-port.ts';
import { existingUserContentBlockId, persistReplaySidecar, persistUserLlmContentEarly } from './replay-persistence.ts';
import { toWireTokenUsage } from './token-usage.ts';
import { cloneAgentJson } from '../../../kernel/agent-api.ts';

type Logger = Pick<Context['logger'], 'debug' | 'info' | 'warn' | 'error'>;
const text = (error: unknown) => error instanceof Error ? error.message : String(error);
const debugError = (error: unknown) => error instanceof ChatV2Error
  ? `${error.kind}${error.data === undefined ? '' : `(${JSON.stringify(error.data)})`}`
  : JSON.stringify(text(error));

// The incremental and final writers share one execution, but are separate
// services. A rejected admission must also reject execute()'s partial save.
interface RetryWrite {
  checkpoint: streamingRetry.Checkpoint;
  uncommittedTools?: Set<string>;
  committed?: boolean;
  failed?: boolean;
}
const retries = new WeakMap<PipelineContext, RetryWrite | null>();

function capturedRetry(ctx: PipelineContext): RetryWrite | undefined {
  const known = retries.get(ctx);
  if (known === null) throw new ChatV2Error('Validation', 'Could not resume the reply. Reopen the conversation and try again.');
  return known;
}

/** Bind the checkpoint from dispatch. A delayed executor must never acquire
 * the next round's checkpoint or recapture a replacement reply by ID. */
export function retryToolCheck(ctx: PipelineContext): ExecutionContext['check_tool_block'] {
  const retry = capturedRetry(ctx);
  if (!retry) return;
  const { checkpoint } = retry;
  return (tx, sessionId, block) => {
    if (retry.committed || retry.failed || retry.checkpoint !== checkpoint) {
      throw new ChatV2Error('Validation', 'This tool round has already ended.');
    }
    const pending = retry.uncommittedTools ??= new Set();
    pending.add(block.id);
    streamingRetry.checkToolBlock(tx, checkpoint, sessionId, block, ctx.interleavedBlocks);
    tx.afterCommit(() => pending.delete(block.id));
  };
}

/** An executor may catch a failed crash save. The normal checkpoint can
 * recover a top-level result, but a tool pack returns only its aggregate.
 * Never acknowledge an aggregate whose separate child receipt was lost. */
function checkToolWrites(retry: RetryWrite, blocks: readonly MessageBlock[]): void {
  if (!retry.uncommittedTools?.size) return;
  const recoverable = new Set(blocks.map(block => block.id));
  for (const id of retry.uncommittedTools) {
    if (!recoverable.has(id)) throw new ChatV2Error('Database', 'Could not save the tool result for this reply.');
  }
}

export function checkRetryToolTarget(tx: SqlExecutor, execution: PipelineContext,
  store: Pick<PipelinePersistenceStore, 'listBlockPositionsWithConn'>): streamingRetry.Checkpoint | undefined {
  const retry = capturedRetry(execution);
  if (!retry) return;
  if (retry.committed || retry.failed) throw new ChatV2Error('Validation', 'This tool round has already ended.');
  checkToolWrites(retry, execution.interleavedBlocks);
  const anki = store.listBlockPositionsWithConn(tx, retry.checkpoint.messageId, 'anki_cards');
  streamingRetry.prepare(tx, retry.checkpoint, execution.interleavedBlocks, anki);
  return retry.checkpoint;
}

export function retryWrite(conn: SqlExecutor, ctx: PipelineContext, admission?: { userId?: string | null }): RetryWrite | undefined {
  const known = capturedRetry(ctx);
  if (known) return known;
  const { options } = ctx;
  const variantId = options.targetVariantId ?? null;
  if (variantId === null && !options.skipAssistantMessageSave && !options.isContinue) return;
  const target = { sessionId: ctx.sessionId, messageId: ctx.assistantMessageId, variantId };
  if (!admission && options.streamGeneration == null && !options.isContinue
    && streamingRetry.standaloneUpdate(conn, target)) return;
  retries.set(ctx, null);
  if (!options.skipUserMessageSave) throw new ChatV2Error('Validation', 'A retry must use the original question.');
  const checkpoint = streamingRetry.capture(conn, target, options.isContinue === true, ctx.userContent, admission?.userId);
  const retry = { checkpoint };
  retries.set(ctx, retry);
  return retry;
}

export function saveRetry(conn: SqlExecutor, store: PipelinePersistenceStore, ctx: PipelineContext,
  state: RetryWrite, blocks: readonly MessageBlock[], result?: streamingRetry.Result): streamingRetry.Checkpoint {
  const { checkpoint } = state;
  if (!ctx.aborted && !ctx.failed) checkToolWrites(state, blocks);
  const anki = store.listBlockPositionsWithConn(conn, checkpoint.messageId, 'anki_cards');
  const prepared = streamingRetry.prepare(conn, checkpoint, blocks, anki);
  const positions = new Map(prepared.ids.map((id, index) => [id, index]));
  const dirty = new Set<string>();
  for (const block of blocks) {
    if (!result && checkpoint.written.has(block.id) && !ctx.dirtyInterleavedBlockIds.has(block.id)) continue;
    const saved = { ...cloneAgentJson(block), blockIndex: positions.get(block.id)! };
    if (prepared.stored.ownedIds.has(block.id)) streamingRetry.updateSavedBlock(conn, saved);
    else store.createBlockWithConn(conn, saved);
    dirty.add(block.id);
  }
  // Only a new turn owns its prompt. A retry must leave the historical
  // sidecar intact even if the model compiled a different input.
  const userBlock = checkpoint.fresh && checkpoint.question && !ctx.retrySourceUserId && result
    ? existingUserContentBlockId(conn, (c, id) => store.getMessageBlocksWithConn(c, id), ctx.userMessageId)
    : null;
  persistReplaySidecar(conn, ctx, userBlock, dirty, store);
  if (result?.meta.toolResults) {
    result.meta.toolResults = result.meta.toolResults.filter(tool => !tool.blockId || prepared.incoming.has(tool.blockId));
    if (!result.meta.toolResults.length) delete result.meta.toolResults;
  }
  return streamingRetry.save(conn, checkpoint, prepared, result);
}

export class PipelinePersistence {
  private readonly getConnection: () => DatabaseHandle;
  private readonly store: PipelinePersistenceStore;
  private readonly logger: Logger;

  constructor(getConnection: () => DatabaseHandle, store: PipelinePersistenceStore, logger: Logger) {
    this.getConnection = getConnection;
    this.store = store;
    this.logger = logger;
  }

  captureRetry(execution: PipelineContext, userId?: string | null): void {
    const { sessionId, assistantMessageId, retrySourceUserId, options } = execution;
    try {
      if (options.targetVariantId == null && !options.skipAssistantMessageSave && !options.isContinue) {
        // Edit/resend, a replacing retry and a wake all allocate a new reply.
        // Only the first two have a real question to protect during generation.
        const checkpoint = this.getConnection().transaction(tx => {
          streamingRetry.checkNewTurn(tx, sessionId, assistantMessageId);
          return streamingRetry.startToolTurn(tx, sessionId, assistantMessageId, retrySourceUserId ?? userId ?? null,
            execution.userContent, retrySourceUserId);
        }, { behavior: 'immediate' });
        retries.set(execution, { checkpoint });
      } else {
        this.getConnection().transaction(tx => { retryWrite(tx, execution, { userId }); }, { behavior: 'deferred' });
      }
    } catch (error) {
      retries.set(execution, null);
      throw error;
    }
  }

  private buildUser(execution: PipelineContext, timestamp: number) {
    const result = this.store.buildUserMessage({ id: execution.userMessageId, sessionId: execution.sessionId,
      content: execution.userContent, attachments: structuredClone(execution.attachments),
      contextSnapshot: structuredClone(execution.contextSnapshot), canonicalContent: structuredClone(execution.canonicalContent),
      executionSnapshot: structuredClone(execution.executionSnapshot), timestamp });
    if (execution.options.userMessageOrigin != null) {
      result.message._meta ??= {};
      result.message._meta.inboundOrigin = structuredClone(execution.options.userMessageOrigin);
    }
    return result;
  }

  async saveUserMessageImmediately(execution: PipelineContext): Promise<void> {
    const registered = execution.options.streamGeneration != null;
    // Never let the error handler use an unrestricted upsert after a failed admission.
    if (registered) retries.set(execution, null);
    const conn = this.getConnection();
    const user = this.buildUser(execution, Date.now());
    const checkpoint = conn.transaction(tx => {
      const { sessionId, assistantMessageId, userMessageId } = execution;
      if (registered) streamingRetry.checkNewTurn(tx, sessionId, assistantMessageId, userMessageId, user.block.id);
      this.store.createMessageWithConn(tx, user.message);
      this.store.createBlockWithConn(tx, user.block);
      if (registered) {
        return streamingRetry.startToolTurn(tx, sessionId, assistantMessageId, userMessageId, execution.userContent);
      }
    }, { behavior: 'immediate' });
    if (checkpoint) retries.set(execution, { checkpoint });
  }

  persistUserLlmContentEarly(execution: PipelineContext): void {
    if (execution.options.targetVariantId != null || execution.options.skipAssistantMessageSave
      || execution.options.isContinue || execution.retrySourceUserId) return;
    const persist = (getConnection: () => SqlExecutor) => persistUserLlmContentEarly(execution, getConnection,
      (conn, id) => this.store.getMessageBlocksWithConn(conn, id), this.store, this.logger);
    const retry = capturedRetry(execution);
    if (!retry) return persist(this.getConnection);
    if (!retry.checkpoint.question) return; // Workspace wake without a prompt row.
    // Prompt compilation awaits other services. A peer may have replaced the
    // question in the meantime. Verify and write the replay in one transaction.
    this.getConnection().transaction(tx => {
      checkRetryToolTarget(tx, execution, this.store);
      persist(() => tx);
    }, { behavior: 'immediate' });
  }

  checkRequestTarget(execution: PipelineContext): void {
    if (!retries.has(execution)) return;
    this.getConnection().transaction(tx => checkRetryToolTarget(tx, execution, this.store), { behavior: 'deferred' });
  }

  async saveIntermediateResults(execution: PipelineContext): Promise<void> {
    if (execution.interleavedBlocks.length === 0) return;
    const db = this.getConnection();
    const timestamp = Date.now();
    let tx: AsyncTransaction;
    try { tx = await db.begin({ behavior: 'immediate' }); }
    catch (error) {
      this.logger.error(`[ChatV2::pipeline] Failed to begin transaction for save_intermediate_results: ${text(error)}`);
      throw new ChatV2Error('Database', `Failed to begin transaction: ${text(error)}`);
    }
    let retry: RetryWrite | undefined;
    let next: streamingRetry.Checkpoint | undefined;
    try {
      if (!GoalRuntime.replyCurrent(execution.cancellationToken?.(), tx)) throw new ChatV2Error('Cancelled');
      retry = retryWrite(tx, execution);
      if (retry) {
        if (!retry.committed) next = saveRetry(tx, this.store, execution, retry, execution.interleavedBlocks);
      } else this.saveIntermediateResultsInner(tx, execution, timestamp);
    } catch (error) {
      try {
        await tx.rollback();
        this.logger.warn(`[ChatV2::pipeline] Intermediate save rolled back for session=${execution.sessionId}: ${debugError(error)}`);
      } catch (rollbackError) {
        this.logger.error(`[ChatV2::pipeline] Failed to rollback intermediate save: ${text(rollbackError)} (original: ${debugError(error)})`);
      }
      throw error;
    }
    try { await tx.commit(); }
    catch (error) {
      this.logger.error(`[ChatV2::pipeline] Failed to commit intermediate save transaction: ${text(error)}`);
      if (tx.active) {
        try { await tx.rollback(); }
        catch (rollbackError) { this.logger.error(`[ChatV2::pipeline] Rollback after COMMIT failure: ${text(rollbackError)}`); }
      }
      throw new ChatV2Error('Database', `Failed to commit transaction: ${text(error)}`);
    }
    if (retry && next) retry.checkpoint = next;
    execution.dirtyInterleavedBlockIds.clear();
    execution.intermediateSaveCommitted = true;
    this.logger.debug(`[ChatV2::pipeline] Intermediate save committed: message_id=${execution.assistantMessageId}, blocks=${execution.interleavedBlocks.length}`);
  }

  private saveIntermediateResultsInner(conn: SqlExecutor, execution: PipelineContext, timestamp: number): void {
    streamingRetry.checkToolOwners(conn, execution.assistantMessageId, execution.interleavedBlocks);
    const skip = execution.options.skipUserMessageSave ?? false;
    let userBlockId: string | null;
    if (!skip) {
      const user = this.buildUser(execution, timestamp);
      this.store.createMessageWithConn(conn, user.message);
      this.store.createBlockWithConn(conn, user.block);
      userBlockId = user.block.id;
    } else {
      userBlockId = existingUserContentBlockId(conn,
        (connection, id) => this.store.getMessageBlocksWithConn(connection, id), execution.userMessageId);
    }
    const targetVariantId = execution.options.targetVariantId ?? null;
    const isVariantOrSkipUpdate =
      targetVariantId !== null || (execution.options.skipAssistantMessageSave ?? false);
    const existingMessage =
      isVariantOrSkipUpdate && typeof this.store.getMessageWithConn === 'function'
        ? (() => {
            try { return this.store.getMessageWithConn!(conn, execution.assistantMessageId); }
            catch (error) {
              this.logger.warn(`[ChatV2::pipeline] Failed to read existing assistant message during intermediate save (id=${execution.assistantMessageId}): ${debugError(error)}`);
              return null;
            }
          })()
        : null;
    const siblingVariantBlockIds = new Set(
      targetVariantId !== null && existingMessage?.variants
        ? existingMessage.variants.filter(v => v.id !== targetVariantId).flatMap(v => v.blockIds)
        : [],
    );
    const anki = this.store.listBlockPositionsWithConn(conn, execution.assistantMessageId, 'anki_cards');
    const ids = new Set(execution.interleavedBlocks.map(block => block.id));
    const inserts = anki
      .filter(([, id]) => !ids.has(id) && !siblingVariantBlockIds.has(id))
      .sort(([a], [b]) => a - b);
    const priorIds = execution.options.isContinue === true
      ? (existingMessage?.variants?.find(variant => variant.id === targetVariantId)?.blockIds ?? existingMessage?.blockIds ?? [])
          .filter(id => !ids.has(id) && !siblingVariantBlockIds.has(id))
      : [];
    const indexed: [number, string][] = priorIds.map((id, index) => [index, id]);
    indexed.push(...execution.interleavedBlocks.map((block, index): [number, string] => [priorIds.length + index, block.id]));
    indexed.push(...inserts);
    indexed.sort(([a], [b]) => a - b);
    const blockIds = [...new Set(indexed.map(([, id]) => id))];
    if (existingMessage && typeof this.store.updateMessageWithConn === 'function') {
      let targetVariants = existingMessage.variants;
      if (targetVariantId !== null) {
        if (existingMessage.variants?.some(v => v.id === targetVariantId)) {
          targetVariants = existingMessage.variants.map(variant => (variant.id !== targetVariantId ? variant : {
            ...variant,
            blockIds: [...blockIds],
            meta: { ...(variant.meta ?? {}), versioned: true },
          }));
        } else if (existingMessage.variants && existingMessage.variants.length > 0) {
          targetVariants = [
            ...existingMessage.variants.map(variant => ({
              ...variant,
              meta: { ...(variant.meta ?? {}), versioned: true },
            })),
            {
              id: targetVariantId,
              modelId: existingMessage.variants.at(-1)?.modelId ?? existingMessage._meta?.modelId ?? 'default',
              blockIds: [...blockIds],
              status: 'streaming',
              createdAt: timestamp,
              meta: { versioned: true },
            },
          ];
        } else {
          const priorV1Blocks = existingMessage.blockIds.filter(id => !blockIds.includes(id));
          const synthesizedV1 = priorV1Blocks.length > 0 ? [{
            id: `var_v1_${execution.assistantMessageId}`,
            modelId: existingMessage._meta?.modelId ?? 'default',
            blockIds: priorV1Blocks,
            status: (existingMessage._meta?.stoppedByUser ? 'cancelled' : 'success') as NonNullable<typeof existingMessage.variants>[number]['status'],
            ...(existingMessage._meta?.usage ? { usage: toWireTokenUsage(existingMessage._meta.usage) } : {}),
            createdAt: existingMessage.timestamp,
            meta: { versioned: true },
          }] : [];
          targetVariants = [
            ...synthesizedV1,
            {
              id: targetVariantId,
              modelId: existingMessage._meta?.modelId ?? 'default',
              blockIds: [...blockIds],
              status: 'streaming',
              createdAt: timestamp,
              meta: { versioned: true },
            },
          ];
        }
      }
      this.store.updateMessageWithConn(conn, {
        ...existingMessage,
        blockIds,
        ...(targetVariantId !== null && targetVariants
          ? { activeVariantId: targetVariantId, variants: targetVariants }
          : {}),
      });
    } else {
      this.store.createMessageWithConn(conn, { id: execution.assistantMessageId, sessionId: execution.sessionId,
        ...(execution.retrySourceUserId ? { parentId: execution.retrySourceUserId } : {}),
        role: 'assistant', blockIds, timestamp });
    }
    execution.interleavedBlocks.forEach((block, index) => {
      if (execution.intermediateSaveCommitted && !execution.dirtyInterleavedBlockIds.has(block.id)) return;
      this.store.createBlockWithConn(conn, { ...cloneAgentJson(block), blockIndex: priorIds.length + index });
    });
    persistReplaySidecar(conn, execution, userBlockId,
      execution.intermediateSaveCommitted ? execution.dirtyInterleavedBlockIds : null, this.store);
    this.logger.debug(`[ChatV2::pipeline] Intermediate save: message_id=${execution.assistantMessageId}, blocks=${execution.interleavedBlocks.length}, user_saved=${!skip}`);
  }

  async saveIntermediateResultsWithRetry(execution: PipelineContext, stage: string): Promise<boolean> {
    // A rejected checkpoint must stop both dispatch and finalization on a
    // deleted turn. Transient write failures can still use the final save.
    if (stage === 'pre-tool-execution' && !retries.has(execution)) {
      // Never fall back to a generic upsert after reservation failed. That
      // could restore a deleted reply in execute()'s partial error save.
      retries.set(execution, null);
      const userId = execution.options.skipUserMessageSave ? execution.retrySourceUserId ?? null : execution.userMessageId;
      const checkpoint = this.getConnection().transaction(tx => streamingRetry.startToolTurn(tx,
        execution.sessionId, execution.assistantMessageId, userId,
        execution.userContent, execution.retrySourceUserId), { behavior: 'immediate' });
      retries.set(execution, { checkpoint });
    }
    const checkToolTarget = () => {
      if (!retries.has(execution) || (stage !== 'pre-tool-execution' && stage !== 'post-tool-execution')) return;
      this.checkRequestTarget(execution);
    };
    if (!execution.interleavedBlocks.length) checkToolTarget();
    try { await this.saveIntermediateResults(execution); return true; }
    catch (error) {
      if (error instanceof ChatV2Error && error.kind === 'Cancelled') throw error;
      this.logger.warn(`[ChatV2::pipeline] Intermediate save failed at ${stage} (session=${execution.sessionId}, message=${execution.assistantMessageId}): ${text(error)}; retrying once`);
    }
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    try {
      await this.saveIntermediateResults(execution);
      this.logger.info(`[ChatV2::pipeline] Intermediate save retry succeeded at ${stage} (session=${execution.sessionId})`);
      return true;
    } catch (error) {
      if (error instanceof ChatV2Error && error.kind === 'Cancelled') throw error;
      checkToolTarget();
      this.logger.error(`[ChatV2::pipeline] Intermediate save failed after retry at ${stage} (session=${execution.sessionId}, message=${execution.assistantMessageId}): ${text(error)}; continuing without persistence — generated blocks may be lost on refresh until the next save point`);
      if (stage === 'post-tool-execution') {
        for (const result of execution.toolResults) {
          if (result.blockId && execution.intermediateSaveCommitted && !execution.dirtyInterleavedBlockIds.has(result.blockId)) continue;
          if (lookupToolDescriptor(result.toolName.replace(/^builtin-/, ''))?.readOnly) continue;
          this.logger.error(`[ChatV2::pipeline] write_receipt_unpersisted session=${execution.sessionId} message=${execution.assistantMessageId} tool=${result.toolName} call=${result.toolCallId ?? result.blockId} recovery=verify_target_before_retry; missing receipt does not establish whether the write took effect`);
        }
      }
      return false;
    }
  }
}
