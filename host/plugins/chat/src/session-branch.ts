/**
 * Session branching. Rust source: `chat_v2/handlers/manage_session.rs:1578-2059`.
 *
 * Copies the source prefix in one IMMEDIATE transaction, remaps every
 * message/block/variant id and clones a self-contained active compaction.
 * VFS references are incremented only after COMMIT.
 */
import type { ChatLogger } from './logger.ts';
import { adjustVfsRefsWithRetry, type VfsReferenceAccess } from './reference-counts.ts';
import type { ChatSession, SessionState } from '../api.ts';
import type { DatabaseHandle, TransactionScope } from '../../../platform/storage/api.ts';
import { StorageError } from '../../../platform/storage/api.ts';
import { now, toRfc3339Opts } from '../../../platform/time/index.ts';
import { ChatV2Error } from './error.ts';
import { ensureSessionWritable } from './handlers.ts';
import { generateSessionId } from './types.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { resolvedSkillState } from './session-metadata.ts';
import { applySkillState } from './session-actions.ts';
import type { SessionSkillState } from '../repository/session-state.ts';
import type { SkillState } from './session-actions.ts';
import { incrementSkillVersion } from './session-skill-state.ts';
import { getMessageBlocks, updateBlock } from '../repository/blocks.ts';
import { branchPrefix, branchSource, copyBranchHistory, copyBranchState } from '../repository/session-branch.ts';
import { getActiveHistoryCompaction } from '../repository/history-replay.ts';
import { createSession } from '../repository/sessions.ts';
import {
  createCompaction, setSessionLastCompaction,
  type CompactionRecord,
} from '../repository/compactions.ts';
import { loadSessionState } from '../repository/session-state.ts';

export const SUPER_AGENT_METADATA_KEY = 'super_agent';

function statusDebug(status: string): string {
  if (status === 'archived') return 'Archived';
  if (status === 'deleted') return 'Deleted';
  return 'Active';
}

/** `SessionSkillState::without_branch_local_skills` (types.rs:1290-1298). */
function withoutBranchLocalSkills(state: SessionSkillState): SkillState {
  const next: SkillState = {
    manualPinnedSkillIds: [...(state.manualPinnedSkillIds ?? [])],
    modeRequiredBundleIds: [...(state.modeRequiredBundleIds ?? [])],
    agenticSessionSkillIds: [...(state.agenticSessionSkillIds ?? [])],
    branchLocalSkillIds: [...(state.branchLocalSkillIds ?? [])],
    effectiveAllowedExternalServers: [...(state.effectiveAllowedExternalServers ?? [])],
    version: state.version ?? 0,
    ...(state.legacyMigrated === undefined ? {} : { legacyMigrated: state.legacyMigrated }),
  };
  if (next.branchLocalSkillIds.length > 0) {
    next.branchLocalSkillIds = [];
    next.version = incrementSkillVersion(next.version);
  }
  next.legacyMigrated = false;
  return next;
}

function isSummaryOnly(record: CompactionRecord): boolean {
  return record.tailStartMessageId === record.summaryMessageId;
}

/** `branch_session_in_db` (manage_session.rs:1578-2059). */
export function branchSessionInDb(
  db: DatabaseHandle, sourceSessionId: string, upToMessageId: string,
  log: ChatLogger,
): [ChatSession, string[]] {
  let branched: [ChatSession, string[]] | undefined;
  try {
    db.transaction((tx) => {
      branched = branchInTransaction(tx, sourceSessionId, upToMessageId, log);
    }, { behavior: 'immediate' });
  } catch (error) {
    if (error instanceof StorageError) {
      throw new ChatV2Error('Database', branched === undefined ? error.message : `Failed to commit branch transaction: ${error.message}`);
    }
    throw error;
  }
  return branched!;
}

function branchInTransaction(
  tx: TransactionScope, sourceSessionId: string, upToMessageId: string,
  log: ChatLogger,
): [ChatSession, string[]] {
  const sourceSession = branchSource(tx, sourceSessionId);
  ensureSessionWritable(tx, sourceSessionId);
  if (sourceSession.persistStatus !== 'active') {
    throw new ChatV2Error('Validation',
      `Source session is not active (status: ${statusDebug(sourceSession.persistStatus)}): ${sourceSessionId}`);
  }
  const sourceCompaction = getActiveHistoryCompaction(tx, sourceSessionId, log);
  const prefix = branchPrefix(tx, sourceSessionId, upToMessageId, sourceCompaction);
  const timestamp = now();
  const wireTimestamp = toRfc3339Opts(timestamp.epochNanos, 'AutoSi', true);
  const newSessionId = generateSessionId();
  // Rust distinguishes SQL NULL (`None` → `{}`) from a JSON `null` payload
  // (`Some(Value::Null)` → kept as-is, no `branchedFrom` insertion).
  const metadataSource = sourceSession.metadata === undefined ? {} : sourceSession.metadata;
  if (isJsonObject(metadataSource)) {
    const metadata = metadataSource;
    // An isolated Study Space's exclusions are keyed by the local message IDs.
    const boundary = metadata.sessionInferenceBoundary;
    if (isJsonObject(boundary) && Array.isArray(boundary.excludedMessageIds)) {
      boundary.excludedMessageIds = boundary.excludedMessageIds.flatMap(id =>
        typeof id === 'string' ? prefix.messageIds.get(id) ?? [] : []);
    }
    if (isJsonObject(metadata.chatV2Draft) && metadata.chatV2Draft.hidden) delete metadata.chatV2Draft;
    if (SUPER_AGENT_METADATA_KEY in metadata) {
      delete metadata[SUPER_AGENT_METADATA_KEY];
      delete metadata.pinned;
    }
    metadata.branchedFrom = {
      sessionId: sourceSessionId,
      messageId: upToMessageId,
      compactionId: sourceCompaction === null ? null : sourceCompaction.id,
      branchedAt: timestamp.rfc3339,
    };
  }

  const newSession: ChatSession = {
    id: newSessionId,
    mode: 'chat',
    title: sourceSession.title === undefined || sourceSession.title === null
      ? null : `${sourceSession.title} (branch)`,
    description: sourceSession.description,
    titleLocked: true,
    persistStatus: 'active',
    createdAt: wireTimestamp,
    updatedAt: wireTimestamp,
    metadata: metadataSource,
    groupId: sourceSession.groupId,
  };
  createSession(tx, newSession);

  const resourceIds = copyBranchHistory(tx, newSessionId, prefix);
  if (prefix.compaction !== null) {
    cloneCompaction(tx, prefix.compaction, newSessionId, prefix.messageIds, timestamp.millis, log);
  }

  const sourceState = loadSessionState(tx, sourceSessionId);
  if (sourceState !== null) {
    const branchedState: SessionState = { sessionId: newSessionId, updatedAt: timestamp.rfc3339 };
    applySkillState(branchedState, withoutBranchLocalSkills(resolvedSkillState(sourceState)));
    copyBranchState(tx, sourceSessionId, branchedState);
  }

  return [newSession, resourceIds];
}

/** Steps 10 of `branch_session_in_db`: clone a self-contained active compaction. */
function cloneCompaction(
  tx: TransactionScope, sourceRecord: CompactionRecord, newSessionId: string,
  messageIdMap: Map<string, string>, nowMs: number,
  log: ChatLogger,
): void {
  const summaryOnly = isSummaryOnly(sourceRecord);
  const summaryMessageId = messageIdMap.get(sourceRecord.summaryMessageId);
  const tailStartMessageId = summaryOnly ? summaryMessageId : messageIdMap.get(sourceRecord.tailStartMessageId);
  if (!summaryMessageId || !tailStartMessageId) return;

  const branchRecord: CompactionRecord = {
    id: `cmp_${globalThis.crypto.randomUUID()}`,
    sessionId: newSessionId,
    summaryMessageId,
    tailStartMessageId,
    tailStartTimeCreated: sourceRecord.tailStartTimeCreated,
    reason: 'branch',
    isAuto: false,
    isOverflow: sourceRecord.isOverflow,
    tokensBefore: null,
    tokensAfter: null,
    modelId: sourceRecord.modelId,
    modelConfigId: sourceRecord.modelConfigId,
    previousCompactionId: null,
    rangeStartMessageId: sourceRecord.rangeStartMessageId === null
      ? null : (messageIdMap.get(sourceRecord.rangeStartMessageId) ?? null),
    rangeEndMessageId: sourceRecord.rangeEndMessageId === null
      ? null : (messageIdMap.get(sourceRecord.rangeEndMessageId) ?? null),
    compactedMessageCount: sourceRecord.compactedMessageCount,
    createdAt: nowMs,
  };
  createCompaction(tx, branchRecord);
  setSessionLastCompaction(tx, newSessionId, branchRecord.id, log);

  for (const block of getMessageBlocks(tx, branchRecord.summaryMessageId, log)) {
    if (block.type !== 'compaction_summary') continue;
    const metadata = block.toolOutput ?? {};
    if (metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)) {
      const object = metadata as Record<string, unknown>;
      object.sessionId = newSessionId;
      object.compactionId = branchRecord.id;
      object.previousCompactionId = null;
      object.reason = 'branch';
      object.rangeStartMessageId = branchRecord.rangeStartMessageId;
      object.rangeEndMessageId = branchRecord.rangeEndMessageId;
      object.tailStartMessageId = branchRecord.tailStartMessageId;
      delete object.tokensBefore;
      delete object.tokensAfter;
      delete object.tailMessageCount;
      // The source digest was verified before cloning. Its tombstone IDs
      // belong to the original session and are absent from the live copy.
      delete object.excludedHistoryDigest;
    }
    updateBlock(tx, { ...block, toolOutput: metadata }, log);
  }
  if (getActiveHistoryCompaction(tx, newSessionId, log)?.id !== branchRecord.id) {
    throw new ChatV2Error('Database', 'Could not save the branch summary. Please try again.');
  }
}

/** `chat_v2_branch_session` (manage_session.rs:711-759). */
export function branchSessionAction(
  db: DatabaseHandle, sourceSessionId: string, upToMessageId: string,
  log: ChatLogger, refs: VfsReferenceAccess,
): ChatSession {
  log.info(`[ChatV2::handlers] chat_v2_branch_session: source=${sourceSessionId}, upTo=${upToMessageId}`);
  if (!sourceSessionId.startsWith('sess_') && !sourceSessionId.startsWith('agent_')
    && !sourceSessionId.startsWith('subagent_')) {
    throw new ChatV2Error('Validation', `Invalid source session_id format: ${sourceSessionId}`);
  }
  const [session, resourceIds] = branchSessionInDb(db, sourceSessionId, upToMessageId, log);
  adjustVfsRefsWithRetry(refs, resourceIds, 'increment', `branch_session(${sourceSessionId} -> ${session.id})`, log);
  log.info(`[ChatV2::handlers] Branched session created: id=${session.id}, from=${sourceSessionId}`);
  return session;
}
