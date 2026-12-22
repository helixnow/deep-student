import { dispatchTypedEvent } from './registry';

/** Saved-note preview location. The editor rechecks this against its live text. */
export interface NotesFindMatch {
  index: number;
  before: string;
  after: string;
  /** Already projected to visible text. Literal markup must stay literal. */
  rendered?: true;
}

export interface NotesFindQuery {
  noteId: string;
  query: string;
  /** Land on the highlighted sentence without raising the soft keyboard. */
  readFirst?: boolean;
  match?: NotesFindMatch;
}

export const NOTES_FIND_QUERY_EVENT = 'notes:find-query';

const pendingByNoteId = new Map<string, NotesFindQuery>();

/**
 * Publish-and-retain delivery for cold editor mounts. The DOM event handles an
 * already-mounted editor; the map handles an editor whose effect subscribes
 * after the workspace has opened its tab.
 */
export function publishNotesFindQuery(request: NotesFindQuery): void {
  const query = request.query.replace(/\uFFFC/g, '').trim();
  if (!request.noteId || !query) return;
  const detail = { ...request, query };
  pendingByNoteId.set(request.noteId, detail);
  dispatchTypedEvent(NOTES_FIND_QUERY_EVENT, detail);
}

export function consumeNotesFindQuery(noteId: string | null | undefined): string | null {
  return consumeNotesFindRequest(noteId)?.query ?? null;
}

export function consumeNotesFindRequest(noteId: string | null | undefined): NotesFindQuery | null {
  if (!noteId) return null;
  const query = pendingByNoteId.get(noteId) ?? null;
  if (query !== null) pendingByNoteId.delete(noteId);
  return query;
}

export function clearPendingNotesFindQueriesForTests(): void {
  pendingByNoteId.clear();
}
