/**
 * `chat_v2_retry_message` / `chat_v2_edit_and_resend`
 * (Rust `chat_v2/handlers/send_message.rs:919-1698`).
 * The L03 pipeline owns all writes of the regenerated turn; this module owns
 * admission, the stream registration, the destructive rewind and VFS refs.
 */
import type { WindowRef } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { SendContextRef, SendOptions } from '../../../../contracts/ipc/generated/_shared.ts';
import type { ChatMessage, ChatV2Database, ContextSnapshot, EditAndResendResult, RetryMessageResult, Variant } from '../api.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/index.ts';
import { deleteMessage } from '../repository/messages.ts';
import { readMessageEdit, saveMessageEdit, verifiedEditMessages, type MessageEdit } from '../repository/message-edit.ts';
import { readMessageRetry, reserveMessageVersion, retryFollowingIds, verifiedRetryMessages,
  type MessageRetry } from '../repository/message-retry.ts';
import { getActiveCompaction, invalidateCompactionForMessage } from '../repository/compactions.ts';
import { databaseOperation } from '../repository/errors.ts';
import { ChatV2Error } from './error.ts';
import { ensureSessionWritable } from './handlers.ts';
import { errorText, type ChatLogger } from './logger.ts';
import { newVariant } from './variant-values.ts';
import { generateMessageId } from './message-values.ts';
import { KILL_SWITCH_BLOCKED_MESSAGE, StreamGuard, type ChatV2State, type StreamRegistration } from './state.ts';
import { isModelMultimodal, type BackendSendRequest, type SendModelLookup, type SendPipelinePort } from './send-message.ts';
import type { VfsReferenceAccess } from './reference-counts.ts';
import { contextSnapshotAllResourceIds, sendRefToContextRef } from './context-snapshot.ts';
import { createUserRefsSnapshot } from './user-message-builder.ts';
import { prepareRetryAttachments, type RetryAttachmentDeps } from './retry-attachments.ts';
import {
  applyOriginalSkillSnapshotOverrides, applyReplayModeOverrides, filterPathMapForSendRefs,
  restoreContextRefsFromSnapshot,
} from './context-restore.ts';

/** L06 `agentSubagent.cancelWorkersDispatchedIn`; absent provider is the Rust no-op path. */
export interface DispatchedWorkerCanceller { cancelWorkersDispatchedIn(sessionId: string, messageIds: string[]): void }

export interface RetryCommandDeps {
  deviceId?: string;
  database: ChatV2Database;
  state: ChatV2State;
  pipeline: SendPipelinePort;
  llm: SendModelLookup;
  contextRefs: RetryAttachmentDeps;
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
  input: { edit: MessageEdit } | MessageRetry, expectedFollowingIds: string[] | undefined,
  updateRetained?: (tx: SqlExecutor, current: ChatMessage) => void): string[] {
  const { log } = deps;
  const action = 'edit' in input ? 'edit' : 'retry';
  const conn = databaseOperation(() => deps.database.getConnSafe());
  const { ids, resourceIds } = databaseOperation(() => conn.transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    const all = 'edit' in input ? verifiedEditMessages(tx, input.edit)
      : verifiedRetryMessages(tx, input, !!updateRetained);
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
    let completed = false;
    try {
      const result = await pipeline.execute(window, request, registration.token.signal, state);
      completed = true;
      log.info(`[ChatV2::handlers] ${label} pipeline completed: session_id=${sessionId}, assistant_message_id=${result}`);
    } catch (error) {
      if (error instanceof ChatV2Error && error.kind === 'Cancelled') {
        log.info(`[ChatV2::handlers] ${label} pipeline cancelled: session_id=${sessionId}`);
      } else {
        log.error(`[ChatV2::handlers] ${label} pipeline error: session_id=${sessionId}, error=${errorText(error)}`);
      }
    } finally { guard.dispose(completed); }
  })());
}

/** Promote a legacy single answer before clearing its turn-level stop/error flags. */
function originalVersion(reply: ChatMessage): Variant {
  const meta = reply._meta;
  const params = meta?.chatParams;
  const configured = params && typeof params === 'object' && 'modelId' in params ? params.modelId : null;
  return {
    id: `var_v1_${reply.id}`,
    modelId: typeof meta?.modelId === 'string' && meta.modelId ? meta.modelId
      : typeof configured === 'string' ? configured : 'default',
    blockIds: reply.blockIds,
    status: meta?.stoppedByUser ? 'cancelled' : meta?.terminalError ? 'error' : 'success',
    ...(typeof meta?.terminalError === 'string' && meta.terminalError ? { error: meta.terminalError } : {}),
    ...(meta?.usage ? { usage: meta.usage } : {}),
    createdAt: reply.timestamp,
    meta: {
      ...(meta?.executionSnapshot ? { executionSnapshot: meta.executionSnapshot } : {}),
      ...(meta?.skillSnapshotBefore ? { skillSnapshotBefore: meta.skillSnapshotBefore } : {}),
      ...(meta?.skillSnapshotAfter ? { skillSnapshotAfter: meta.skillSnapshotAfter } : {}),
      ...(meta?.skillRuntimeBefore ? { skillRuntimeBefore: meta.skillRuntimeBefore } : {}),
      ...(meta?.skillRuntimeAfter ? { skillRuntimeAfter: meta.skillRuntimeAfter } : {}),
      versioned: true,
    },
  };
}

function retryOptions(options: SendOptions | null, { reply, question }: MessageRetry) {
  // Stored snapshots predate the current IPC schema. Validate before rewinding,
  // so a damaged skill list cannot fail later during model/tool setup.
  try {
    const merged = applyOriginalSkillSnapshotOverrides(applyReplayModeOverrides({ ...(options ?? {}) }),
      reply._meta, question.message._meta);
    const lists = [merged.activeSkillIds, merged.executionAllowedTools, merged.mcpTools];
    if (lists.every(list => list == null || (Array.isArray(list) && list.every(id => typeof id === 'string')))) {
      return merged;
    }
  } catch (error) {
    // Sorting a malformed legacy list can fail before the checks above.
    if (!(error instanceof TypeError)) throw error;
  }
  throw new ChatV2Error('Validation', 'The original skill settings are invalid. Retry with the current settings.');
}

/** Model and attachment providers do not accept a signal. Stop must still
 * release the command, and a late completion must not rewind a newer turn. */
async function prepareRetry(deps: RetryCommandDeps, registration: StreamRegistration,
  original: MessageRetry, options: SendOptions | null): Promise<{ refs: SendContextRef[] | null; pathMap: Record<string, string> | null; verify?(): void }> {
  const { state, log } = deps;
  const { sessionId } = original.reply;
  const { signal } = registration.token;
  const check = () => {
    if (signal.aborted || state.registrationGeneration(sessionId) !== registration.generation) {
      throw new ChatV2Error('Cancelled');
    }
  };
  let stop: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(new ChatV2Error('Cancelled'));
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const attachmentOnly = !rustTrim(original.question.content);
    const modelId = options?.modelId?.trim() || options?.model2OverrideId || null;
    const parallel = options?.parallelModelIds;
    const ids = attachmentOnly && parallel && parallel.length > 1 ? parallel : [modelId];
    const capabilities = await Promise.race([cancelled, Promise.all(ids.map(id => isModelMultimodal(deps.llm, id, log)))]);
    const multimodal = capabilities.every(Boolean);
    check();
    log.info(`[ChatV2::handlers] Retry: model_id=${debugOption(modelId)}, is_multimodal=${multimodal}`);
    if (attachmentOnly) {
      return await Promise.race([cancelled, prepareRetryAttachments(deps.contextRefs, original.question.message,
        multimodal, 'wholeMessage')]);
    }
    const snapshot = original.question.message._meta?.contextSnapshot;
    if (snapshot == null) return { refs: null, pathMap: null };
    const restored = await Promise.race([cancelled, restoreContextRefsFromSnapshot(deps.contextRefs, snapshot, multimodal, log)]);
    check();
    return restored;
  } catch (error) {
    check();
    if (error instanceof ChatV2Error) throw error;
    log.warn(`[ChatV2::handlers] Retry could not restore the original references: ${errorText(error)}`);
    throw new ChatV2Error('Validation', 'Could not restore the original attachments. Reopen the conversation and retry.');
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}

/** `chat_v2_retry_message` (send_message.rs:919-1240). */
export async function retryMessageAction(deps: RetryCommandDeps, sessionId: string, messageId: string,
  options: (SendOptions & { preserveVariant?: boolean | null }) | null, window: WindowRef, expectedFollowingIds?: string[]): Promise<RetryMessageResult> {
  const { database, state, log } = deps;
  log.info(`[ChatV2::handlers] chat_v2_retry_message: session_id=${sessionId}, message_id=${messageId}`);
  const { original, followingIds } = databaseOperation(() => database.getConnSafe().transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    return {
      original: readMessageRetry(tx, sessionId, messageId),
      followingIds: expectedFollowingIds ?? retryFollowingIds(tx, sessionId, messageId),
    };
  }));
  const registration = admitAndRegister(state, sessionId);
  const guard = new StreamGuard(state, sessionId, registration);
  let spawned = false;
  try {
    const { reply, question } = original;
    const modelId = options?.modelId ?? null;
    const { refs: restoredRefs, pathMap: restoredPathMap, verify } = await prepareRetry(deps, registration, original, options);
    if (!state.registrationForToken(sessionId, registration.token)) throw new ChatV2Error('Cancelled');
    verify?.();
    if (restoredRefs !== null && restoredRefs.length > 0) {
      log.info(`[ChatV2::handlers] Retry with restored context refs: count=${restoredRefs.length}`);
    }
    const merged = retryOptions(options, original);
    const first = options?.preserveVariant && !reply.variants?.length ? originalVersion(reply) : undefined;
    const next = options?.preserveVariant
      ? { ...newVariant(modelId ?? reply.variants?.at(-1)?.modelId ?? first?.modelId ?? 'default'),
          status: 'streaming', meta: { versioned: true } }
      : undefined;
    const toDelete = rewindMessages(deps, sessionId, messageId, original, followingIds,
      next ? (tx, current) => reserveMessageVersion(tx, current, first, next, deps.deviceId) : undefined);
    const send = {
      ...merged,
      skipUserMessageSave: true,
      ...(next ? { skipAssistantMessageSave: true, targetVariantId: next.id } : {}),
      streamGeneration: registration.generation,
    };
    const request: BackendSendRequest = {
      // L03 excludes the current question from history by ID. A generated
      // placeholder here would submit it twice on versioned retries.
      sessionId, content: question.content, options: send, userMessageId: next ? question.message.id : null,
      ...(!next ? { retrySourceUserId: question.message.id } : {}),
      assistantMessageId: messageId, userContextRefs: restoredRefs, pathMap: restoredPathMap, workspaceId: null,
    };
    spawnPipeline(deps, window, request, registration, guard, 'Retry');
    spawned = true;
    return {
      message_id: messageId,
      ...(next ? { new_variant_id: next.id } : {}),
      ...(toDelete.length === 0 ? {} : { deleted_message_ids: toDelete }),
    };
  } finally { if (!spawned) guard.dispose(false); }
}

/** `chat_v2_edit_and_resend` (send_message.rs:1268-1698). */
export async function editAndResendAction(deps: RetryCommandDeps, sessionId: string, messageId: string,
  newContent: string, newContextRefs: SendContextRef[] | null, newPathMap: Record<string, string> | null,
  options: SendOptions | null, window: WindowRef, expectedFollowingIds?: string[]): Promise<EditAndResendResult> {
  const { database, state, log } = deps;
  log.info(`[ChatV2::handlers] chat_v2_edit_and_resend: session_id=${sessionId}, message_id=${messageId}, new_content_len=${utf8ByteLength(newContent)}`);
  const edit = databaseOperation(() => database.getConnSafe().transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    if (rustTrim(newContent) === '') throw new ChatV2Error('Validation', 'New content cannot be empty');
    return readMessageEdit(tx, sessionId, messageId, expectedFollowingIds);
  }));
  const original = edit.message;
  const registration = admitAndRegister(state, sessionId);
  const guard = new StreamGuard(state, sessionId, registration);
  let spawned = false;
  try {
    const originalSnapshot = original._meta?.contextSnapshot ?? null;
    let finalRefs: SendContextRef[] | null;
    let finalPathMap: Record<string, string> | null;
    if (newContextRefs !== null) {
      if (newContextRefs.length === 0) log.info('[ChatV2::handlers] Edit and resend with EXPLICIT empty context refs');
      else log.info(`[ChatV2::handlers] Edit and resend with NEW context refs: count=${newContextRefs.length}`);
      finalRefs = structuredClone(newContextRefs);
      // A new revision can reuse a resource ID. Its predecessor's staged
      // paths are not valid for the replacement bytes.
      const pathRefs = newPathMap !== null ? newContextRefs : newContextRefs.filter(ref =>
        originalSnapshot?.userRefs?.some(old => old.resourceId === ref.resourceId
          && old.hash === ref.hash && old.typeId === ref.typeId));
      finalPathMap = filterPathMapForSendRefs(newPathMap ?? originalSnapshot?.pathMap, pathRefs);
    } else {
      const modelId = options?.modelId ?? null;
      const { signal } = registration.token;
      const check = () => {
        if (signal.aborted || state.registrationGeneration(sessionId) !== registration.generation) {
          throw new ChatV2Error('Cancelled');
        }
      };
      // Providers cannot abort their reads. Stop must still finish the IPC,
      // and a late result cannot take over the next stream's registration.
      let stop!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        stop = () => reject(new ChatV2Error('Cancelled'));
        signal.addEventListener('abort', stop, { once: true });
      });
      try {
        const multimodal = await Promise.race([cancelled, isModelMultimodal(deps.llm, modelId, log)]);
        check();
        log.info(`[ChatV2::handlers] Edit and resend: model_id=${debugOption(modelId)}, is_multimodal=${multimodal}`);
        // Best-effort replay skips unreadable entries. Edits persist the
        // result, so distinguish an unavailable database from a removed file.
        const context = deps.contextRefs;
        const { resources, attachments } = context;
        let readFailed = false;
        const read = <T>(query: () => T) => {
          try { return query(); }
          catch (error) { readFailed = true; throw error; }
        };
        const restored = originalSnapshot === null ? null
          : await Promise.race([cancelled, restoreContextRefsFromSnapshot({
            ...context,
            getConnection: () => read(() => context.getConnection()),
            resources: resources.getLiveResource ? { ...resources,
              getLiveResource: (db, id) => read(() => resources.getLiveResource!(db, id)) } : resources,
            attachments: attachments && { getById: (...args) => read(() => attachments.getById(...args)) },
          }, originalSnapshot, multimodal, log)]);
        check();
        if (readFailed) throw new ChatV2Error('Validation', 'Could not restore the original attachments. Reopen the conversation and retry.');
        finalRefs = restored?.refs ?? null;
        finalPathMap = restored?.pathMap ?? null;
      } catch (error) {
        check();
        if (error instanceof ChatV2Error) throw error;
        throw new ChatV2Error('Validation', 'Could not restore the original attachments. Reopen the conversation and retry.');
      } finally {
        signal.removeEventListener('abort', stop);
      }
      if (finalRefs !== null && finalRefs.length > 0) {
        log.info(`[ChatV2::handlers] Edit and resend with restored context refs: count=${finalRefs.length}`);
      }
    }

    // Resolve the original policy and prepare the exact saved snapshot before
    // committing a destructive rewind. Old snapshots predate IPC validation.
    let merged;
    let snapshot: ContextSnapshot | null | undefined;
    try {
      merged = applyOriginalSkillSnapshotOverrides(applyReplayModeOverrides({ ...(options ?? {}) }), original._meta, null);
      const lists = [merged.activeSkillIds, merged.executionAllowedTools, merged.mcpTools];
      if (lists.some(list => list != null && (!Array.isArray(list) || list.some(id => typeof id !== 'string')))) {
        throw new ChatV2Error('Validation', 'The original skill settings are invalid. Retry with the current settings.');
      }
      if (finalRefs !== null) {
        snapshot = createUserRefsSnapshot(finalRefs.map(sendRefToContextRef));
        if (snapshot && finalPathMap !== null) snapshot.pathMap = { ...finalPathMap };
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new ChatV2Error('Validation', 'The original context is incomplete. Reopen the conversation and retry.');
    }
    const assistantMessageId = generateMessageId();
    merged = { ...merged, skipUserMessageSave: true, streamGeneration: registration.generation };
    if (!state.registrationForToken(sessionId, registration.token)) throw new ChatV2Error('Cancelled');
    const toDelete = rewindMessages(deps, sessionId, messageId, { edit }, edit.following, tx => {
      if (invalidateCompactionForMessage(tx, sessionId, messageId, log) && getActiveCompaction(tx, sessionId)) {
        throw new ChatV2Error('Database', 'Could not clear the old conversation summary. Please retry.');
      }
      saveMessageEdit(tx, edit, newContent, snapshot, newContextRefs === null
        && !!deps.contextRefs.attachments && !!deps.contextRefs.resources.getLiveResource);
    });
    const request: BackendSendRequest = {
      sessionId, content: newContent, options: merged as BackendSendRequest['options'], userMessageId: messageId,
      assistantMessageId, userContextRefs: finalRefs, pathMap: finalPathMap, workspaceId: null,
    };
    spawnPipeline(deps, window, request, registration, guard, 'Edit and resend');
    spawned = true;
    return { new_message_id: assistantMessageId, ...(toDelete.length === 0 ? {} : { deleted_message_ids: toDelete }) };
  } finally { if (!spawned) guard.dispose(false); }
}
