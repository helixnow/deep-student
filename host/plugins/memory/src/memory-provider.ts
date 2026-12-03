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
import { chronoRfc3339 } from '../../../platform/time/index.ts';
import type { MemoryIsolationMode, MemoryListItem, MemoryOperationScope } from '../api.ts';
import {
  bindingKeyOf, buildHardRulesDelta, clampHardRulesMaxChars, clampLearnerProfileKernelMaxChars,
  filterHardRulesForScope, fitHardRulesWithinBudget, HARD_RULES_MAX_CHARS_CONFIG_KEY,
  isChineseDominantText, LEARNER_PROFILE_KERNEL_MAX_CHARS_CONFIG_KEY,
  MAX_STORED_HARD_RULES_PER_BINDING, parseScopeBinding, renderedHardRulesCharCount,
  ruleCharLength, type FrozenRuleSnapshotRef, type HardRuleSelectionContext,
  type HardRuleUpsertInput, type HardRulesDocument, type MemoryHardRule,
} from './hard-rules.ts';
import {
  emptyProfile, emptyProfileUpdate, isProfileContentEmpty, rankWeakPointsForContext,
  renderLearnerProfile, renderedCharCount, weakPointIdentityKey, weakPointKeyEq,
  type LearnerPreferences, type LearnerProfile, type LearnerProfileUpdate, type WeakPoint,
} from './learner-profile.ts';
import type { ProfileUpdateOptions } from './profile-store.ts';
import {
  detectTextContradiction, filterProfileForActiveHardRules, runDialecticReflection,
  type DialecticReflectionReport,
} from './dialectic-reflection.ts';

export type { DialecticProposal, DialecticProposalKind, DialecticReflectionReport } from './dialectic-reflection.ts';

export const LOCAL_MEMORY_PROVIDER_ID = 'dstu.memory.local';
const MAX_KERNEL_WEAK_POINTS = 12;
const MAX_LEGACY_BRIDGE_NOTES = 6;
const MAX_LEGACY_BRIDGE_CHARS = 900;
const MAX_LEGACY_BRIDGE_SCAN_NOTES = 30;
const LEGACY_BRIDGE_HEADING_ZH = '## 用户已记录的核心记忆与互动偏好（请从第 1 轮起主动结合并严格遵循其中的互动要求）';
const LEGACY_BRIDGE_HEADING_NEUTRAL = '## Recorded Core Memories & Interaction Preferences (apply from Turn 1; superseded by contradicting L1 Hard Rules)';
const LEGACY_PREFERENCE_BRIDGE_RE = /(?:偏好|风格|习惯|每次|固定|必须|不要|思考题|自测|类比|薄弱|偏弱|弱项|工科|理科|文科|背景|请|记住|务必|喜欢|擅长|目标|考研|雅思|托福|本科|大一|大二|大三|大四|高一|高二|高三|先给|引导|提示|prefer(?:ence|s)?|style|habit|format|always|never|avoid|must|bullet|table|prose|concise|brief|detailed|analog(?:y|ies)|weak(?:ness)?|strength|major|undergrad|graduate|student|exam|goal|remember|please|quiz|self-?check|hint|socratic|tone|language|pace|background|engineering|science|humanities|préf|toujours|jamais|immer|niemals|siempre|nunca|好み|必ず|毎回|선호|항상)/i;

export interface MemoryKernelSnapshotBinding {
  spaceId: string | null;
  memoryScope: MemoryIsolationMode;
  namespaceFolderId: string | null;
  workspaceId?: string | null;
  rootFolderId?: string | null;
  contextGeneration: number;
}

export interface MemoryInspectionScope {
  spaceId?: string | null;
  memoryScope?: MemoryIsolationMode | null;
  namespaceFolderId?: string | null;
  workspaceId?: string | null;
  rootFolderId?: string | null;
  folderIds?: readonly string[] | null;
  contextLabel?: string | null;
  mode?: string | null;
  subject?: string | null;
}

export interface SessionSnapshotRequest {
  sessionId: string;
  memoryEnabled?: boolean | null;
  subject?: string | null;
  mode?: string | null;
  spaceId?: string | null;
  memoryScope?: MemoryIsolationMode | null;
  namespaceFolderId?: string | null;
  workspaceId?: string | null;
  rootFolderId?: string | null;
  folderIds?: readonly string[] | null;
  contextLabel?: string | null;
  queryHint?: string | null;
  contextGeneration?: number;
  unavailable?: boolean;
}

export interface MemorySessionSnapshot {
  providerId: string;
  /** Rendered Markdown body placed inside `<memory_kernel>...</memory_kernel>`. Empty string when disabled/empty. */
  renderedKernel: string;
  rulesVersion: number;
  profileVersion: number;
  includedRuleIds: string[];
  includedRules?: FrozenRuleSnapshotRef[];
  includedWeakPointKeys: string[];
  includedPreferences?: LearnerPreferences;
  includedLegacyNoteIds: string[];
  binding?: MemoryKernelSnapshotBinding;
  charCount: number;
  maxChars: number;
  snapshotAt: string;
  generation: number;
}

interface SessionSnapshotStore {
  load(): MemorySessionSnapshot | null;
  freeze(snapshot: MemorySessionSnapshot): MemorySessionSnapshot;
}

interface SessionMemoryPrompt {
  kernel: string | null;
  delta: string | null;
}

export interface MemoryBudgetSnapshot {
  rulesChars: number;
  rulesMaxChars: number;
  profileChars: number;
  profileMaxChars: number;
  rulesStoredCount?: number;
  rulesProjectedCount?: number;
  rulesOverflowCount?: number;
  omittedRuleIds?: string[];
  maxStoredRulesPerBinding?: number;
}

export interface MemoryInspectionView {
  providerId: string;
  privacyMode: boolean;
  hardRules: HardRulesDocument;
  learnerProfile: LearnerProfile;
  profileHistory: LearnerProfile[];
  renderedKernelPreview: string;
  budgets: MemoryBudgetSnapshot;
  activeScope?: MemoryInspectionScope | null;
}

export type UserMemoryMutation =
  | { kind: 'upsert_rule'; input: HardRuleUpsertInput; scope?: MemoryInspectionScope | null }
  | { kind: 'remove_rule'; idOrInstruction: string; scope?: MemoryInspectionScope | null }
  | { kind: 'update_profile'; update: LearnerProfileUpdate; scope?: MemoryInspectionScope | null }
  | { kind: 'rollback_profile'; targetVersion: number; scope?: MemoryInspectionScope | null }
  | { kind: 'set_budgets'; rulesMaxChars?: number; profileMaxChars?: number; scope?: MemoryInspectionScope | null };

export type LearningSignal =
  | {
    kind: 'fsrs_review';
    subject?: string | null;
    concept: string;
    rating: 1 | 2 | 3 | 4;
    stabilityDays: number;
    lapsed: boolean;
    cardId: string;
  }
  | {
    kind: 'qbank_attempt';
    subject?: string | null;
    knowledgePoint: string;
    correct: boolean;
    errorTag?: string | null;
    questionId: string;
  }
  | {
    kind: 'essay_graded';
    examType: string;
    rubricDimensions: Array<{ name: string; score: number; maxScore: number; recurringIssue?: string | null }>;
    essayId: string;
    locale?: string | null;
  }
  | {
    kind: 'chat_correction';
    ruleOrFeedback: string;
    subject?: string | null;
    sessionId: string;
  }
  | {
    kind: 'study_artifact_friction';
    source: 'pdf' | 'media' | 'notes';
    concept: string;
    detail: string;
  };

export interface MemoryProvider {
  readonly id: string;
  isPrivacyMode(): boolean;
  buildSessionPrompt(req: SessionSnapshotRequest, snapshots: SessionSnapshotStore): SessionMemoryPrompt;
  buildSessionSnapshot(req: SessionSnapshotRequest): MemorySessionSnapshot;
  buildSessionDelta(req: SessionSnapshotRequest, frozen: MemorySessionSnapshot): string | null;
  ingestSignal(signal: LearningSignal): void;
  inspect(scope?: MemoryInspectionScope | null): MemoryInspectionView;
  mutateFromUser(mutation: UserMemoryMutation, scope?: MemoryInspectionScope | null): MemoryInspectionView;
  reflect?(scope?: MemoryInspectionScope | null): DialecticReflectionReport;
}

/** Narrow host port consumed by `LocalMemoryProvider` (implemented by `MemoryServiceImpl`). */
export interface LocalMemoryProviderHost {
  isPrivacyMode(): boolean;
  getRootFolderId(): string | null;
  getSpaceMemoryFolderId?(spaceId: string): string | null;
  scoped?(scope: MemoryOperationScope | null | undefined): LocalMemoryProviderHost;
  loadHardRules(): HardRulesDocument;
  upsertHardRule(
    input: HardRuleUpsertInput,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason' | 'limitPolicy'>,
  ): { doc: HardRulesDocument; rule: MemoryHardRule; changed: boolean };
  removeHardRule(
    idOrInstruction: string,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): { doc: HardRulesDocument; removed: MemoryHardRule | null };
  getHardRulesMaxChars(): number;
  getLearnerProfileKernelMaxChars(): number;
  setConfigValue(key: string, value: string): void;
  loadProfile(): LearnerProfile | null;
  loadProfileHistory(): LearnerProfile[];
  applyProfileUpdate(update: LearnerProfileUpdate, options: ProfileUpdateOptions): { profile: LearnerProfile; changed: boolean };
  rollbackProfileToVersion(
    targetVersion: number,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): { profile: LearnerProfile; changed: boolean };
  list(folderPath?: string | null): MemoryListItem[];
  read(noteId: string): { noteId: string; title: string; content: string; folderPath: string } | null;
  getTags(noteId: string): string[];
  listCategorySummariesWithMembers(): Array<{ category: string; content: string; memberIds: string[] }>;
  getProfileSummary(): string | null;
  recordInjectionPresence(noteIds: readonly string[]): void;
  warn(message: string): void;
}

function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function mergeProfilesForSpaceAndGlobal(
  spaceProfile: LearnerProfile | null,
  globalProfile: LearnerProfile | null,
  spaceId: string,
  spaceLabel?: string | null,
): LearnerProfile | null {
  if (spaceProfile === null && globalProfile === null) return null;
  if (spaceProfile === null) return globalProfile;
  if (globalProfile === null) return spaceProfile;

  const taggedSpaceWps: WeakPoint[] = spaceProfile.weak_points.map(wp => ({
    ...wp,
    binding: wp.binding ?? { kind: 'space', id: spaceId, ...(spaceLabel ? { label: spaceLabel } : {}) },
  }));
  const mergedWps = [...taggedSpaceWps];
  for (const gWp of globalProfile.weak_points) {
    if (gWp.binding && gWp.binding.kind === 'space' && gWp.binding.id !== spaceId) continue;
    const dup = mergedWps.some(sWp => weakPointKeyEq(sWp.subject, sWp.knowledge_point, gWp.subject, gWp.knowledge_point));
    if (!dup) mergedWps.push({ ...gWp });
  }
  const mergedGoals = [...spaceProfile.goals];
  for (const gGoal of globalProfile.goals) {
    if (!mergedGoals.some(item => item.goal.trim() === gGoal.goal.trim())) {
      mergedGoals.push({ ...gGoal });
    }
  }
  const mergedOthers = [...spaceProfile.preferences.others];
  for (const gOther of globalProfile.preferences.others) {
    if (!mergedOthers.some(item => item.trim() === gOther.trim())) {
      mergedOthers.push(gOther);
    }
  }
  return {
    version: spaceProfile.version * 1_000_000 + globalProfile.version,
    updated_at: spaceProfile.updated_at >= globalProfile.updated_at ? spaceProfile.updated_at : globalProfile.updated_at,
    weak_points: mergedWps,
    preferences: {
      explanation_style: spaceProfile.preferences.explanation_style ?? globalProfile.preferences.explanation_style ?? null,
      language: spaceProfile.preferences.language ?? globalProfile.preferences.language ?? null,
      pace: spaceProfile.preferences.pace ?? globalProfile.preferences.pace ?? null,
      others: mergedOthers,
    },
    goals: mergedGoals,
    recent_status: spaceProfile.recent_status ?? globalProfile.recent_status ?? null,
  };
}

function renderCompactProfileForKernel(
  profile: LearnerProfile,
  maxChars: number,
  scopedRules: readonly MemoryHardRule[],
  rankingReq?: SessionSnapshotRequest,
): { markdown: string; weakPointKeys: string[]; projectedPreferences?: LearnerPreferences } {
  const reconciled = filterProfileForActiveHardRules(profile, scopedRules);
  if (isProfileContentEmpty(reconciled)) return { markdown: '', weakPointKeys: [] };
  const rankedWeakPoints = rankWeakPointsForContext(reconciled.weak_points, {
    spaceId: rankingReq?.spaceId,
    workspaceId: rankingReq?.workspaceId,
    folderIds: rankingReq?.folderIds,
    mode: rankingReq?.mode,
    subject: rankingReq?.subject,
    contextLabel: rankingReq?.contextLabel,
    queryHint: rankingReq?.queryHint,
  });
  let fittedWeakPoints = rankedWeakPoints.slice(0, MAX_KERNEL_WEAK_POINTS);
  let projected: LearnerProfile = { ...reconciled, weak_points: fittedWeakPoints };
  let rendered = renderLearnerProfile(projected).trim();
  const heading = isChineseDominantText(rendered) ? '## 学习者长期画像' : '## Long-Term Learner Profile';
  const headingCost = ruleCharLength(heading) + 1;

  // Fit whole weak-point items before falling back to character clipping.
  while (fittedWeakPoints.length > 1 && ruleCharLength(rendered) + headingCost > maxChars) {
    fittedWeakPoints = fittedWeakPoints.slice(0, -1);
    projected = { ...reconciled, weak_points: fittedWeakPoints };
    rendered = renderLearnerProfile(projected).trim();
  }
  if (rendered === '') return { markdown: '', weakPointKeys: [] };
  if (ruleCharLength(rendered) + headingCost > maxChars) {
    rendered = clipChars(rendered, Math.max(0, maxChars - headingCost));
  }
  const weakPointKeys = fittedWeakPoints.map(weakPointIdentityKey);
  return {
    markdown: `${heading}\n${rendered}`,
    weakPointKeys,
    projectedPreferences: {
      explanation_style: reconciled.preferences.explanation_style ?? null,
      language: reconciled.preferences.language ?? null,
      pace: reconciled.preferences.pace ?? null,
      others: [...reconciled.preferences.others],
    },
  };
}

/**
 * Deterministic bridge for user-authored preference/important notes in VFS memory
 * (e.g. written directly in MemoryView before migrating to HardRules), ensuring
 * Turn-1 availability without waiting for throttled LLM `__cat_*__` refreshes.
 * Legacy notes contradicted by active L1 HardRules are filtered out.
 */
function buildLegacyPreferenceBridge(
  host: LocalMemoryProviderHost,
  scopedRules: readonly MemoryHardRule[],
  hasLearnerProfile: boolean,
  budgetChars: number,
  allowWithoutLocalRoot = false,
): { section: string; noteIds: string[] } {
  if (budgetChars < 80) return { section: '', noteIds: [] };
  if (!allowWithoutLocalRoot) {
    let rootId: string | null = null;
    try { rootId = host.getRootFolderId(); } catch { return { section: '', noteIds: [] }; }
    if (rootId === null) return { section: '', noteIds: [] };
  }

  const hasHardRules = scopedRules.length > 0;
  const selectedEntries: Array<{ id: string; title: string; rawBody: string }> = [];
  const maxBridgeChars = Math.min(budgetChars, MAX_LEGACY_BRIDGE_CHARS);
  const headingReserve = Math.max(
    ruleCharLength(LEGACY_BRIDGE_HEADING_ZH),
    ruleCharLength(LEGACY_BRIDGE_HEADING_NEUTRAL),
  ) + 1;
  let usedChars = headingReserve;

  try {
    const items = host.list(null);
    const activeItems = items
      .filter(item => !item.isArchived && !item.isStale)
      .filter(item => !item.folderPath.includes('__system__'))
      .filter(item => !item.title.trimStart().startsWith('__'))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_LEGACY_BRIDGE_SCAN_NOTES);

    const scored: Array<{ item: MemoryListItem; rawBody: string; priority: number }> = [];
    for (const item of activeItems) {
      const tags = safeGetTags(host, item.id);
      if (tags.includes('_system') || tags.includes('daily_log')) continue;

      const full = safeRead(host, item.id);
      const rawBody = (full?.content ?? '').replace(/\s+/g, ' ').trim();
      if (rawBody === '') continue;

      // Filter out legacy preference notes superseded/contradicted by active L1 HardRules.
      const combinedText = `${item.title}\n${rawBody}`;
      if (scopedRules.some(rule => detectTextContradiction(rule.instruction, combinedText) !== null)) {
        continue;
      }

      const folder = item.folderPath;
      const folderSegments = folder.toLowerCase().split('/').map(s => s.trim()).filter(Boolean);
      const isPrefFolder = folderSegments.some(
        seg => seg === '偏好' || seg === 'preferences' || seg === 'preference' || seg === 'prefs' || seg === 'style' || seg === 'habits',
      );
      const isImportant = item.isImportant || tags.includes('_important');
      const matchesPreferenceOrInstruction = LEGACY_PREFERENCE_BRIDGE_RE.test(`${folder}\n${combinedText}`);
      const isUserSubfolder = folder.trim() !== '';
      const isExplicitUserMemory =
        isUserSubfolder
        || item.memoryType === 'fact'
        || item.memoryType === 'study'
        || item.memoryPurpose === 'memorized'
        || item.memoryPurpose === 'internalized'
        || tags.some(t =>
          t === 'memorized'
          || t === '_purpose:memorized'
          || t === 'fact'
          || t === 'study'
          || t === '_type:study',
        );

      const eligible =
        isPrefFolder
        || isImportant
        || matchesPreferenceOrInstruction
        || isExplicitUserMemory
        || (!hasHardRules && !hasLearnerProfile);
      if (!eligible) continue;

      const priority =
        (isPrefFolder || isImportant ? 2 : 0)
        + (matchesPreferenceOrInstruction ? 2 : 0)
        + (isExplicitUserMemory ? 1 : 0);
      scored.push({ item, rawBody, priority });
    }

    scored.sort((a, b) => (
      b.priority - a.priority || b.item.updatedAt.localeCompare(a.item.updatedAt)
    ));

    for (const { item, rawBody } of scored) {
      if (selectedEntries.length >= MAX_LEGACY_BRIDGE_NOTES) break;
      const clipped = clipChars(rawBody, 180);
      const approxLen = ruleCharLength(item.title) + ruleCharLength(clipped) + 8;
      if (usedChars + approxLen > maxBridgeChars) continue;
      selectedEntries.push({ id: item.id, title: item.title, rawBody: clipped });
      usedChars += approxLen;
    }
  } catch (error) {
    host.warn(`[MemoryProvider] legacy preference bridge failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (selectedEntries.length > 0) {
    const chinese = isChineseDominantText(selectedEntries.map(e => `${e.title} ${e.rawBody}`).join(' '));
    const heading = chinese ? LEGACY_BRIDGE_HEADING_ZH : LEGACY_BRIDGE_HEADING_NEUTRAL;
    const lines = selectedEntries.map(e => (
      chinese
        ? `- ${e.title ? `【${e.title}】` : ''}${e.rawBody}`
        : `- ${e.title ? `[${e.title}] ` : ''}${e.rawBody}`
    ));
    return {
      section: `${heading}\n${lines.join('\n')}`,
      noteIds: selectedEntries.map(e => e.id),
    };
  }

  // Final fallback when no direct notes matched and both HardRules + LearnerProfile are empty:
  // read legacy `__cat_*__` or `__user_profile__` once so legacy databases never regress.
  if (!hasHardRules && !hasLearnerProfile) {
    try {
      const summaries = host.listCategorySummariesWithMembers();
      if (summaries.length > 0) {
        const chunks: string[] = [];
        const memberIds: string[] = [];
        let total = 0;
        for (const s of summaries) {
          const text = `### ${s.category}\n${s.content}`;
          const len = ruleCharLength(text) + 2;
          if (total + len > budgetChars && chunks.length > 0) break;
          chunks.push(text);
          memberIds.push(...s.memberIds);
          total += len;
        }
        if (chunks.length > 0) {
          const joined = chunks.join('\n\n');
          const bgHeading = isChineseDominantText(joined) ? '## 用户已知背景' : '## Known User Background';
          return {
            section: `${bgHeading}\n${clipChars(joined, budgetChars)}`,
            noteIds: [...new Set(memberIds)],
          };
        }
      }
      const legacySummary = host.getProfileSummary();
      if (legacySummary && legacySummary.trim() !== '') {
        const trimmedSummary = legacySummary.trim();
        const bgHeading = isChineseDominantText(trimmedSummary) ? '## 用户已知背景' : '## Known User Background';
        return {
          section: `${bgHeading}\n${clipChars(trimmedSummary, budgetChars)}`,
          noteIds: [],
        };
      }
    } catch (error) {
      host.warn(`[MemoryProvider] legacy category fallback failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { section: '', noteIds: [] };
}

function safeGetTags(host: LocalMemoryProviderHost, noteId: string): string[] {
  try { return host.getTags(noteId); } catch { return []; }
}

function safeRead(host: LocalMemoryProviderHost, noteId: string): { noteId: string; title: string; content: string; folderPath: string } | null {
  try { return host.read(noteId); } catch { return null; }
}

export class LocalMemoryProvider implements MemoryProvider {
  readonly id = LOCAL_MEMORY_PROVIDER_ID;
  private readonly host: LocalMemoryProviderHost;

  constructor(host: LocalMemoryProviderHost) {
    this.host = host;
  }

  isPrivacyMode(): boolean {
    try { return this.host.isPrivacyMode(); }
    catch (error) {
      this.host.warn(`[MemoryProvider] privacy mode check failed: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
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

  private resolveEffectiveRulesAndProfile(req: SessionSnapshotRequest): {
    scopedRules: MemoryHardRule[];
    rulesVersion: number;
    profile: LearnerProfile | null;
    bridgeHost: LocalMemoryProviderHost;
    allowBridgeWithoutLocalRoot: boolean;
    binding: MemoryKernelSnapshotBinding;
  } {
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

  private isFrozenSnapshotCompatible(existing: MemorySessionSnapshot, req: SessionSnapshotRequest): boolean {
    const requestedGen = req.contextGeneration ?? 1;
    if (requestedGen > existing.generation) return false;

    const reqSpaceId = req.spaceId?.trim() || null;
    const reqMode: MemoryIsolationMode = reqSpaceId === null
      ? 'global_only'
      : (req.memoryScope ?? 'space_and_global');

    if (reqSpaceId !== null && reqMode === 'space_isolated') {
      // An old unscoped snapshot or a snapshot from a different space/mode CANNOT be replayed into an isolated space.
      if (!existing.binding) return false;
      if (existing.binding.spaceId !== reqSpaceId) return false;
      if (existing.binding.memoryScope !== 'space_isolated') return false;
    } else if (existing.binding) {
      // Moving out of an isolated space (or between distinct spaces) starts a new kernel binding if generation changed or space isolated.
      if (existing.binding.memoryScope === 'space_isolated' && existing.binding.spaceId !== reqSpaceId) {
        return false;
      }
    }
    return true;
  }

  buildSessionPrompt(req: SessionSnapshotRequest, snapshots: SessionSnapshotStore): SessionMemoryPrompt {
    if (req.memoryEnabled === false || req.unavailable || this.isPrivacyMode()) {
      return { kernel: null, delta: null };
    }

    const existing = snapshots.load();
    if (existing === null || !this.isFrozenSnapshotCompatible(existing, req)) {
      const nextGen = existing === null
        ? (req.contextGeneration ?? 1)
        : Math.max(existing.generation + 1, req.contextGeneration ?? 1);
      const fresh = this.renderSessionSnapshot({ ...req, contextGeneration: nextGen }, true);
      const frozen = snapshots.freeze(fresh);
      return { kernel: frozen.renderedKernel || null, delta: null };
    }
    return { kernel: existing.renderedKernel || null, delta: this.renderSessionDelta(req, existing) };
  }

  buildSessionSnapshot(req: SessionSnapshotRequest): MemorySessionSnapshot {
    return this.renderSessionSnapshot(
      req,
      req.memoryEnabled !== false && !req.unavailable && !this.isPrivacyMode(),
    );
  }

  private renderSessionSnapshot(req: SessionSnapshotRequest, memoryAllowed: boolean): MemorySessionSnapshot {
    const now = chronoRfc3339();
    const rulesMaxChars = this.host.getHardRulesMaxChars();
    const profileMaxChars = this.host.getLearnerProfileKernelMaxChars();
    const maxChars = rulesMaxChars + profileMaxChars;

    if (!memoryAllowed) return emptySnapshot(this.id, maxChars, now, req.contextGeneration ?? 1);

    const {
      scopedRules,
      rulesVersion,
      profile,
      bridgeHost,
      allowBridgeWithoutLocalRoot,
      binding,
    } = this.resolveEffectiveRulesAndProfile(req);

    // Fit whole rules within budget — NEVER truncate an instruction mid-sentence and NEVER evict a pin silently.
    const fittedRules = fitHardRulesWithinBudget(scopedRules, rulesMaxChars);
    const projectedRules = fittedRules.selected;
    const rulesSection = fittedRules.rendered;

    const hasProfile = profile !== null && !isProfileContentEmpty(profile);
    const profileProjection = hasProfile
      ? renderCompactProfileForKernel(profile!, profileMaxChars, projectedRules, req)
      : { markdown: '', weakPointKeys: [] };

    const hasSecondaryLayer = profileProjection.markdown !== '';
    const sampleForPrecedence = [rulesSection, profileProjection.markdown].filter(Boolean).join('\n');
    const precedenceLine = rulesSection !== ''
      ? (isChineseDominantText(sampleForPrecedence)
        ? '> 优先级：完整回答用户所有子问题最优先；下列 L1 互动硬规则严格覆盖与之矛盾的 L2 画像或历史偏好。'
        : '> Precedence: answer every part of the user\'s request completely first; L1 Hard Interaction Rules below strictly override contradicting L2 profile or legacy preferences.')
      : '';
    const precedenceReserve = precedenceLine !== '' ? ruleCharLength(precedenceLine) + 2 : 0;

    const remainingBudget = Math.max(
      0,
      maxChars - ruleCharLength(rulesSection) - ruleCharLength(profileProjection.markdown) - precedenceReserve - 4,
    );
    const bridge = buildLegacyPreferenceBridge(
      bridgeHost,
      projectedRules,
      hasProfile,
      remainingBudget,
      allowBridgeWithoutLocalRoot,
    );

    const showPrecedence = rulesSection !== '' && (hasSecondaryLayer || bridge.section !== '');
    const sections = [
      showPrecedence ? precedenceLine : '',
      rulesSection,
      profileProjection.markdown,
      bridge.section,
    ].filter(s => s.trim() !== '');
    const renderedKernel = sections.join('\n\n');

    if (bridge.noteIds.length > 0) {
      setTimeout(() => {
        try { this.host.recordInjectionPresence(bridge.noteIds); }
        catch { /* fire-and-forget */ }
      }, 0);
    }

    return {
      providerId: this.id,
      renderedKernel,
      rulesVersion,
      profileVersion: profile?.version ?? 0,
      includedRuleIds: projectedRules.map(r => r.id),
      includedRules: projectedRules.map(r => ({ id: r.id, instruction: r.instruction, scope: r.scope })),
      includedWeakPointKeys: profileProjection.weakPointKeys,
      includedPreferences: profileProjection.projectedPreferences,
      includedLegacyNoteIds: bridge.noteIds,
      binding,
      charCount: ruleCharLength(renderedKernel),
      maxChars,
      snapshotAt: now,
      generation: binding.contextGeneration,
    };
  }

  buildSessionDelta(req: SessionSnapshotRequest, frozen: MemorySessionSnapshot): string | null {
    if (req.memoryEnabled === false || req.unavailable || this.isPrivacyMode()) return null;
    return this.renderSessionDelta(req, frozen);
  }

  private renderSessionDelta(req: SessionSnapshotRequest, frozen: MemorySessionSnapshot): string | null {
    const deltaParts: string[] = [];
    const { scopedRules, rulesVersion, profile } = this.resolveEffectiveRulesAndProfile(req);
    const rulesMaxChars = this.host.getHardRulesMaxChars();
    const fittedRules = fitHardRulesWithinBudget(scopedRules, rulesMaxChars);

    let rulesDelta: string | null = null;
    const frozenAt = rulesVersion !== frozen.rulesVersion ? frozen.snapshotAt : '';
    rulesDelta = buildHardRulesDelta(
      fittedRules.selected,
      frozen.includedRuleIds,
      frozenAt,
      frozen.includedRules,
    );

    if (profile !== null && profile.version !== frozen.profileVersion) {
      const rankedWps = rankWeakPointsForContext(profile.weak_points, {
        spaceId: req.spaceId,
        workspaceId: req.workspaceId,
        folderIds: req.folderIds,
        mode: req.mode,
        subject: req.subject,
        contextLabel: req.contextLabel,
        queryHint: req.queryHint,
      }).slice(0, MAX_KERNEL_WEAK_POINTS);
      const currentKeys = new Set(rankedWps.map(weakPointIdentityKey));
      const frozenKeys = new Set(frozen.includedWeakPointKeys);
      const addedWeak = [...currentKeys].filter(k => !frozenKeys.has(k));
      if (addedWeak.length > 0) {
        const joinedWeak = addedWeak.join(', ');
        deltaParts.push(isChineseDominantText(joinedWeak)
          ? `+ 会话中新识别薄弱点：${addedWeak.join('、')}`
          : `+ New weak points identified in session: ${joinedWeak}`);
      }
      if (profile.recent_status && profile.updated_at > frozen.snapshotAt) {
        const clippedStatus = clipChars(profile.recent_status, 140);
        deltaParts.push(isChineseDominantText(clippedStatus)
          ? `* 近期状态更新：${clippedStatus}`
          : `* Recent status updated: ${clippedStatus}`);
      }
      if (frozen.includedPreferences) {
        const prev = frozen.includedPreferences;
        const curr = profile.preferences;
        for (const field of ['explanation_style', 'language', 'pace'] as const) {
          const before = prev[field] ?? null;
          const after = curr[field] ?? null;
          if (before !== after) {
            const sample = `${before ?? ''} ${after ?? ''}`;
            const chinese = isChineseDominantText(sample);
            if (after === null && before !== null) {
              deltaParts.push(chinese
                ? `- 【已作废偏好】画像 ${field}「${clipChars(before, 60)}」已被新规则覆盖并移除。`
                : `- [SUPERSEDED PREFERENCE] Profile ${field} "${clipChars(before, 60)}" was cleared by a newer rule.`);
            } else if (after !== null) {
              deltaParts.push(chinese
                ? `* 画像偏好 ${field} 更新为：${clipChars(after, 80)}`
                : `* Profile preference ${field} updated to: ${clipChars(after, 80)}`);
            }
          }
        }
        const currOthers = new Set(curr.others.map(s => s.trim()));
        for (const oldPref of prev.others) {
          if (!currOthers.has(oldPref.trim())) {
            deltaParts.push(isChineseDominantText(oldPref)
              ? `- 【已作废偏好】画像偏好「${clipChars(oldPref, 60)}」已被移除。`
              : `- [SUPERSEDED PREFERENCE] Profile preference "${clipChars(oldPref, 60)}" was removed.`);
          }
        }
      }
    }

    const profileBudget = rulesDelta === null ? 500 : Math.max(0, 500 - ruleCharLength(rulesDelta) - 1);
    const profileDelta = clipChars(deltaParts.join('\n'), profileBudget);
    return [rulesDelta, profileDelta].filter(Boolean).join('\n') || null;
  }

  ingestSignal(signal: LearningSignal): void {
    if (signal.kind === 'chat_correction') {
      const text = signal.ruleOrFeedback.trim();
      if (text === '') return;
      try {
        this.host.upsertHardRule(
          {
            instruction: text,
            scope: signal.subject ? `subject:${signal.subject}` : 'global',
            origin: 'chat_correction',
            pinned: false,
          },
          {
            source: 'auto_extract',
            sessionId: signal.sessionId,
            reason: '对话显式纠偏沉淀至 L1 硬规则',
            limitPolicy: 'enforce',
          },
        );
      } catch (error) {
        this.host.warn(`[MemoryProvider] ingestSignal(chat_correction) failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

const EN_ESSAY_DIMENSION_MAP: Record<string, string> = {
  '创意与表达': 'Creativity & Expression',
  '内容完整': 'Content Completeness',
  '语言规范': 'Language Conventions',
  '内容': 'Content',
  '结构': 'Structure',
  '语言': 'Language',
  '中心立意': 'Central Thesis',
  '论证充实': 'Evidence & Reasoning',
  '结构严谨': 'Structural Coherence',
  '语言文采': 'Language & Style',
  '内容切题': 'Task Relevance',
};

function localizeEssayDimensionName(name: string, useEnglish: boolean): string {
  const trimmed = name.trim();
  if (!useEnglish) return trimmed;
  return EN_ESSAY_DIMENSION_MAP[trimmed] ?? trimmed;
}

    if (signal.kind === 'essay_graded') {
      const today = new Date().toISOString().slice(0, 10);
      const useEnglish = (signal.locale ?? '').trim().toLowerCase().startsWith('en');
      const weakDims = signal.rubricDimensions.filter(d => d.maxScore > 0 && d.score / d.maxScore < 0.65);
      if (weakDims.length === 0) return;
      const update = emptyProfileUpdate();
      for (const dim of weakDims) {
        const pct = Math.round((dim.score / dim.maxScore) * 100);
        const detail = dim.recurringIssue?.trim()
          || (useEnglish
            ? `Score ${dim.score}/${dim.maxScore} (${pct}%)`
            : `得分 ${dim.score}/${dim.maxScore} (${pct}%)`);
        update.weak_points_add.push({
          subject: signal.examType.trim() || (useEnglish ? 'Essay' : '作文'),
          knowledge_point: localizeEssayDimensionName(dim.name, useEnglish),
          error_pattern: `[essay] ${clipChars(detail, 120)}`,
          evidence_count: 1,
          last_seen: today,
          source: 'essay',
        });
      }
      try {
        this.host.applyProfileUpdate(update, {
          source: 'auto_extract',
          sessionId: null,
          reason: useEnglish
            ? `Essay rubric weak-dimension ingestion (${signal.examType})`
            : `作文批改低分维度沉淀 (${signal.examType})`,
          limitPolicy: 'enforce',
        });
      } catch (error) {
        this.host.warn(`[MemoryProvider] ingestSignal(essay_graded) failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (signal.kind === 'study_artifact_friction') {
      const concept = signal.concept.trim();
      const detail = signal.detail.trim();
      if (!concept || !detail) return;
      const today = new Date().toISOString().slice(0, 10);
      const update = emptyProfileUpdate();
      update.weak_points_add.push({
        subject: signal.source.toUpperCase(),
        knowledge_point: concept,
        error_pattern: `[${signal.source}] ${clipChars(detail, 120)}`,
        evidence_count: 1,
        last_seen: today,
        source: signal.source,
      });
      try {
        this.host.applyProfileUpdate(update, {
          source: 'auto_extract',
          sessionId: null,
          reason: `学习资料高频卡点沉淀 (${signal.source})`,
          limitPolicy: 'enforce',
        });
      } catch (error) {
        this.host.warn(`[MemoryProvider] ingestSignal(study_artifact_friction) failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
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

function emptySnapshot(providerId: string, maxChars: number, now: string, generation = 1): MemorySessionSnapshot {
  return {
    providerId,
    renderedKernel: '',
    rulesVersion: 0,
    profileVersion: 0,
    includedRuleIds: [],
    includedWeakPointKeys: [],
    includedLegacyNoteIds: [],
    charCount: 0,
    maxChars,
    snapshotAt: now,
    generation,
  };
}
