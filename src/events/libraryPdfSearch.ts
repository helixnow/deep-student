import type { SearchLocation } from '@/dstu/searchLocations';
export type LibraryPdfTarget = Extract<SearchLocation, { kind: 'pdf' }>;

// In-memory only. A cold mount can receive a request once the document is ready.
// Window + resource scoping keeps relation previews and old tabs from stealing it.
const requests = new Map<string, { id: string; target: LibraryPdfTarget }>();
const listeners = new Set<() => void>();

export function requestLibraryPdfSearch(windowId: string, id: string, target?: LibraryPdfTarget): void {
  requests.delete(windowId);
  if (!target) return;
  const request = { id, target };
  requests.set(windowId, request);
  setTimeout(() => {
    if (requests.get(windowId) === request) requests.delete(windowId);
  }, 30_000);
  for (const notify of listeners) notify();
}

export function receiveLibraryPdfSearch(
  windowId: string, ids: string[], onTarget: (target: LibraryPdfTarget) => void,
): () => void {
  const receive = () => {
    const request = requests.get(windowId);
    if (!request || !ids.includes(request.id)) return;
    requests.delete(windowId);
    onTarget(request.target);
  };
  listeners.add(receive);
  receive();
  return () => { listeners.delete(receive); };
}
