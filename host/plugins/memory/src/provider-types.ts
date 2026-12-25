/**
 * Published types and host port contracts for `MemoryProvider` / `LocalMemoryProvider`.
 *
 * Kept in a dedicated leaf module so `memory-provider.ts`, `provider-kernel.ts`,
 * and `provider-signals.ts` form a strictly acyclic dependency graph.
 */
import type { MemoryIsolationMode, MemoryListItem, MemoryOperationScope } from '../api.ts';
import type { DialecticReflectionReport } from './dialectic-reflection.ts';
import type {
  FrozenRuleSnapshotRef, HardRuleUpsertInput, HardRulesDocument, MemoryHardRule,
} from './hard-rules.ts';
import type {
  LearnerPreferences, LearnerProfile, LearnerProfileUpdate,
} from './learner-profile.ts';
import type { ProfileUpdateOptions } from './profile-store.ts';

export const LOCAL_MEMORY_PROVIDER_ID = 'dstu.memory.local';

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
  sourceFingerprint?: string;
  profileSourceHashes?: string[];
  binding?: MemoryKernelSnapshotBinding;
  charCount: number;
  maxChars: number;
  snapshotAt: string;
  generation: number;
}

export interface SessionSnapshotStore {
  load(): MemorySessionSnapshot | null;
  freeze(snapshot: MemorySessionSnapshot): MemorySessionSnapshot;
}

export interface SessionMemoryPrompt {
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
  | { kind: 'update_profile'; update: LearnerProfileUpdate; scope?: MemoryInspectionScope | null;
      expectedRetirement?: { profileVersion: number; lastSeen: string } }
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
  manageStudy?(sessionId: string, request: unknown): unknown;
  verifyStudyDelivery?(sessionId: string, output: unknown): boolean;
  verifyMemoryReadDelivery?(sessionId: string, output: unknown): boolean;
  verifyMemorySourceDelivery?(sessionId: string, output: unknown): boolean;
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
