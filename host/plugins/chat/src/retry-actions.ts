/**
 * `chat_v2_retry_message` / `chat_v2_edit_and_resend`
 * (Rust `chat_v2/handlers/send_message.rs:919-1698`).
 * The L03 pipeline owns all writes of the regenerated turn; this module owns
 * admission, the stream registration, the destructive rewind and VFS refs.
 */
import type { WindowRef } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { SendContextRef, SendOptions } from '../../../../contracts/ipc/generated/_shared.ts';
import type { ChatMessage, ChatV2Database, EditAndResendResult, RetryMessageResult } from '../api.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/index.ts';
import { getMessage, getSessionMessages, deleteMessage, updateMessage } from '../repository/messages.ts';
import { clearBlockLlmContent, getMessageBlocks, updateBlock } from '../repository/blocks.ts';
import { invalidateCompactionForMessage } from '../repository/compactions.ts';
import { databaseOperation } from '../repository/errors.ts';
import { ChatV2Error } from './error.ts';
import { ensureSessionWritable } from './handlers.ts';
import { errorText, type ChatLogger } from './logger.ts';
import { generateMessageId } from './message-values.ts';
import { KILL_SWITCH_BLOCKED_MESSAGE, StreamGuard, type ChatV2State, type StreamRegistration } from './state.ts';
import { isModelMultimodal, type BackendSendRequest, type SendModelLookup, type SendPipelinePort } from './send-message.ts';
import type { VfsReferenceAccess } from './reference-counts.ts';
import { contextSnapshotAllResourceIds, newContextSnapshot, sendRefToContextRef } from './context-snapshot.ts';
import { createUserRefsSnapshot } from './user-message-builder.ts';
import {
  applyOriginalSkillSnapshotOverrides, applyReplayModeOverrides, filterPathMapForSendRefs,
  findPrecedingUserMessageWithAttachments, restoreContextRefsFromSnapshot, type ContextRefRestoreDeps,
} from './context-restore.ts';

/** L06 `agentSubagent.cancelWorkersDispatchedIn`; absent provider is the Rust no-op path. */
export interface DispatchedWorkerCanceller { cancelWorkersDispatchedIn(sessionId: string, messageIds: string[]): void }

export interface RetryCommandDeps {
  database: ChatV2Database;
  state: ChatV2State;
  pipeline: SendPipelinePort;
  llm: SendModelLookup;
  contextRefs: ContextRefRestoreDeps;
  vfsRefs: VfsReferenceAccess;
  superSession(): DispatchedWorkerCanceller | undefined;
  log: ChatLogger;
}

function debugOption(value: string | null | undefined): string {
  return value == null ? 'None' : `Some(${JSON.stringify(value)})`;
}

/** `admit_or_block` + `try_register_stream_owned` error mapping shared by both handlers. */
function admitAndRegister(state: ChatV2State, sessionId: string): StreamRegistration {
  if (state.killSwitch.isTripped()) throw new ChatV2Error('Other', KILL_SWITCH_BLOCKED_MESSAGE);
  const registration = state.tryRegisterStreamOwned(sessionId);
  if (registration === null) {
    throw new ChatV2Error('Other', state.killSwitch.isTripped() ? KILL_SWITCH_BLOCKED_MESSAGE
      : 'Session has an active stream. Please wait for completion or cancel first.');
  }
  return registration;
}

/**
 * Selection, rewinding and changing the retained turn are one database operation.
 * A rejected edit or variant write must also leave the old workers and VFS refs intact.
 */
function rewindMessages(deps: RetryCommandDeps, sessionId: string, messageId: string,
  action: 'edit' | 'retry', expectedFollowingIds: string[] | undefined,
  updateRetained?: (tx: SqlExecutor, current: ChatMessage) => void): string[] {
  const { log } = deps;
  const conn = databaseOperation(() => deps.database.getConnSafe());
  const { ids, resourceIds } = databaseOperation(() => conn.transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    const all = getSessionMessages(tx, sessionId);
    const index = all.findIndex(message => message.id === messageId);
    if (index < 0) throw new ChatV2Error('MessageNotFound', messageId);
    // Legacy callers may omit the scope. An explicit [] protects a previously last reply.
    if (expectedFollowingIds && (expectedFollowingIds.length !== all.length - index - 1
      || expectedFollowingIds.some((id, i) => id !== all[index + 1 + i]?.id))) {
      throw new ChatV2Error('Validation', 'Later messages changed. Confirm the new selection before retrying.');
    }
    // Only a non-versioned retry replaces the original message as well.
    const removed = all.slice(index + (updateRetained ? 1 : 0));
    const resourceIds: string[] = [];
    for (const message of removed) {
      const snapshot = message._meta?.contextSnapshot;
      if (snapshot) resourceIds.push(...contextSnapshotAllResourceIds(snapshot));
      deleteMessage(tx, message.id);
    }
    updateRetained?.(tx, all[index]!);
    return { ids: removed.map(message => message.id), resourceIds };
  }, { behavior: 'immediate' }));
  if (ids.length) {
    log.info(`[ChatV2::handlers] Deleted ${ids.length} messages for ${action} (transaction committed)`);
    try { deps.superSession()?.cancelWorkersDispatchedIn(sessionId, ids); }
    catch (error) {
      log.warn(`[ChatV2::handlers] Failed to cancel workers after ${action}: ${errorText(error)}`);
    }
  }
  if (resourceIds.length) decrementRemovedRefs(deps, resourceIds, action);
  return ids;
}

function decrementRemovedRefs(deps: RetryCommandDeps, resourceIds: string[], action: 'edit' | 'retry'): void {
  const { log } = deps;
  let vfsConn: SqlExecutor;
  try { vfsConn = deps.vfsRefs.getConnection(); }
  catch {
    log.warn(`[ChatV2::handlers] Failed to get vfs_db connection for decrement refs (${action})`);
    return;
  }
  try {
    deps.vfsRefs.decrementMany(vfsConn, resourceIds);
    log.debug(`[ChatV2::handlers] Decremented ${resourceIds.length} VFS refs after ${action} delete`);
  } catch (error) {
    log.warn(`[ChatV2::handlers] Failed to decrement ${resourceIds.length} VFS refs after ${action} delete (non-fatal): ${errorText(error)}`);
  }
}

/** Spawned body shared by retry and edit: the guard is owned by the task (`let _stream_guard = stream_guard`). */
function spawnPipeline(deps: RetryCommandDeps, window: WindowRef, request: BackendSendRequest,
  registration: StreamRegistration, guard: StreamGuard, label: string): void {
  const { state, pipeline, log } = deps;
  const sessionId = request.sessionId;
  state.spawnTracked((async () => {
    try {
      const result = await pipeline.execute(window, request, registration.token.signal, state);
      log.info(`[ChatV2::handlers] ${label} pipeline completed: session_id=${sessionId}, assistant_message_id=${result}`);
    } catch (error) {
      if (error instanceof ChatV2Error && error.kind === 'Cancelled') {
        log.info(`[ChatV2::handlers] ${label} pipeline cancelled: session_id=${sessionId}`);
      } else {
        log.error(`[ChatV2::handlers] ${label} pipeline error: session_id=${sessionId}, error=${errorText(error)}`);
      }
    } finally { guard.dispose(); }
  })());
}

/** `chat_v2_retry_message` (send_message.rs:919-1240). */
export async function retryMessageAction(deps: RetryCommandDeps, sessionId: string, messageId: string,
  options: (SendOptions & { preserveVariant?: boolean | null }) | null, window: WindowRef, expectedFollowingIds?: string[]): Promise<RetryMessageResult> {
  const { database, state, log } = deps;
  log.info(`[ChatV2::handlers] chat_v2_retry_message: session_id=${sessionId}, message_id=${messageId}`);
  ensureSessionWritable(databaseOperation(() => database.getConnSafe()), sessionId);
  const original = getMessage(databaseOperation(() => database.getConnSafe()), messageId);
  if (original === null) throw new ChatV2Error('MessageNotFound', messageId);
  if (original.role === 'user') {
    throw new ChatV2Error('Validation', 'Retry is only for assistant messages. Use edit_and_resend for user messages.');
  }
  const registration = admitAndRegister(state, sessionId);
  const guard = new StreamGuard(state, sessionId, registration);
  let spawned = false;
  try {
    const user = findPrecedingUserMessageWithAttachments(databaseOperation(() => database.getConnSafe()), sessionId, original);
    const modelId = options?.modelId ?? null;
    const multimodal = await isModelMultimodal(deps.llm, modelId, log);
    if (registration.token.signal.aborted) throw new ChatV2Error('Cancelled');
    log.info(`[ChatV2::handlers] Retry: model_id=${debugOption(modelId)}, is_multimodal=${multimodal}`);
    const restoredRefs = user.contextSnapshot === null ? null
      : await restoreContextRefsFromSnapshot(deps.contextRefs, user.contextSnapshot, multimodal, log);
    // Stop may release admission to another tab while restoration is awaiting IO.
    // Never let that cancelled turn rewind the newer turn's persisted messages.
    if (registration.token.signal.aborted) throw new ChatV2Error('Cancelled');
    const restoredPathMap = filterPathMapForSendRefs(user.contextSnapshot?.pathMap, restoredRefs);
    if (restoredRefs !== null && restoredRefs.length > 0) {
      log.info(`[ChatV2::handlers] Retry with restored context refs: count=${restoredRefs.length}`);
    }
    const preserveVariant = (options as { preserveVariant?: boolean } | null)?.preserveVariant === true;
    let newVariantId: string | undefined;
    const toDelete = rewindMessages(deps, sessionId, messageId, 'retry', expectedFollowingIds,
      preserveVariant ? (tx, currentOriginal) => {
        const existingVariants = currentOriginal.variants && currentOriginal.variants.length > 0
          ? currentOriginal.variants.map(v => ({
              ...v,
              meta: { ...(v.meta ?? {}), versioned: true } as NonNullable<ChatMessage['variants']>[number]['meta'],
            }))
          : [{
              id: `var_v1_${messageId}`,
              modelId: typeof currentOriginal._meta?.modelId === 'string' && currentOriginal._meta.modelId.length > 0
                ? currentOriginal._meta.modelId
                : (typeof (currentOriginal._meta?.chatParams as { modelId?: unknown } | undefined)?.modelId === 'string'
                    ? (currentOriginal._meta?.chatParams as { modelId: string }).modelId
                    : 'default'),
              blockIds: [...currentOriginal.blockIds],
              status: ((currentOriginal._meta as { stoppedByUser?: boolean } | undefined)?.stoppedByUser ? 'cancelled' : 'success') as NonNullable<ChatMessage['variants']>[number]['status'],
              ...(currentOriginal._meta?.usage ? { usage: structuredClone(currentOriginal._meta.usage) } : {}),
              createdAt: currentOriginal.timestamp,
              meta: {
                ...(currentOriginal._meta?.executionSnapshot ? { executionSnapshot: structuredClone(currentOriginal._meta.executionSnapshot) } : {}),
                ...(currentOriginal._meta?.skillSnapshotBefore ? { skillSnapshotBefore: structuredClone(currentOriginal._meta.skillSnapshotBefore) } : {}),
                ...(currentOriginal._meta?.skillSnapshotAfter ? { skillSnapshotAfter: structuredClone(currentOriginal._meta.skillSnapshotAfter) } : {}),
                ...(currentOriginal._meta?.skillRuntimeBefore ? { skillRuntimeBefore: structuredClone(currentOriginal._meta.skillRuntimeBefore) } : {}),
                ...(currentOriginal._meta?.skillRuntimeAfter ? { skillRuntimeAfter: structuredClone(currentOriginal._meta.skillRuntimeAfter) } : {}),
                versioned: true,
              } as NonNullable<ChatMessage['variants']>[number]['meta'],
            }];
        newVariantId = `var_${globalThis.crypto.randomUUID()}`;
        const nextVariant: NonNullable<ChatMessage['variants']>[number] = {
          id: newVariantId,
          modelId: modelId ?? existingVariants[existingVariants.length - 1]?.modelId ?? 'default',
          blockIds: [],
          status: 'streaming',
          createdAt: Date.now(),
          meta: { versioned: true } as NonNullable<ChatMessage['variants']>[number]['meta'],
        };
        const cleanMeta = currentOriginal._meta
          ? (() => {
              const copy = { ...currentOriginal._meta } as Record<string, unknown>;
              delete copy.stoppedByUser;
              return copy as NonNullable<ChatMessage['_meta']>;
            })()
          : undefined;
        updateMessage(tx, {
          ...currentOriginal,
          blockIds: [],
          ...(cleanMeta ? { _meta: cleanMeta } : {}),
          activeVariantId: newVariantId,
          variants: [...existingVariants, nextVariant],
        }, log);
      } : undefined);
    let merged = applyOriginalSkillSnapshotOverrides(applyReplayModeOverrides({ ...(options ?? {}) }),
      original._meta, user.messageMeta);
    merged = {
      ...merged,
      skipUserMessageSave: true,
      ...(preserveVariant && newVariantId ? { skipAssistantMessageSave: true, targetVariantId: newVariantId } : {}),
      streamGeneration: registration.generation,
    };
    const request: BackendSendRequest = {
      sessionId, content: user.content, options: merged as BackendSendRequest['options'], userMessageId: null,
      assistantMessageId: messageId, userContextRefs: restoredRefs, pathMap: restoredPathMap, workspaceId: null,
    };
    spawnPipeline(deps, window, request, registration, guard, 'Retry');
    spawned = true;
    return {
      message_id: messageId,
      ...(newVariantId ? { new_variant_id: newVariantId } : {}),
      ...(toDelete.length === 0 ? {} : { deleted_message_ids: toDelete }),
    };
  } finally { if (!spawned) guard.dispose(); }
}

/** `chat_v2_edit_and_resend` (send_message.rs:1268-1698). */
export async function editAndResendAction(deps: RetryCommandDeps, sessionId: string, messageId: string,
  newContent: string, newContextRefs: SendContextRef[] | null, newPathMap: Record<string, string> | null,
  options: SendOptions | null, window: WindowRef, expectedFollowingIds?: string[]): Promise<EditAndResendResult> {
  const { database, state, log } = deps;
  log.info(`[ChatV2::handlers] chat_v2_edit_and_resend: session_id=${sessionId}, message_id=${messageId}, new_content_len=${utf8ByteLength(newContent)}`);
  ensureSessionWritable(databaseOperation(() => database.getConnSafe()), sessionId);
  if (rustTrim(newContent) === '') throw new ChatV2Error('Validation', 'New content cannot be empty');
  const original = getMessage(databaseOperation(() => database.getConnSafe()), messageId);
  if (original === null) throw new ChatV2Error('MessageNotFound', messageId);
  if (original.role !== 'user') throw new ChatV2Error('Validation', 'Can only edit user messages');
  if (original.sessionId !== sessionId) {
    throw new ChatV2Error('Validation', `Message ${messageId} does not belong to session ${sessionId}`);
  }
  const registration = admitAndRegister(state, sessionId);
  const guard = new StreamGuard(state, sessionId, registration);
  let spawned = false;
  try {
    const originalSnapshot = original._meta?.contextSnapshot ?? null;
    let finalRefs: SendContextRef[] | null;
    if (newContextRefs !== null) {
      if (newContextRefs.length === 0) log.info('[ChatV2::handlers] Edit and resend with EXPLICIT empty context refs');
      else log.info(`[ChatV2::handlers] Edit and resend with NEW context refs: count=${newContextRefs.length}`);
      finalRefs = structuredClone(newContextRefs);
    } else {
      const modelId = options?.modelId ?? null;
      const multimodal = await isModelMultimodal(deps.llm, modelId, log);
      if (registration.token.signal.aborted) throw new ChatV2Error('Cancelled');
      log.info(`[ChatV2::handlers] Edit and resend: model_id=${debugOption(modelId)}, is_multimodal=${multimodal}`);
      finalRefs = originalSnapshot === null ? null
        : await restoreContextRefsFromSnapshot(deps.contextRefs, originalSnapshot, multimodal, log);
      if (registration.token.signal.aborted) throw new ChatV2Error('Cancelled');
      if (finalRefs !== null && finalRefs.length > 0) {
        log.info(`[ChatV2::handlers] Edit and resend with restored context refs: count=${finalRefs.length}`);
      }
    }
    const finalPathMap = newContextRefs !== null
      ? newContextRefs.length === 0 ? null
        : filterPathMapForSendRefs(newPathMap ?? originalSnapshot?.pathMap, newContextRefs)
      : filterPathMapForSendRefs(originalSnapshot?.pathMap, finalRefs);

    const toDelete = rewindMessages(deps, sessionId, messageId, 'edit', expectedFollowingIds, (tx, current) => {
      invalidateCompactionForMessage(tx, sessionId, messageId, log);
      for (const block of getMessageBlocks(tx, messageId)) {
        if (block.type !== 'content') continue;
        updateBlock(tx, { ...block, content: newContent });
        clearBlockLlmContent(tx, block.id);
        log.debug(`[ChatV2::handlers] Updated content block (stale llm_content cleared): block_id=${block.id}`);
        break;
      }
      if (finalRefs !== null) {
        const userRefs = finalRefs.map(sendRefToContextRef);
        const meta = { ...(current._meta ?? {}) };
        if (userRefs.length === 0) delete meta.contextSnapshot;
        else {
          const snapshot = createUserRefsSnapshot(userRefs) ?? newContextSnapshot();
          if (finalPathMap !== null) snapshot.pathMap = { ...finalPathMap };
          meta.contextSnapshot = snapshot;
        }
        updateMessage(tx, { ...current, _meta: meta });
        log.info(`[ChatV2::handlers] Updated context_snapshot for edited user message: user_refs=${userRefs.length}`);
      }
    });

    const assistantMessageId = generateMessageId();
    let merged = applyOriginalSkillSnapshotOverrides(applyReplayModeOverrides({ ...(options ?? {}) }), original._meta, null);
    merged = { ...merged, skipUserMessageSave: true, streamGeneration: registration.generation };
    const request: BackendSendRequest = {
      sessionId, content: newContent, options: merged as BackendSendRequest['options'], userMessageId: messageId,
      assistantMessageId, userContextRefs: finalRefs, pathMap: finalPathMap, workspaceId: null,
    };
    spawnPipeline(deps, window, request, registration, guard, 'Edit and resend');
    spawned = true;
    return { new_message_id: assistantMessageId, ...(toDelete.length === 0 ? {} : { deleted_message_ids: toDelete }) };
  } finally { if (!spawned) guard.dispose(); }
}
