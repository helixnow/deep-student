/**
 * Backend-powered backlink queries for the Notes workspace.
 *
 * The VFS keeps a persistent `note_links` graph (see src-tauri/src/cmd/notes.rs
 * `notes_get_backlinks` / `notes_get_outgoing_links`). Reading it is O(index)
 * instead of the client-side "search + download up to 256 note bodies" scan,
 * and it sees the whole library instead of a bounded candidate set.
 *
 * The panel still parses the ACTIVE note's body locally for outgoing /
 * unresolved links (a single cheap fetch that is always fresh even while the
 * note is being edited), and falls back to the legacy client scan when these
 * commands are unavailable (e.g. VFS not configured).
 */

import type { WikiLinkRelationship } from '@/features/notes/wikilinks';
import { storedNoteLinkRange, type StoredOutgoingLink } from '@/shared/notes/wikilinkLocations';
export { utf8ByteToCharIndex } from '@/shared/notes/wikilinkLocations';

/** Mirror of Rust `NoteBacklink` (serde camelCase). */
export interface NoteBacklinkDto {
  sourceId: string;
  sourceTitle: string;
  heading: string | null;
  alias: string | null;
  /** UTF-8 byte offset of the link inside the source markdown. */
  position: number;
  sourceUpdatedAt: string;
}

/** Mirror of Rust `NoteOutgoingLink` (serde camelCase). */
export type NoteOutgoingLinkDto = StoredOutgoingLink;

// The invoke wrapper is imported lazily so this module's pure helpers stay
// importable in non-Tauri environments (unit tests, storybook-like hosts).
async function invokeBackend<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { invokeWithDebug } = await import('@/utils/shared');
  return invokeWithDebug<T>(command, args);
}

export async function fetchBacklinksFromBackend(noteId: string): Promise<NoteBacklinkDto[]> {
  const rows = await invokeBackend<NoteBacklinkDto[]>('notes_get_backlinks', { noteId });
  return Array.isArray(rows) ? rows : [];
}

export async function fetchOutgoingLinksFromBackend(
  noteId: string,
): Promise<NoteOutgoingLinkDto[]> {
  const rows = await invokeBackend<NoteOutgoingLinkDto[]>('notes_get_outgoing_links', { noteId });
  return Array.isArray(rows) ? rows : [];
}

/**
 * Find the exclusive char end of a link that starts at `start`.
 * Wiki links close with `]]`; `note://` references close with `)`.
 */
export function linkEndFromContent(
  content: string,
  start: number,
  linkType: string,
): number {
  const closer = linkType === 'noteref' ? ')' : ']]';
  const closeAt = content.indexOf(closer, start);
  if (closeAt >= 0) return Math.min(closeAt + closer.length, content.length);
  // Stale graph rows may point past an edited body; keep the row usable.
  return Math.min(start + 2, content.length);
}

/**
 * Adapt backend backlink rows to the `WikiLinkRelationship` shape rendered by
 * the panel. When the source markdown is available the link range is mapped to
 * char offsets so the context snippet works; otherwise a zero-width range is
 * used and the row renders without a snippet.
 */
export function backlinkRowToRelationship(
  row: NoteBacklinkDto,
  activeNoteId: string,
  activeNoteTitle: string,
  sourceContent: string | undefined,
): WikiLinkRelationship {
  const range = sourceContent && storedNoteLinkRange(sourceContent, row.position);
  const { start, end } = range || { start: 0, end: 0 };
  const raw = sourceContent?.slice(start, end) ?? '';
  const label = row.alias ?? /^\[([^\]\n]+)\]\(note:\/\//.exec(raw)?.[1];
  const target = /^(?:\[\[|【【)([^|｜\]】]+)/.exec(raw)?.[1]?.trim() || activeNoteTitle;
  return {
    sourceId: row.sourceId,
    targetId: activeNoteId,
    link: {
      raw,
      target,
      heading: row.heading ?? undefined,
      label,
      start,
      end,
    },
    resolution: {
      target: activeNoteTitle,
      noteId: activeNoteId,
      matchedBy: 'id',
      ambiguous: false,
      candidateIds: [activeNoteId],
    },
  };
}
