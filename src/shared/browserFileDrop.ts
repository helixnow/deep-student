/** Counterpart to web/shared/browserFileDrop.ts. Native drops have no Web dispatch. */
type DropTarget = () => boolean;

/** Only accept after checking visibility and position, immediately before handling paths. */
export function acceptBrowserDrop(target?: DropTarget): boolean {
  return window.dispatchEvent(new CustomEvent('ds:web-drop-accept', { detail: target, cancelable: true }));
}
