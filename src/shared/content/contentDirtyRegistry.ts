/**
 * Shared content dirty-state and flush registry across Workbench, Classic Desktop, and Mobile.
 *
 * Multiple surfaces (body, title, attachments) may register independent dirty checkers
 * and save handlers for the same normalized DSTU leaf resource id.
 */

import { normalizeResourceInstanceKey } from './resourceIdentity';

export type ContentSaveState = 'saved' | 'saving' | 'dirty' | 'failed' | 'conflict';

const checkers = new Map<string, Set<() => boolean>>();

type ContentSaveHandler = () => Promise<void>;

const saveHandlers = new Map<string, Set<ContentSaveHandler>>();

function keyOf(typeId: string, instanceKey: string | null): string {
  return `${typeId}::${normalizeResourceInstanceKey(instanceKey) ?? ''}`;
}

export function registerContentDirtyChecker(
  typeId: string,
  instanceKey: string | null,
  isDirty: () => boolean,
): () => void {
  const key = keyOf(typeId, instanceKey);
  const existing = checkers.get(key) ?? new Set<() => boolean>();
  existing.add(isDirty);
  checkers.set(key, existing);
  return () => {
    const registered = checkers.get(key);
    registered?.delete(isDirty);
    if (registered?.size === 0) {
      checkers.delete(key);
    }
  };
}

function anyCheckerDirty(registered: Set<() => boolean>): boolean {
  for (const checker of registered) {
    try {
      if (checker()) return true;
    } catch {
      // Fail closed so a broken checker still surfaces close confirmation rather than losing edits.
      return true;
    }
  }
  return false;
}

export function isContentDirty(typeId: string, instanceKey: string | null): boolean {
  const registered = checkers.get(keyOf(typeId, instanceKey));
  if (!registered) return false;
  return anyCheckerDirty(registered);
}

export function isAnyContentDirty(): boolean {
  for (const registered of checkers.values()) {
    if (anyCheckerDirty(registered)) return true;
  }
  return false;
}

export function listDirtyContentKeys(): string[] {
  const dirtyKeys: string[] = [];
  for (const [key, registered] of checkers) {
    if (anyCheckerDirty(registered)) dirtyKeys.push(key);
  }
  return dirtyKeys;
}

export function registerContentSaveHandler(
  typeId: string,
  instanceKey: string | null,
  save: ContentSaveHandler,
): () => void {
  const key = keyOf(typeId, instanceKey);
  const existing = saveHandlers.get(key) ?? new Set<ContentSaveHandler>();
  existing.add(save);
  saveHandlers.set(key, existing);
  return () => {
    const registered = saveHandlers.get(key);
    registered?.delete(save);
    if (registered?.size === 0) {
      saveHandlers.delete(key);
    }
  };
}

export function hasContentSaveHandler(typeId: string, instanceKey: string | null): boolean {
  return (saveHandlers.get(keyOf(typeId, instanceKey))?.size ?? 0) > 0;
}

export async function saveContentNow(typeId: string, instanceKey: string | null): Promise<boolean> {
  const registered = saveHandlers.get(keyOf(typeId, instanceKey));
  if (!registered || registered.size === 0) return false;
  try {
    for (const save of registered) {
      await save();
    }
    // A note's body and title save independently. Check their combined state
    // only once both have settled, regardless of registration order.
    return typeId !== 'note' || !isContentDirty(typeId, instanceKey);
  } catch {
    return false;
  }
}

export async function flushAllDirtyContent(): Promise<boolean> {
  const keys = listDirtyContentKeys();
  if (keys.length === 0) return true;
  let allSaved = true;
  for (const key of keys) {
    const separator = key.indexOf('::');
    if (separator < 0) continue;
    const typeId = key.slice(0, separator);
    const instanceKey = key.slice(separator + 2) || null;
    const saved = await saveContentNow(typeId, instanceKey);
    if (!saved) allSaved = false;
  }
  return allSaved;
}

export function __resetContentDirtyRegistry(): void {
  checkers.clear();
  saveHandlers.clear();
}
