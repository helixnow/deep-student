import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AnnotationHighlight } from './pdfAnnotationList';

export const PDF_ANNOTATIONS_CHANGED_EVENT = 'pdf-annotations:changed';

export interface PdfAnnotationsChangedPayload {
  textbook_id?: string;
  resource_path?: string;
  kind?: 'bookmarks' | 'highlights' | string;
  action?: string;
  updated_at?: string;
}

export type PdfAnnotationSaveBaseline<T> =
  | { status: 'save'; expectedRevision: string }
  | { status: 'reload'; revision: string; highlights: T[] }
  | { status: 'missing_revision' };

/**
 * Distinguish an annotation conflict from an unrelated textbook update.
 * Reading progress/bookmark changes share files.updated_at; they may advance
 * the revision without changing the last committed highlight array.
 */
export function resolvePdfAnnotationSaveBaseline<T>(
  knownRevision: string | null,
  lastCommittedHighlights: string,
  serverRevision: unknown,
  serverHighlights: unknown,
): PdfAnnotationSaveBaseline<T> {
  if (
    !knownRevision ||
    typeof serverRevision !== 'string' ||
    !serverRevision.trim() ||
    !Array.isArray(serverHighlights)
  ) {
    return { status: 'missing_revision' };
  }
  if (serverRevision === knownRevision) {
    return { status: 'save', expectedRevision: knownRevision };
  }
  if (JSON.stringify(serverHighlights) === lastCommittedHighlights) {
    return { status: 'save', expectedRevision: serverRevision };
  }
  return {
    status: 'reload',
    revision: serverRevision,
    highlights: serverHighlights as T[],
  };
}

// The tool and reader serialize the same record with different key order.
// Array order still matters, including the sequence of rectangles.
function annotationJson(value: unknown) {
  return JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]]));
  });
}

// Only the note (including its edit time) and color can change independently.
// Keep page, quote, coordinates and any unknown metadata tied to the same mark.
function highlightAnchor({ color, comment, updatedAt, ...anchor }: AnnotationHighlight) {
  return annotationJson(anchor);
}

function mergeHighlightEdits<T extends AnnotationHighlight>(original: T, edited: T, current: T): T | null {
  const anchor = highlightAnchor(original);
  if (highlightAnchor(edited) !== anchor || highlightAnchor(current) !== anchor) return null;

  const changedNote = edited.comment !== original.comment;
  const changedColor = edited.color !== original.color;
  if (changedNote && current.comment !== original.comment && edited.comment !== current.comment) return null;
  if (changedColor && current.color !== original.color && edited.color !== current.color) return null;

  // Matching text is already committed. Keep its server timestamp. A cleared
  // comment, like a new one, must carry the timestamp of the writer who set it.
  const note = changedNote && current.comment === original.comment ? edited : current;
  const color = changedColor ? edited.color : current.color;
  return note.color === color ? note : { ...note, color };
}

/**
 * Apply only the local edits to a newer list. An edit and a deletion of the
 * same annotation conflict. Keep the remote row for that ID, without dropping
 * edits to other rows. Never guess the identity of legacy/duplicate IDs.
 */
export function mergePdfHighlightChanges<T extends AnnotationHighlight>(
  base: T[],
  local: T[],
  remote: T[],
): { highlights: T[]; conflicts: Set<string> } | null {
  const index = (items: T[]) => new Map(items.map(item => [item?.id, item]));
  const before = index(base);
  const after = index(local);
  const latest = index(remote);
  if (before.size !== base.length || after.size !== local.length || latest.size !== remote.length) {
    return null;
  }
  const conflicts = new Set<string>();
  const equal = (a?: T, b?: T) => a === b || annotationJson(a) === annotationJson(b);
  for (const id of new Set([...before.keys(), ...after.keys(), ...latest.keys()])) {
    if (!id) return null;
    const original = before.get(id);
    const edited = after.get(id);
    const current = latest.get(id);
    if (equal(original, edited) || equal(current, edited)) continue;
    if (!equal(current, original)) {
      const merged = original && edited && current && mergeHighlightEdits(original, edited, current);
      if (merged) latest.set(id, merged);
      else conflicts.add(id);
      continue;
    }
    if (edited) latest.set(id, edited);
    else latest.delete(id);
  }
  return { highlights: Array.from(latest.values()), conflicts };
}

export function matchesPdfAnnotationResource(
  resourcePath: string,
  payload: PdfAnnotationsChangedPayload,
): boolean {
  if (payload.resource_path === resourcePath) return true;
  const textbookId = resourcePath.split('/').filter(Boolean).at(-1);
  return Boolean(textbookId && payload.textbook_id === textbookId);
}

export async function subscribePdfAnnotationChanges(
  resourcePath: string,
  onChange: (payload: PdfAnnotationsChangedPayload) => void | Promise<void>,
): Promise<UnlistenFn> {
  return listen<PdfAnnotationsChangedPayload>(PDF_ANNOTATIONS_CHANGED_EVENT, (event) => {
    if (!matchesPdfAnnotationResource(resourcePath, event.payload)) return;
    void onChange(event.payload);
  });
}
