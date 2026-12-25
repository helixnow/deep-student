// Legacy `notes.pref.notes_folders` preference tree parsing, flat folder path
// extraction, preference merging, and note-ID remapping shared by export & import.
import { rustTrim } from '../../../../platform/util/index.ts';
import { compareUtf8 } from '../../../../platform/util/portable.ts';
import { sanitizeFilename } from '../export-common.ts';
import { decodeJson } from '../json.ts';
import { notesLog } from '../log.ts';

interface FolderEntry {
  title: string;
  children: string[];
}

function parsePreferenceFolders(
  preferences: Iterable<readonly [string, unknown]>,
): { folders: Map<string, FolderEntry>; rootChildren: string[] } {
  const entry = [...preferences]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .find(([key]) => key.includes('notes_folders') || key.includes('notes.pref'));
  const value = entry?.[1];
  const folders = new Map<string, FolderEntry>();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { folders, rootChildren: [] };
  }
  const obj = value as Record<string, unknown>;
  const rawFolders = obj.folders;
  const rootChildren = Array.isArray(obj.rootChildren)
    ? obj.rootChildren.filter((item): item is string => typeof item === 'string') : [];
  if (rawFolders !== null && typeof rawFolders === 'object' && !Array.isArray(rawFolders)) {
    for (const [folderId, raw] of Object.entries(rawFolders as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const folder = raw as Record<string, unknown>;
      folders.set(folderId, {
        title: typeof folder.title === 'string' ? folder.title : '未命名文件夹',
        children: Array.isArray(folder.children)
          ? folder.children.filter((item): item is string => typeof item === 'string') : [],
      });
    }
  }
  return { folders, rootChildren };
}

function walkPreferenceFolders(
  preferences: Iterable<readonly [string, unknown]>,
  noteFilter: ReadonlySet<string> | null,
): { notePaths: Map<string, string>; allFolderPaths: string[] } {
  const { folders, rootChildren } = parsePreferenceFolders(preferences);
  const notePaths = new Map<string, string>();
  const folderSet = new Set<string>();
  const visited = new Set<string>();
  const visit = (current: string, prefix: string[]): void => {
    if (visited.has(current)) return;
    visited.add(current);
    const folder = folders.get(current);
    if (folder !== undefined) {
      const next = [...prefix];
      const safe = sanitizeFilename(folder.title);
      if (safe.length > 0) next.push(safe);
      if (next.length > 0) folderSet.add(next.join('/'));
      for (const child of folder.children) visit(child, next);
    } else if (noteFilter === null || noteFilter.has(current)) {
      const path = prefix.join('/');
      if (path.length > 0) notePaths.set(current, path);
    }
  };
  for (const child of rootChildren) visit(child, []);
  return { notePaths, allFolderPaths: [...folderSet].sort(compareUtf8) };
}

export function buildFolderPathsFlat(
  noteIds: ReadonlySet<string>,
  preferences: Map<string, unknown>,
): { notePaths: Map<string, string>; allFolderPaths: string[] } {
  return walkPreferenceFolders(preferences, noteIds);
}

export function extractLegacyPreferenceFolderHints(
  preferences: ReadonlyArray<readonly [string, unknown]>,
): Map<string, string> {
  return walkPreferenceFolders(preferences, null).notePaths;
}

export function hasNonEmptyFolderPref(existingRaw: string | null | undefined): boolean {
  if (typeof existingRaw !== 'string' || rustTrim(existingRaw).length === 0) return false;
  try {
    const parsed = decodeJson(existingRaw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    const rawFolders = obj.folders;
    if (rawFolders !== null && typeof rawFolders === 'object' && !Array.isArray(rawFolders)
      && Object.keys(rawFolders as Record<string, unknown>).length > 0) {
      return true;
    }
    return Array.isArray(obj.rootChildren) && obj.rootChildren.length > 0;
  } catch (error) {
    notesLog.debugError('[notes] ignoring malformed existing notes_folders preference during check', error);
    return false;
  }
}

export function mergeFolderPref(
  existingRaw: string | null | undefined,
  noteFolderMap: ReadonlyMap<string, string | null>,
): unknown {
  const folders = new Map<string, string>();
  const children = new Map<string, string[]>();
  const movingNoteIds = new Set<string>(noteFolderMap.keys());

  if (typeof existingRaw === 'string' && rustTrim(existingRaw).length > 0) {
    try {
      const parsed = decodeJson(existingRaw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawFolders = obj.folders;
        if (rawFolders !== null && typeof rawFolders === 'object' && !Array.isArray(rawFolders)) {
          for (const [folderId, rawEntry] of Object.entries(rawFolders as Record<string, unknown>)) {
            if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
            const entryObj = rawEntry as Record<string, unknown>;
            const title = typeof entryObj.title === 'string' ? entryObj.title : '未命名文件夹';
            const entryChildren = Array.isArray(entryObj.children)
              ? entryObj.children.filter((item): item is string => typeof item === 'string' && !movingNoteIds.has(item))
              : [];
            folders.set(folderId, title);
            children.set(folderId, entryChildren);
          }
        }
        if (Array.isArray(obj.rootChildren)) {
          children.set(
            'root',
            obj.rootChildren.filter((item): item is string => typeof item === 'string' && !movingNoteIds.has(item)),
          );
        }
      }
    } catch (error) {
      notesLog.debugError('[notes] ignoring malformed existing notes_folders preference during merge', error);
    }
  }

  for (const [noteId, folderPath] of noteFolderMap) {
    let parent = 'root';
    if (folderPath !== null) {
      const segments = folderPath.split('/').map((segment) => rustTrim(segment)).filter((segment) => segment.length > 0);
      const accum: string[] = [];
      for (const segment of segments) {
        accum.push(segment);
        const parentChildren = children.get(parent) ?? [];
        const existingChildFolder = parentChildren.find((childId) => folders.get(childId) === segment);
        if (existingChildFolder !== undefined) {
          parent = existingChildFolder;
          continue;
        }
        const baseKey = `folder_${accum.join('_').replaceAll(' ', '_')}`;
        let folderKey = baseKey;
        let suffix = 1;
        while (folders.has(folderKey) && folders.get(folderKey) !== segment) {
          folderKey = `${baseKey}_${suffix}`;
          suffix += 1;
        }
        if (!folders.has(folderKey)) folders.set(folderKey, segment);
        if (!parentChildren.includes(folderKey)) parentChildren.push(folderKey);
        children.set(parent, parentChildren);
        parent = folderKey;
      }
    }
    const siblings = children.get(parent) ?? [];
    if (!siblings.includes(noteId)) siblings.push(noteId);
    children.set(parent, siblings);
  }

  const foldersValue: Record<string, unknown> = {};
  for (const [id, title] of folders) {
    foldersValue[id] = { title, children: children.get(id) ?? [] };
  }
  return { folders: foldersValue, rootChildren: children.get('root') ?? [] };
}

export function remapPreferenceIds(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => remapPreferenceIds(item, ids));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, remapPreferenceIds(item, ids)]));
  }
  return value;
}
