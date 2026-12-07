import i18n from '@/i18n';
import type { FullDocumentSnapshot } from './fullDocument';
import type { AIEditCheckpoint } from './hooks/useCanvasAIEditHandler';
import type { AIReviewRequest, OfficialReviewDecision } from './officialDiffContract';

export type AIReviewDecision = 'pending' | 'accept' | 'reject';
export interface AIReviewGroup { id: number; before: string; after: string; changed: boolean; decision: AIReviewDecision }
export interface PersistedHunkDecision {
  id: number;
  status: 'pending' | 'accepted' | 'rejected' | 'tweaked';
  tweakedText?: string;
}
export interface StructuredReviewFinding {
  id: string;
  severity?: 'error' | 'warning' | 'suggestion';
  quotedText?: string;
  blockId?: string;
  section?: string;
  nodeId?: string;
  explanation: string;
  suggestedReplacement?: string;
}
export interface AIReviewSession {
  request: AIReviewRequest;
  /** Last confirmed full document, owned by the host. */
  baseline: FullDocumentSnapshot;
  origin: FullDocumentSnapshot;
  candidate: string;
  target: string;
  generation: number;
  decisions: OfficialReviewDecision[];
  accepted: AIEditCheckpoint[];
  savedAs?: FullDocumentSnapshot;
  /** Display-only decision journal. Official diff alone computes pending groups. */
  groups: AIReviewGroup[];
  /** Per-hunk review decisions persisted across collapse/remount/restart. */
  hunkDecisions?: PersistedHunkDecision[];
  /** Active presentation mode ('hunks' | 'official'). */
  viewMode?: 'hunks' | 'official';
  collapsed: boolean;
  wholeDocument: boolean;
  error?: string;
  retryBaseline?: FullDocumentSnapshot;
  retryDecision?: OfficialReviewDecision;
  persistenceId?: string;
  persistenceRevision?: number;
  restored?: boolean;
  conflict?: boolean;
  resolution?: 'accepted' | 'discarded';
  /** Non-destructive critique findings preserving the learner's original sentence or node. */
  findings?: StructuredReviewFinding[];
  /** Optional high-level summary returned by structured review. */
  summary?: string;
  /** Expected storage `updatedAt` of the source note when the review was generated. */
  sourceExpectedUpdatedAt?: string;
  /** Optional callback to reread the latest document when `conflict` (outdated baseline) is active. */
  onReread?: () => void | Promise<void>;
}
export function aiReviewError(
  key: string,
  fallback: string,
  params?: Record<string, unknown>,
): string {
  return String(i18n.t(`notes:aiReview.errors.${key}`, { defaultValue: fallback, ...params }));
}
export function projectStructuredFindingsCandidate(
  sourceMarkdown: string,
  findings: readonly StructuredReviewFinding[],
): { candidate: string; matchedIds: string[]; unmatchedIds: string[] } {
  let candidate = sourceMarkdown;
  const matchedIds: string[] = [];
  const unmatchedIds: string[] = [];
  for (const finding of findings) {
    if (!finding.quotedText) {
      continue;
    }
    if (!candidate.includes(finding.quotedText)) {
      unmatchedIds.push(finding.id);
      continue;
    }
    matchedIds.push(finding.id);
    if (finding.suggestedReplacement !== undefined) {
      candidate = candidate.replace(finding.quotedText, finding.suggestedReplacement);
    }
  }
  return { candidate, matchedIds, unmatchedIds };
}
export function createAIReviewSession(request: AIReviewRequest, baseline: FullDocumentSnapshot, candidate: string): AIReviewSession {
  return { request, baseline, origin: baseline, candidate, target: candidate, generation: 0, decisions: [], accepted: [],
    groups: [], collapsed: false, wholeDocument: false };
}
export function createStructuredNoteReviewSession(params: {
  request: AIReviewRequest;
  baseline: FullDocumentSnapshot;
  findings: readonly StructuredReviewFinding[];
  summary?: string;
  sourceExpectedUpdatedAt?: string;
  onReread?: () => void | Promise<void>;
}): AIReviewSession {
  const projected = projectStructuredFindingsCandidate(params.baseline.markdown, params.findings);
  return {
    ...createAIReviewSession(params.request, params.baseline, projected.candidate),
    findings: [...params.findings],
    ...(params.summary ? { summary: params.summary } : {}),
    ...(params.sourceExpectedUpdatedAt ? { sourceExpectedUpdatedAt: params.sourceExpectedUpdatedAt } : {}),
    ...(params.onReread ? { onReread: params.onReread } : {}),
  };
}
/** Derived display/export value; never used to decide or overwrite live content. */
export function composeAIReview(session: AIReviewSession, acceptPending = false): string {
  return acceptPending ? session.target : session.baseline.markdown;
}
const sessions = new Map<string, AIReviewSession>();
const versions = new Map<string, number>();
export const aiReviewSessionKey = (noteId: string, windowId?: string) => JSON.stringify([windowId ?? 'notes', noteId]);
export const readAIReviewSession = (key: string) => sessions.get(key) ?? null;
export const aiReviewSessionVersion = (key: string) => versions.get(key) ?? 0;
export const storeAIReviewSession = (key: string, session: AIReviewSession | null) => {
  versions.set(key, aiReviewSessionVersion(key) + 1);
  if (session) sessions.set(key, session); else sessions.delete(key);
};
export function isReviewShortcut(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode' | 'defaultPrevented'>): boolean {
  return !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented;
}
