/** Chat previews and the study reader share one audible player within a window. */
let current: HTMLMediaElement | null = null;

export function claimPlayback(element: HTMLMediaElement) {
  if (current && current !== element) current.pause();
  current = element;
}

export function releasePlayback(element: HTMLMediaElement) {
  if (current === element) current = null;
}
