/** Shared by the editor and the note_links index. A block address carries IDs, never a title. */
export interface BlockLinkTarget { noteId: string; blockId: string }

export const BLOCK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function blockIdFromHeading(heading?: string | null): string | undefined {
  return heading?.startsWith('^') && BLOCK_ID_PATTERN.test(heading.slice(1)) ? heading.slice(1) : undefined;
}

function validNoteId(id: string): boolean {
  return typeof id === 'string' && Boolean(id) && id === id.trim() && !id.startsWith('/') && !/[\p{Cc}:\\]/u.test(id)
    && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(id);
}

export function isBlockLinkTarget(value: unknown): value is BlockLinkTarget {
  const target = value as BlockLinkTarget | undefined;
  return Boolean(target && validNoteId(target.noteId)
    && typeof target.blockId === 'string' && BLOCK_ID_PATTERN.test(target.blockId));
}

export function buildBlockLink({ noteId, blockId }: BlockLinkTarget): string {
  if (!isBlockLinkTarget({ noteId, blockId })) throw new Error('Invalid block link.');
  return `ds-block://note/${encodeURIComponent(noteId).replaceAll('(', '%28').replaceAll(')', '%29')}#${blockId}`;
}

export function parseBlockLink(href: string): BlockLinkTarget | null {
  const match = /^ds-block:\/\/note\/([\w.!~*'%-]+)#([\w-]+)$/.exec(href);
  if (!match || !BLOCK_ID_PATTERN.test(match[2]!)) return null;
  try {
    const noteId = decodeURIComponent(match[1]!);
    return validNoteId(noteId) ? { noteId, blockId: match[2]! } : null;
  } catch { return null; }
}
