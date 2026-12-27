// Observe intervening edits only while a delayed draft write is outstanding.
// Restoring a stored draft also calls setInputValue, so it must not signal an edit.
const pending = new Map<Set<string>, number>();
let nextWrite = 0;

// Navigation and restoration may restart the observer. Keep the original
// request order so a late delivery cannot cancel a newer replacement.
export function reserveComposerWrite() {
  const order = ++nextWrite;
  return {
    order,
    notifyWrite(sessionId: string) {
      for (const [sessions, started] of pending) {
        if (started < order) sessions.add(sessionId);
      }
    },
  };
}

export function watchComposerEdits(write = reserveComposerWrite()) {
  const sessions = new Set<string>();
  pending.set(sessions, write.order);
  return {
    has: (sessionId: string) => sessions.has(sessionId),
    notifyWrite: write.notifyWrite,
    dispose: () => pending.delete(sessions),
  };
}

// Undo can outlive the request and survive a reload. A user edit ends the
// chain even when the new draft has identical text and attachment counts.
const undoKey = 'dstu.chatv2.composerUndo';
const maxSessions = 20;

// Older journal entries have no identity. Keep their invalidations for the
// lifetime of the journal, even if the tab closes. Never persist draft text.
const legacyKey = 'dstu.chatv2.editedSessions';

// A separate initialization marker makes removal fail closed even when
// quota prevents replacing the edit list with a new value.
const legacyInitialized = legacyKey + '.initialized';

function readLegacyEdits(): Set<string> | null {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(legacyKey);
    if (raw == null) {
      if (localStorage.getItem(legacyInitialized) != null) return null;
      localStorage.setItem(legacyInitialized, '1');
      localStorage.setItem(legacyKey, '[]');
      return new Set();
    }
    const entries: unknown = JSON.parse(raw);
    if (Array.isArray(entries) && entries.length <= maxSessions &&
        entries.every(id => typeof id === 'string')) return new Set(entries);
  } catch {
    // Lost history cannot authorize a legacy inverse.
  }
  return null;
}

let editedSessions = readLegacyEdits();

function retireLegacyUndo(sessionId: string) {
  if (!editedSessions || editedSessions.has(sessionId)) return;
  const stored = readLegacyEdits();
  if (!stored) {
    editedSessions = null;
    return;
  }
  for (const id of stored) editedSessions.add(id);
  editedSessions.add(sessionId);
  // Eviction would make an edited session look untouched again.
  if (editedSessions.size > maxSessions) editedSessions = null;
  try {
    if (typeof localStorage === 'undefined') return;
    if (editedSessions) localStorage.setItem(legacyKey, JSON.stringify([...editedSessions]));
    else localStorage.removeItem(legacyKey);
  } catch {
    editedSessions = null;
    try { localStorage.removeItem(legacyKey); } catch { /* Unavailable. */ }
  }
}

export function allowsLegacyComposerUndo(sessionId: string) {
  const stored = readLegacyEdits();
  return !!stored && !!editedSessions && !stored.has(sessionId) && !editedSessions.has(sessionId);
}

function readUndoChains(): Map<string, string> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(undoKey) ?? '[]');
    if (Array.isArray(value) && value.length <= maxSessions && value.every(entry =>
      Array.isArray(entry) && entry.length === 2 && entry.every(part => typeof part === 'string')
    )) return new Map(value);
  } catch {
    // A missing chain cannot authorize a restored undo.
  }
  return new Map();
}

const undoChains = readUndoChains();

function persistUndoChains() {
  try {
    if (undoChains.size) sessionStorage.setItem(undoKey, JSON.stringify([...undoChains]));
    else sessionStorage.removeItem(undoKey);
  } catch {
    // A quota error must not leave a stale snapshot behind.
    try { sessionStorage.removeItem(undoKey); } catch { /* Storage unavailable. */ }
  }
}

export function matchesComposerUndo(sessionId: string, expected: unknown) {
  return typeof expected === 'string' && !!expected && undoChains.get(sessionId) === expected;
}

function newIdentity() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
}

export function composerUndoChain(sessionId: string, next = undoChains.get(sessionId) || newIdentity()) {
  retireLegacyUndo(sessionId);
  undoChains.delete(sessionId);
  const oldest = undoChains.keys().next().value;
  if (oldest !== undefined && undoChains.size >= maxSessions) undoChains.delete(oldest);
  undoChains.set(sessionId, next);
  persistUndoChains();
  return next;
}

// Publish only after the synchronous store write. An inverse restores exactly
// its predecessor, so an older command cannot skip intervening equal text.
export function commitComposerUndo(sessionId: string, restore?: unknown) {
  const previous = undoChains.get(sessionId) || newIdentity();
  const current = composerUndoChain(sessionId, typeof restore === 'string' && restore ? restore : newIdentity());
  return { previous, current };
}

export function invalidateComposerUndo(sessionId: string) {
  retireLegacyUndo(sessionId);
  if (undoChains.delete(sessionId)) persistUndoChains();
}

export function recordComposerEdit(sessionId?: string) {
  if (!sessionId) return;
  invalidateComposerUndo(sessionId);
  for (const sessions of pending.keys()) sessions.add(sessionId);
}
