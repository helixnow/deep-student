// Run user expressions off the UI thread. The reader terminates this worker on
// timeout, query changes or unmount, even if RegExp itself cannot yield.
export interface CodeSearchRequest {
  content: string;
  pattern: string;
  regexp: boolean;
}

export type CodeSearchResult = { hits: Uint32Array } | { error: 'invalidRegexp' | 'tooMany' };

export function findCodeMatches({ pattern, regexp, content }: CodeSearchRequest): CodeSearchResult {
  let query: RegExp;
  try {
    query = regexp ? new RegExp(pattern, 'gmu') : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  } catch {
    return { error: 'invalidRegexp' };
  }

  // Keep offsets in CodeMirror's LF-normalized UTF-16 coordinates. matchAll
  // advances over zero-width matches, including surrogate pairs.
  const positions: number[] = [];
  for (const { index, 0: match } of content.replace(/\r\n?/g, '\n').matchAll(query)) {
    if (!match.length) continue;
    if (positions.length === 2_000_000) return { error: 'tooMany' };
    positions.push(index, index + match.length);
  }
  return { hits: new Uint32Array(positions) };
}

declare const WorkerGlobalScope: (new (...args: never[]) => unknown) | undefined;
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data }: MessageEvent<CodeSearchRequest>) => {
    const result = findCodeMatches(data);
    self.postMessage(result, { transfer: 'hits' in result ? [result.hits.buffer] : [] });
  };
}
