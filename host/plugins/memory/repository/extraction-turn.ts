/**
 * A turn is a lease + a frozen list of uncommitted items. Smart writes commit
 * their own child receipts with the notes. On recovery those receipts win
 * over a stale plan (e.g. crash between note commit and checkpoint).
 */
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { defineQuery } from '../../../platform/storage/query.ts';
import type { MemoryExtractionProvenance } from '../api.ts';
import { mutationEpoch } from './write-guards.ts';
import type { CandidateMemory } from '../src/auto-extractor.ts';
import {
  clearReservation, renewReservation, tryReserve, type Reservation,
} from './idempotency.ts';

export interface PendingFact extends CandidateMemory {
  fence: string;
  /** Number of separately admitted lines sharing this single target. */
  members?: number;
}

export interface ExtractionPlan {
  source: string;
  authority: string;
  date: string;
  count: number;
  stored: number;
  cancelled: number;
  review?: number;
  facts: PendingFact[];
  activities: string[];
}

export interface ExtractionTurn {
  createdAt: number;
  key: string;
  source: string;
  lease: Reservation;
  startEpoch: string;
  authority?: string;
  plan?: ExtractionPlan;
}

const digest = (fields: unknown[]) => sha256HexSync(JSON.stringify(fields));
const MAX_PENDING_AGE = 24 * 60 * 60 * 1000;
const readTurn = defineQuery<[string], { event: string; reason: string; createdAt: number }>(
  'SELECT event, reason, created_at AS createdAt FROM memory_write_idempotency WHERE idempotency_key = ?1',
  { name: 'memory.turn.read' });
const expiring = defineQuery<[number], { key: string }>(
  `SELECT idempotency_key AS key FROM memory_write_idempotency
   WHERE created_at < ?1 AND event IN ('EXTRACTION_PENDING','EXTRACTION_BOUND')
     AND idempotency_key GLOB 'auto_extract_v2:*'`, { name: 'memory.turn.expiring' });
// Prefix always ends in a SHA-256 hex digest. No caller-provided glob syntax.
const clearChildren = defineQuery<[string]>(
  'DELETE FROM memory_write_idempotency WHERE idempotency_key GLOB ?1',
  { name: 'memory.turn.clearChildren' });
const savePlan = defineQuery<[string, string, string, number]>(
  `INSERT INTO memory_write_idempotency
     (idempotency_key, note_id, event, is_new, confidence, reason, resource_id, downgraded, created_at)
   VALUES (?1, NULL, ?2, 0, 1, ?3, NULL, 0, ?4)
   ON CONFLICT(idempotency_key) DO UPDATE SET event = excluded.event, reason = excluded.reason
   WHERE event IN ('EXTRACTION_PENDING','EXTRACTION_BOUND')`, { name: 'memory.turn.save' });

/** null = no durable source ID. undefined = duplicate or in progress. */
export function acquireExtractionTurn(db: DatabaseHandle, provenance: MemoryExtractionProvenance | null | undefined,
  user: string, assistant: string, blocked = false): ExtractionTurn | null | undefined {
  const sid = provenance?.sessionId?.trim();
  const mid = provenance?.messageId?.trim();
  if (!sid || !mid) return null;
  const variant = provenance?.variantId?.trim() || null;
  // Data spaces use separate VFS databases. Display labels are mutable and
  // deliberately excluded. The committed source identity cannot be rebound.
  const key = 'auto_extract_v2:' + digest([provenance?.workspaceId, provenance?.spaceId, sid, mid, variant]);
  const source = digest([user, assistant, provenance?.memoryScope, provenance?.rootFolderId]);
  const result = db.transaction(tx => {
    for (const expired of tx.all(expiring, [Date.now() - MAX_PENDING_AGE])) {
      tx.run(savePlan, [expired.key, 'EXTRACTION_EXPIRED', 'expired', Date.now()]);
      tx.run(clearChildren, [expired.key + ':*']);
    }
    if (tx.get(readTurn, [`auto_extract_turn:${sid}:${mid}:${variant ?? 'single'}`])) return undefined;
    const row = tx.get(readTurn, [key]);
    const createdAt = row?.createdAt ?? Date.now();
    let plan: ExtractionPlan | undefined;
    let authority: string | undefined;
    let startEpoch = mutationEpoch(tx);
    if (row) {
      if (row.event === 'EXTRACTION_EXPIRED') return undefined;
      const saved = JSON.parse(row.reason) as ExtractionPlan & { startEpoch?: string };
      authority = saved.authority;
      startEpoch = saved.startEpoch ?? '0';
      const open = row.event === 'EXTRACTION_PENDING' || row.event === 'EXTRACTION_BOUND';
      // Older unbound receipts and crashes before root provisioning have
      // no proof of the original authority. Do not silently re-authorize.
      const unbound = open && typeof authority !== 'string';
      if (blocked || unbound || saved.source !== source) {
        if (open) {
          // A new payload under the same turn ID invalidates BOTH deliveries.
          // Fence the old writer and remove its pending content before rejecting.
          tx.run(savePlan, [key, 'EXTRACTION_CANCELLED', JSON.stringify({
            source: saved.source, count: saved.count ?? 0, stored: saved.stored ?? 0,
            cancelled: (saved.cancelled ?? 0) + (saved.facts?.length ?? 0) + (saved.activities?.length ?? 0),
          }), Date.now()]);
          tx.run(clearChildren, [key + ':*']);
        }
        return blocked || unbound ? undefined : 'mismatch' as const;
      }
      if (!open) return undefined;
      if (row.event === 'EXTRACTION_PENDING') plan = saved;
    } else {
      if (blocked) return undefined;
      // Bind before the extraction await so a conflicting delivery can
      // invalidate the first claimant even before it freezes a plan.
      tx.run(savePlan, [key, 'EXTRACTION_BOUND', JSON.stringify({ source, startEpoch }), createdAt]);
    }
    const lease = tryReserve(tx, key + ':lease');
    return lease ? { key, source, lease, plan, startEpoch, createdAt, authority } : undefined;
  }, { behavior: 'immediate' });
  if (result === 'mismatch') {
    throw new Error('CONFLICT(memory.extraction.source_mismatch): 已登记消息的内容或范围已改变');
  }
  return result;
}

export function cancelledTurn(db: SqlExecutor, turn: ExtractionTurn): boolean {
  const event = db.get(readTurn, [turn.key])?.event;
  return event === 'EXTRACTION_EXPIRED' || event === 'EXTRACTION_CANCELLED';
}

// The first write root may only be provisioned after source admission. Bind
// its policy before joining the queue or yielding to a provider. A retry may
// never authorize the same source under a newer binding.
export function bindExtractionAuthority(db: DatabaseHandle, turn: ExtractionTurn, authority: string): void {
  if (turn.authority !== undefined) return;
  db.transaction(tx => {
    renewReservation(tx, turn.lease);
    const { source, startEpoch } = turn;
    if (!tx.run(savePlan, [turn.key, 'EXTRACTION_BOUND', JSON.stringify({ source, startEpoch, authority }), turn.createdAt]).changes) {
      throw new Error('CONFLICT(memory.extraction.closed): 本轮提取已关闭');
    }
  }, { behavior: 'immediate' });
}

export function factReceiptKey(turn: ExtractionTurn, item: CandidateMemory): string {
  return turn.key + ':fact:' + digest([turn.source, item.folder, item.title, item.content]);
}

/** Call in a short write transaction. Never hold it over model or retrieval work. */
export function checkpointTurn(tx: SqlExecutor, turn: ExtractionTurn, plan: ExtractionPlan): void {
  renewReservation(tx, turn.lease);
  const done = plan.facts.length === 0 && plan.activities.length === 0;
  const { source, count, stored, cancelled } = plan;
  const review = plan.review ?? 0;
  const data = done ? { source, count, stored, cancelled, ...(review ? { review } : {}) } : plan;
  const event = !done ? 'EXTRACTION_PENDING' : review > 0 ? 'EXTRACTION_REVIEW' : 'EXTRACTION_DONE';
  if (!tx.run(savePlan, [turn.key, event, JSON.stringify(data), Date.now()]).changes) {
    throw new Error('CONFLICT(memory.extraction.closed): 本轮提取已关闭');
  }
  if (done) {
    // Keep only a compact source-bound tombstone. Do not retain the candidate
    // text, daily-log entries, model output or a pointer to a deleted note.
    tx.run(clearChildren, [turn.key + ':fact:*']);
    clearReservation(tx, turn.lease);
  }
}
