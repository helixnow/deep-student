import type { BlockTarget } from '@/components/crepe/blockTarget';
import type { DstuOpenNoteDetail } from '@/features/notes/openNoteEvent';
import { dispatchTypedEvent } from './registry';

export const CREPE_OPEN_NOTE_EVENT = 'DSTU_OPEN_NOTE';
export const CREPE_OPEN_BLOCK_MENU_EVENT = 'crepe:open-block-menu';

export function dispatchCrepeNoteLink(detail: DstuOpenNoteDetail, heading?: string): void {
  dispatchTypedEvent(CREPE_OPEN_NOTE_EVENT, heading ? { ...detail, heading } : detail);
}

/** The host claims the request with preventDefault(). A null detail asks it to use the selection. */
export function requestCrepeBlockMenu(origin: Element, detail: BlockTarget | null): boolean {
  return !origin.dispatchEvent(new CustomEvent(CREPE_OPEN_BLOCK_MENU_EVENT, { detail, bubbles: true, cancelable: true }));
}

export function notifyCrepeImageUploaded(area: Element, url: string, file: File): void {
  area.dispatchEvent(new CustomEvent('crepe:image-uploaded', { detail: { url, file }, bubbles: true }));
}

export function notifyCrepeSearchDocumentChanged(editor: HTMLElement): void {
  editor.dispatchEvent(new CustomEvent('notes-search-document-changed'));
}
