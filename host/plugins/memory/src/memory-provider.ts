/**
 * Pluggable `MemoryProvider` interface and default `LocalMemoryProvider` (`dstu.memory.local`).
 *
 * Bridges RFC-001 (Memory System v2) and RFC-002 (Plugin System v2 Tier 3 `provider:memory`):
 * - `buildSessionSnapshot` produces a bounded, session-frozen `<memory_kernel>` injected once
 *   in `stableSystem` (eliminating N× per-turn profile duplication while guaranteeing Turn-1
 *   adherence to HardRules).
 * - `buildSessionDelta` produces a tiny `<memory_delta>` block only when rules or profile
 *   changed mid-session, preserving prefix Prompt Cache byte stability.
 * - `inspect` / `mutateFromUser` power the dual-zone transparent MemoryView UI.
 */
import type { MemoryIsolationMode } from '../api.ts';
import {
  runDialecticReflection, type DialecticReflectionReport,
} from './dialectic-reflection.ts';
import {
  clampHardRulesMaxChars, clampLearnerProfileKernelMaxChars,
  filterHardRulesForScope, fitHardRulesWithinBudget, HARD_RULES_MAX_CHARS_CONFIG_KEY,
  LEARNER_PROFILE_KERNEL_MAX_CHARS_CONFIG_KEY, MAX_STORED_HARD_RULES_PER_BINDING,
  parseScopeBinding, renderedHardRulesCharCount, ruleCharLength,
  type HardRuleSelectionContext, type HardRuleUpsertInput,
  type HardRulesDocument, type MemoryHardRule,
} from './hard-rules.ts';
import { emptyProfile, renderedCharCount, weakPointKeyEq } from './learner-profile.ts';
import {
  isFrozenSnapshotCompatible, mergeProfilesForSpaceAndGlobal, renderSessionDelta,
  renderSessionSnapshot, type ResolvedKernelState,
} from './provider-kernel.ts';
import { ingestLearningSignal } from './provider-signals.ts';
import {
  LOCAL_MEMORY_PROVIDER_ID,
  type LearningSignal, type LocalMemoryProviderHost, type MemoryBudgetSnapshot,
  type MemoryInspectionScope, type MemoryInspectionView,
  type MemoryKernelSnapshotBinding, type MemoryProvider,
  type MemorySessionSnapshot, type SessionMemoryPrompt,
  type SessionSnapshotRequest, type SessionSnapshotStore,
  type UserMemoryMutation,
} from './provider-types.ts';

export type { DialecticProposal, DialecticProposalKind, DialecticReflectionReport } from './dialectic-reflection.ts';
export { LOCAL_MEMORY_PROVIDER_ID };
export type {
  LearningSignal, LocalMemoryProviderHost, MemoryBudgetSnapshot,
  MemoryInspectionScope, MemoryInspectionView, MemoryKernelSnapshotBinding,
  MemoryProvider, MemorySessionSnapshot, SessionSnapshotRequest, UserMemoryMutation,
};

export class LocalMemoryProvider implements MemoryProvider {
  readonly id = LOCAL_MEMORY_PROVIDER_ID;
  private readonly host: LocalMemoryProviderHost;
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(host: LocalMemoryProviderHost) {
    this.host = host;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
  }

  isPrivacyMode(): boolean {
    try { return this.host.isPrivacyMode(); }
    catch (error) {
      this.host.warn(`[MemoryProvider] privacy mode check failed: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  }

  private scheduleInjectionPresence(noteIds: readonly string[]): void {
    if (this.disposed || noteIds.length === 0) return;
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      if (this.disposed) return;
      try {
        this.host.recordInjectionPresence(noteIds);
      } catch (error) {
        this.host.warn(
          `[MemoryProvider] recordInjectionPresence failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }, 0);
    this.pendingTimers.add(timer);
  }

  private globalHost(): LocalMemoryProviderHost {
    return this.host.scoped
      ? this.host.scoped({ spaceId: null, memoryScope: 'global_only' })
      : this.host;
  }

  private scopedHostForRequest(req: {
    spaceId?: string | null;
    memoryScope?: MemoryIsolationMode | null;
    namespaceFolderId?: string | null;
    workspaceId?: string | null;
    rootFolderId?: string | null;
    contextLabel?: string | null;
  }): LocalMemoryProviderHost {
    const spaceId = req.spaceId?.trim() || null;
    const effectiveMode: MemoryIsolationMode = spaceId === null
      ? 'global_only'
      : (req.memoryScope ?? 'space_and_global');
    if (spaceId === null || effectiveMode === 'global_only') {
      return this.globalHost();
    }
    return this.host.scoped
      ? this.host.scoped({
          spaceId,
          namespaceFolderId: req.namespaceFolderId ?? null,
          workspaceId: req.workspaceId ?? null,
          rootFolderId: req.rootFolderId ?? null,
          contextLabel: req.contextLabel ?? null,
          memoryScope: effectiveMode,
        })
      : this.host;
  }

  private resolveEffectiveRulesAndProfile(req: SessionSnapshotRequest): ResolvedKernelState {
    const spaceId = req.spaceId?.trim() || null;
    const effectiveMode: MemoryIsolationMode = spaceId === null
      ? 'global_only'
      : (req.memoryScope ?? 'space_and_global');
    const selectionCtx: HardRuleSelectionContext = {
      spaceId,
      workspaceId: req.workspaceId,
      folderIds: req.folderIds,
      mode: req.mode,
      subject: req.subject,
      contextLabel: req.contextLabel,
    };

    const gHost = this.globalHost();
    const resolvedNamespaceFolderId = spaceId !== null && effectiveMode !== 'global_only'
      ? (req.namespaceFolderId ?? this.host.getSpaceMemoryFolderId?.(spaceId) ?? null)
      : null;

    const binding: MemoryKernelSnapshotBinding = {
      spaceId: effectiveMode === 'global_only' ? null : spaceId,
      memoryScope: effectiveMode,
      namespaceFolderId: resolvedNamespaceFolderId,
      ...(req.workspaceId ? { workspaceId: req.workspaceId } : {}),
      ...(req.rootFolderId ? { rootFolderId: req.rootFolderId } : {}),
      contextGeneration: req.contextGeneration ?? 1,
    };

    if (spaceId === null || effectiveMode === 'global_only') {
      const globalDoc = gHost.loadHardRules();
      const scopedRules = filterHardRulesForScope(globalDoc.rules, selectionCtx);
      const profile = gHost.loadProfile();
      return {
        scopedRules,
        rulesVersion: globalDoc.version,
        profile,
        bridgeHost: gHost,
        allowBridgeWithoutLocalRoot: false,
        binding,
      };
    }

    const sHost = this.scopedHostForRequest(req);
    const spaceDoc = sHost.loadHardRules();
    const globalDoc = gHost.loadHardRules();

    const spaceMatched = filterHardRulesForScope(spaceDoc.rules, {
      ...selectionCtx,
      ownedByActiveSpace: true,
    });
    const globalMatched = effectiveMode === 'space_isolated'
      ? filterHardRulesForScope(globalDoc.rules, selectionCtx).filter(
          r => r.pinned && (r.binding?.kind ?? parseScopeBinding(r.scope).kind) === 'global',
        )
      : filterHardRulesForScope(globalDoc.rules, selectionCtx);

    const combinedMap = new Map<string, MemoryHardRule>();
    for (const r of spaceMatched) combinedMap.set(r.id, r);
    for (const r of globalMatched) {
      if (!combinedMap.has(r.id)) combinedMap.set(r.id, r);
    }
    const scopedRules = filterHardRulesForScope([...combinedMap.values()], {
      ...selectionCtx,
      ownedByActiveSpace: true,
    });
    const rulesVersion = spaceDoc.version * 1_000_000 + globalDoc.version;

    const spaceProfile = sHost.loadProfile();
    const profile = effectiveMode === 'space_isolated'
      ? spaceProfile
      : mergeProfilesForSpaceAndGlobal(spaceProfile, gHost.loadProfile(), spaceId, req.contextLabel);

    const globalRootExists = gHost.getRootFolderId() !== null;
    return {
      scopedRules,
      rulesVersion,
      profile,
      bridgeHost: sHost,
      allowBridgeWithoutLocalRoot: globalRootExists,
      binding,
    };
  }

  buildSessionPrompt(req: SessionSnapshotRequest, snapshots: SessionSnapshotStore): SessionMemoryPrompt {
    if (req.memoryEnabled === false || req.unavailable || this.isPrivacyMode()) {
      return { kernel: null, delta: null };
    }

    const existing = snapshots.load();
    const state = existing === null ? null : this.resolveEffectiveRulesAndProfile(req);
    if (existing === null || state === null || !isFrozenSnapshotCompatible(this.id, existing, req, state)) {
      const nextGen = existing === null
        ? (req.contextGeneration ?? 1)
        : Math.max(existing.generation + 1, req.contextGeneration ?? 1);
      const fresh = renderSessionSnapshot({
        providerId: this.id,
        host: this.host,
        req: { ...req, contextGeneration: nextGen },
        memoryAllowed: true,
        livePrompt: true,
        resolveState: r => this.resolveEffectiveRulesAndProfile(r),
        onLegacyNotesProjected: ids => this.scheduleInjectionPresence(ids),
      });
      if (!fresh.sourceFingerprint) return { kernel: null, delta: null };
      const frozen = snapshots.freeze(fresh);
      // A concurrent writer may win the freeze. Do not trust an unrelated winner.
      if (frozen.sourceFingerprint !== fresh.sourceFingerprint || frozen.renderedKernel !== fresh.renderedKernel) {
        return { kernel: null, delta: null };
      }
      return { kernel: frozen.renderedKernel || null, delta: null };
    }
    return {
      kernel: existing.renderedKernel || null,
      delta: renderSessionDelta({ host: this.host, req, frozen: existing, state, livePrompt: true }),
    };
  }

  buildSessionSnapshot(req: SessionSnapshotRequest): MemorySessionSnapshot {
    return renderSessionSnapshot({
      providerId: this.id,
      host: this.host,
      req,
      memoryAllowed: req.memoryEnabled !== false && !req.unavailable && !this.isPrivacyMode(),
      resolveState: r => this.resolveEffectiveRulesAndProfile(r),
      onLegacyNotesProjected: ids => this.scheduleInjectionPresence(ids),
    });
  }

  buildSessionDelta(req: SessionSnapshotRequest, frozen: MemorySessionSnapshot): string | null {
    if (req.memoryEnabled === false || req.unavailable || this.isPrivacyMode()) return null;
    return renderSessionDelta({
      host: this.host,
      req,
      frozen,
      state: this.resolveEffectiveRulesAndProfile(req),
    });
  }

  ingestSignal(signal: LearningSignal): void {
    ingestLearningSignal(this.host, signal);
  }

  private sanitizeInspectionScope(raw?: MemoryInspectionScope | null): MemoryInspectionScope | null {
    if (!raw || typeof raw !== 'object') return null;
    if ('signal' in raw) return null;
    return raw;
  }

  inspect(rawScope?: MemoryInspectionScope | null): MemoryInspectionView {
    const scope = this.sanitizeInspectionScope(rawScope);
    const privacyMode = this.isPrivacyMode();
    const spaceId = scope?.spaceId?.trim() || null;
    const effectiveMode: MemoryIsolationMode = spaceId === null
      ? 'global_only'
      : (scope?.memoryScope ?? 'space_and_global');

    const targetHost = spaceId !== null && effectiveMode !== 'global_only'
      ? this.scopedHostForRequest({
          spaceId,
          memoryScope: effectiveMode,
          namespaceFolderId: scope?.namespaceFolderId ?? null,
          workspaceId: scope?.workspaceId ?? null,
          rootFolderId: scope?.rootFolderId ?? null,
          contextLabel: scope?.contextLabel ?? null,
        })
      : this.globalHost();

    const rawDoc = targetHost.loadHardRules();
    let displayRules = rawDoc.rules;
    if (spaceId !== null && effectiveMode !== 'global_only') {
      const globalDoc = this.globalHost().loadHardRules();
      const extraGlobal = effectiveMode === 'space_isolated'
        ? globalDoc.rules.filter(r => r.pinned && (r.binding?.kind ?? parseScopeBinding(r.scope).kind) === 'global')
        : globalDoc.rules.filter(r => {
            const b = r.binding ?? parseScopeBinding(r.scope);
            return b.kind === 'global' || (b.kind === 'space' && b.id === spaceId);
          });
      const seen = new Set(displayRules.map(r => r.id));
      displayRules = [...displayRules, ...extraGlobal.filter(r => !seen.has(r.id))];
    } else if (scope && (scope.mode || scope.subject || scope.workspaceId || (scope.folderIds && scope.folderIds.length > 0))) {
      displayRules = filterHardRulesForScope(rawDoc.rules, {
        workspaceId: scope.workspaceId,
        folderIds: scope.folderIds,
        mode: scope.mode,
        subject: scope.subject,
        contextLabel: scope.contextLabel,
      });
    }

    const hardRules: HardRulesDocument = {
      ...rawDoc,
      rules: displayRules,
    };
    const learnerProfile = targetHost.loadProfile() ?? emptyProfile();
    const profileHistory = targetHost.loadProfileHistory();
    const rulesMaxChars = this.host.getHardRulesMaxChars();
    const profileMaxChars = this.host.getLearnerProfileKernelMaxChars();

    const fitted = fitHardRulesWithinBudget(displayRules, rulesMaxChars);
    const preview = this.buildSessionSnapshot({
      sessionId: '__inspect__',
      memoryEnabled: true,
      spaceId,
      memoryScope: effectiveMode,
      namespaceFolderId: scope?.namespaceFolderId ?? null,
      workspaceId: scope?.workspaceId ?? null,
      rootFolderId: scope?.rootFolderId ?? null,
      folderIds: scope?.folderIds ?? null,
      contextLabel: scope?.contextLabel ?? null,
      mode: scope?.mode ?? null,
      subject: scope?.subject ?? null,
    });

    return {
      providerId: this.id,
      privacyMode,
      hardRules,
      learnerProfile,
      profileHistory,
      renderedKernelPreview: preview.renderedKernel,
      activeScope: scope ?? null,
      budgets: {
        rulesChars: ruleCharLength(fitted.rendered),
        rulesMaxChars,
        profileChars: renderedCharCount(learnerProfile),
        profileMaxChars,
        rulesStoredCount: displayRules.length,
        rulesProjectedCount: fitted.selected.length,
        rulesOverflowCount: fitted.omitted.length,
        omittedRuleIds: fitted.omitted.map(r => r.id),
        maxStoredRulesPerBinding: MAX_STORED_HARD_RULES_PER_BINDING,
      },
    };
  }

  private resolveRuleMutationHost(
    input: HardRuleUpsertInput | null,
    fallbackScope?: MemoryInspectionScope | null,
  ): LocalMemoryProviderHost {
    if (input) {
      const binding = parseScopeBinding(input.scope, input.binding);
      if (binding.kind === 'space' && binding.id) {
        return this.scopedHostForRequest({
          spaceId: binding.id,
          memoryScope: fallbackScope?.spaceId === binding.id
            ? (fallbackScope.memoryScope ?? 'space_and_global')
            : 'space_and_global',
          rootFolderId: fallbackScope?.spaceId === binding.id ? (fallbackScope.rootFolderId ?? null) : null,
          contextLabel: binding.label ?? fallbackScope?.contextLabel ?? null,
        });
      }
      if (binding.kind === 'global') {
        return this.globalHost();
      }
    }
    const spaceId = fallbackScope?.spaceId?.trim() || null;
    const mode = fallbackScope?.memoryScope ?? 'space_and_global';
    if (spaceId !== null && mode !== 'global_only') {
      return this.scopedHostForRequest({
        spaceId,
        memoryScope: mode,
        namespaceFolderId: fallbackScope?.namespaceFolderId ?? null,
        workspaceId: fallbackScope?.workspaceId ?? null,
        rootFolderId: fallbackScope?.rootFolderId ?? null,
        contextLabel: fallbackScope?.contextLabel ?? null,
      });
    }
    return this.globalHost();
  }

  mutateFromUser(mutation: UserMemoryMutation, rawScope?: MemoryInspectionScope | null): MemoryInspectionView {
    const effectiveScope = mutation.scope ?? this.sanitizeInspectionScope(rawScope);
    switch (mutation.kind) {
      case 'upsert_rule': {
        const targetHost = this.resolveRuleMutationHost(mutation.input, effectiveScope);
        targetHost.upsertHardRule(mutation.input, {
          source: 'handler',
          sessionId: null,
          reason: '用户在 MemoryView 编辑互动硬规则',
          limitPolicy: 'store',
        });
        break;
      }
      case 'remove_rule': {
        const primaryHost = this.resolveRuleMutationHost(null, effectiveScope);
        const out = primaryHost.removeHardRule(mutation.idOrInstruction, {
          source: 'handler',
          sessionId: null,
          reason: '用户在 MemoryView 删除互动硬规则',
        });
        const gHost = this.globalHost();
        if (out.removed === null && primaryHost !== gHost) {
          gHost.removeHardRule(mutation.idOrInstruction, {
            source: 'handler',
            sessionId: null,
            reason: '用户在 MemoryView 删除互动硬规则',
          });
        }
        break;
      }
      case 'update_profile': {
        const targetHost = this.resolveRuleMutationHost(null, effectiveScope);
        // A reflection may be older than the point now stored under the same
        // name. Recheck at the write boundary, including ambiguous legacy keys.
        if (mutation.expectedRetirement !== undefined) {
          const expected = mutation.expectedRetirement;
          const profile = targetHost.loadProfile();
          const [key] = mutation.update.weak_points_remove;
          if (!key || mutation.update.weak_points_remove.length !== 1
            || !profile || profile.version !== expected.profileVersion || !expected.lastSeen) break;
          const matches = profile.weak_points.filter(point =>
            weakPointKeyEq(point.subject, point.knowledge_point, key.subject, key.knowledge_point));
          if (matches.length !== 1 || matches[0]?.last_seen !== expected.lastSeen) break;
        }
        targetHost.applyProfileUpdate(mutation.update, {
          source: 'handler',
          sessionId: null,
          reason: '用户在 MemoryView 编辑学习者画像',
          limitPolicy: 'reject',
        });
        break;
      }
      case 'rollback_profile': {
        const targetHost = this.resolveRuleMutationHost(null, effectiveScope);
        targetHost.rollbackProfileToVersion(mutation.targetVersion, {
          source: 'handler',
          sessionId: null,
          reason: `用户在 MemoryView 回滚学习者画像至 v${mutation.targetVersion}`,
        });
        break;
      }
      case 'set_budgets':
        if (mutation.rulesMaxChars !== undefined) {
          this.host.setConfigValue(HARD_RULES_MAX_CHARS_CONFIG_KEY, String(clampHardRulesMaxChars(mutation.rulesMaxChars)));
        }
        if (mutation.profileMaxChars !== undefined) {
          this.host.setConfigValue(
            LEARNER_PROFILE_KERNEL_MAX_CHARS_CONFIG_KEY,
            String(clampLearnerProfileKernelMaxChars(mutation.profileMaxChars)),
          );
        }
        break;
    }
    return this.inspect(effectiveScope);
  }

  reflect(rawScope?: MemoryInspectionScope | null): DialecticReflectionReport {
    const view = this.inspect(this.sanitizeInspectionScope(rawScope));
    return runDialecticReflection({
      hardRules: view.hardRules,
      learnerProfile: view.learnerProfile,
      rulesChars: renderedHardRulesCharCount(view.hardRules),
      rulesMaxChars: view.budgets.rulesMaxChars,
      profileChars: view.budgets.profileChars,
      profileMaxChars: view.budgets.profileMaxChars,
    });
  }
}
