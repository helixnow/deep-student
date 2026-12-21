import { queueDraftStorageKey } from '@/shared/chat/composerDraftStorage';
import type { QueuedMessage } from '../types/queue';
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
        contextRefs: item.contextRefs,
        createdAt: item.createdAt,
        status: 'draft',
      }];
    });
  } catch {
    return [];
  }
}

export function saveUnsentDrafts(sessionId: string, drafts: QueuedMessage[], queue: QueuedMessage[]): boolean {
  if (!sessionId) return false;
  const entries = [...drafts, ...queue].map(({ id, content, attachments, contextRefs, createdAt }) => ({
    id, content, createdAt,
    attachments: attachments.map(({ previewUrl: _preview, ...file }) => file),
    contextRefs: contextRefs.filter(ref => !ref.isSticky && !ref.autoLoaded),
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
