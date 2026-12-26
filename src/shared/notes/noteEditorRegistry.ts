/**
 * Shared Note Editor instance registry across Workbench, Learning Hub, and Agent drivers.
 * Decouples editor lifecycle registration from `src/features/workbench/**` runtime bundles.
 */

import type { CrepeEditorApi } from '@/components/crepe/types';

type NoteEditorRegistration = {
  api: CrepeEditorApi;
  windowId?: string;
};

type NoteEditorReadyListener = {
  windowId?: string;
  callback: (api: CrepeEditorApi) => void;
};

const editors = new Map<string, NoteEditorRegistration[]>();
const editorReadyListeners = new Map<string, Set<NoteEditorReadyListener>>();

export function registerNoteEditor(
  resourceId: string,
  api: CrepeEditorApi,
  windowId?: string,
): void {
  const current = editors.get(resourceId) ?? [];
  // The host and the content view register the same API. A split pane in
  // that window owns a different API and stays live until its own cleanup.
  const next = current.filter((entry) => entry.api !== api);
  next.push({ api, windowId });
  editors.set(resourceId, next);
  const listeners = editorReadyListeners.get(resourceId);
  if (listeners) {
    for (const listener of [...listeners]) {
      if (listener.windowId && listener.windowId !== windowId) continue;
      listeners.delete(listener);
      listener.callback(api);
    }
    if (listeners.size === 0) editorReadyListeners.delete(resourceId);
  }
}

export function unregisterNoteEditor(
  resourceId: string,
  api?: CrepeEditorApi,
  windowId?: string,
): void {
  const current = editors.get(resourceId);
  if (!current) return;
  const next = current.filter((entry) => {
    if (windowId !== undefined && entry.windowId !== windowId) return true;
    if (api !== undefined && entry.api !== api) return true;
    return false;
  });
  if (next.length > 0) editors.set(resourceId, next);
  else editors.delete(resourceId);
}

/** Optional on a live note host. The same editor can move between panes. */
export interface NotePaneAccess {
  pane(): 'main' | 'right' | undefined;
  dirty(): boolean;
  revision(): string;
  save(stillCurrent: () => boolean): Promise<boolean>;
}

/** Pane actions require an exact window. Never borrow an unscoped editor. */
export function getNoteEditorsInWindow(
  resourceId: string,
  windowId: string,
): readonly (CrepeEditorApi & { readonly notePane?: NotePaneAccess })[] {
  return (editors.get(resourceId) ?? []).filter(entry => entry.windowId === windowId).map(entry => entry.api);
}

export function getNoteEditor(resourceId: string, windowId?: string): CrepeEditorApi | undefined {
  const current = editors.get(resourceId);
  if (!current || current.length === 0) return undefined;
  if (windowId !== undefined) {
    for (let index = current.length - 1; index >= 0; index -= 1) {
      if (current[index]?.windowId === windowId) return current[index]?.api;
    }
    for (let index = current.length - 1; index >= 0; index -= 1) {
      if (current[index]?.windowId === undefined) return current[index]?.api;
    }
    return undefined;
  }
  return current[current.length - 1]?.api;
}

/** Wait for a resource editor without polling. The callback may run synchronously. */
export function subscribeNoteEditorReady(
  resourceId: string,
  callback: (api: CrepeEditorApi) => void,
  windowId?: string,
): () => void {
  const ready = getNoteEditor(resourceId, windowId);
  if (ready) {
    callback(ready);
    return () => undefined;
  }
  const listeners = editorReadyListeners.get(resourceId) ?? new Set();
  const listener = { callback, windowId };
  listeners.add(listener);
  editorReadyListeners.set(resourceId, listeners);
  return () => {
    const current = editorReadyListeners.get(resourceId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) editorReadyListeners.delete(resourceId);
  };
}
