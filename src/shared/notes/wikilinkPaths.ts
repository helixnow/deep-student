/** Folder-qualified targets use the same precedence for navigation and rename. */
export function stripMarkdownExt(value: string): string {
  return value.replace(/\.(?:md|markdown)$/i, '').trim();
}

export function isAutocompleteNoteId(value: string): boolean {
  return /^note_[A-Za-z0-9_-]{10}$/.test(value);
}

interface PathEntry {
  id: string;
  folder: string;
  title: string;
}

function parts(value: string): string[] {
  return value.split(/[\\/]/).map((part) => part.trim()).filter(Boolean);
}

/** Notes are supplied in deterministic ID order. An absolute path never matches a suffix. */
export function createWikiPathResolver(notes: Iterable<{ id: string; title: string; path?: string }>) {
  const byLeaf = new Map<string, PathEntry[]>();
  for (const note of notes) {
    const segments = parts(note.path ?? '');
    const last = segments.at(-1);
    const title = note.title.trim().toLowerCase();
    if (last && (last === note.id || /\.(md|markdown)$/i.test(last) || last.toLowerCase() === title)) {
      segments.pop();
    }
    const entry = { id: note.id, folder: segments.join('/').toLowerCase(), title };
    for (const key of new Set([title, stripMarkdownExt(title), note.id.toLowerCase()])) {
      const entries = byLeaf.get(key);
      if (entries) entries.push(entry);
      else byLeaf.set(key, [entry]);
    }
  }

  return (target: string): string[] => {
    if (!/[\\/]/.test(target)) return [];
    const segments = parts(target);
    const leaf = segments.pop();
    if (!leaf) return [];
    const folder = segments.join('/').toLowerCase();
    const lower = leaf.toLowerCase();
    const stripped = stripMarkdownExt(lower);
    const candidates = byLeaf.get(stripped) ?? [];
    const match = (inFolder: (path: string) => boolean) => {
      const scoped = candidates.filter((item) => inFolder(item.folder));
      const byId = scoped.find((item) => item.id === leaf);
      if (byId) return [byId.id];
      const exact = scoped.filter((item) => item.title === lower);
      if (exact.length) return exact.map((item) => item.id);
      return stripped !== lower
        ? scoped.filter((item) => stripMarkdownExt(item.title) === stripped).map((item) => item.id)
        : [];
    };
    const direct = match((path) => path === folder);
    if (direct.length || !folder || /^[\\/]/.test(target)) return direct;
    return match((path) => path.endsWith('/' + folder));
  };
}
