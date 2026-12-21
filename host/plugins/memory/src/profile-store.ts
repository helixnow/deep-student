/**
 * Learner profile + mastery reflux store — TS mirror of
 * `dstu-memory/src/memory/learner_profile.rs` and `mastery_hook.rs`.
 *
 * The memory service owns the transaction/receipt wiring; this store owns the
 * reserved `__learner_profile__` notes, optimistic-concurrency replay and the
 * deterministic mastery weak-point upsert/remove paths.
 */
import type { MasteryProfileSinkEvidence, MemoryOperationScope } from '../api.ts';
import type { AuditEntryInput } from '../repository/audit.ts';
import type { MemoryVfsDependencies } from '../repository/vfs.ts';
import {
  createFolder, createNote, findSyncedMemoryRoot, findSystemNoteSnapshot, hasProfileConflict, listFoldersByParent, updateNote,
} from '../repository/vfs.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { chronoRfc3339 } from '../../../platform/time/index.ts';
import {
  LEARNER_PROFILE_HISTORY_NOTE_TITLE, LEARNER_PROFILE_MAX_CHARS, LEARNER_PROFILE_NOTE_TITLE,
  PROFILE_HISTORY_KEEP, dedupeProfileVersionsKeepLast, emptyProfile,
  enforceProfileCharLimit, learnerProfileFromJson, learnerProfileToJson,
  MASTERY_WEAK_POINT_SUBJECT, WEAK_POINT_SOURCE_MASTERY,
  isMasteryPoint, mergeLearnerProfileUpdate, projectMasteryPoint, renderedCharCount, writeProfileProjection,
  type LearnerProfile, type LearnerProfileUpdate, type WeakPoint,
} from './learner-profile.ts';
import {
  HARD_RULES_MAX_CHARS_CONFIG_KEY, HARD_RULES_NOTE_TITLE,
  LEARNER_PROFILE_KERNEL_MAX_CHARS_CONFIG_KEY, MAX_HARD_RULES, MAX_STORED_HARD_RULES_PER_BINDING,
  bindingKeyOf, clampHardRulesMaxChars, clampLearnerProfileKernelMaxChars, emptyHardRules,
  enforceHardRulesCharLimit, enforceHardRulesStorageCapacity, hardRulesFromJson, hardRulesToJson,
  isChineseDominantText, removeHardRule as removeHardRulePure, renderedHardRulesCharCount,
  upsertHardRule as upsertHardRulePure,
  type HardRuleUpsertInput, type HardRulesDocument, type MemoryHardRule, type MemoryScopeBinding,
} from './hard-rules.ts';
import {
  reconcileProfilePreferencesWithRule,
  type SupersededPreference,
} from './dialectic-reflection.ts';
import type { MemoryConfig } from './config.ts';

export interface HardRuleProfileReconciliation {
  changed: boolean;
  previousVersion: number;
  version: number;
  superseded: SupersededPreference[];
}

export const SYSTEM_FOLDER_TITLE = '__system__';
export const PROFILE_CAS_MAX_RETRIES = 32;
export { WEAK_POINT_SOURCE_MASTERY, MASTERY_WEAK_POINT_SUBJECT };

export type ProfileLimitPolicy = 'reject' | 'enforce' | 'store';

export interface LearnerProfileApplyOutcome {
  profile: LearnerProfile;
  changed: boolean;
}

export interface ProfileUpdateOptions {
  source: string;
  sessionId?: string | null;
  reason: string;
  limitPolicy: ProfileLimitPolicy;
  isCancelled?: () => boolean;
  beforeFirstCommit?: () => void;
}

/** Deterministic evidence passed by the mastery layer (`MasteryWeakPointEvidence`). */
export type MasteryWeakPointEvidence = MasteryProfileSinkEvidence;

function profileHistoryRows(content: string) {
  const rows: Array<{ profile: LearnerProfile; json: string }> = [];
  for (const json of content.split(/\r\n|\n|\r/)) {
    if (!json.trim()) continue;
    const profile = learnerProfileFromJson(json);
    if (profile) rows.push({ profile, json });
  }
  return rows;
}

/** The subset of `MemoryServiceImpl` this store depends on. */
export interface ProfileStoreHost {
  readonly db: DatabaseHandle;
  readonly deps: MemoryVfsDependencies;
  readonly config: MemoryConfig;
  readonly activeScope?: MemoryOperationScope | null;
  warn(message: string): void;
  audit(entry: Partial<AuditEntryInput> & Pick<AuditEntryInput, 'operation' | 'success'>): void;
  rootId(): string;
  getRootFolderId(): string | null;
  markDisabledBestEffort(resourceId: string, reason: string): void;
}

export class MemoryProfileStore {
  private readonly host: ProfileStoreHost;
  constructor(host: ProfileStoreHost) { this.host = host; }

  private activeTargetBinding(): MemoryScopeBinding {
    const scope = this.host.activeScope;
    if (scope && scope.spaceId && scope.memoryScope !== 'global_only' && scope.targetPool !== 'global') {
      return {
        kind: 'space',
        id: scope.spaceId,
        ...(scope.contextLabel ? { label: scope.contextLabel } : {}),
      };
    }
    return { kind: 'global' };
  }

  /** Rust `find_system_folder_id_readonly` (never creates structure). */
  private findSystemFolderIdReadonly(rootId: string): string | null {
    return listFoldersByParent(this.host.db, rootId)
      .find(folder => folder.title === SYSTEM_FOLDER_TITLE)?.id ?? null;
  }

  /** Rust `find_note_snapshot_by_title` for the active namespace's reserved system folder. */
  private profileNoteSnapshot(title: string): { noteId: string; updatedAt: string; content: string } | null {
    // A fresh device can already have the reserved notes while its local root
    // preference is empty. Use the same discovery as root creation, read-only.
    const rootId = this.host.getRootFolderId() ?? (this.host.activeScope == null
      ? findSyncedMemoryRoot(this.host.db) : null);
    if (rootId === null) return null;
    const systemId = this.findSystemFolderIdReadonly(rootId);
    if (systemId === null) return null;
    return findSystemNoteSnapshot(this.host.db, systemId, title) ?? null;
  }

  /** Rust `load_profile`: empty or invalid reserved note means "no profile". */
  loadProfile(): LearnerProfile | null {
    const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE);
    if (snapshot === null || snapshot.content.trim() === '') return null;
    const profile = learnerProfileFromJson(snapshot.content);
    if (profile === null) {
      this.host.warn('[LearnerProfile] Profile note content is not valid JSON; ignoring');
    }
    return profile;
  }

  /** Rust `load_profile_history`: newest version first. */
  loadProfileHistory(): LearnerProfile[] {
    const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_HISTORY_NOTE_TITLE);
    if (snapshot === null) return [];
    const versions = profileHistoryRows(snapshot.content).map(row => row.profile);
    return dedupeProfileVersionsKeepLast(versions).reverse();
  }

  /** Exposed for tools/tests that need the raw reserved history note CAS token. */
  profileHistorySnapshot(): { noteId: string; updatedAt: string; content: string } | null {
    return this.profileNoteSnapshot(LEARNER_PROFILE_HISTORY_NOTE_TITLE);
  }

  /** Rust `apply_profile_update` (merge + optimistic concurrency replay). */
  applyProfileUpdate(update: LearnerProfileUpdate,
    options: ProfileUpdateOptions): LearnerProfileApplyOutcome {
    return this.applyProfileUpdateInner(update, undefined, options);
  }

  /** Rust `apply_profile_promotion_update` (exactly-once fingerprint). */
  applyProfilePromotionUpdate(update: LearnerProfileUpdate, fingerprint: string,
    options: ProfileUpdateOptions): LearnerProfileApplyOutcome {
    return this.applyProfileUpdateInner(update, fingerprint, options);
  }

  private applyProfileUpdateInner(update: LearnerProfileUpdate,
    fingerprint: string | undefined, options: ProfileUpdateOptions): LearnerProfileApplyOutcome {
    const isCancelled = options.isCancelled ?? (() => false);
    if (isCancelled()) {
      throw new Error('InvalidOperation(learner_profile_update): cancelled before profile commit');
    }
    let hook = options.beforeFirstCommit;

    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE);
      const parsedProfile = snapshot === null ? null : learnerProfileFromJson(snapshot.content);
      if (snapshot !== null && parsedProfile === null) {
        this.host.warn('[LearnerProfile] Profile note content is not valid JSON; replacing on next update');
      }
      const profile = parsedProfile ?? emptyProfile();

      if (fingerprint !== undefined && profile.last_promotion_fingerprint === fingerprint) {
        if (profile.version > 0) {
          try { this.appendProfileHistory(profile); }
          catch (error) {
            this.host.warn(`[Memory] Failed to repair learner profile history: ${errorText(error)}`);
          }
        }
        return { profile, changed: false };
      }

      const contentChanged = mergeLearnerProfileUpdate(profile, update);
      const markerChanged = fingerprint !== undefined
        && profile.last_promotion_fingerprint !== fingerprint;
      if (markerChanged) profile.last_promotion_fingerprint = fingerprint;
      if (!contentChanged && !markerChanged) return { profile, changed: false };

      if (contentChanged) {
        profile.version = Math.min(0xffffffff, profile.version + 1);
        profile.updated_at = chronoRfc3339();
      }
      if (options.limitPolicy === 'enforce') {
        enforceProfileCharLimit(profile);
      } else {
        const chars = renderedCharCount(profile);
        if (chars > LEARNER_PROFILE_MAX_CHARS) {
          throw new Error(`Invalid argument 'profile': 合并后画像 ${chars} 字符，超过 ${LEARNER_PROFILE_MAX_CHARS} 字符硬上限。请精炼本次更新。`);
        }
      }
      const json = learnerProfileToJson(profile);

      hook?.();
      hook = undefined;
      if (isCancelled()) {
        throw new Error('InvalidOperation(learner_profile_update): cancelled before profile commit');
      }

      if (snapshot !== null) {
        try {
          updateNote(this.host.deps, this.host.db, snapshot.noteId, { content: json,
            expectedUpdatedAt: snapshot.updatedAt });
        } catch (error) {
          if (isProfileRetryable(error)) continue;
          throw error;
        }
      } else {
        if (this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE) !== null) continue;
        if (isCancelled()) {
          throw new Error('InvalidOperation(learner_profile_update): cancelled before profile commit');
        }
        const systemId = this.ensureSystemFolderId();
        const note = createNote(this.host.deps, this.host.db, {
          title: LEARNER_PROFILE_NOTE_TITLE, content: json, tags: ['_system'],
        }, systemId);
        this.host.markDisabledBestEffort(note.resourceId, 'system learner profile note');
      }

      if (contentChanged) {
        try { this.appendProfileHistory(profile); }
        catch (error) {
          this.host.warn(`[Memory] Failed to append learner profile history: ${errorText(error)}`);
        }
        this.host.audit({
          source: options.source, operation: 'update', success: true,
          title: LEARNER_PROFILE_NOTE_TITLE, contentPreview: options.reason,
          folder: SYSTEM_FOLDER_TITLE, event: 'PROFILE_UPDATE', reason: options.reason,
          sessionId: options.sessionId ?? null, durationMs: 0,
          extraJson: JSON.stringify({ learner_profile_version: profile.version }),
        });
      }
      return { profile, changed: contentChanged };
    }

    throw new Error('CONFLICT(learner_profile.conflict): The learner profile remained busy after repeated retries.');
  }

  /** Update the event-derived entry and append history only on an effective change. */
  private persistMasteryPoint(concept: string, point: WeakPoint | null, existingOnly = false): void {
    // Resolve a stale/missing root before the first read and CAS check. Recovery
    // with no matching profile must never create an empty memory hierarchy.
    if (point && !existingOnly) this.host.rootId();
    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE);
      const profile = snapshot === null ? emptyProfile() : learnerProfileFromJson(snapshot.content);
      if (!profile) {
        this.host.warn('[LearnerProfile] Invalid existing profile. Skipped automatic mastery update.');
        return;
      }
      const before = profile.weak_points;
      if (!projectMasteryPoint(profile, concept, point, existingOnly)) return;

      const history = this.profileHistorySnapshot();
      if (hasProfileConflict(this.host.db, snapshot?.noteId, history?.noteId)) return;
      if (snapshot && history) {
        // A direct note edit can intentionally change even a global
        // source=mastery entry without creating a learner-profile version.
        // Leave it intact instead of treating the source label as permission.
        const versions = profileHistoryRows(history.content);
        const prior = versions.findLast(row => row.profile.version === profile.version);
        if (prior && prior.json !== snapshot.content
            && JSON.stringify(before.filter(isMasteryPoint)) !== JSON.stringify(prior.profile.weak_points.filter(isMasteryPoint))) return;
        // Only compare the evidence immediately preceding removal. Undoing
        // recovery can legitimately return to an even earlier, weaker score.
        const matches = (wp: WeakPoint) => isMasteryPoint(wp) && wp.knowledge_point === concept;
        if (point && !before.some(matches)) {
          const last = versions.findLast(row => row.profile.weak_points.some(matches))
            ?.profile.weak_points.find(matches);
          if (last?.error_pattern === point.error_pattern && last.last_seen === point.last_seen) return;
        }
      }
      profile.version = Math.min(0xffffffff, profile.version + 1);
      profile.updated_at = chronoRfc3339();
      const json = snapshot ? writeProfileProjection(profile, snapshot.content, before) : learnerProfileToJson(profile);

      if (snapshot !== null) {
        try {
          updateNote(this.host.deps, this.host.db, snapshot.noteId, { content: json,
            expectedUpdatedAt: snapshot.updatedAt }, 'mastery');
        } catch (error) {
          if (isProfileRetryable(error)) continue;
          throw error;
        }
      } else {
        if (this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE) !== null) continue;
        const systemId = this.ensureSystemFolderId();
        const note = createNote(this.host.deps, this.host.db, {
          title: LEARNER_PROFILE_NOTE_TITLE, content: json, tags: ['_system'],
        }, systemId);
        this.host.markDisabledBestEffort(note.resourceId, 'system learner profile note');
      }
      try { this.appendProfileHistory(profile, json, 'mastery'); }
      catch (error) {
        this.host.warn(`[Memory] Failed to append learner profile history on mastery reflux: ${errorText(error)}`);
      }
      return;
    }

    throw new Error('CONFLICT(learner_profile.conflict): The learner profile remained busy after mastery retries.');
  }

  /** Configured hard char cap for L1 HardRules (defaults to 1500, range 800-3000). */
  getHardRulesMaxChars(): number {
    const raw = this.host.config.get(HARD_RULES_MAX_CHARS_CONFIG_KEY);
    const parsed = raw !== null ? Number(raw) : undefined;
    return clampHardRulesMaxChars(parsed);
  }

  /** Configured hard char cap for L1 LearnerProfile kernel projection (defaults to 2500, range 1500-5000). */
  getLearnerProfileKernelMaxChars(): number {
    const raw = this.host.config.get(LEARNER_PROFILE_KERNEL_MAX_CHARS_CONFIG_KEY);
    const parsed = raw !== null ? Number(raw) : undefined;
    return clampLearnerProfileKernelMaxChars(parsed);
  }

  /** Loads persisted L1 HardRules document from `__system__/__memory_hard_rules__`. */
  loadHardRules(): HardRulesDocument {
    const snapshot = this.profileNoteSnapshot(HARD_RULES_NOTE_TITLE);
    if (snapshot === null || snapshot.content.trim() === '') return emptyHardRules();
    const doc = hardRulesFromJson(snapshot.content);
    if (doc === null) {
      this.host.warn('[MemoryHardRules] Hard rules note content is not valid JSON; returning empty');
      return emptyHardRules();
    }
    return doc;
  }

  /** CAS upsert for an L1 HardRule with Hermes-style hard-limit rejection and cascading L2 reconciliation. */
  upsertHardRule(
    input: HardRuleUpsertInput,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason' | 'limitPolicy'>,
  ): { doc: HardRulesDocument; rule: MemoryHardRule; changed: boolean; reconciledProfile?: HardRuleProfileReconciliation } {
    const maxChars = this.getHardRulesMaxChars();
    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const snapshot = this.profileNoteSnapshot(HARD_RULES_NOTE_TITLE);
      const current = snapshot === null ? emptyHardRules() : (hardRulesFromJson(snapshot.content) ?? emptyHardRules());
      const result = upsertHardRulePure(
        current,
        input,
        chronoRfc3339(),
        () => `rule_${globalThis.crypto.randomUUID().slice(0, 8)}`,
      );
      if (!result.changed) {
        if (result.rule.expiresAt != null) return result;
        const reconciledProfile = this.reconcileProfileAgainstHardRule(result.rule, options);
        return reconciledProfile.changed ? { ...result, reconciledProfile } : result;
      }

      let committed = result.doc;
      if (options.limitPolicy === 'enforce') {
        committed = enforceHardRulesCharLimit(committed, maxChars);
      } else if (options.limitPolicy === 'store') {
        const targetKey = bindingKeyOf(result.rule.binding, result.rule.scope);
        const bindingCount = committed.rules.filter(
          r => bindingKeyOf(r.binding, r.scope) === targetKey,
        ).length;
        const chinese = isChineseDominantText(
          `${input.instruction} ${committed.rules.map(r => r.instruction).join(' ')}`,
        );
        if (bindingCount > MAX_STORED_HARD_RULES_PER_BINDING) {
          committed = enforceHardRulesStorageCapacity(committed, MAX_STORED_HARD_RULES_PER_BINDING);
          const afterCount = committed.rules.filter(
            r => bindingKeyOf(r.binding, r.scope) === targetKey,
          ).length;
          if (afterCount > MAX_STORED_HARD_RULES_PER_BINDING) {
            throw new Error(
              chinese
                ? `Invalid argument 'hard_rules': 当前作用域已存满 ${MAX_STORED_HARD_RULES_PER_BINDING} 条规则，请先清理部分规则。`
                : `Invalid argument 'hard_rules': Binding already stores ${MAX_STORED_HARD_RULES_PER_BINDING} rules; remove obsolete rules first.`,
            );
          }
        }
      } else {
        const targetKey = bindingKeyOf(result.rule.binding, result.rule.scope);
        const sameBindingRules = committed.rules.filter(
          r => bindingKeyOf(r.binding, r.scope) === targetKey,
        );
        const bindingDoc: HardRulesDocument = { ...committed, rules: sameBindingRules };
        const chars = renderedHardRulesCharCount(bindingDoc);
        const chinese = isChineseDominantText(
          `${input.instruction} ${sameBindingRules.map(r => r.instruction).join(' ')}`,
        );
        if (sameBindingRules.length > MAX_HARD_RULES) {
          throw new Error(
            chinese
              ? `Invalid argument 'hard_rules': 互动硬规则数量 ${sameBindingRules.length} 超过上限 ${MAX_HARD_RULES} 条。请先合并或移除过时规则后再试。`
              : `Invalid argument 'hard_rules': Hard rule count ${sameBindingRules.length} exceeds the ${MAX_HARD_RULES}-rule cap. Merge or remove obsolete rules first.`,
          );
        }
        if (chars > maxChars) {
          throw new Error(
            chinese
              ? `Invalid argument 'hard_rules': 合并后互动硬规则 ${chars} 字符，超过 ${maxChars} 字符硬上限。请先精简、合并或删除旧规则再重试。`
              : `Invalid argument 'hard_rules': Rendered hard rules (${chars} chars) exceed the ${maxChars}-char hard limit. Condense, merge, or remove older rules and retry.`,
          );
        }
      }

      const json = hardRulesToJson(committed);
      if (snapshot !== null) {
        try {
          updateNote(this.host.deps, this.host.db, snapshot.noteId, {
            content: json, expectedUpdatedAt: snapshot.updatedAt,
          });
        } catch (error) {
          if (isProfileRetryable(error)) continue;
          throw error;
        }
      } else {
        if (this.profileNoteSnapshot(HARD_RULES_NOTE_TITLE) !== null) continue;
        const systemId = this.ensureSystemFolderId();
        const note = createNote(this.host.deps, this.host.db, {
          title: HARD_RULES_NOTE_TITLE, content: json, tags: ['_system'],
        }, systemId);
        this.host.markDisabledBestEffort(note.resourceId, 'system memory hard rules note');
      }

      this.host.audit({
        source: options.source, operation: 'update', success: true,
        title: HARD_RULES_NOTE_TITLE, contentPreview: result.rule.instruction.slice(0, 120),
        folder: SYSTEM_FOLDER_TITLE, event: 'HARD_RULE_UPSERT', reason: options.reason,
        sessionId: options.sessionId ?? null, durationMs: 0,
        extraJson: JSON.stringify({ rule_id: result.rule.id, version: committed.version }),
      });
      // Temporary rules suppress contradicting preferences only while rendering the active rule.
      if (result.rule.expiresAt != null) return { doc: committed, rule: result.rule, changed: true };
      const reconciledProfile = this.reconcileProfileAgainstHardRule(result.rule, options);
      return { doc: committed, rule: result.rule, changed: true, reconciledProfile };
    }
    throw new Error('CONFLICT(hard_rules.conflict): Hard rules remained busy after repeated retries.');
  }

  /**
   * Cascades L1 HardRule updates into L2 `__learner_profile__` by pruning/clearing
   * contradicted preferences via CAS while recording a history snapshot for rollback.
   */
  private reconcileProfileAgainstHardRule(
    rule: MemoryHardRule,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): HardRuleProfileReconciliation {
    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE);
      if (snapshot === null || snapshot.content.trim() === '') {
        return { changed: false, previousVersion: 0, version: 0, superseded: [] };
      }
      const parsed = learnerProfileFromJson(snapshot.content);
      if (parsed === null) {
        return { changed: false, previousVersion: 0, version: 0, superseded: [] };
      }

      const beforeSnapshot = structuredClone(parsed);
      const previousVersion = parsed.version;
      const reconciliation = reconcileProfilePreferencesWithRule(parsed, rule, {
        respectRuleScope: true,
        targetBinding: this.activeTargetBinding(),
      });
      if (!reconciliation.changed) {
        return { changed: false, previousVersion, version: previousVersion, superseded: [] };
      }

      // Ensure the pre-reconciliation profile version is preserved in history so the user can roll back.
      const existingHistory = this.loadProfileHistory();
      if (beforeSnapshot.version > 0 && !existingHistory.some(item => item.version === beforeSnapshot.version)) {
        try { this.appendProfileHistory(beforeSnapshot); }
        catch (error) {
          this.host.warn(`[Memory] Failed to snapshot pre-reconciliation learner profile history: ${errorText(error)}`);
        }
      }

      parsed.version = Math.min(0xffffffff, parsed.version + 1);
      parsed.updated_at = chronoRfc3339();
      const json = learnerProfileToJson(parsed);

      try {
        updateNote(this.host.deps, this.host.db, snapshot.noteId, {
          content: json, expectedUpdatedAt: snapshot.updatedAt,
        });
      } catch (error) {
        if (isProfileRetryable(error)) continue;
        throw error;
      }

      try { this.appendProfileHistory(parsed); }
      catch (error) {
        this.host.warn(`[Memory] Failed to append reconciled learner profile history: ${errorText(error)}`);
      }
      this.host.audit({
        source: options.source, operation: 'update', success: true,
        title: LEARNER_PROFILE_NOTE_TITLE,
        contentPreview: `reconciled ${reconciliation.superseded.length} L2 pref(s) against rule ${rule.id}`,
        folder: SYSTEM_FOLDER_TITLE, event: 'PROFILE_RECONCILE_FROM_RULE', reason: options.reason,
        sessionId: options.sessionId ?? null, durationMs: 0,
        extraJson: JSON.stringify({
          rule_id: rule.id,
          from_version: previousVersion,
          learner_profile_version: parsed.version,
          superseded: reconciliation.superseded,
        }),
      });
      return {
        changed: true,
        previousVersion,
        version: parsed.version,
        superseded: reconciliation.superseded,
      };
    }
    this.host.warn(`[Memory] Learner profile remained busy during L1->L2 reconciliation for rule ${rule.id}`);
    return { changed: false, previousVersion: 0, version: 0, superseded: [] };
  }

  /** CAS removal of an L1 HardRule by id or exact instruction text. */
  removeHardRule(
    idOrInstruction: string,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): { doc: HardRulesDocument; removed: MemoryHardRule | null } {
    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const snapshot = this.profileNoteSnapshot(HARD_RULES_NOTE_TITLE);
      if (snapshot === null) return { doc: emptyHardRules(), removed: null };
      const current = hardRulesFromJson(snapshot.content) ?? emptyHardRules();
      const result = removeHardRulePure(current, idOrInstruction, chronoRfc3339());
      if (result.removed === null) return result;

      const json = hardRulesToJson(result.doc);
      try {
        updateNote(this.host.deps, this.host.db, snapshot.noteId, {
          content: json, expectedUpdatedAt: snapshot.updatedAt,
        });
      } catch (error) {
        if (isProfileRetryable(error)) continue;
        throw error;
      }

      this.host.audit({
        source: options.source, operation: 'delete', success: true,
        title: HARD_RULES_NOTE_TITLE, contentPreview: result.removed.instruction.slice(0, 120),
        folder: SYSTEM_FOLDER_TITLE, event: 'HARD_RULE_REMOVE', reason: options.reason,
        sessionId: options.sessionId ?? null, durationMs: 0,
        extraJson: JSON.stringify({ rule_id: result.removed.id, version: result.doc.version }),
      });
      return result;
    }
    throw new Error('CONFLICT(hard_rules.conflict): Hard rules remained busy after repeated retries.');
  }

  /** Rolls back `__learner_profile__` to a prior version found in `__learner_profile_history__`. */
  rollbackProfileToVersion(
    targetVersion: number,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): LearnerProfileApplyOutcome {
    const entry = profileHistoryRows(this.profileHistorySnapshot()?.content ?? '')
      .findLast(row => row.profile.version === targetVersion);
    if (!entry) {
      throw new Error(`NOT_FOUND(learner_profile.history): Version ${targetVersion} not found in profile history.`);
    }
    const target = entry.profile;
    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_NOTE_TITLE);
      const current = snapshot === null ? emptyProfile() : (learnerProfileFromJson(snapshot.content) ?? emptyProfile());
      const restored: LearnerProfile = {
        ...structuredClone(target),
        version: Math.min(0xffffffff, Math.max(current.version, target.version) + 1),
        updated_at: chronoRfc3339(),
      };
      const json = writeProfileProjection(restored, entry.json);
      if (snapshot !== null) {
        try {
          updateNote(this.host.deps, this.host.db, snapshot.noteId, {
            content: json, expectedUpdatedAt: snapshot.updatedAt,
          });
        } catch (error) {
          if (isProfileRetryable(error)) continue;
          throw error;
        }
      } else {
        const systemId = this.ensureSystemFolderId();
        const note = createNote(this.host.deps, this.host.db, {
          title: LEARNER_PROFILE_NOTE_TITLE, content: json, tags: ['_system'],
        }, systemId);
        this.host.markDisabledBestEffort(note.resourceId, 'system learner profile note');
      }
      try { this.appendProfileHistory(restored, json); }
      catch (error) {
        this.host.warn(`[Memory] Failed to append learner profile history on rollback: ${errorText(error)}`);
      }
      this.host.audit({
        source: options.source, operation: 'update', success: true,
        title: LEARNER_PROFILE_NOTE_TITLE, contentPreview: `rollback to v${targetVersion}`,
        folder: SYSTEM_FOLDER_TITLE, event: 'PROFILE_ROLLBACK', reason: options.reason,
        sessionId: options.sessionId ?? null, durationMs: 0,
        extraJson: JSON.stringify({ from_version: current.version, restored_from: targetVersion, new_version: restored.version }),
      });
      return { profile: restored, changed: true };
    }
    throw new Error('CONFLICT(learner_profile.conflict): The learner profile remained busy during rollback.');
  }

  /** A mastery event stream yields a complete current count, including corrections. */
  upsertWeakPointFromMastery(concept: string, evidence: MasteryWeakPointEvidence): void {
    const trimmed = concept.trim();
    if (trimmed === '') {
      throw new Error("Invalid argument 'concept': mastery concept must be non-empty");
    }
    const signalTime = Date.parse(evidence.lastSignalAt ?? '');
    const relapseNote = evidence.relapseCount && evidence.relapseCount > 0 ? ` relapse=${evidence.relapseCount}` : '';
    const errorPattern = `[mastery] score=${formatF64Fixed2(evidence.score)} `
      + `total=${evidence.total} wrongs=${evidence.wrongCount}${relapseNote}; ${evidence.recentWrongSummary}`;
    const weakPoint: WeakPoint = {
      subject: evidence.subject?.trim() || MASTERY_WEAK_POINT_SUBJECT,
      knowledge_point: trimmed,
      error_pattern: errorPattern,
      evidence_count: Math.max(1, evidence.wrongCount),
      last_seen: new Date(Number.isFinite(signalTime) ? signalTime : Date.now()).toISOString().slice(0, 10),
      source: WEAK_POINT_SOURCE_MASTERY,
    };
    this.persistMasteryPoint(trimmed, weakPoint, evidence.existingOnly);
  }

  /** Rust `remove_weak_point_from_mastery`: only `source=mastery` entries match. */
  removeWeakPointFromMastery(concept: string): void {
    const trimmed = concept.trim();
    if (trimmed === '') {
      throw new Error("Invalid argument 'concept': mastery concept must be non-empty");
    }
    this.persistMasteryPoint(trimmed, null);
  }

  private ensureSystemFolderId(): string {
    const rootId = this.host.rootId();
    const existing = this.findSystemFolderIdReadonly(rootId);
    if (existing !== null) return existing;
    return createFolder(this.host.deps, this.host.db, SYSTEM_FOLDER_TITLE, rootId).id;
  }

  /** Preserve the original JSON of retained versions, including fields unknown to this client. */
  private appendProfileHistory(committed: LearnerProfile, json = learnerProfileToJson(committed), source?: 'mastery'): void {
    for (let attempt = 0; attempt < PROFILE_CAS_MAX_RETRIES; attempt += 1) {
      const systemId = this.ensureSystemFolderId();
      const snapshot = this.profileNoteSnapshot(LEARNER_PROFILE_HISTORY_NOTE_TITLE);
      const rows = profileHistoryRows(snapshot?.content ?? '');
      rows.push({ profile: committed, json });
      const originalJson = new Map(rows.map(row => [row.profile.version, row.json]));
      const deduped = dedupeProfileVersionsKeepLast(rows.map(row => row.profile));
      const kept = deduped.slice(Math.max(0, deduped.length - PROFILE_HISTORY_KEEP));
      const content = kept.map(profile => originalJson.get(profile.version)!).join('\n');
      if (snapshot !== null) {
        try {
          updateNote(this.host.deps, this.host.db, snapshot.noteId, { content,
            expectedUpdatedAt: snapshot.updatedAt }, source);
          return;
        } catch (error) {
          if (isProfileRetryable(error)) continue;
          throw error;
        }
      }
      if (this.profileNoteSnapshot(LEARNER_PROFILE_HISTORY_NOTE_TITLE) !== null) continue;
      const note = createNote(this.host.deps, this.host.db, {
        title: LEARNER_PROFILE_HISTORY_NOTE_TITLE, content, tags: ['_system'],
      }, systemId);
      this.host.markDisabledBestEffort(note.resourceId, 'system learner profile history note');
      return;
    }
    throw new Error('CONFLICT(learner_profile_history.conflict): The learner profile history remained busy after repeated retries.');
  }
}

/** Rust `format!("{:.2}", score)` keeps two fractional digits and rounds half away from zero. */
export function formatF64Fixed2(value: number): string {
  return value.toFixed(2);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProfileRetryable(error: unknown): boolean {
  const message = errorText(error);
  return message.includes('CONFLICT(notes.conflict)')
    || message.includes('database is locked')
    || message.includes('SQLITE_BUSY')
    || message.includes(' BUSY');
}
