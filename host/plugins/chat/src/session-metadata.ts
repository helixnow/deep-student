/**
 * Session metadata runtime state used by generation/skills snapshots.
 * Rust source: `chat_v2/repo.rs:52-156, 3068-3391`.
 *
 * Rust deliberately does not advance `updated_at` for these writes, so this
 * module updates only the metadata column through `updateSession`.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ChatSession, ChatMessage, SessionState } from '../api.ts';
import { ChatV2Error } from './error.ts';
import { getSession, updateSession } from '../repository/sessions.ts';
import { getSessionMessageIds, getSessionMessages } from '../repository/messages.ts';
import { loadSessionState, saveSessionSkillState } from '../repository/session-state.ts';
import { sessionSkillStateFromSnapshot } from './variant-actions.ts';
import type { ChatLogger } from './logger.ts';
import { resolveSkillState, incrementSkillVersion } from './session-skill-state.ts';

const AVAILABLE_SKILLS_SNAPSHOT_KEY = 'availableSkillsSnapshot';
const AVAILABLE_SKILLS_SNAPSHOT_GENERATION_KEY = 'availableSkillsSnapshotGeneration';
const AVAILABLE_SKILLS_SNAPSHOT_PENDING_GENERATION_KEY = 'availableSkillsSnapshotPendingGeneration';
const MEMORY_KERNEL_SNAPSHOT_KEY = 'memoryKernelSnapshot';
const SESSION_INFERENCE_BOUNDARY_KEY = 'sessionInferenceBoundary';
const TOOL_FACE_PREFIX_GENERATION_KEY = 'toolFacePrefixGeneration';
const FROZEN_TOOL_SCHEMA_ORDER_KEY = 'frozenToolSchemaOrder';
const TOOL_SCHEMA_DIGEST_KEY = 'toolSchemaDigest';
const MICROCOMPACT_ANCHOR_KEY = 'microcompactAnchor';

type Metadata = Record<string, unknown>;

function metadataOf(session: ChatSession): Metadata {
  const value = session.metadata;
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Metadata) } : {};
}

function requireSession(db: SqlExecutor, sessionId: string): ChatSession {
  const session = getSession(db, sessionId);
  if (!session) throw new ChatV2Error('SessionNotFound', sessionId);
  return session;
}

function asU64(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function snapshotOf(metadata: Metadata): string | null {
  const value = metadata[AVAILABLE_SKILLS_SNAPSHOT_KEY];
  return typeof value === 'string' ? value : null;
}

function snapshotGeneration(metadata: Metadata): number {
  return asU64(metadata[AVAILABLE_SKILLS_SNAPSHOT_GENERATION_KEY]) ?? 0;
}

function pendingGeneration(metadata: Metadata): number | null {
  return asU64(metadata[AVAILABLE_SKILLS_SNAPSHOT_PENDING_GENERATION_KEY]);
}

function frozenOrder(metadata: Metadata): string[] {
  const value = metadata[FROZEN_TOOL_SCHEMA_ORDER_KEY];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function getFrozenToolSchemaOrder(db: SqlExecutor, sessionId: string): string[] {
  return frozenOrder(metadataOf(requireSession(db, sessionId)));
}

/** repo.rs:2989-3023: append-only, no updated_at change and no write for a subset. */
export function mergeFrozenToolSchemaOrder(db: SqlExecutor, sessionId: string, baseline: readonly string[]): void {
  const session = requireSession(db, sessionId);
  const metadata = metadataOf(session);
  const persisted = frozenOrder(metadata);
  const before = persisted.length;
  for (const name of baseline) if (!persisted.includes(name)) persisted.push(name);
  if (persisted.length === before) return;
  metadata[FROZEN_TOOL_SCHEMA_ORDER_KEY] = persisted;
  updateSession(db, { ...session, metadata });
}

export function getAvailableSkillsSnapshot(db: SqlExecutor, sessionId: string): string | null {
  return snapshotOf(metadataOf(requireSession(db, sessionId)));
}

/** `freeze_session_available_skills_snapshot` (repo.rs:3082-3128). */
export function freezeAvailableSkillsSnapshot(db: SqlExecutor, sessionId: string, snapshot: string): string {
  const session = requireSession(db, sessionId);
  const metadata = metadataOf(session);
  const generation = snapshotGeneration(metadata);
  const pending = pendingGeneration(metadata);
  const effectivePending = pending !== null && pending > generation ? pending : null;
  const existing = snapshotOf(metadata);
  if (existing !== null && effectivePending === null) return existing;
  metadata[AVAILABLE_SKILLS_SNAPSHOT_KEY] = snapshot;
  if (effectivePending !== null) {
    metadata[AVAILABLE_SKILLS_SNAPSHOT_GENERATION_KEY] = effectivePending;
    delete metadata[AVAILABLE_SKILLS_SNAPSHOT_PENDING_GENERATION_KEY];
  }
  updateSession(db, { ...session, metadata });
  return snapshot;
}

/** `mark_session_available_skills_snapshot_stale_with_conn` (repo.rs:3154-3189). */
export function markAvailableSkillsSnapshotStale(db: SqlExecutor, sessionId: string): number | null {
  const session = requireSession(db, sessionId);
  const metadata = metadataOf(session);
  if (snapshotOf(metadata) === null) return null;
  const generation = snapshotGeneration(metadata);
  const pending = pendingGeneration(metadata);
  if (pending !== null && pending > generation) return pending;
  const target = generation + 1;
  metadata[AVAILABLE_SKILLS_SNAPSHOT_PENDING_GENERATION_KEY] = target;
  updateSession(db, { ...session, metadata });
  return target;
}

export interface MemoryKernelFrozenRuleRef {
  id: string;
  instruction: string;
  scope?: string;
}

export interface MemoryKernelFrozenBinding {
  spaceId: string | null;
  memoryScope: 'space_isolated' | 'space_and_global' | 'global_only';
  namespaceFolderId: string | null;
  workspaceId?: string | null;
  rootFolderId?: string | null;
  contextGeneration: number;
}

export interface MemoryKernelFrozenPreferences {
  explanation_style?: string | null;
  language?: string | null;
  pace?: string | null;
  others: string[];
}

/** Session-frozen `<memory_kernel>` snapshot persisted in `chat_v2_sessions.metadata` (RFC-001 M1). */
export interface MemoryKernelFrozenRecord {
  providerId: string;
  renderedKernel: string;
  rulesVersion: number;
  profileVersion: number;
  includedRuleIds: string[];
  includedRules?: MemoryKernelFrozenRuleRef[];
  includedWeakPointKeys: string[];
  includedPreferences?: MemoryKernelFrozenPreferences;
  includedLegacyNoteIds: string[];
  sourceFingerprint?: string;
  profileSourceHashes?: string[];
  binding?: MemoryKernelFrozenBinding;
  charCount: number;
  maxChars: number;
  snapshotAt: string;
  generation: number;
}

export interface SessionInferenceBoundary {
  contextGeneration: number;
  spaceId: string | null;
  memoryScope: 'space_isolated' | 'space_and_global' | 'global_only';
  excludedMessageIds: string[];
  boundaryCreatedAtMs: number;
}

export interface ReconciledInferenceBoundary extends SessionInferenceBoundary {
  advanced: boolean;
  isolatedTransition: boolean;
}

function parseIsolationScope(raw: unknown): 'space_isolated' | 'space_and_global' | 'global_only' | null {
  if (raw === 'space_isolated' || raw === 'space_and_global' || raw === 'global_only') return raw;
  return null;
}

function parseFrozenBinding(raw: unknown): MemoryKernelFrozenBinding | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const memoryScope = parseIsolationScope(obj.memoryScope);
  if (memoryScope === null) return undefined;
  return {
    spaceId: typeof obj.spaceId === 'string' && obj.spaceId !== '' ? obj.spaceId : null,
    memoryScope,
    namespaceFolderId: typeof obj.namespaceFolderId === 'string' && obj.namespaceFolderId !== '' ? obj.namespaceFolderId : null,
    ...(typeof obj.workspaceId === 'string' || obj.workspaceId === null ? { workspaceId: obj.workspaceId as string | null } : {}),
    ...(typeof obj.rootFolderId === 'string' || obj.rootFolderId === null ? { rootFolderId: obj.rootFolderId as string | null } : {}),
    contextGeneration: asU64(obj.contextGeneration) ?? 1,
  };
}

function parseSessionInferenceBoundary(raw: unknown): SessionInferenceBoundary | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const memoryScope = parseIsolationScope(obj.memoryScope);
  const contextGeneration = asU64(obj.contextGeneration);
  if (memoryScope === null || contextGeneration === null || contextGeneration < 1) return null;
  return {
    contextGeneration,
    spaceId: typeof obj.spaceId === 'string' && obj.spaceId !== '' ? obj.spaceId : null,
    memoryScope,
    excludedMessageIds: Array.isArray(obj.excludedMessageIds)
      ? obj.excludedMessageIds.filter((item): item is string => typeof item === 'string' && item !== '')
      : [],
    boundaryCreatedAtMs: asU64(obj.boundaryCreatedAtMs) ?? 0,
  };
}

function parseIncludedRules(raw: unknown): MemoryKernelFrozenRuleRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: MemoryKernelFrozenRuleRef[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.instruction !== 'string') continue;
    parsed.push({
      id: obj.id,
      instruction: obj.instruction,
      ...(typeof obj.scope === 'string' ? { scope: obj.scope } : {}),
    });
  }
  return parsed;
}

function parseIncludedPreferences(raw: unknown): MemoryKernelFrozenPreferences | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const others = Array.isArray(obj.others)
    ? obj.others.filter((item): item is string => typeof item === 'string')
    : [];
  const parsed: MemoryKernelFrozenPreferences & Record<string, unknown> = { others };
  for (const field of ['explanation_style', 'language', 'pace'] as const) {
    if (typeof obj[field] === 'string' || obj[field] === null) {
      parsed[field] = obj[field] as string | null;
    }
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'others' || key === 'explanation_style' || key === 'language' || key === 'pace') continue;
    if (typeof val === 'string') parsed[key] = val;
  }
  return parsed;
}

function parseMemoryKernelSnapshot(raw: unknown): MemoryKernelFrozenRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.providerId !== 'string' || typeof obj.renderedKernel !== 'string') return null;
  const includedRules = parseIncludedRules(obj.includedRules);
  const includedPreferences = parseIncludedPreferences(obj.includedPreferences);
  const binding = parseFrozenBinding(obj.binding);
  return {
    providerId: obj.providerId,
    renderedKernel: obj.renderedKernel,
    rulesVersion: asU64(obj.rulesVersion) ?? 0,
    profileVersion: asU64(obj.profileVersion) ?? 0,
    includedRuleIds: Array.isArray(obj.includedRuleIds)
      ? obj.includedRuleIds.filter((x): x is string => typeof x === 'string') : [],
    ...(includedRules !== undefined ? { includedRules } : {}),
    includedWeakPointKeys: Array.isArray(obj.includedWeakPointKeys)
      ? obj.includedWeakPointKeys.filter((x): x is string => typeof x === 'string') : [],
    ...(includedPreferences !== undefined ? { includedPreferences } : {}),
    includedLegacyNoteIds: Array.isArray(obj.includedLegacyNoteIds)
      ? obj.includedLegacyNoteIds.filter((x): x is string => typeof x === 'string') : [],
    ...(typeof obj.sourceFingerprint === 'string' ? { sourceFingerprint: obj.sourceFingerprint } : {}),
    ...(Array.isArray(obj.profileSourceHashes)
      ? { profileSourceHashes: obj.profileSourceHashes.filter((x): x is string => typeof x === 'string') } : {}),
    ...(binding !== undefined ? { binding } : {}),
    charCount: asU64(obj.charCount) ?? 0,
    maxChars: asU64(obj.maxChars) ?? 0,
    snapshotAt: typeof obj.snapshotAt === 'string' ? obj.snapshotAt : '',
    generation: asU64(obj.generation) ?? 1,
  };
}

export function getMemoryKernelSnapshot(db: SqlExecutor, sessionId: string): MemoryKernelFrozenRecord | null {
  const session = getSession(db, sessionId);
  if (!session) return null;
  return parseMemoryKernelSnapshot(metadataOf(session)[MEMORY_KERNEL_SNAPSHOT_KEY]);
}

/**
 * First-write-wins within a single context generation: preserves byte-identical `stableSystem`
 * across all turns while authorization boundary is unchanged, while allowing a newer generation
 * (e.g. moving from Space A to isolated Space B) to replace the frozen snapshot cleanly.
 */
export function freezeMemoryKernelSnapshot(
  db: SqlExecutor,
  sessionId: string,
  snapshot: MemoryKernelFrozenRecord,
): MemoryKernelFrozenRecord {
  const session = getSession(db, sessionId);
  if (!session) return snapshot;
  const metadata = metadataOf(session);
  const existing = parseMemoryKernelSnapshot(metadata[MEMORY_KERNEL_SNAPSHOT_KEY]);
  if (existing !== null && snapshot.generation <= existing.generation) return existing;
  metadata[MEMORY_KERNEL_SNAPSHOT_KEY] = snapshot;
  updateSession(db, { ...session, metadata });
  return snapshot;
}

export function getSessionInferenceBoundary(db: SqlExecutor, sessionId: string): SessionInferenceBoundary | null {
  const session = getSession(db, sessionId);
  if (!session) return null;
  return parseSessionInferenceBoundary(metadataOf(session)[SESSION_INFERENCE_BOUNDARY_KEY]);
}

/**
 * Reconciles the session's authorization boundary before history loading & prompt construction.
 * Keeps learner-visible SQLite rows untouched, keeps Turn-1 prefix byte-identical when `(spaceId, memoryScope)`
 * is unchanged (including folder/space renames), and advances `contextGeneration` + excludes pre-boundary
 * messages/summaries/anchors when crossing an isolated Study Space boundary.
 */
export function reconcileSessionInferenceBoundary(
  db: SqlExecutor,
  sessionId: string,
  target: {
    spaceId: string | null;
    memoryScope: 'space_isolated' | 'space_and_global' | 'global_only';
  },
  currentTurnMessageIds: readonly string[] = [],
): ReconciledInferenceBoundary {
  const targetSpaceId = target.spaceId?.trim() || null;
  const targetScope = targetSpaceId === null ? 'global_only' : target.memoryScope;
  const session = getSession(db, sessionId);
  if (!session) {
    return {
      contextGeneration: 1,
      spaceId: targetSpaceId,
      memoryScope: targetScope,
      excludedMessageIds: [],
      boundaryCreatedAtMs: 0,
      advanced: false,
      isolatedTransition: false,
    };
  }

  const metadata = metadataOf(session);
  const existingBoundary = parseSessionInferenceBoundary(metadata[SESSION_INFERENCE_BOUNDARY_KEY]);
  const existingKernel = parseMemoryKernelSnapshot(metadata[MEMORY_KERNEL_SNAPSHOT_KEY]);
  const currentSet = new Set(currentTurnMessageIds);
  const priorIds = getSessionMessageIds(db, sessionId).filter(id => !currentSet.has(id));

  if (existingBoundary === null) {
    let changed = false;
    let isolatedTransition = false;
    if (existingKernel !== null) {
      if (existingKernel.binding !== undefined) {
        const prevSpaceId = existingKernel.binding.spaceId;
        const prevScope = existingKernel.binding.memoryScope;
        changed = prevSpaceId !== targetSpaceId || prevScope !== targetScope;
        isolatedTransition = changed && (
          (targetSpaceId !== null && targetScope === 'space_isolated')
          || (prevSpaceId !== null && prevScope === 'space_isolated')
        );
      } else if (targetSpaceId !== null && targetScope === 'space_isolated') {
        changed = true;
        isolatedTransition = true;
      } else if (targetSpaceId !== null) {
        changed = true;
      }
    }

    if (!changed) {
      const initial: SessionInferenceBoundary = {
        contextGeneration: existingKernel?.generation ?? 1,
        spaceId: targetSpaceId,
        memoryScope: targetScope,
        excludedMessageIds: [],
        boundaryCreatedAtMs: 0,
      };
      metadata[SESSION_INFERENCE_BOUNDARY_KEY] = initial;
      updateSession(db, { ...session, metadata });
      return { ...initial, advanced: false, isolatedTransition: false };
    }

    const nextGen = (existingKernel?.generation ?? 1) + 1;
    const excluded = isolatedTransition ? [...new Set(priorIds)] : [];
    const updated: SessionInferenceBoundary = {
      contextGeneration: nextGen,
      spaceId: targetSpaceId,
      memoryScope: targetScope,
      excludedMessageIds: excluded,
      boundaryCreatedAtMs: Date.now(),
    };
    metadata[SESSION_INFERENCE_BOUNDARY_KEY] = updated;
    if (isolatedTransition) {
      delete metadata[MICROCOMPACT_ANCHOR_KEY];
      if (snapshotOf(metadata) !== null) {
        metadata[AVAILABLE_SKILLS_SNAPSHOT_PENDING_GENERATION_KEY] = snapshotGeneration(metadata) + 1;
      }
    }
    updateSession(db, { ...session, metadata });
    return { ...updated, advanced: true, isolatedTransition };
  }

  const changed = existingBoundary.spaceId !== targetSpaceId || existingBoundary.memoryScope !== targetScope;
  if (!changed) {
    return { ...existingBoundary, advanced: false, isolatedTransition: false };
  }

  const isolatedTransition = (targetSpaceId !== null && targetScope === 'space_isolated')
    || (existingBoundary.spaceId !== null && existingBoundary.memoryScope === 'space_isolated');
  const nextGen = Math.max(existingBoundary.contextGeneration, existingKernel?.generation ?? 1) + 1;
  const excluded = isolatedTransition
    ? [...new Set([...existingBoundary.excludedMessageIds, ...priorIds])]
    : [...existingBoundary.excludedMessageIds];
  const updated: SessionInferenceBoundary = {
    contextGeneration: nextGen,
    spaceId: targetSpaceId,
    memoryScope: targetScope,
    excludedMessageIds: excluded,
    boundaryCreatedAtMs: Date.now(),
  };
  metadata[SESSION_INFERENCE_BOUNDARY_KEY] = updated;
  if (isolatedTransition) {
    delete metadata[MICROCOMPACT_ANCHOR_KEY];
    if (snapshotOf(metadata) !== null) {
      metadata[AVAILABLE_SKILLS_SNAPSHOT_PENDING_GENERATION_KEY] = snapshotGeneration(metadata) + 1;
    }
  }
  updateSession(db, { ...session, metadata });
  return { ...updated, advanced: true, isolatedTransition };
}

export interface ToolFacePrefixSnapshot {
  generation: number;
  order: string[];
  schemaDigest: string | null;
}

/** `tool_face_prefix_from_metadata` (repo.rs:139-156). */
function toolFacePrefix(metadata: Metadata): ToolFacePrefixSnapshot | null {
  const generation = asU64(metadata[TOOL_FACE_PREFIX_GENERATION_KEY]);
  const digest = typeof metadata[TOOL_SCHEMA_DIGEST_KEY] === 'string'
    ? metadata[TOOL_SCHEMA_DIGEST_KEY] as string : null;
  const order = frozenOrder(metadata);
  if (generation === null && digest === null && order.length === 0) return null;
  return { generation: generation ?? 0, order, schemaDigest: digest };
}

export function getToolFacePrefix(db: SqlExecutor, sessionId: string): ToolFacePrefixSnapshot | null {
  return toolFacePrefix(metadataOf(requireSession(db, sessionId)));
}

/** `advance_session_tool_face_prefix_with_conn` (repo.rs:3321-3368). */
export function advanceToolFacePrefix(
  db: SqlExecutor,
  sessionId: string,
  snapshot: ToolFacePrefixSnapshot,
): void {
  const session = requireSession(db, sessionId);
  const metadata = metadataOf(session);
  const persisted = toolFacePrefix(metadata);
  const persistedGeneration = persisted?.generation ?? 0;
  const persistedDigest = persisted?.schemaDigest ?? null;
  const mergedOrder = [...(persisted?.order ?? [])];
  const mergedLengthBefore = mergedOrder.length;
  for (const name of snapshot.order) {
    if (!mergedOrder.includes(name)) mergedOrder.push(name);
  }
  const nextGeneration = Math.max(persistedGeneration, snapshot.generation);
  const nextDigest = snapshot.schemaDigest ?? persistedDigest;
  if (nextGeneration === persistedGeneration
    && mergedOrder.length === mergedLengthBefore
    && nextDigest === persistedDigest) {
    return;
  }
  metadata[TOOL_FACE_PREFIX_GENERATION_KEY] = nextGeneration;
  metadata[FROZEN_TOOL_SCHEMA_ORDER_KEY] = mergedOrder;
  if (nextDigest !== null) metadata[TOOL_SCHEMA_DIGEST_KEY] = nextDigest;
  updateSession(db, { ...session, metadata });
}

export interface MicrocompactAnchor {
  lineage: string | null;
  eligibleUserTurns: number;
}

function anchorOf(metadata: Metadata): MicrocompactAnchor | null {
  const anchor = metadata[MICROCOMPACT_ANCHOR_KEY];
  if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
  const turns = asU64((anchor as Metadata).eligibleUserTurns);
  if (turns === null) return null;
  const lineage = (anchor as Metadata).lineage;
  return { lineage: typeof lineage === 'string' ? lineage : null, eligibleUserTurns: turns };
}

export function getMicrocompactAnchor(db: SqlExecutor, sessionId: string): MicrocompactAnchor | null {
  return anchorOf(metadataOf(requireSession(db, sessionId)));
}

/** `set_session_microcompact_anchor_with_conn` (repo.rs:3235-3261). */
export function setMicrocompactAnchor(db: SqlExecutor, sessionId: string, anchor: MicrocompactAnchor): void {
  const session = requireSession(db, sessionId);
  const metadata = metadataOf(session);
  const existing = anchorOf(metadata);
  if (existing !== null && existing.lineage === anchor.lineage
    && existing.eligibleUserTurns === anchor.eligibleUserTurns) {
    return;
  }
  metadata[MICROCOMPACT_ANCHOR_KEY] = {
    lineage: anchor.lineage,
    eligibleUserTurns: anchor.eligibleUserTurns,
  };
  updateSession(db, { ...session, metadata });
}

/** `resolve_message_skill_snapshot` (manage_session.rs:1518-1550). */
export function resolveMessageSkillSnapshot(message: ChatMessage): {
  manualPinnedSkillIds?: string[]; modeRequiredBundleIds?: string[];
  agenticSessionSkillIds?: string[]; branchLocalSkillIds?: string[];
  effectiveAllowedExternalServers?: string[]; version: number;
} | null {
  const activeId = message.activeVariantId;
  if (activeId !== null && activeId !== undefined) {
    const variant = message.variants?.find(candidate => candidate.id === activeId);
    const snapshot = variant?.meta?.skillSnapshotAfter ?? variant?.meta?.skillSnapshotBefore;
    if (snapshot !== null && snapshot !== undefined) return snapshot;
  }
  return message._meta?.skillSnapshotAfter ?? message._meta?.skillSnapshotBefore ?? null;
}

/** `SessionState::resolved_skill_state` (types.rs:2610-2620). */
export function resolvedSkillState(state: SessionState): import('../repository/session-state.ts').SessionSkillState {
  return resolveSkillState(state);
}

/** `fallback_skill_state_after_history_rebuild` (manage_session.rs:2105-2122). */
export function fallbackSkillStateAfterHistoryRebuild(
  existingState: SessionState | null | undefined,
): import('../repository/session-state.ts').SessionSkillState {
  if (existingState === null || existingState === undefined) return { version: 0 };
  const existing = resolvedSkillState(existingState);
  return {
    manualPinnedSkillIds: existing.manualPinnedSkillIds ?? [],
    modeRequiredBundleIds: existing.modeRequiredBundleIds ?? [],
    agenticSessionSkillIds: [],
    branchLocalSkillIds: [],
    effectiveAllowedExternalServers: [],
    version: incrementSkillVersion(existing.version),
    legacyMigrated: false,
  };
}

/**
 * `rebuild_session_skill_state_from_surviving_history` (manage_session.rs:1552-1573).
 * Errors are returned to the caller; delete_message ignores them like Rust.
 */
export function rebuildSessionSkillStateFromHistory(db: SqlExecutor, sessionId: string, log?: ChatLogger): void {
  const messages = getSessionMessages(db, sessionId, log);
  const existingState = loadSessionState(db, sessionId);
  let rebuilt = null;
  for (const message of [...messages].reverse()) {
    const snapshot = resolveMessageSkillSnapshot(message);
    if (snapshot !== null) {
      rebuilt = sessionSkillStateFromSnapshot(snapshot);
      break;
    }
  }
  const resolved = rebuilt ?? fallbackSkillStateAfterHistoryRebuild(existingState);
  saveSessionSkillState(db, sessionId, resolved);
}

/** `clear_branch_local_skill_state` / `without_branch_local_skills`. */
export function clearBranchLocalSkillState(
  state: import('../repository/session-state.ts').SessionSkillState,
): import('../repository/session-state.ts').SessionSkillState {
  return { ...state, branchLocalSkillIds: [], legacyMigrated: false,
    version: state.branchLocalSkillIds?.length ? incrementSkillVersion(state.version) : state.version };
}
