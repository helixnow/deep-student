import type { BlockLinkTarget } from '../../contracts/note-block-link';

export const BLOCK_LINK_OPEN_EVENT = 'notes:block-link-open';

/** A mounted editor can resolve a moved block. Without one, let the caller open the saved note. */
export function requestBlockLinkOpen(target: BlockLinkTarget): boolean {
  const event = new CustomEvent(BLOCK_LINK_OPEN_EVENT, { detail: target, cancelable: true });
  return !window.dispatchEvent(event);
}
