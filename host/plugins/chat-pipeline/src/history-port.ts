/** L04 owner-only reads required by history.rs. Caller passes conn, never executes owner SQL. */
import type { ChatMessage } from '../../chat/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { BlockReplayData } from '../api.ts';
import type { MicrocompactAnchor } from './microcompact.ts';
import type { PersistenceBlock } from './persistence-port.ts';

export interface HistoryCompactionRecord {
  id: string;
  summaryMessageId: string;
  tailStartMessageId: string;
  rangeEndMessageId: string | null;
}
/** Optional authorized JSON available only on a copied, visible tool receipt. */
export type HistoryReplay = BlockReplayData & { copiedToolOutput?: string };
export interface PipelineHistoryStore {
  getSessionMessageIdsWithConn(conn: SqlExecutor, sessionId: string): string[];
  getMessagesByIdsWithConn(conn: SqlExecutor, sessionId: string, messageIds: string[]): ChatMessage[];
  getHistoryBlocksWithReplayWithConn(conn: SqlExecutor, messageIds: readonly string[]):
    [Map<string, PersistenceBlock[]>, Map<string, HistoryReplay>];
  getMessageBlocksWithConn(conn: SqlExecutor, messageId: string): PersistenceBlock[];
  getActiveCompactionWithConn(conn: SqlExecutor, sessionId: string): HistoryCompactionRecord | null;
  /** Requested IDs-only compaction-artifact lookup, compaction.rs:1504–1514. */
  getCompactionSummaryMessageIdsWithConn(conn: SqlExecutor, sessionId: string): string[];
  markAvailableSkillsSnapshotStaleWithConn(conn: SqlExecutor, sessionId: string): number | bigint | null;
  getMicrocompactAnchor?(sessionId: string): Promise<MicrocompactAnchor | null> | MicrocompactAnchor | null;
  setMicrocompactAnchor?(sessionId: string, anchor: MicrocompactAnchor): Promise<void> | void;
}
