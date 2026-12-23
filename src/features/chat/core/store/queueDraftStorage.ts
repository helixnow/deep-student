import { queueDraftSessionId, queueDraftStorageKey } from '@/shared/chat/composerDraftStorage';
import type { ContextRef } from '../../context/types';
import type { QueuedMessage } from '../types/queue';
import { droppedFolderMembers, queuedMessageUsesSource, rememberDroppedFolder } from './attachmentBlobUtils';
import { isValidContextRef } from './pendingContextRefsParser';

// Same lifetime as the per-tab composer draft. Never restore delivery state,
// external steering instructions, transient errors or blob preview URLs.
export function readUnsentDrafts(sessionId: string): QueuedMessage[] {
  if (!sessionId) return [];
  try {
    const entries: unknown = JSON.parse(sessionStorage.getItem(queueDraftStorageKey(sessionId)) ?? '[]');
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((item): QueuedMessage[] => {
      if (!item || typeof item.id !== 'string' || typeof item.content !== 'string'
          || !Array.isArray(item.contextRefs) || !item.contextRefs.every(isValidContextRef)
          || !Array.isArray(item.attachments) || !item.attachments.every((a: unknown) =>
            !!a && typeof a === 'object' && 'id' in a && typeof a.id === 'string'
            && 'name' in a && typeof a.name === 'string' && 'mimeType' in a && typeof a.mimeType === 'string')) return [];
      return [{
        id: item.id,
        content: item.content,
        attachments: item.attachments,
        // Membership is local queue metadata. Never forward it as a chat reference.
        contextRefs: item.contextRefs.map(({ folderSources, ...ref }: ContextRef & { folderSources?: unknown }) => {
          if (ref.typeId === 'folder' && Array.isArray(folderSources) && folderSources.every(id => typeof id === 'string')) {
            rememberDroppedFolder(ref, folderSources);
          }
          return ref;
        }),
        createdAt: item.createdAt,
        status: 'draft',
      }];
    });
  } catch {
    return [];
  }
}

/** Consult only this tab's closed queues before cancelling the last live owner. */
export function closedDraftUsesSource(sourceId: string, isOpen: (id: string) => boolean): boolean {
  try {
    const encoded = JSON.stringify(sourceId);
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      const id = queueDraftSessionId(key);
      if (!id || isOpen(id) || !sessionStorage.getItem(key!)?.includes(encoded)) continue;
      if (readUnsentDrafts(id).some(draft => queuedMessageUsesSource(draft, sourceId))) return true;
    }
  } catch {
    // Storage can be disabled. Live queues have already been checked.
  }
  return false;
}

export function saveUnsentDrafts(sessionId: string, drafts: QueuedMessage[], queue: QueuedMessage[]): boolean {
  if (!sessionId) return false;
  const entries = [...drafts, ...queue].map(({ id, content, attachments, contextRefs, createdAt }) => ({
    id, content, createdAt,
    attachments: attachments.map(({ previewUrl: _preview, ...file }) => file),
    contextRefs: contextRefs.filter(ref => !ref.isSticky && !ref.autoLoaded)
      .map(ref => ({ ...ref, folderSources: droppedFolderMembers(ref) })),
  }));
  const storageKey = queueDraftStorageKey(sessionId);
  try {
    if (entries.length) sessionStorage.setItem(storageKey, JSON.stringify(entries));
    else sessionStorage.removeItem(storageKey);
    return true;
  } catch {
    // A large new draft can exhaust the quota while a previous item is
    // delivered or deleted. Never bring that obsolete item back on reload.
    const saved = readUnsentDrafts(sessionId);
    const kept = entries.filter(entry => saved.some(item => item.id === entry.id));
    if (kept.length < saved.length) {
      try {
        sessionStorage.removeItem(storageKey);
        if (kept.length) sessionStorage.setItem(storageKey, JSON.stringify(kept));
      } catch {
        // Storage may be entirely disabled. The live drafts remain editable.
      }
    }
    return false;
  }
}
