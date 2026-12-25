/**
 * Kernel snapshot & delta projection helpers for `LocalMemoryProvider`.
 *
 * Owns:
 * - Space + global learner profile merging and source-hash fingerprinting
 * - Compact kernel profile projection within character budgets
 * - Legacy VFS preference bridge with L1 HardRule contradiction filtering
 * - Frozen `<memory_kernel>` compatibility verification and `<memory_delta>` diffing
 */
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { chronoRfc3339 } from '../../../platform/time/index.ts';
import type { MemoryListItem } from '../api.ts';
import {
  detectTextContradiction, filterProfileForActiveHardRules,
} from './dialectic-reflection.ts';
import {
  buildHardRulesDelta, fitHardRulesWithinBudget, isChineseDominantText,
  ruleCharLength, type MemoryHardRule,
} from './hard-rules.ts';
import {
  isProfileContentEmpty, rankWeakPointsForContext, renderLearnerProfile,
  weakPointIdentityKey, weakPointKeyEq, type LearnerPreferences,
  type LearnerProfile, type WeakPoint,
} from './learner-profile.ts';
import type {
  LocalMemoryProviderHost, MemoryKernelSnapshotBinding,
  MemorySessionSnapshot, SessionSnapshotRequest,
} from './provider-types.ts';
import { TAG_MESSAGE_PREFIX, TAG_SESSION_PREFIX } from './namespace-scope.ts';

const MAX_KERNEL_WEAK_POINTS = 12;
const MAX_LEGACY_BRIDGE_NOTES = 6;
const MAX_LEGACY_BRIDGE_CHARS = 900;
const MAX_LEGACY_BRIDGE_SCAN_NOTES = 30;
const LEGACY_BRIDGE_HEADING_ZH = '## 历史记录\n尊重用户的长期互动偏好。使用历史事实前，核对本轮问题与记录是否指向同一对象、同一事项。两项都确认后才使用，否则省略，不据此猜测或给出备选项。';
const LEGACY_BRIDGE_HEADING_NEUTRAL = '## History\nHonor lasting preferences. Reuse facts only if both the subject and the specific issue match this task.';
const LEGACY_PREFERENCE_FOLDERS = new Set([
  '偏好', '学习偏好', '学习习惯', '个人背景', '学习背景',
  'preferences', 'preference', 'prefs', 'style', 'habits', 'background',
]);
// Compatibility for unclassified, manually authored MemoryView facts only (U13).
const LEGACY_PREFERENCE_BRIDGE_RE = /(?:偏好|风格|习惯|每次|固定|必须|不要|思考题|自测|类比|薄弱|偏弱|弱项|工科|理科|文科|背景|请|记住|务必|喜欢|擅长|目标|考研|雅思|托福|本科|大一|大二|大三|大四|高一|高二|高三|先给|引导|提示|prefer(?:ence|s)?|style|habit|format|always|never|avoid|must|bullet|table|prose|concise|brief|detailed|analog(?:y|ies)|weak(?:ness)?|strength|major|undergrad|graduate|student|goal|remember|please|self-?check|hint|socratic|tone|language|pace|background|engineering|science|humanities|préf|toujours|jamais|immer|niemals|siempre|nunca|好み|必ず|毎回|선호|항상)/i;

export interface ResolvedKernelState {
  scopedRules: MemoryHardRule[];
  rulesVersion: number;
  profile: LearnerProfile | null;
  bridgeHost: LocalMemoryProviderHost;
  allowBridgeWithoutLocalRoot: boolean;
  binding: MemoryKernelSnapshotBinding;
}

export function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function mergeProfilesForSpaceAndGlobal(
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

// Retain only digests of projected facts. A new fact does not evict the
// prefix, but a corrected or removed fact invalidates it (including goals).
export function profileHashes(profile: LearnerProfile): string[] {
  const prefs = profile.preferences;
  const fields: unknown[] = [
    ...profile.weak_points.map(w => ['weak', weakPointIdentityKey(w), w.error_pattern, w.evidence_count, w.last_seen]),
    ...profile.goals.map(g => ['goal', g.goal, g.deadline]),
    ...prefs.others.map(value => ['other', value]),
  ];
  for (const key of ['language', 'pace', 'explanation_style'] as const) {
    if (prefs[key]) fields.push([key, prefs[key]]);
  }
  if (profile.recent_status) fields.push(['status', profile.recent_status]);
  return fields.map(value => sha256HexSync(JSON.stringify(value)));
}

function renderCompactProfileForKernel(
  profile: LearnerProfile,
  maxChars: number,
  scopedRules: readonly MemoryHardRule[],
  rankingReq?: SessionSnapshotRequest,
): { markdown: string; weakPointKeys: string[]; projectedPreferences?: LearnerPreferences; hashes?: string[] } {
  const reconciled = filterProfileForActiveHardRules(profile, scopedRules);
  if (isProfileContentEmpty(reconciled)) return { markdown: '', weakPointKeys: [] };
  // Study spaces use live evidence. Do not freeze a topic selection across subjects.
  const rankedWeakPoints = rankingReq?.spaceId ? [] : rankWeakPointsForContext(reconciled.weak_points, {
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
  if (isProfileContentEmpty(projected)) return { markdown: '', weakPointKeys: [] };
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
    hashes: profileHashes(projected),
    projectedPreferences: {
      explanation_style: reconciled.preferences.explanation_style ?? null,
      language: reconciled.preferences.language ?? null,
      pace: reconciled.preferences.pace ?? null,
      others: [...reconciled.preferences.others],
    },
  };
}

function isLegacyPreferenceFolder(path: string): boolean {
  return path.toLowerCase().split('/').some(segment => LEGACY_PREFERENCE_FOLDERS.has(segment.trim()));
}

function safeGetTags(host: LocalMemoryProviderHost, noteId: string): string[] {
  try { return host.getTags(noteId); } catch { return []; }
}

function safeRead(
  host: LocalMemoryProviderHost,
  noteId: string,
): { noteId: string; title: string; content: string; folderPath: string } | null {
  try { return host.read(noteId); } catch { return null; }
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
  livePrompt = false,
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

      // Ordinary archive entries remain searchable. Neither a folder nor the
      // default fact/memorized pair expresses consent to use them in every chat.
      const permanent = item.isImportant || tags.includes('_important') || item.memoryPurpose === 'internalized';
      const preferenceFolder = isLegacyPreferenceFolder(item.folderPath);
      const folder = item.folderPath.trim().toLowerCase();
      const legacyManual = (folder === '' || folder === '通用' || folder === 'general')
        && !tags.some(tag => tag.startsWith(TAG_SESSION_PREFIX) || tag.startsWith(TAG_MESSAGE_PREFIX));
      if (!permanent && (item.memoryType !== 'fact' || item.memoryPurpose !== 'memorized'
        || (!preferenceFolder && !legacyManual))) continue;

      const full = safeRead(host, item.id);
      const rawBody = (full?.content ?? '').replace(/\s+/g, ' ').trim();
      if (rawBody === '') continue;

      // Filter out legacy preference notes superseded/contradicted by active L1 HardRules.
      const combinedText = `${item.title}\n${rawBody}`;
      if (!permanent && !preferenceFolder && !LEGACY_PREFERENCE_BRIDGE_RE.test(combinedText)) continue;
      if (scopedRules.some(rule => detectTextContradiction(rule.instruction, combinedText) !== null)) {
        continue;
      }
      scored.push({ item, rawBody, priority: permanent || preferenceFolder ? 2 : 1 });
    }

    scored.sort((a, b) => (
      b.priority - a.priority || b.item.updatedAt.localeCompare(a.item.updatedAt)
    ));

    for (const { item, rawBody } of scored) {
      if (selectedEntries.length >= MAX_LEGACY_BRIDGE_NOTES) break;
      const clipped = livePrompt ? rawBody : clipChars(rawBody, 180);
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

  // Legacy category summaries lack a source revision. They can still be
  // previewed in MemoryView, but must never revive a removed source in chat.
  if (!livePrompt && !hasHardRules && !hasLearnerProfile) {
    try {
      const summaries = host.listCategorySummariesWithMembers()
        .filter(summary => isLegacyPreferenceFolder(summary.category));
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
    } catch (error) {
      host.warn(`[MemoryProvider] legacy category fallback failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { section: '', noteIds: [] };
}

/**
 * Bind the cached kernel to the exact live legacy sources selected at freeze time.
 * New notes, usage counters, and unrelated edits must not churn the prefix.
 * This detects stale/accidentally misbound rows, not malicious database edits.
 */
export function kernelFingerprint(
  host: LocalMemoryProviderHost,
  sessionId: string,
  rendered: string,
  ids: readonly string[],
  profileSources: readonly string[],
): string | null {
  if (ids.length > MAX_LEGACY_BRIDGE_NOTES) return null;
  const refs: unknown[] = [];
  for (const id of ids) {
    const note = safeRead(host, id);
    if (!note || note.noteId !== id) return null;
    const tags = host.getTags(id);
    if (tags.some(tag => ['_system', 'daily_log', '_stale', '_archived'].includes(tag))) return null;
    const policy = tags.filter(tag => tag === '_important' || tag.startsWith('_type:')
      || tag.startsWith('_purpose:') || tag.startsWith(TAG_SESSION_PREFIX) || tag.startsWith(TAG_MESSAGE_PREFIX));
    refs.push([id, note.title, note.content, note.folderPath, policy.sort()]);
  }
  return sha256HexSync(JSON.stringify(['evidence-v7', sessionId, rendered, refs, profileSources]));
}

export function emptySnapshot(
  providerId: string,
  maxChars: number,
  now: string,
  generation = 1,
): MemorySessionSnapshot {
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

export function isFrozenSnapshotCompatible(
  providerId: string,
  existing: MemorySessionSnapshot,
  req: SessionSnapshotRequest,
  state: ResolvedKernelState,
): boolean {
  if (existing.providerId !== providerId || (req.contextGeneration ?? 1) > existing.generation) return false;
  // A topic selected by an old client must not follow the user into later turns.
  if (existing.includedWeakPointKeys.length > 0) return false;
  const prior = existing.binding;
  const next = state.binding;
  if (!prior || prior.spaceId !== next.spaceId || prior.memoryScope !== next.memoryScope
    || prior.namespaceFolderId !== next.namespaceFolderId
    || (prior.rootFolderId ?? null) !== (next.rootFolderId ?? null)
    || (prior.workspaceId ?? null) !== (next.workspaceId ?? null)) return false;

  // Additions can be sent as a delta. Never replay a removed or edited instruction.
  const active = new Map(state.scopedRules.map(rule => [rule.id, rule]));
  for (const rule of existing.includedRules ?? []) {
    const now = active.get(rule.id);
    if (!now || now.instruction !== rule.instruction || now.scope !== rule.scope) return false;
  }
  if (!existing.sourceFingerprint) return false; // Upgrade old snapshots once.
  const hashes = existing.profileSourceHashes ?? [];
  if (hashes.length > 0) {
    if (!state.profile) return false;
    // Reconcile with the original projected rules, not all rules in storage:
    // unrelated additions and rules outside the budget must not churn the prefix.
    const includedIds = new Set(existing.includedRuleIds);
    const projected = state.scopedRules.filter(rule => includedIds.has(rule.id));
    const live = new Set(profileHashes(filterProfileForActiveHardRules(state.profile, projected)));
    if (hashes.some(hash => !live.has(hash))) return false;
  }
  return existing.sourceFingerprint === kernelFingerprint(
    state.bridgeHost, req.sessionId, existing.renderedKernel, existing.includedLegacyNoteIds, hashes,
  );
}

export function renderSessionSnapshot(params: {
  providerId: string;
  host: LocalMemoryProviderHost;
  req: SessionSnapshotRequest;
  memoryAllowed: boolean;
  livePrompt?: boolean;
  resolveState: (req: SessionSnapshotRequest) => ResolvedKernelState;
  onLegacyNotesProjected?: (noteIds: readonly string[]) => void;
}): MemorySessionSnapshot {
  const {
    providerId, host, req, memoryAllowed, livePrompt = false, resolveState, onLegacyNotesProjected,
  } = params;
  const now = chronoRfc3339();
  const rulesMaxChars = host.getHardRulesMaxChars();
  const profileMaxChars = host.getLearnerProfileKernelMaxChars();
  const maxChars = rulesMaxChars + profileMaxChars;

  if (!memoryAllowed) return emptySnapshot(providerId, maxChars, now, req.contextGeneration ?? 1);

  const {
    scopedRules,
    rulesVersion,
    profile,
    bridgeHost,
    allowBridgeWithoutLocalRoot,
    binding,
  } = resolveState(req);

  // Fit whole rules within budget — NEVER truncate an instruction mid-sentence and NEVER evict a pin silently.
  const fittedRules = fitHardRulesWithinBudget(scopedRules, rulesMaxChars);
  const projectedRules = fittedRules.selected;
  const rulesSection = fittedRules.rendered;

  const hasProfile = profile !== null && !isProfileContentEmpty(profile);
  const profileProjection = hasProfile
    ? renderCompactProfileForKernel(
        livePrompt ? { ...profile!, weak_points: [] } : profile!, profileMaxChars, projectedRules, req,
      )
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
    livePrompt,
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
    onLegacyNotesProjected?.(bridge.noteIds);
  }

  return {
    providerId,
    renderedKernel,
    rulesVersion,
    profileVersion: profile?.version ?? 0,
    includedRuleIds: projectedRules.map(r => r.id),
    includedRules: projectedRules.map(r => ({ id: r.id, instruction: r.instruction, scope: r.scope })),
    includedWeakPointKeys: profileProjection.weakPointKeys,
    includedPreferences: profileProjection.projectedPreferences,
    includedLegacyNoteIds: bridge.noteIds,
    ...(livePrompt ? {
      profileSourceHashes: profileProjection.hashes ?? [],
      sourceFingerprint: kernelFingerprint(
        bridgeHost, req.sessionId, renderedKernel, bridge.noteIds, profileProjection.hashes ?? [],
      ) ?? undefined,
    } : {}),
    binding,
    charCount: ruleCharLength(renderedKernel),
    maxChars,
    snapshotAt: now,
    generation: binding.contextGeneration,
  };
}

export function renderSessionDelta(params: {
  host: LocalMemoryProviderHost;
  req: SessionSnapshotRequest;
  frozen: MemorySessionSnapshot;
  state: ResolvedKernelState;
  livePrompt?: boolean;
}): string | null {
  const { host, req, frozen, state, livePrompt = false } = params;
  const deltaParts: string[] = [];
  const { scopedRules, rulesVersion, profile } = state;
  const rulesMaxChars = host.getHardRulesMaxChars();
  const fittedRules = fitHardRulesWithinBudget(scopedRules, rulesMaxChars);

  const frozenAt = rulesVersion !== frozen.rulesVersion ? frozen.snapshotAt : '';
  const rulesDelta = buildHardRulesDelta(
    fittedRules.selected,
    frozen.includedRuleIds,
    frozenAt,
    frozen.includedRules,
  );

  if (profile !== null && profile.version !== frozen.profileVersion) {
    const rankedWps = livePrompt || req.spaceId ? [] : rankWeakPointsForContext(profile.weak_points, {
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
    // The first-turn kernel is immutable. Correct withdrawn evidence in the
    // delta, checking the full profile so a ranking change is not a removal.
    for (const [index, key] of frozen.includedWeakPointKeys.entries()) {
      const point = profile.weak_points.find(wp => weakPointIdentityKey(wp) === key);
      // Refer to the original row when a long label would crowd the counts
      // and corrected question IDs out of the 500-character delta.
      const label = ruleCharLength(key) > 72 ? `#${index + 1} ${clipChars(key, 72)}` : key;
      if (!point) {
        deltaParts.push(isChineseDominantText(key)
          ? `- 薄弱点「${label}」已移除，忽略原有证据。`
          : `- Weak point "${label}" was removed. Disregard its earlier evidence.`);
      } else if (point.source === 'mastery' && !frozen.renderedKernel.includes(point.error_pattern)) {
        const evidence = point.error_pattern.replace(`; concept=${point.knowledge_point}; recent wrongs: `, '; recent wrongs: ');
        deltaParts.push(isChineseDominantText(key)
          ? `* 薄弱点「${label}」的原有证据已作废，最新记录：${evidence}`
          : `* Replace earlier evidence for "${label}" with ${evidence}`);
      }
    }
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
