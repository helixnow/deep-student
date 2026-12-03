/** persistence.rs:552–849 — L03 orchestration, L04 message/block ownership, F3 transactions. */
import { ChatV2Error, lookupToolDescriptor } from '../../chat/api.ts';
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

export class PipelinePersistence {
  private readonly getConnection: () => DatabaseHandle;
  private readonly store: PipelinePersistenceStore;
  private readonly logger: Logger;

  constructor(getConnection: () => DatabaseHandle, store: PipelinePersistenceStore, logger: Logger) {
    this.getConnection = getConnection;
    this.store = store;
    this.logger = logger;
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
    const conn = this.getConnection();
    const user = this.buildUser(execution, Date.now());
    this.store.createMessageWithConn(conn, user.message);
    this.store.createBlockWithConn(conn, user.block);
  }

  persistUserLlmContentEarly(execution: PipelineContext): void {
    persistUserLlmContentEarly(execution, this.getConnection,
      (conn, id) => this.store.getMessageBlocksWithConn(conn, id), this.store, this.logger);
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
    try { this.saveIntermediateResultsInner(tx, execution, timestamp); }
    catch (error) {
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
    execution.dirtyInterleavedBlockIds.clear();
    execution.intermediateSaveCommitted = true;
    this.logger.debug(`[ChatV2::pipeline] Intermediate save committed: message_id=${execution.assistantMessageId}, blocks=${execution.interleavedBlocks.length}`);
  }

  private saveIntermediateResultsInner(conn: SqlExecutor, execution: PipelineContext, timestamp: number): void {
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
    try { await this.saveIntermediateResults(execution); return true; }
    catch (error) {
      this.logger.warn(`[ChatV2::pipeline] Intermediate save failed at ${stage} (session=${execution.sessionId}, message=${execution.assistantMessageId}): ${text(error)}; retrying once`);
    }
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    try {
      await this.saveIntermediateResults(execution);
      this.logger.info(`[ChatV2::pipeline] Intermediate save retry succeeded at ${stage} (session=${execution.sessionId})`);
      return true;
    } catch (error) {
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
