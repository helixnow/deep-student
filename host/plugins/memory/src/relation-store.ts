/**
 * Memory relation operations (`addRelationWithOcc`, `removeRelationWithOcc`, `getRelated`).
 *
 * Preserves Rust `service.rs:3605-3833`: both endpoints are read and OCC-checked
 * before opening a deferred savepoint, writes run inside an explicit savepoint-bound
 * view without mutating shared service state, and the info log precedes the audit entry.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { AuditEntryInput } from '../repository/audit.ts';
import { getNote, updateNote, type MemoryVfsDependencies, type VfsNote } from '../repository/vfs.ts';
import type { SmartWriteSource } from './fact-decision.ts';
import { TAG_REF_PREFIX, validateExpectedVersion } from './memory-utils.ts';
import { isNoteReadableInNamespace, type ResolvedMemoryNamespace } from './namespace-scope.ts';

export interface RelationStoreHost {
  readonly db: SqlExecutor;
  readonly deps: MemoryVfsDependencies;
  resolveReadNamespace(): ResolvedMemoryNamespace;
  ensureNoteReadable(noteId: string): VfsNote;
  ensureNoteWritable(noteId: string): VfsNote;
  runInSavepoint<T>(fn: (spHost: RelationStoreHost) => T): T;
  info(message: string): void;
  audit(entry: Partial<AuditEntryInput> & Pick<AuditEntryInput, 'operation' | 'success'>): void;
}

export interface RelationUpdateResult {
  noteA: VfsNote;
  noteB: VfsNote;
  changed: boolean;
}

/**
 * Rust add/remove_relation_with_occ (service.rs:3620-3637, 3741-3758): both endpoints are
 * read on the connection and version-checked before any savepoint or write lock.
 */
function readRelationEndpoints(
  host: RelationStoreHost,
  noteIdA: string,
  expectedA: string,
  noteIdB: string,
  expectedB: string,
): { noteA: VfsNote; noteB: VfsNote } {
  const noteA = getNote(host.deps, host.db, noteIdA);
  if (noteA === undefined) throw new Error(`MemoryNote not found: ${noteIdA}`);
  const noteB = getNote(host.deps, host.db, noteIdB);
  if (noteB === undefined) throw new Error(`MemoryNote not found: ${noteIdB}`);
  validateExpectedVersion(noteA, expectedA);
  validateExpectedVersion(noteB, expectedB);
  return { noteA, noteB };
}

export function addRelationWithOcc(
  host: RelationStoreHost,
  noteIdA: string,
  expectedA: string,
  noteIdB: string,
  expectedB: string,
  source: SmartWriteSource = 'handler',
  sessionId: string | null = null,
): RelationUpdateResult {
  if (noteIdA === noteIdB) throw new Error('不能将记忆与自身建立关联');
  host.ensureNoteWritable(noteIdA);
  host.ensureNoteWritable(noteIdB);
  const { noteA, noteB } = readRelationEndpoints(host, noteIdA, expectedA, noteIdB, expectedB);
  const refAb = `${TAG_REF_PREFIX}${noteIdB}`;
  const refBa = `${TAG_REF_PREFIX}${noteIdA}`;
  const result = host.runInSavepoint(spHost => {
    spHost.ensureNoteWritable(noteIdA);
    spHost.ensureNoteWritable(noteIdB);
    const updatedA = noteA.tags.includes(refAb)
      ? noteA
      : updateNote(spHost.deps, spHost.db, noteIdA, {
          tags: [...noteA.tags, refAb],
          expectedUpdatedAt: noteA.updatedAt,
        });
    const updatedB = noteB.tags.includes(refBa)
      ? noteB
      : updateNote(spHost.deps, spHost.db, noteIdB, {
          tags: [...noteB.tags, refBa],
          expectedUpdatedAt: noteB.updatedAt,
        });
    return { noteA: updatedA, noteB: updatedB, changed: updatedA !== noteA || updatedB !== noteB };
  });
  host.info(`[Memory] Added relation: ${noteIdA} <-> ${noteIdB}`);
  host.audit({
    source, operation: 'add_relation', success: true, noteId: noteIdA,
    reason: `关联 ${noteIdA} <-> ${noteIdB}`, sessionId,
  });
  return result;
}

export function removeRelationWithOcc(
  host: RelationStoreHost,
  noteIdA: string,
  expectedA: string,
  noteIdB: string,
  expectedB: string,
  source: SmartWriteSource = 'handler',
  sessionId: string | null = null,
): RelationUpdateResult {
  if (noteIdA === noteIdB) {
    throw new Error("Invalid argument 'note_id_b': relation endpoints must be different");
  }
  host.ensureNoteWritable(noteIdA);
  host.ensureNoteWritable(noteIdB);
  const { noteA, noteB } = readRelationEndpoints(host, noteIdA, expectedA, noteIdB, expectedB);
  const result = host.runInSavepoint(spHost => {
    spHost.ensureNoteWritable(noteIdA);
    spHost.ensureNoteWritable(noteIdB);
    const tagsA = noteA.tags.filter(tag => tag !== `${TAG_REF_PREFIX}${noteIdB}`);
    const tagsB = noteB.tags.filter(tag => tag !== `${TAG_REF_PREFIX}${noteIdA}`);
    const updatedA = tagsA.length === noteA.tags.length
      ? noteA
      : updateNote(spHost.deps, spHost.db, noteIdA, {
          tags: tagsA,
          expectedUpdatedAt: noteA.updatedAt,
        });
    const updatedB = tagsB.length === noteB.tags.length
      ? noteB
      : updateNote(spHost.deps, spHost.db, noteIdB, {
          tags: tagsB,
          expectedUpdatedAt: noteB.updatedAt,
        });
    return { noteA: updatedA, noteB: updatedB, changed: updatedA !== noteA || updatedB !== noteB };
  });
  host.info(`[Memory] Removed relation: ${noteIdA} <-> ${noteIdB}`);
  host.audit({
    source, operation: 'remove_relation', success: true, noteId: noteIdA,
    reason: `解除关联 ${noteIdA} <-> ${noteIdB}`, sessionId,
  });
  return result;
}

export function getRelatedNoteIds(host: RelationStoreHost, noteId: string): string[] {
  const ns = host.resolveReadNamespace();
  return host.ensureNoteReadable(noteId).tags
    .filter(tag => tag.startsWith(TAG_REF_PREFIX))
    .map(tag => tag.slice(TAG_REF_PREFIX.length))
    .filter(refId => {
      const target = getNote(host.deps, host.db, refId);
      if (target === undefined) return false;
      if (ns.mode === 'unscoped') return true;
      return isNoteReadableInNamespace(host.db, target, ns);
    });
}
