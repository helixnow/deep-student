// Rust chatanki_executor.rs: resolve_target_context_refs (:10392), extract_latest_user_content (:9084),
// resolve_context_ref_from_any_id (:10549–10690, shared via `anki/api.ts` `resolveVfsDirectFile`),
// and `files.extracted_text` reads in collect_ref_text_for_metrics (:9208).
import { resolveVfsDirectFile } from '../../anki/api.ts';
import type { ChatAnkiRefResolver, ContextRef, VfsResourceRef } from '../api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import { rustTrim } from '../../../platform/util/text.ts';
import { looksLikeMaterialText } from './run-vfs-text.ts';

export interface ChatAnkiSessionMessageSource {
  getSessionMessages(sessionId: string): ReadonlyArray<{
    _meta?: { contextSnapshot?: { userRefs?: readonly ContextRef[] | null } | null } | null;
  }>;
}

export interface ChatAnkiVfsReadSource {
  repos: VfsReposService;
  conn(): SqlExecutor;
}

/** L04 reads behind `extract_latest_user_content` (:9084) and `resolve_target_context_refs` (:10392). */
export interface ChatAnkiSessionHistorySource extends ChatAnkiSessionMessageSource {
  getSessionMessages(sessionId: string): ReadonlyArray<{
    id: string;
    role: string;
    _meta?: { contextSnapshot?: { userRefs?: readonly ContextRef[] | null } | null } | null;
  }>;
  getMessageBlocks(messageId: string): ReadonlyArray<{ type: string; content?: string | null }>;
}

const SESSION_REF_TYPES = new Set(['file', 'image', 'folder']);

/** Single canonical scan of newest-first session snapshots for requested user ref IDs. */
function collectSessionUserRefs(
  messages: ChatAnkiSessionMessageSource,
  sessionId: string,
  requestedIds: readonly string[],
): { preferred: string[]; matched: ContextRef[] } {
  const preferred: string[] = [];
  for (const id of requestedIds) {
    if (rustTrim(id).length === 0 || preferred.includes(id)) continue;
    preferred.push(id);
  }
  if (preferred.length === 0) return { preferred, matched: [] };
  const found = new Map<string, ContextRef>();
  const history = messages.getSessionMessages(sessionId);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const userRefs = history[index]?._meta?.contextSnapshot?.userRefs;
    if (userRefs === undefined || userRefs === null) continue;
    for (const ref of userRefs) {
      if (!SESSION_REF_TYPES.has(ref.typeId) || !preferred.includes(ref.resourceId)) continue;
      if (!found.has(ref.resourceId)) found.set(ref.resourceId, ref);
    }
    if (found.size >= preferred.length) break;
  }
  const matched = preferred.flatMap((id) => {
    const ref = found.get(id);
    return ref === undefined ? [] : [ref];
  });
  return { preferred, matched };
}

/**
 * `resolve_target_context_refs`: with ids, the newest snapshot ref per id in request order (none found is
 * an `Err`); without ids, the newest snapshot that has any file/image/folder ref.
 */
export function resolveTargetContextRefs(
  messages: ChatAnkiSessionHistorySource, sessionId: string, preferredIds: readonly string[] | null,
): ContextRef[] {
  if (preferredIds !== null) {
    const { preferred, matched } = collectSessionUserRefs(messages, sessionId, preferredIds);
    if (preferred.length === 0) return [];
    if (matched.length === 0) {
      throw new Error(`Preferred resource not found in current session context: ${preferred.join(',')}`);
    }
    return matched;
  }
  const history = messages.getSessionMessages(sessionId);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const userRefs = history[index]?._meta?.contextSnapshot?.userRefs;
    if (userRefs === undefined || userRefs === null) continue;
    const refs = userRefs.filter((ref) => SESSION_REF_TYPES.has(ref.typeId));
    if (refs.length > 0) return [...refs];
  }
  return [];
}

/** `extract_latest_user_content`: the newest user message whose joined content blocks look like material. */
export function extractLatestUserContent(messages: ChatAnkiSessionHistorySource, sessionId: string): string | null {
  const history = messages.getSessionMessages(sessionId);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (message.role !== 'user') continue;
    const parts: string[] = [];
    for (const block of messages.getMessageBlocks(message.id)) {
      if (block.type !== 'content' || block.content === undefined || block.content === null) continue;
      const trimmed = rustTrim(block.content);
      if (trimmed.length > 0) parts.push(trimmed);
    }
    const joined = rustTrim(parts.join('\n\n'));
    if (joined.length === 0) continue;
    if (looksLikeMaterialText(joined)) return joined;
  }
  return null;
}

/**
 * `resolve_target_context_refs(..., Some(ids))`: newest snapshot wins per id,
 * returned in request order. Rust's "none found" `Err` is swallowed by analyze.
 */
export function resolveSessionContextRefs(
  messages: ChatAnkiSessionMessageSource, sessionId: string, requestedIds: readonly string[],
): ContextRef[] {
  return collectSessionUserRefs(messages, sessionId, requestedIds).matched;
}

/** `resolve_context_ref_from_any_id`: delegates to canonical `resolveVfsDirectFile` in `anki/api.ts`. */
export function resolveContextRefFromAnyId(vfs: ChatAnkiVfsReadSource, rawId: string): ContextRef | null {
  const hit = resolveVfsDirectFile(vfs.repos, vfs.conn(), rawId, { throwOnUnknownType: true });
  if (hit === null) return null;
  const typeId = hit.file.fileType.toLowerCase() === 'image'
    || (hit.file.mimeType ?? '').toLowerCase().startsWith('image/')
    ? 'image' : 'file';
  const ref: ContextRef = { resourceId: hit.resourceId, hash: hit.resourceHash, typeId };
  if (rustTrim(hit.file.fileName).length > 0) ref.displayName = hit.file.fileName;
  return ref;
}

/**
 * File refs read `substr(extracted_text, 1, maxChars)` by source id (no deleted
 * filter, as in Rust); images have none; other refs use their snippet.
 */
export function refTextFromVfs(vfs: ChatAnkiVfsReadSource, ref: VfsResourceRef, maxChars: number): string | null {
  if (ref.type === 'image') return null;
  if (ref.type !== 'file') return ref.snippet ?? null;
  const text = vfs.repos.files.getFile(vfs.conn(), ref.sourceId)?.extractedText;
  if (text === undefined) return null;
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('');
}

/** Session snapshot refs need only chat; VFS fallback and file text need the VFS services (else unresolved). */
export function createChatAnkiRefResolver(
  messages: ChatAnkiSessionMessageSource, vfs: () => ChatAnkiVfsReadSource | null,
): ChatAnkiRefResolver {
  return {
    resolveSessionRefs: (sessionId, ids) => resolveSessionContextRefs(messages, sessionId, ids),
    resolveVfsRef: (id) => {
      const source = vfs();
      return source === null ? null : resolveContextRefFromAnyId(source, id);
    },
    refText: (ref, maxChars) => {
      const source = vfs();
      return source === null ? null : refTextFromVfs(source, ref, maxChars);
    },
  };
}
