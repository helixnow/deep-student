export interface NoteAssetRef { kind: string; value: string }

/** note_revision_repo.rs asset discovery: owned assets, quoted attributes, external references. */
export function extractAssetRefs(content: string, legacyAliases?: Set<string>): NoteAssetRef[] {
  const refs = new Map<string, NoteAssetRef>();
  const add = (kind: string, value: string) => {
    refs.set(`${kind}\u0000${value}`, { kind, value });
  };
  const normalize = (raw: string): string => {
    try { return decodeURIComponent(raw).replace(/\\/g, '/'); }
    catch {
      // Literal percent signs and incomplete URL escapes are legal on disk.
      // Preserve the reference instead of making the original collectible.
      return raw.replace(/\\/g, '/');
    }
  };
  // A web URL may contain the same directory name. Keep the app's local
  // asset protocol aliases, but never require an unrelated web image on disk.
  const remotePaths: Array<{ start: number; end: number }> = [];
  const external = /(?:https?:\/\/|pdfref:\/\/|file:\/\/)[^\s<>"'()\[\]{}]+/gi;
  for (const matched of content.matchAll(external)) {
    const value = matched[0];
    const web = /^https?:/i.test(value);
    if (value.includes('notes_assets')) {
      if (!web || /^https?:\/\/(?:asset|tauri)\.localhost(?::\d+)?\//i.test(value)) continue;
      remotePaths.push({ start: matched.index, end: matched.index + value.length });
    }
    add(web ? 'remote_url' : 'external_resource', value);
  }
  let remoteIndex = 0;
  // Consume quoted targets once. Matching their unquoted prefix separately
  // used to invent an extra file for every quoted path containing a space.
  const owned = /(["'])(?:[^\s<>"'()[\]{}]*[/\\])?(notes_assets[/\\][^<>"'\r\n]+)\1|<(notes_assets[/\\][^<>"'\r\n]+)>|(notes_assets[/\\][^\s<>"'()\[\]{},?#]+)/g;
  for (const matched of content.matchAll(owned)) {
    const raw = matched[2] ?? matched[3] ?? matched[4]!;
    // Strip a URL suffix before decoding, preserving literal %23 and %3F.
    const path = normalize(raw.split(/[?#]/, 1)[0]!);
    const offset = matched.index + matched[0].indexOf(raw);
    while (remoteIndex < remotePaths.length && remotePaths[remoteIndex]!.end <= offset) remoteIndex++;
    const remote = remotePaths[remoteIndex];
    // Older revision indexes also recorded a local alias for a remote URL.
    if (remote && remote.start <= offset) legacyAliases?.add(path);
    else add('notes_asset', path);
    if (legacyAliases && !matched[4]) {
      const prefix = raw.match(/^notes_assets[/\\][^\s<>"'()\[\]{},?#]+/)?.[0];
      if (prefix && normalize(prefix) !== path) legacyAliases.add(normalize(prefix));
      if (normalize(raw) !== path) legacyAliases.add(normalize(raw));
    }
  }
  return [...refs.values()].sort((a, b) => (a.kind === b.kind ? compare(a.value, b.value) : compare(a.kind, b.kind)));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function documentAssetRefs(content: string, props: unknown, legacyAliases?: Set<string>): NoteAssetRef[] {
  const refs = new Map<string, NoteAssetRef>();
  for (const ref of extractAssetRefs(content, legacyAliases)) refs.set(`${ref.kind}\u0000${ref.value}`, ref);
  const pending: unknown[] = [props];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      for (const ref of extractAssetRefs(value, legacyAliases)) refs.set(`${ref.kind}\u0000${ref.value}`, ref);
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return [...refs.values()].sort((a, b) => (a.kind === b.kind ? compare(a.value, b.value) : compare(a.kind, b.kind)));
}
