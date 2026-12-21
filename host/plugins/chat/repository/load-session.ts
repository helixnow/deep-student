/**
 * Full-session load. Rust source: `chat_v2/repo.rs:2404-2483`.
 */
import type {
  AttachmentMeta, ChatMessage, LoadSessionResponse, MessageBlock, SharedContext, SourceInfo, TokenUsage, Variant, VariantMeta,
} from '../api.ts';
import { StorageError, type DatabaseHandle, type SqlExecutor } from '../../../platform/storage/api.ts';
import { managedAttachmentPath } from '../../../platform/util/managed-attachments.ts';
import { ChatV2Error } from '../src/error.ts';
import type { ChatLogger } from '../src/logger.ts';
import { databaseOperation } from './errors.ts';
import { getSession, liveRowSql } from './sessions.ts';
import { readHistoryWindow } from './messages.ts';
import { toWireBlock } from './blocks.ts';
import { loadSessionState } from './session-state.ts';

/** Pin one SQLite snapshot for the message, block, state and count queries of a history IPC. */
export function withHistorySnapshot<T>(db: DatabaseHandle, read: (conn: SqlExecutor) => T): T {
  return databaseOperation(() => {
    try { return db.transaction(read); }
    catch (error) {
      // BUSY here means the host's own async writer has the transaction slot.
      // Desktop still allows synchronous WAL reads on the primary connection.
      // Single-connection platforms reject those reads too. Never mask SQLITE errors.
      if (error instanceof StorageError && error.code === 'BUSY') return read(db);
      throw error;
    }
  });
}

// Stored variants can carry round timings and fields synced from a newer client.
// L04 disallows extra keys. Keep these lists exhaustive as the wire types evolve.
const variantFields: Record<keyof Variant, true> = {
  id: true, modelId: true, configId: true, blockIds: true, status: true, error: true,
  createdAt: true, usage: true, meta: true,
};
const variantMetaFields: Record<keyof VariantMeta, true> = {
  executionSnapshot: true, canonicalArtifacts: true, skillSnapshotBefore: true, skillSnapshotAfter: true,
  skillRuntimeBefore: true, skillRuntimeAfter: true, toolFacePrefix: true, versioned: true,
};
const usageFields: Record<keyof TokenUsage, true> = {
  promptTokens: true, completionTokens: true, totalTokens: true, source: true, reasoningTokens: true,
  cachedTokens: true, cacheWriteTokens: true, lastRoundPromptTokens: true, lastRoundInputTokens: true,
};
const attachmentFields: Record<keyof AttachmentMeta, true> = {
  id: true, name: true, type: true, mimeType: true, size: true, previewUrl: true, status: true, error: true,
};
const sharedFields: Record<keyof SharedContext, true> = {
  ragSources: true, memorySources: true, graphSources: true, webSearchSources: true, multimodalSources: true,
  ragBlockId: true, memoryBlockId: true, graphBlockId: true, webSearchBlockId: true, multimodalBlockId: true,
};
const sourceFields: Record<keyof SourceInfo, true> = {
  title: true, url: true, snippet: true, score: true, metadata: true,
};

function retainWireFields<T extends object>(value: T, fields: Record<keyof T, true>): void {
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) delete (value as Record<string, unknown>)[key];
  }
}

/** Only project the IPC response. Keep the original legacy snapshot and its sync history intact. */
export function projectHistoryForIpc(messages: readonly ChatMessage[], blocks: readonly MessageBlock[]): void {
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const message of messages) {
    // A separately deleted block can still be referenced by several variants.
    const belongsToMessage = (id: string) => byId.get(id)?.messageId === message.id;
    const meta = message._meta;
    if (Array.isArray(message.blockIds)) {
      const retained = message.blockIds.filter(belongsToMessage);
      // A user's original text is also persisted in the model replay snapshot.
      if (message.role === 'user' && retained.length !== message.blockIds.length && Array.isArray(meta?.canonicalContent)) {
        // Legacy meta_json can contain untyped values alongside valid references.
        meta.canonicalContent = meta.canonicalContent.filter(part => typeof part?.type === 'string' && part.type !== 'text');
      }
      message.blockIds = retained;
    }
    for (const variant of message.variants ?? []) {
      retainWireFields(variant, variantFields);
      if (variant.meta) retainWireFields(variant.meta, variantMetaFields);
      if (variant.usage) retainWireFields(variant.usage, usageFields);
      if (Array.isArray(variant.blockIds)) variant.blockIds = variant.blockIds.filter(belongsToMessage);
    }
    // A cancellation can commit even when the executor's final UPDATE did
    // not. A running receipt contains progress data, not a successful result.
    // Project only explicit stops, leaving concurrent sibling runs alone.
    if (message.role === 'assistant' && Array.isArray(message.blockIds)) {
      for (const id of message.blockIds) {
        const block = byId.get(id);
        if (!block?.toolName || block.status !== 'running') continue;
        const versions = message.variants?.filter(v => v.blockIds?.includes(id));
        const stopped = versions?.length ? versions.every(v => v.status === 'cancelled')
          : !message.variants?.length && meta?.stoppedByUser === true;
        if (stopped) {
          block.status = 'error';
          block.error ??= 'Stream cancelled';
        }
      }
    }
    if (message.sharedContext) {
      retainWireFields(message.sharedContext, sharedFields);
      for (const sources of Object.values(message.sharedContext)) {
        if (Array.isArray(sources)) {
          for (const source of sources) retainWireFields<SourceInfo>(source, sourceFields);
        }
      }
    }
    if (Array.isArray(meta?.toolResults)) {
      meta.toolResults = meta.toolResults.filter(result => {
        if (!result.blockId || belongsToMessage(result.blockId)) return true;
        if (result.toolCallId && meta.responseReasoningItems) delete meta.responseReasoningItems[result.toolCallId];
        return false;
      });
    }
    if (!Array.isArray(message.attachments)) continue;
    for (const attachment of message.attachments) {
      retainWireFields(attachment, attachmentFields);
      if (attachment?.type !== 'image' || !attachment.previewUrl) continue;
      const path = managedAttachmentPath(attachment.previewUrl);
      if (path?.startsWith('images/') || path?.startsWith('notes_assets/')) attachment.previewUrl = path;
    }
  }
}

export function loadSessionFull(db: SqlExecutor, sessionId: string, log?: ChatLogger): LoadSessionResponse {
  return loadHistory(db, sessionId, null, log);
}

export const LOAD_SESSION_TAIL_BYTE_BUDGET = 2 * 1024 * 1024;
export const LOAD_SESSION_TAIL_MIN_MESSAGES = 2;

/** `tail_window_len_within_budget` (repo.rs:2526-2548). */
function tailWindowLength(db: SqlExecutor, sessionId: string, tailLimit: number, byteBudget: number): number {
  const rows = db.all<{ size: number }>(`SELECT
      COALESCE(LENGTH(CAST(m.meta_json AS BLOB)), 0) + COALESCE(LENGTH(CAST(m.variants_json AS BLOB)), 0)
      + COALESCE(LENGTH(CAST(m.attachments_json AS BLOB)), 0) + COALESCE(LENGTH(CAST(m.shared_context_json AS BLOB)), 0)
      + COALESCE((SELECT SUM(COALESCE(LENGTH(CAST(b.content AS BLOB)), 0) + COALESCE(LENGTH(CAST(b.tool_input_json AS BLOB)), 0)
          + COALESCE(LENGTH(CAST(b.tool_output_json AS BLOB)), 0) + COALESCE(LENGTH(CAST(b.citations_json AS BLOB)), 0))
        FROM chat_v2_blocks b WHERE b.message_id = m.id AND ${liveRowSql(db, 'b')}), 0) AS size
    FROM chat_v2_messages m WHERE m.session_id = ?1 AND ${liveRowSql(db, 'm')}
    ORDER BY m.timestamp DESC, m.rowid DESC LIMIT ?2`, [sessionId, tailLimit]);
  let taken = 0;
  let used = 0;
  for (const row of rows) {
    const size = Math.max(0, row.size);
    if (taken >= LOAD_SESSION_TAIL_MIN_MESSAGES && used + size > byteBudget) break;
    used += size;
    taken += 1;
  }
  return taken;
}

/** `load_session_tail_with_conn` (repo.rs:2485-2647). */
export function loadSessionTail(db: SqlExecutor, sessionId: string, tailLimit: number, log?: ChatLogger): LoadSessionResponse {
  return loadSessionTailWithBudget(db, sessionId, tailLimit, LOAD_SESSION_TAIL_BYTE_BUDGET, log);
}

/** repo.rs:2550: production tail loader also uses this injectable-budget path. */
export function loadSessionTailWithBudget(
  db: SqlExecutor, sessionId: string, tailLimit: number, byteBudget: number, log?: ChatLogger,
): LoadSessionResponse {
  return loadHistory(db, sessionId, { tailLimit, byteBudget }, log);
}

function loadHistory(
  db: SqlExecutor, sessionId: string, tail: { tailLimit: number; byteBudget: number } | null, log?: ChatLogger,
): LoadSessionResponse {
  return databaseOperation(() => {
    const started = performance.now();
    const session = getSession(db, sessionId, 'history');
    if (!session) throw new ChatV2Error('SessionNotFound', sessionId);
    const limit = tail && tailWindowLength(db, sessionId, tail.tailLimit, tail.byteBudget);
    const { messages, blocks, total } = readHistoryWindow(db, sessionId,
      limit === null ? { kind: 'full' } : { kind: 'tail', limit }, log);
    const state = loadSessionState(db, sessionId);
    const response: LoadSessionResponse = { session, messages, blocks: blocks.map(toWireBlock) };
    if (limit !== null && total > limit) response.totalMessageCount = total;
    if (state) response.state = state;
    log?.info(`[ChatV2::Repo] Loaded session ${tail ? 'tail' : 'full'}: ${sessionId} with ${messages.length}/${total} messages and ${blocks.length} blocks, total ${Math.floor(performance.now() - started)} ms`);
    return response;
  });
}
