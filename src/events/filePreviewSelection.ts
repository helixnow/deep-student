import { registerEventEntries } from '@/hooks/useEventRegistry';
import { toTypedEventListener } from './registry';

export interface PreviewSelectionMetadata {
  selectedText?: string;
  locator?: string;
  anchorUri?: string;
}

const FILE_PREVIEW_SELECTION = 'file-preview-selection';

// A local, bubbling event keeps two readers of the same file independent.
// Clearing must originate on the same DOM branch before the reader detaches.
export function publishPreviewSelection(target: HTMLElement | null, detail: PreviewSelectionMetadata = {}): void {
  target?.dispatchEvent(new CustomEvent(FILE_PREVIEW_SELECTION, { bubbles: true, detail }));
}

export function subscribePreviewSelection(root: HTMLElement, receive: (detail: PreviewSelectionMetadata) => void) {
  return registerEventEntries([{
    target: root,
    type: FILE_PREVIEW_SELECTION,
    listener: toTypedEventListener<PreviewSelectionMetadata>(detail => receive(detail ?? {})),
  }]);
}
