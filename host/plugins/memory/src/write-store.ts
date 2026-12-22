/**
 * Memory note writes + smart writes — TS mirror of
 * `MemoryService::{read, write, append_by_id, update_by_id, delete,
 * update_tags, restore_stale, restore_archived, move_to_folder, batch_*,
 * write_smart, write_batch}`.
 *
 * The facade remains on `MemoryServiceImpl`; this store owns the write logic.
 */
import { reviseFactLines } from './fact-revision.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  BatchOperationResult, MemoryPurpose, MemoryReadOutput, MemoryType, MemoryWriteOutput,
  SmartWriteOutput,
} from '../api.ts';
import type { MemoryVfsDependencies, VfsNote } from '../repository/vfs.ts';
import {
  addItemToFolder, createNote, deleteNoteWithFolderItem, findNoteByTitle, getNote,
  getNoteContent, hasLiveNoteReference, listFoldersByParent, moveItemToFolder, nextUpdatedAt, removeIncomingRefs,
  updateNote,
} from '../repository/vfs.ts';
import {
  cacheResult, clearReservation, finalizeResult, getCachedResult, renewReservation, tryReserve, type Reservation,
} from '../repository/idempotency.ts';
import { markPending, markDisabled } from '../repository/vfs.ts';
import { bindRequest, digestFields, titleMatches } from '../repository/write-guards.ts';
import { authority, snapshotFact, verifyFact, verifyCandidate, type FactFence } from './fact-fence.ts';
import { planFactWrite, type FactDecisionHost, type SmartWriteSource } from './fact-decision.ts';
import type { MemoryDecisionResponse } from './llm-decision.ts';
import type { VfsIndexService } from '../../vfs-index/api.ts';
import { containsSensitivePattern } from './json.ts';
import type { MemoryConfig } from './config.ts';
import {
  isNoteReadableInNamespace,
  owningNamespaceRootForNote,
  TAG_AUTO_IMPORTANT,
  type ResolvedMemoryNamespace,
} from './namespace-scope.ts';
import {
  CONTENT_LIMITS, MAX_BATCH_ITEMS, TAG_ARCHIVED, TAG_IMPORTANT, TAG_LAST_HIT_PREFIX,
  TAG_LAST_INJECTED_PREFIX, TAG_NEEDS_DEDUP_REVIEW, TAG_PURPOSE_PREFIX, TAG_STALE,
  TAG_TYPE_PREFIX, TAG_REF_PREFIX, codepointLength, errorText, factHardRejectReason,
  isReservedSystemName, isTransientScheduleText, memoryTags, memoryTypeFromTags,
  parseMemoryPurpose, parseMemoryType, purposeMatches, sameText, shouldDowngradeSmartMutation,
  typeTag, validateExpectedVersion, ctxGet,
} from './memory-utils.ts';

export type WriteMode = 'create' | 'update' | 'append';

/** Rust `OpTimer::elapsed_ms`: monotonic `Instant`, whole milliseconds. */
function elapsedMs(startedAt: number): number {
  return Math.trunc(performance.now() - startedAt);
}

/**
 * Detects personal learner profile, preference, habit, or standing-instruction facts
 * so they are never falsely rejected by the discipline-knowledge keyword heuristic
 * (e.g. mentioning "概念"/"公式"/"定理" while describing how the learner prefers to learn).
 */
const PERSONAL_LEARNER_FACT_RE = /(?:我是|我的|我自己|我偏好|我喜欢|我最喜欢|我习惯|我擅长|我不擅长|我容易|我平时|我目前|我需要|我希望|我更|我会|我要|给我|帮我|对我|让我|用户是|用户偏好|用户喜欢|用户习惯|用户薄弱|用户背景|学习者|偏好|习惯|薄弱|偏弱|弱项|最喜欢|喜欢|个人背景|学习背景|专业背景|学术背景|教学风格|讲解风格|学习风格|回复风格|表达风格|互动偏好|互动要求|回答要求|回复要求|个人要求|每次|固定|请固定|请务必|请先|请用|请多|请不要|请给我|请帮我|请留|请附带|请出|请举例|请结合|请保持|不要直接|先给|思考题|自测|类比|工科|理科|文科|本科|大一|大二|大三|大四|研一|研二|高一|高二|高三|考研|托福|雅思|四六级|\bi am\b|\bi'm\b|\bmy\b|\bi prefer\b|\bi like\b|\bplease always\b|\balways give me\b)/i;

function isPersonalLearnerFact(title: string, content: string): boolean {
  return PERSONAL_LEARNER_FACT_RE.test(`${title}\n${content}`);
}

export function resolveFactHardRejectReason(title: string, content: string): string | null {
  if (isTransientScheduleText(title, content)) {
    return '检测到仅限当天的临时日程安排，不写入长期核心记忆。';
  }
  if (isPersonalLearnerFact(title, content)) return null;
  return factHardRejectReason(title, content);
}

export interface WriteStoreHost {
  readonly db: DatabaseHandle;
  readonly hostContext: import('@deepseek-ai/cordis').Context;
  readonly deps: MemoryVfsDependencies;
  readonly config: MemoryConfig;
  readonly vfsDatabase: DatabaseHandle;
  rootId(): string;
  activeWriteRootId(): string | null;
  captureAuthority?(): string;
  revalidateToolScope?(): void;
  isNoteWritableInActiveScope?(noteId: string): boolean;
  inOuterTransaction(): boolean;
  provenanceTags(): string[];
  resolveReadNamespace(): ResolvedMemoryNamespace;
  warn(message: string): void;
  info(message: string): void;
  audit(entry: Partial<import('../repository/audit.ts').AuditEntryInput>
    & Pick<import('../repository/audit.ts').AuditEntryInput, 'operation' | 'success'>): void;
  auditWriteSmart(source: 'handler' | 'tool_call' | 'auto_extract', title: string,
    content: string, folder: string | null | undefined, output: SmartWriteOutput,
    sessionId: string | null, durationMs: number): void;
  markPendingBestEffort(resourceId: string): void;
  markDisabledBestEffort(resourceId: string, reason: string): void;
  ensureNoteInMemoryRoot(noteId: string): VfsNote;
  ensureNoteReadable(noteId: string): VfsNote;
  ensureNoteWritable(noteId: string): VfsNote;
  noteRelativeFolderPath(noteId: string, ownerRootId?: string | null): string;
  inspectWriteFolder?(path: string | null | undefined): { id: string | null; pathKey: string };
  resolveWriteTargetFolderId(folderPath: string | null | undefined, strictMissing: boolean): string;
  validateFolderPath(path: string | null | undefined): void;
  isNoteInMemoryRoot(noteId: string, rootId: string): boolean;
  ensureFolder(rootId: string, path: string): string;
  assertWriteFolder?(rootId: string, folderId: string): void;
  withDbOverride<T>(db: DatabaseHandle, fn: () => T): T;
}

export class MemoryWriteStore {
  private readonly host: FactDecisionHost;
  constructor(host: FactDecisionHost) { this.host = host; }
  read(noteId: string): MemoryReadOutput | null {
    const ns = this.host.resolveReadNamespace();
    if (ns.status === 'unavailable') return null;
    const note = getNote(this.host.deps, this.host.db, noteId);
    if (note === undefined || !isNoteReadableInNamespace(this.host.db, note, ns)) return null;
    const ownerRootId = owningNamespaceRootForNote(this.host.db, noteId, ns);
    return {
      noteId: note.id, title: note.title, content: getNoteContent(this.host.deps, this.host.db, noteId),
      folderPath: this.host.noteRelativeFolderPath(noteId, ownerRootId), updatedAt: note.updatedAt,
    };
  }

  write(folderPath: string | null | undefined, title: string, content: string,
    mode: WriteMode): MemoryWriteOutput {
    if (title.trim().length === 0) throw new Error("Invalid argument 'title': 标题不能为空");
    this.validateUserTitle(title);
    this.host.validateFolderPath(folderPath);
    if (containsSensitivePattern(title) || containsSensitivePattern(content)) {
      throw new Error("Invalid argument 'title/content': 包含敏感信息（手机号/身份证/银行卡/邮箱/密码）");
    }
    const maxChars = CONTENT_LIMITS.fact;
    if (codepointLength(content) > maxChars) {
      throw new Error(`Invalid argument 'content': 内容超过 ${maxChars} 字限制（类型: fact）`);
    }
    const folderId = this.host.resolveWriteTargetFolderId(folderPath, true);
    const provTags = this.host.provenanceTags();
    if (mode === 'create') {
      const note = createNote(this.host.deps, this.host.db, { title, content, tags: provTags }, folderId);
      this.host.markPendingBestEffort(note.resourceId);
      return { noteId: note.id, isNew: true, resourceId: note.resourceId };
    }
    const existing = findNoteByTitle(this.host.db, folderId, title);
    if (existing !== undefined) {
      const updated = this.updateWithPending(existing, title, content, mode === 'append');
      return { noteId: existing.id, isNew: false, resourceId: updated.resourceId };
    }
    const note = createNote(this.host.deps, this.host.db, { title, content, tags: provTags }, folderId);
    this.host.markPendingBestEffort(note.resourceId);
    return { noteId: note.id, isNew: true, resourceId: note.resourceId };
  }

  appendById(noteId: string, title: string, content: string): MemoryWriteOutput {
    this.host.ensureNoteWritable(noteId);
    const current = getNoteContent(this.host.deps, this.host.db, noteId);
    const finalContent = current.length === 0 ? content : `${current}\n\n${content}`;
    return this.updateById(noteId, title, finalContent);
  }

  updateById(noteId: string, title: string | null, content: string | null,
    source: SmartWriteSource | 'semantic_dedup' = 'handler', sessionId: string | null = null): MemoryWriteOutput {
    if (title === null && content === null) {
      throw new Error("Invalid argument 'title/content': 至少需要提供 title 或 content 之一");
    }
    // Rust OpTimer (Instant) starts here, service.rs:3323.
    const startedAt = performance.now();
    const note = this.host.ensureNoteWritable(noteId);
    const memoryType = memoryTypeFromTags(note.tags);
    if (title !== null) {
      if (title.trim().length === 0) throw new Error("Invalid argument 'title': 标题不能为空");
      this.validateUserTitle(title);
      if (containsSensitivePattern(title)) {
        throw new Error("Invalid argument 'title': 标题包含敏感信息（手机号/身份证/银行卡/邮箱/密码）");
      }
    }
    if (content !== null) {
      if (containsSensitivePattern(content)) {
        throw new Error("Invalid argument 'content': 内容包含敏感信息（手机号/身份证/银行卡/邮箱/密码）");
      }
      const maxChars = CONTENT_LIMITS[memoryType];
      if (codepointLength(content) > maxChars) {
        throw new Error(`Invalid argument 'content': 内容超过 ${maxChars} 字限制（类型: ${memoryType}）`);
      }
    }
    const updated = this.updateWithPending(note, title, content);
    this.host.audit({ source, operation: 'update', success: true, noteId: note.id, title,
      contentPreview: content, event: 'UPDATE', sessionId, durationMs: elapsedMs(startedAt) });
    return { noteId: note.id, isNew: false, resourceId: updated.resourceId };
  }

  private updateWithPending(note: VfsNote, title: string | null, content: string | null, append = false): VfsNote {
    const mutate = () => {
      this.host.ensureNoteWritable(note.id);
      const finalContent = append
        ? `${getNoteContent(this.host.deps, this.host.db, note.id)}\n\n${content}` : content;
      const updated = updateNote(this.host.deps, this.host.db, note.id, {
        ...(title === null ? {} : { title }),
        ...(finalContent === null ? {} : { content: finalContent }),
        expectedUpdatedAt: note.updatedAt,
      });
      markPending(this.host.deps, this.host.db, updated.resourceId);
      return updated;
    };
    return this.host.inOuterTransaction()
      ? mutate()
      : this.host.vfsDatabase.transaction(
          tx => this.host.withDbOverride(tx as unknown as DatabaseHandle, mutate),
          { behavior: 'immediate' },
        );
  }

  /** Only the last live owner may retire the resource. Queue insertion is
   * mandatory: if it fails, the surrounding transaction restores the note. */
  private deleteInTransaction(note: VfsNote): boolean {
    const { db, deps } = this.host;
    deleteNoteWithFolderItem(deps, db, note.id);
    return this.retireUnreferencedResource(db, note.resourceId);
  }

  retireUnreferencedResource(db: SqlExecutor, resourceId: string): boolean {
    if (hasLiveNoteReference(db, resourceId)) return false;
    const { deps } = this.host;
    deps.repos.embeddingUnits.purgeIndexArtifactsByResource(db, resourceId);
    deps.repos.embeddingDims.refreshCountsFromSegments(db);
    markDisabled(deps, db, resourceId, 'note deleted');
    return true;
  }

  async drainRetiredRows(): Promise<void> {
    // An enclosing writer can still roll back. The index worker also drains
    // committed rows. Never acknowledge them through the disabled Lance stub.
    if (this.host.inOuterTransaction() || this.host.db.inTransaction) return;
    try {
      if (!ctxGet(this.host.hostContext, 'vector')) return;
      const index = ctxGet(this.host.hostContext, 'vfsIndex') as VfsIndexService | undefined;
      await index?.indexing.drainLanceOrphanQueue(200);
    } catch (error) {
      this.host.warn(`[Memory] Failed to drain retired vector rows: ${errorText(error)}`);
    }
  }

  async delete(noteId: string, source: SmartWriteSource | 'semantic_dedup' = 'handler',
    sessionId: string | null = null): Promise<void> {
    const startedAt = performance.now();
    const performDelete = () => {
      const note = this.host.ensureNoteWritable(noteId);
      return { note, retired: this.deleteInTransaction(note) };
    };
    const { note, retired } = this.host.inOuterTransaction()
      ? performDelete()
      : this.host.vfsDatabase.transaction(
          tx => this.host.withDbOverride(tx as unknown as DatabaseHandle, performDelete),
          { behavior: 'immediate' },
        );
    // Keep reference cleanup and audit synchronous while the caller owns the transaction.
    if (retired && !this.host.inOuterTransaction()) await this.drainRetiredRows();
    try { removeIncomingRefs(this.host.deps, this.host.db, noteId, message => this.host.info(message)); }
    catch (error) { this.host.warn(`[Memory] Failed to clean incoming _ref tags for ${noteId}: ${errorText(error)}`); }
    this.host.info(`[Memory] Deleted note: ${noteId}`);
    this.host.audit({ source, operation: 'delete', success: true, noteId, title: note.title, event: 'DELETE',
      sessionId, durationMs: elapsedMs(startedAt) });
  }

  updateTags(noteId: string, userTags: readonly string[]): void {
    const note = this.host.ensureNoteWritable(noteId);
    this.updateTagsWithOcc(noteId, note.updatedAt, userTags);
  }

  updateTagsWithOcc(noteId: string, expectedUpdatedAt: string,
    userTags: readonly string[], source: SmartWriteSource = 'handler',
    sessionId: string | null = null): [VfsNote, VfsNote] {
    const note = this.host.ensureNoteWritable(noteId);
    validateExpectedVersion(note, expectedUpdatedAt);
    const explicitPinRequested = userTags.some(
      tag => tag === 'pinned' || tag === 'global_pin',
    );
    const systemTags = note.tags.filter(
      tag => tag.startsWith('_') && !(explicitPinRequested && tag === TAG_AUTO_IMPORTANT),
    );
    const merged = [
      ...new Set([
        ...systemTags,
        ...userTags.filter(tag => !tag.startsWith('_')),
      ]),
    ];
    const mutate = () => {
      this.host.ensureNoteWritable(noteId);
      return updateNote(this.host.deps, this.host.db, noteId, {
        tags: merged,
        expectedUpdatedAt: expectedUpdatedAt.trim(),
      });
    };
    const updated = this.host.inOuterTransaction()
      ? mutate()
      : this.host.vfsDatabase.transaction(
          tx => this.host.withDbOverride(tx as unknown as DatabaseHandle, mutate),
          { behavior: 'immediate' },
        );
    this.host.audit({ source, operation: 'update_tags', success: true, noteId, sessionId });
    return [note, updated];
  }

  /**
   * memory_executor.rs `remove_stale_tag`: second OCC write on the version returned by
   * `update_tags_with_occ`, dropping `_stale` plus stale `_last_hit:`/`_last_injected:` stamps.
   */
  removeStaleTag(note: VfsNote, sessionId: string | null): VfsNote {
    this.host.ensureNoteWritable(note.id);
    const tags = note.tags.filter(tag => tag !== TAG_STALE
      && !tag.startsWith(TAG_LAST_HIT_PREFIX) && !tag.startsWith(TAG_LAST_INJECTED_PREFIX));
    const updated = updateNote(this.host.deps, this.host.db, note.id, { tags, expectedUpdatedAt: note.updatedAt });
    this.host.audit({ source: 'tool_call', operation: 'update_tags', success: true, noteId: note.id,
      reason: '移除 _stale 标记（用户确认记忆仍然有效）', sessionId });
    return updated;
  }

  getTags(noteId: string): string[] { return this.host.ensureNoteReadable(noteId).tags; }

  restoreStale(noteId: string): boolean {
    const note = this.host.ensureNoteWritable(noteId);
    if (!note.tags.includes(TAG_STALE)) return false;
    const tags = note.tags.filter(tag => tag !== TAG_STALE
      && !tag.startsWith(TAG_LAST_HIT_PREFIX) && !tag.startsWith(TAG_LAST_INJECTED_PREFIX));
    updateNote(this.host.deps, this.host.db, noteId, { tags, expectedUpdatedAt: note.updatedAt });
    this.host.audit({ operation: 'update_tags', success: true, noteId, title: note.title,
      event: 'STALE_RESTORE', reason: '用户在记忆界面手动恢复过时标记' });
    return true;
  }

  restoreArchived(noteId: string): boolean {
    const note = this.host.ensureNoteWritable(noteId);
    if (!note.tags.includes(TAG_ARCHIVED)) return false;
    const tags = note.tags.filter(tag => tag !== TAG_ARCHIVED && tag !== TAG_STALE
      && !tag.startsWith(TAG_LAST_HIT_PREFIX) && !tag.startsWith(TAG_LAST_INJECTED_PREFIX));
    const updated = updateNote(this.host.deps, this.host.db, noteId, { tags, expectedUpdatedAt: note.updatedAt });
    this.host.markPendingBestEffort(updated.resourceId);
    this.host.audit({ operation: 'update_tags', success: true, noteId, title: note.title,
      event: 'ARCHIVE_RESTORE', reason: '用户在记忆界面手动恢复归档记忆，已重新排队建立索引' });
    return true;
  }

  moveToFolder(noteId: string, targetFolderPath: string): void {
    const note = this.host.ensureNoteWritable(noteId);
    this.moveToFolderWithOcc(noteId, note.updatedAt, targetFolderPath);
  }

  moveToFolderWithOcc(noteId: string, expectedUpdatedAt: string,
    targetFolderPath: string, source: SmartWriteSource = 'handler',
    sessionId: string | null = null): [VfsNote, string] {
    this.host.validateFolderPath(targetFolderPath);
    const ns = this.host.resolveReadNamespace();
    const note = this.host.ensureNoteWritable(noteId);
    validateExpectedVersion(note, expectedUpdatedAt);
    const ownerRootId = owningNamespaceRootForNote(this.host.db, noteId, ns) ?? this.host.rootId();
    const previousFolderPath = this.host.noteRelativeFolderPath(noteId, ownerRootId);
    const targetId = targetFolderPath === '' ? ownerRootId : this.host.ensureFolder(ownerRootId, targetFolderPath);
    const updated = this.host.vfsDatabase.transaction(scope => (
      this.host.withDbOverride(scope as unknown as DatabaseHandle, () => {
        this.host.assertWriteFolder?.(ownerRootId, targetId);
        this.host.ensureNoteWritable(noteId);
        const current = getNote(this.host.deps, scope, noteId);
        if (current === undefined) throw new Error(`MemoryNote not found: ${noteId}`);
        const result = updateNote(this.host.deps, scope, noteId, { expectedUpdatedAt: expectedUpdatedAt.trim() });
        moveItemToFolder(this.host.deps, scope, 'note', noteId, targetId);
        return result;
      })
    ), { behavior: 'immediate' });
    this.host.audit({ source, operation: 'move', success: true, noteId, folder: targetFolderPath, sessionId });
    return [updated, previousFolderPath];
  }

  async batchDelete(noteIds: readonly string[]): Promise<BatchOperationResult & { changedIds: string[] }> {
    let succeeded = 0;
    let failed = 0;
    const errors: string[] = [];
    const changedIds: string[] = [];
    for (const noteId of noteIds) {
      try { await this.delete(noteId); succeeded += 1; changedIds.push(noteId); }
      catch (error) {
        failed += 1;
        if (errors.length < 5) errors.push(`${noteId}: ${errorText(error)}`);
      }
    }
    return { total: noteIds.length, succeeded, failed, errors, changedIds };
  }

  batchMove(noteIds: readonly string[], targetFolderPath: string): BatchOperationResult & { changedIds: string[] } {
    let succeeded = 0;
    let failed = 0;
    const errors: string[] = [];
    const changedIds: string[] = [];
    for (const noteId of noteIds) {
      try { this.moveToFolder(noteId, targetFolderPath); succeeded += 1; changedIds.push(noteId); }
      catch (error) {
        failed += 1;
        if (errors.length < 5) errors.push(`${noteId}: ${errorText(error)}`);
      }
    }
    return { total: noteIds.length, succeeded, failed, errors, changedIds };
  }

  async writeSmart(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null, idempotencyKey: string | null | undefined,
    source: 'handler' | 'tool_call' | 'auto_extract' = 'handler',
    sessionId: string | null = null, correctionContext?: string): Promise<SmartWriteOutput> {
    // Rust OpTimer starts before ensure_root_folder_id (service.rs:1750).
    const startedAt = performance.now();
    this.host.rootId();
    if (title.trim().length === 0) throw new Error("Invalid argument 'title': 标题不能为空");
    this.validateUserTitle(title);
    this.host.validateFolderPath(folderPath);
    // Rust returns before acquiring an idempotency reservation for empty internal writes.
    if (content.trim().length === 0) {
      return { noteId: '', event: 'NONE', isNew: false, confidence: 1,
        reason: '内容为空，跳过写入', resourceId: null, downgraded: false };
    }
    const key = idempotencyKey?.trim();
    const internal = key?.startsWith('auto_extract_v2:') || key?.startsWith('compaction_flush:')
      || key?.startsWith('auto_extract_turn:');
    if (internal && source !== 'auto_extract') {
      throw new Error('Invalid argument: reserved memory receipt namespace');
    }
    if (source === 'auto_extract' && (this.host.config.isPrivacyMode()
      || this.host.config.getAutoExtractFrequency?.() === 'off')) {
      return { noteId: '', event: 'SKIPPED', isNew: false, confidence: 1, reason: '自动记忆已关闭',
        resourceId: null, downgraded: false };
    }
    const auth = authority(this.host);
    const guardedKey = !!key && !internal && this.host.captureAuthority !== undefined;
    const fingerprint = digestFields([auth, source, sessionId, folderPath, title, content, memoryType, purpose]);
    let reservation: Reservation | undefined;
    if (key !== undefined && key !== '') {
      // Rust service.rs:1784-1795: allow the in-flight writer to finish, without holding a tx.
      for (let attempt = 0; attempt <= 20; attempt += 1) {
        const cached = getCachedResult(this.host.db, key);
        if (guardedKey) bindRequest(this.host.db, 'request', key, fingerprint, cached !== undefined);
        if (cached !== undefined) return cached;
        reservation = tryReserve(this.host.db, key);
        if (reservation !== undefined) break;
        if (attempt < 20) await new Promise<void>(resolve => setTimeout(resolve, 50));
      }
      if (reservation === undefined) {
        throw new Error('CONFLICT(memory.idempotency.in_progress): 同一幂等键请求正在处理中，请稍后重试');
      }
    }
    try {
      // A batch item or a reservation wait can outlive the original tool admission.
      this.host.revalidateToolScope?.();
      if (auth !== authority(this.host)) throw new Error('CONFLICT(memory.fact.authorization): 写入授权已变更');
      // The fact path must await retrieval/decision before opening the SQLite transaction.
      // Earlier filtering/explicit/privacy branches retain their Rust order and do no search.
      if (memoryType === 'fact' && content.trim().length > 0
        && !containsSensitivePattern(content) && !containsSensitivePattern(title)
        && codepointLength(content) <= CONTENT_LIMITS.fact
        && (source !== 'handler' || resolveFactHardRejectReason(title, content) === null) && !this.host.config.isPrivacyMode()) {
        return await this.writeFactSmart(folderPath, title, content, purpose, source, sessionId,
          startedAt, reservation, correctionContext);
      }
      if (reservation === undefined) {
        return this.writeSmartInner(folderPath, title, content, memoryType, purpose, source, sessionId,
          startedAt);
      }
      // Rust commits the note mutation and the receipt in one transaction; a
      // receipt write failure must roll the note back rather than leave an
      // untracked duplicate for the retry.
      return this.host.vfsDatabase.transaction(tx => {
        // Rust `commit_idempotent_smart_mutation` renews the lease first (service.rs:1151).
        renewReservation(tx, reservation);
        const run = () => {
          const output = this.writeSmartInner(folderPath, title, content, memoryType, purpose, source, sessionId,
          startedAt);
          cacheResult(tx, reservation, output);
          return output;
        };
        return this.host.withDbOverride(tx as unknown as DatabaseHandle, run);
      }, { behavior: 'immediate' });
    } catch (error) {
      if (reservation !== undefined) clearReservation(this.host.vfsDatabase, reservation);
      throw error;
    }
  }

  replayCached(key: string): SmartWriteOutput | undefined {
    const cached = getCachedResult(this.host.db, key);
    return cached;
  }

  private writeSmartInner(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null,
    source: 'handler' | 'tool_call' | 'auto_extract', sessionId: string | null,
    startedAt: number): SmartWriteOutput {
    if (content.trim().length === 0) {
      return { noteId: '', event: 'NONE', isNew: false, confidence: 1,
        reason: '内容为空，跳过写入', resourceId: null, downgraded: false };
    }
    if (containsSensitivePattern(content) || containsSensitivePattern(title)) {
      const reason = '内容包含敏感信息（手机号/身份证/银行卡/邮箱/密码），已拦截。';
      this.host.audit({ source, operation: 'write_smart', success: false, title, contentPreview: content,
        event: 'FILTERED', reason, durationMs: 0 });
      return { noteId: '', event: 'FILTERED', isNew: false, confidence: 1, reason,
        resourceId: null, downgraded: false };
    }
    const maxChars = CONTENT_LIMITS[memoryType];
    if (codepointLength(content) > maxChars) {
      const reason = `内容超过 ${maxChars} 字限制（类型: ${memoryType}）`;
      this.host.audit({ source, operation: 'write_smart', success: false, title, contentPreview: content,
        event: 'FILTERED', reason, durationMs: 0 });
      return { noteId: '', event: 'FILTERED', isNew: false, confidence: 1, reason,
        resourceId: null, downgraded: false };
    }
    if (memoryType === 'note' || memoryType === 'study') {
      const output = this.writeExplicit(folderPath, title, content, memoryType, purpose);
      this.host.auditWriteSmart(source, title, content, folderPath, output, sessionId, elapsedMs(startedAt));
      return output;
    }
    if (memoryType === 'fact' && source === 'handler') {
      const reject = resolveFactHardRejectReason(title, content);
      if (reject !== null) {
        this.host.audit({ source, operation: 'write_smart', success: false, title, contentPreview: content,
          event: 'FILTERED', reason: reject, durationMs: 0 });
        return { noteId: '', event: 'FILTERED', isNew: false, confidence: 1, reason: reject,
          resourceId: null, downgraded: false };
      }
    }
    if (this.host.config.isPrivacyMode()) {
      const targetId = this.host.resolveWriteTargetFolderId(folderPath, false);
      const existing = findNoteByTitle(this.host.db, targetId, title);
      if (existing !== undefined) {
        const output: SmartWriteOutput = { noteId: existing.id, event: 'NONE', isNew: false,
          confidence: 1, reason: '隐私模式：同名记忆已存在（本地标题去重）',
          resourceId: null, downgraded: false };
        return output;
      }
      const created = this.createSmartMemory(folderPath, title, content, memoryType, purpose,
        'ADD', 1, '隐私模式已启用，跳过 LLM 决策并安全降级为新增');
      return created;
    }
    throw new Error('Fact writes must use the asynchronous dedup/decision path');
  }

  /** Rust service.rs:1968-2429. Search/LLM outside the note+receipt transaction. */
  private async writeFactSmart(folderPath: string | null | undefined, title: string, content: string,
    purpose: MemoryPurpose | null, source: SmartWriteSource, sessionId: string | null,
    startedAt: number, reservation: Reservation | undefined, correctionContext?: string): Promise<SmartWriteOutput> {
    const before = snapshotFact(this.host, folderPath, title);
    if (reservation && this.host.captureAuthority && !reservation.key.startsWith('auto_extract_v2:')) {
      bindRequest(this.host.db, 'before', reservation.key, before.stamp);
    }
    const plan = await planFactWrite(this.host, title, content, folderPath, source, sessionId, before, correctionContext);
    if (plan.kind === 'skip') {
      // A temporary outage is never a durable success or a permanent skip.
      if (reservation) clearReservation(this.host.db, reservation);
      this.host.auditWriteSmart(source, title, content, folderPath, plan.output, sessionId, elapsedMs(startedAt));
      return plan.output;
    }
    verifyFact(this.host, before, title);
    const { similar } = plan;
    const decision = plan.decision;
    if (reservation && this.host.captureAuthority && !reservation.key.startsWith('auto_extract_v2:')
      && decision.event !== 'NONE') {
      const target = decision.target_note_id;
      bindRequest(this.host.db, 'candidate', reservation.key,
        digestFields([decision.event, target, target ? plan.versions.get(target) : null, decision.replace_line, ...(decision.merged_line ? [decision.merged_line] : []),
          ...(decision.updated_title ? [decision.updated_title] : []),
          ...(decision.append_lines ? [null, ...decision.append_lines] : [])]));
    }
    if (shouldDowngradeSmartMutation(decision.event, decision.confidence)) {
      const output: SmartWriteOutput = { noteId: similar[0]?.noteId ?? '', event: 'NONE',
        isNew: false, confidence: decision.confidence, resourceId: null, downgraded: true,
        reason: `${decision.reason}（置信度 ${decision.confidence.toFixed(2)} 低于阈值 0.65，降级为 NONE）` };
      finalizeResult(this.host.db, reservation, output);
      this.host.auditWriteSmart(source, title, content, folderPath, output, sessionId, elapsedMs(startedAt));
      return output;
    }
    if (reservation !== undefined) renewReservation(this.host.db, reservation);
    let output: SmartWriteOutput;
    try {
      output = await this.applyFactDecision(folderPath, title, content, purpose, source,
        sessionId, decision, plan.versions, similar[0]?.noteId ?? '', reservation, before);
    } catch (error) {
      this.host.audit({ source, operation: 'write_smart', success: false, title, contentPreview: content,
        folder: folderPath ?? null, reason: errorText(error), sessionId, durationMs: elapsedMs(startedAt) });
      throw error;
    }
    finalizeResult(this.host.db, reservation, output);
    this.host.auditWriteSmart(source, title, content, folderPath, output, sessionId, elapsedMs(startedAt));
    if (plan.needsDedupReview && output.event === 'ADD' && output.noteId !== '') {
      try {
        const note = this.host.ensureNoteWritable(output.noteId);
        if (!note.tags.includes(TAG_NEEDS_DEDUP_REVIEW)) {
          updateNote(this.host.deps, this.host.db, note.id, {
            tags: [...note.tags, TAG_NEEDS_DEDUP_REVIEW], expectedUpdatedAt: note.updatedAt,
          });
        }
        this.host.audit({ source, operation: 'update_tags', success: true, noteId: note.id,
          event: 'NEEDS_DEDUP_REVIEW', sessionId,
          reason: '去重索引未就绪时的显式写入，已照常 ADD 并标记待复核' });
      } catch (error) {
        this.host.warn(`[Memory] 待复核标签写入失败 note_id=${output.noteId} source=${source}: ${errorText(error)}`);
      }
    }
    return output;
  }

  /** Rust commit_idempotent_smart_mutation (1140-1181): sync mutation and receipt, one conn. */
  private commitFact(reservation: Reservation | undefined, mutation: () => SmartWriteOutput): SmartWriteOutput {
    if (this.host.inOuterTransaction() && !reservation) return mutation();
    return this.host.vfsDatabase.transaction(tx => {
      if (reservation) renewReservation(tx, reservation);
      return this.host.withDbOverride(tx as unknown as DatabaseHandle, () => {
        const output = mutation();
        if (reservation) cacheResult(tx, reservation, output);
        return output;
      });
    }, { behavior: 'immediate' });
  }

  private async applyFactDecision(folderPath: string | null | undefined, title: string, content: string,
    purpose: MemoryPurpose | null, source: SmartWriteSource, sessionId: string | null,
    decision: MemoryDecisionResponse, candidates: ReadonlyMap<string, string>, firstNoteId: string,
    reservation: Reservation | undefined, before: FactFence): Promise<SmartWriteOutput> {
    const provTags = this.host.provenanceTags();
    const decline = (reason: string): SmartWriteOutput => ({
      noteId: '', event: 'NONE', isNew: false, confidence: decision.confidence,
      reason, resourceId: null, downgraded: true,
    });
    if (decision.event === 'NONE') {
      return { noteId: firstNoteId, event: 'NONE', isNew: false, confidence: decision.confidence,
        reason: decision.reason, resourceId: null, downgraded: false };
    }
    if (before.matches.length > 1) return decline('目标不唯一，已暂缓写入');
    const target = decision.target_note_id;
    const add = decision.event === 'ADD';
    const version = target === null ? undefined : candidates.get(target);
    if (add && before.matches.length && (source === 'auto_extract'
      || sameText(getNoteContent(this.host.deps, this.host.db, before.matches[0]!), content))) {
      return decline('已有同名记忆，不自动新增第二条');
    }
    if (!add && (!target || !version || (before.matches.length && before.matches[0] !== target))) {
      return decline('变更目标缺失或与已核验的候选不符');
    }
    // A ranked neighbor is not an authorization to edit another subject's memory.
    if (!add && source === 'auto_extract' && (target !== before.matches[0] || decision.event === 'DELETE')) {
      return decline('自动修改需要唯一同目录同名目标，删除替换需用户确认');
    }
    let retired = false;
    const output = this.commitFact(reservation, () => {
      verifyFact(this.host, before, title);
      const folderId = this.host.resolveWriteTargetFolderId(folderPath, true);
      if (before.folderId !== null && folderId !== before.folderId) {
        throw new Error('CONFLICT(memory.fact.folder): 写入目录已变更');
      }
      const create = (reason: string): SmartWriteOutput => {
        const note = createNote(this.host.deps, this.host.db,
          { title, content, tags: [...new Set([...memoryTags('fact', purpose), ...provTags])] }, folderId);
        markPending(this.host.deps, this.host.db, note.resourceId);
        return { noteId: note.id, resourceId: note.resourceId, isNew: true, event: decision.event,
          confidence: decision.confidence, reason, downgraded: false };
      };
      if (add) return create(decision.reason);
      const note = verifyCandidate(this.host, target!, version!);
      if (decision.event === 'DELETE') {
        // Make a reused resource visible to the last-owner check before removing its old note.
        const replacement = create(decision.reason);
        retired = this.deleteInTransaction(note);
        return replacement;
      }
      const prior = getNoteContent(this.host.deps, this.host.db, note.id);
      // Only the legacy verbatim replace_line protocol supplies its replacement via the candidate.
      const replacement = decision.replace_line_number == null ? content : decision.merged_line;
      const finalContent = decision.event === 'APPEND' ? `${prior}\n\n${content}`
        : source === 'auto_extract' ? reviseFactLines(prior, replacement, decision.replace_line, decision.append_lines) : content;
      if (finalContent === null) return decline('无法唯一定位需要更新的条目，请确认');
      if (containsSensitivePattern(finalContent)) return decline('合并内容包含敏感信息');
      if (codepointLength(finalContent) > CONTENT_LIMITS.fact) return decline('追加超过记忆长度限制');
      // Authorize by the old key. Rename in the same transaction only if the new key is free.
      const renamed = source === 'auto_extract' ? decision.updated_title : undefined;
      const finalTitle = renamed && !isReservedSystemName(renamed) && !containsSensitivePattern(renamed)
        && !titleMatches(this.host.db, folderId, renamed).length ? renamed : title;
      const updated = updateNote(this.host.deps, this.host.db, note.id, {
        ...(decision.event === 'UPDATE' ? { title: finalTitle } : {}), content: finalContent,
        tags: [...new Set([...note.tags.filter(tag => !tag.startsWith(TAG_TYPE_PREFIX)
          && !tag.startsWith(TAG_PURPOSE_PREFIX)), ...memoryTags('fact', purpose), ...provTags])],
        expectedUpdatedAt: note.updatedAt,
      });
      markPending(this.host.deps, this.host.db, updated.resourceId);
      return { noteId: updated.id, resourceId: updated.resourceId, isNew: false, event: decision.event,
        confidence: decision.confidence, reason: decision.reason, downgraded: false };
    });
    if (retired) await this.drainRetiredRows();
    return output;
  }

  writeExplicit(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null): SmartWriteOutput {
    const normalizedPurpose = memoryType === 'fact' ? purpose
      : purpose === 'systemic' ? 'memorized' : purpose;
    if (memoryType === 'note') {
      const result = this.writeTyped(folderPath, title, content, 'create', 'note', normalizedPurpose);
      return { noteId: result.noteId, event: 'ADD', isNew: true, confidence: 1,
        reason: '经验笔记类型，直接写入', resourceId: result.resourceId, downgraded: false };
    }
    if (memoryType === 'study') {
      const targetId = this.host.resolveWriteTargetFolderId(folderPath, true);
      const existing = findNoteByTitle(this.host.db, targetId, title);
      if (existing !== undefined && memoryTypeFromTags(existing.tags) === 'study') {
        const existingContent = getNoteContent(this.host.deps, this.host.db, existing.id);
        if (sameText(existingContent, content) && purposeMatches(existing.tags, normalizedPurpose)) {
          return { noteId: existing.id, event: 'NONE', isNew: false, confidence: 1,
            reason: '同名学习记忆已存在，内容一致，跳过写入', resourceId: null, downgraded: false };
        }
        const updated = this.updateById(existing.id, title, content);
        this.syncNoteSystemTags(existing.id, 'study', normalizedPurpose);
        return { noteId: updated.noteId, event: 'UPDATE', isNew: false, confidence: 1,
          reason: '同名学习记忆已存在，已更新内容', resourceId: updated.resourceId, downgraded: false };
      }
      const result = this.writeTyped(folderPath, title, content, 'create', 'study', normalizedPurpose);
      return { noteId: result.noteId, event: 'ADD', isNew: true, confidence: 1,
        reason: '学习记忆类型，已写入', resourceId: result.resourceId, downgraded: false };
    }
    throw new Error("Invalid argument 'memory_type': fact 不是显式学习内容写入类型");
  }

  private writeTyped(folderPath: string | null | undefined, title: string, content: string,
    _mode: WriteMode, memoryType: MemoryType, purpose: MemoryPurpose | null): MemoryWriteOutput {
    if (title.trim().length === 0) throw new Error("Invalid argument 'title': 标题不能为空");
    this.validateUserTitle(title);
    this.host.validateFolderPath(folderPath);
    if (containsSensitivePattern(title) || containsSensitivePattern(content)) {
      throw new Error("Invalid argument 'title/content': 包含敏感信息（手机号/身份证/银行卡/邮箱/密码）");
    }
    const maxChars = CONTENT_LIMITS[memoryType];
    if (codepointLength(content) > maxChars) {
      throw new Error(`Invalid argument 'content': 内容超过 ${maxChars} 字限制（类型: ${memoryType}）`);
    }
    const folderId = this.host.resolveWriteTargetFolderId(folderPath, true);
    const provTags = this.host.provenanceTags();
    const note = createNote(
      this.host.deps,
      this.host.db,
      { title, content, tags: [...new Set([...memoryTags(memoryType, purpose), ...provTags])] },
      folderId,
    );
    this.host.markPendingBestEffort(note.resourceId);
    return { noteId: note.id, isNew: true, resourceId: note.resourceId };
  }

  private createSmartMemory(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null, event: string, confidence: number,
    reason: string): SmartWriteOutput {
    const result = this.writeTyped(folderPath, title, content, 'create', memoryType, purpose);
    return { noteId: result.noteId, event, isNew: true, confidence, reason,
      resourceId: result.resourceId, downgraded: false };
  }

  private syncNoteSystemTags(noteId: string, memoryType: MemoryType,
    purpose: MemoryPurpose | null): void {
    const note = this.host.ensureNoteWritable(noteId);
    const merged = [...note.tags.filter(tag => !tag.startsWith(TAG_TYPE_PREFIX)
      && !tag.startsWith(TAG_PURPOSE_PREFIX))];
    const tag = typeTag(memoryType);
    if (tag !== null) merged.push(tag);
    if (purpose !== null) merged.push(`${TAG_PURPOSE_PREFIX}${purpose}`);
    for (const provTag of this.host.provenanceTags()) {
      if (!merged.includes(provTag)) merged.push(provTag);
    }
    updateNote(this.host.deps, this.host.db, noteId, { tags: merged, expectedUpdatedAt: note.updatedAt });
  }

  async writeBatch(items: readonly {
    title: string; content: string; folderPath?: string | null; memoryType?: string | null;
    memoryPurpose?: string | null; idempotencyKey?: string | null;
  }[], defaultFolderPath: string | null | undefined, defaultMemoryType: string | null | undefined,
  defaultMemoryPurpose: string | null | undefined): Promise<{
    total: number; succeeded: number; failed: number; added: number; updated: number;
    skipped: number; filtered: number;
    results: ({ title: string } & SmartWriteOutput)[];
    noteIds: string[];
  }> {
    if (items.length > MAX_BATCH_ITEMS) {
      throw new Error(`批量写入一次最多 ${MAX_BATCH_ITEMS} 条（收到 ${items.length} 条）`);
    }
    if (items.length === 0) {
      return { total: 0, succeeded: 0, failed: 0, added: 0, updated: 0, skipped: 0,
        filtered: 0, results: [], noteIds: [] };
    }
    const defaultType = defaultMemoryType === null || defaultMemoryType === undefined
      ? 'study' : parseMemoryType(defaultMemoryType);
    const defaultPurpose = parseMemoryPurpose(defaultMemoryPurpose);
    let added = 0; let updated = 0; let skipped = 0; let filtered = 0;
    const results: ({ title: string } & SmartWriteOutput)[] = [];
    const noteIds: string[] = [];
    for (const item of items) {
      const type = item.memoryType === null || item.memoryType === undefined
        ? defaultType : parseMemoryType(item.memoryType);
      const purpose = parseMemoryPurpose(item.memoryPurpose) ?? defaultPurpose;
      const output = type === 'fact'
        ? await this.writeSmart(item.folderPath ?? defaultFolderPath, item.title, item.content,
          type, purpose, item.idempotencyKey, 'handler')
        : this.writeExplicit(item.folderPath ?? defaultFolderPath, item.title, item.content,
          type, purpose);
      if (output.event === 'ADD') added += 1;
      else if (output.event === 'UPDATE' || output.event === 'APPEND' || output.event === 'DELETE') updated += 1;
      else if (output.event === 'FILTERED') filtered += 1;
      else skipped += 1;
      if (output.resourceId !== null && output.event !== 'NONE' && output.event !== 'FILTERED') {
        noteIds.push(output.noteId);
      }
      results.push({ title: item.title, ...output });
    }
    return { total: results.length, succeeded: added + updated, failed: filtered, added,
      updated, skipped, filtered, results, noteIds };
  }

  private validateUserTitle(title: string): void {
    if (isReservedSystemName(title)) {
      throw new Error("Invalid argument 'title': 标题使用系统保留前缀 '__'，请更换标题");
    }
  }
}
