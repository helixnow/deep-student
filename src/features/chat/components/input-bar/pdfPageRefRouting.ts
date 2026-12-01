export interface PdfPageRefTarget {
  targetSessionId: string;
  sourceId: string;
  selectionId: string;
}

export interface PdfPageRefUpdate extends PdfPageRefTarget {
  sourceName: string;
  pages: number[];
}

export interface PdfPageRefContent extends PdfPageRefTarget {
  numPages: number;
  pageTexts: Array<{ page: number; text: string }>;
}

export interface PdfPageRefRemove extends PdfPageRefTarget {
  page: number;
}

const mountedSessions = new Map<string, number>();
const recentSessions = new Set<string>();

export function registerPdfPageRefSession(sessionId: string) {
  mountedSessions.set(sessionId, (mountedSessions.get(sessionId) ?? 0) + 1);
  return () => {
    const count = mountedSessions.get(sessionId) ?? 0;
    if (count > 1) {
      mountedSessions.set(sessionId, count - 1);
      return false;
    }
    mountedSessions.delete(sessionId);
    recentSessions.delete(sessionId);
    return true;
  };
}

export function activatePdfPageRefSession(sessionId: string) {
  if (!mountedSessions.has(sessionId)) return;
  recentSessions.delete(sessionId);
  recentSessions.add(sessionId);
}

export function getSoleComposerSession() {
  if (mountedSessions.size === 1) return mountedSessions.keys().next().value;
  return undefined;
}

export function getPdfPageRefTargetSession() {
  return getSoleComposerSession() ?? Array.from(recentSessions).at(-1);
}

export function matchesPdfPageRefTarget(current: PdfPageRefTarget, incoming: PdfPageRefTarget) {
  return current.targetSessionId === incoming.targetSessionId &&
    current.sourceId === incoming.sourceId &&
    current.selectionId === incoming.selectionId;
}
