import type { MemorySearchResult } from '../api.ts';
import { getNoteContent, type VfsNote } from '../repository/vfs.ts';
import { digestFields, titleMatches, watchNote } from '../repository/write-guards.ts';
import { memoryTypeFromTags, TAG_ARCHIVED, TAG_STALE } from './memory-utils.ts';
import type { WriteStoreHost } from './write-store.ts';

function revision(host: WriteStoreHost, note: VfsNote, body: string): string {
  const generation = host.captureAuthority ? watchNote(host.db, note.id) : note.createdAt;
  return digestFields([note.id, generation, note.createdAt, note.resourceId, note.updatedAt, note.title,
    note.deletedAt, memoryTypeFromTags(note.tags), note.tags.includes(TAG_ARCHIVED),
    note.tags.includes(TAG_STALE), body]);
}

export function authority(host: WriteStoreHost): string {
  return host.captureAuthority?.() ?? digestFields([host.activeWriteRootId(), host.config.isPrivacyMode()]);
}

export interface FactFence {
  stamp: string;
  folderId: string | null;
  folder: string | null | undefined;
  matches: string[];
}

/** An exact local key can recover a missed candidate. It never selects a model mutation by itself. */
export function snapshotFact(host: WriteStoreHost, folder: string | null | undefined,
  title: string): FactFence {
  host.validateFolderPath(folder);
  const inspected = host.inspectWriteFolder?.(folder);
  const folderId = inspected ? inspected.id : host.resolveWriteTargetFolderId(folder, true);
  const matches = folderId === null ? [] : titleMatches(host.db, folderId, title);
  const rows = matches.map(id => {
    const note = host.ensureNoteWritable(id);
    return revision(host, note, getNoteContent(host.deps, host.db, id));
  });
  const identity = matches.length > 0 ? folderId : inspected?.pathKey ?? folderId;
  return { folderId, folder, matches, stamp: digestFields([authority(host), identity, title, rows]) };
}

export function verifyFact(host: WriteStoreHost, before: FactFence, title: string): void {
  // Recheck the chat session after retrieval / model decisions and inside the writer transaction.
  host.revalidateToolScope?.();
  const now = snapshotFact(host, before.folder, title);
  if (before.stamp !== now.stamp || (before.folderId !== null && before.folderId !== now.folderId)) {
    throw new Error('CONFLICT(memory.fact.precondition): 目标记忆或授权发生变化，请核对最新状态');
  }
}

export interface DecisionCandidates {
  hits: MemorySearchResult[];
  versions: ReadonlyMap<string, string>;
}

/** Materialize only the ten candidates the prompt can show. The index contributes IDs, never values. */
export function decisionCandidates(host: WriteStoreHost, before: FactFence,
  ranked: readonly MemorySearchResult[]): DecisionCandidates {
  const versions = new Map<string, string>();
  const hits: MemorySearchResult[] = [];
  const ids = new Set([...before.matches, ...ranked.map(x => x.noteId)]);
  for (const id of ids) {
    if (hits.length >= 10) break;
    if (host.isNoteWritableInActiveScope && !host.isNoteWritableInActiveScope(id)) continue;
    const note = host.ensureNoteWritable(id);
    if (note.deletedAt != null || note.tags.includes(TAG_ARCHIVED) || note.tags.includes(TAG_STALE)
      || memoryTypeFromTags(note.tags) !== 'fact') continue;
    const body = getNoteContent(host.deps, host.db, id);
    if (!body.trim()) continue;
    versions.set(id, revision(host, note, body));
    hits.push({ noteId: id, noteTitle: note.title, chunkText: body, folderPath: '',
      score: ranked.find(hit => hit.noteId === id)?.score ?? 1, updatedAt: note.updatedAt });
  }
  return { hits, versions };
}

export function verifyCandidate(host: WriteStoreHost, id: string, version: string): VfsNote {
  const note = host.ensureNoteWritable(id);
  if (revision(host, note, getNoteContent(host.deps, host.db, id)) !== version) {
    throw new Error('CONFLICT(memory.fact.candidate_changed): 决策期间候选版本已变化');
  }
  return note;
}
