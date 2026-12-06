import type {
  FlattenedTreeRow,
  NotesWorkspaceTreeItem,
  WorkspaceTreeCustomOrder,
  WorkspaceTreeSortMode,
} from './types';
import {
  ATTACHMENT_FOLDER_LABEL_KEY,
  ATTACHMENT_ROOT_DEFAULT_TITLE,
  getMemoryFolderLabelKey,
  isMemoryRootFolder,
  type MemoryRootRef,
} from '@/features/learning-hub/memoryFolderLabels';

export const TREE_CUSTOM_ORDER_ROOT_KEY = '__root__';

export function isFolderItem(item: NotesWorkspaceTreeItem): boolean {
  return item.kind === 'folder';
}

export function toExpandedSet(
  expandedIds: ReadonlySet<string> | readonly string[],
): Set<string> {
  return expandedIds instanceof Set ? new Set(expandedIds) : new Set(expandedIds);
}

/** O(N) build -> O(1) lookup map across the entire tree. */
export function indexTreeItemsById(
  items: readonly NotesWorkspaceTreeItem[],
): Map<string, NotesWorkspaceTreeItem> {
  const byId = new Map<string, NotesWorkspaceTreeItem>();
  const walk = (nodes: readonly NotesWorkspaceTreeItem[]) => {
    for (const node of nodes) {
      byId.set(node.id, node);
      if (node.children?.length) walk(node.children);
    }
  };
  walk(items);
  return byId;
}

/** Maps each item id to its parent folder id (`null` for top-level items). */
export function indexParentFolderIds(
  items: readonly NotesWorkspaceTreeItem[],
): Map<string, string | null> {
  const parentById = new Map<string, string | null>();
  const walk = (nodes: readonly NotesWorkspaceTreeItem[], parentId: string | null) => {
    for (const node of nodes) {
      parentById.set(node.id, parentId);
      if (node.children?.length) walk(node.children, node.id);
    }
  };
  walk(items, null);
  return parentById;
}

/** Depth-first visible rows given expanded folder ids. */
export function flattenVisibleTree(
  items: readonly NotesWorkspaceTreeItem[],
  expandedIds: ReadonlySet<string>,
  parentId: string | null = null,
  depth = 0,
): FlattenedTreeRow[] {
  const rows: FlattenedTreeRow[] = [];
  const siblingCount = items.length;

  items.forEach((item, index) => {
    rows.push({
      id: item.id,
      item,
      depth,
      parentId,
      indexAmongSiblings: index,
      siblingCount,
    });

    if (isFolderItem(item) && expandedIds.has(item.id) && item.children?.length) {
      rows.push(...flattenVisibleTree(item.children, expandedIds, item.id, depth + 1));
    }
  });

  return rows;
}

/** Collect all folder ids under `items` (inclusive of nested folders). */
export function collectFolderIds(items: readonly NotesWorkspaceTreeItem[]): string[] {
  return collectFolderEntries(items).map((entry) => entry.id);
}

/**
 * Collect `{ id, path }` for every folder that has a `path`.
 * Used with `expandedIdsFromCollapsedPaths` when the host still stores
 * `collapsedFolderPaths`.
 */
export function collectFolderEntries(
  items: readonly NotesWorkspaceTreeItem[],
): Array<{ id: string; path: string }> {
  const entries: Array<{ id: string; path: string }> = [];
  const visit = (nodes: readonly NotesWorkspaceTreeItem[]) => {
    for (const node of nodes) {
      if (isFolderItem(node)) {
        if (typeof node.path === 'string') {
          entries.push({ id: node.id, path: node.path });
        }
        if (node.children?.length) visit(node.children);
      }
    }
  };
  visit(items);
  return entries;
}

/** Descendant ids of a folder (not including itself). */
export function collectDescendantIds(
  items: readonly NotesWorkspaceTreeItem[],
  folderId: string,
  itemsById?: ReadonlyMap<string, NotesWorkspaceTreeItem>,
): Set<string> {
  const result = new Set<string>();
  const root = itemsById ? itemsById.get(folderId) ?? null : findItemById(items, folderId);
  if (!root?.children?.length) return result;
  const walk = (nodes: readonly NotesWorkspaceTreeItem[]) => {
    for (const node of nodes) {
      result.add(node.id);
      if (node.children?.length) walk(node.children);
    }
  };
  walk(root.children);
  return result;
}

/**
 * Keep only the top-most ids of `ids`: any id nested inside another selected
 * folder is dropped (moving the ancestor already carries it). Result follows
 * depth-first tree order so batched moves preserve the visual sequence.
 */
export function excludeNestedIds(
  items: readonly NotesWorkspaceTreeItem[],
  ids: ReadonlySet<string> | readonly string[],
): string[] {
  const idSet = ids instanceof Set ? ids : new Set(ids);
  const result: string[] = [];
  const walk = (nodes: readonly NotesWorkspaceTreeItem[], underSelected: boolean) => {
    for (const node of nodes) {
      const selected = idSet.has(node.id);
      if (selected && !underSelected) result.push(node.id);
      if (node.children?.length) walk(node.children, underSelected || selected);
    }
  };
  walk(items, false);
  return result;
}

export function findItemById(
  items: readonly NotesWorkspaceTreeItem[],
  id: string,
): NotesWorkspaceTreeItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.children?.length) {
      const hit = findItemById(item.children, id);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Duck-typed source shape matching NotesWorkspaceApp `TreeFolder` so the wiring
 * agent can call `mapWorkspaceTreeFolder(tree)` without importing private types.
 */
export interface WorkspaceTreeFolderSource {
  id?: string;
  name: string;
  path: string;
  updatedAt?: number;
  folders: Map<string, WorkspaceTreeFolderSource> | Iterable<[string, WorkspaceTreeFolderSource]>;
  resources: ReadonlyArray<{
    id: string;
    name: string;
    type: string;
    updatedAt?: number;
    /** DstuNode top-level / list filter shape (preferred). */
    isFavorite?: boolean;
    /** Legacy snake_case alias. */
    is_favorite?: boolean;
    metadata?: Record<string, unknown>;
  }>;
}

function listChildFolders(
  folders: WorkspaceTreeFolderSource['folders'],
): WorkspaceTreeFolderSource[] {
  if (folders instanceof Map) return [...folders.values()];
  return [...folders].map((entry) => entry[1]);
}

function resolveResourceFavorite(
  resource: WorkspaceTreeFolderSource['resources'][number],
): boolean {
  if (typeof resource.isFavorite === 'boolean') return resource.isFavorite;
  if (typeof resource.is_favorite === 'boolean') return resource.is_favorite;
  const meta = resource.metadata?.isFavorite;
  return typeof meta === 'boolean' ? meta : false;
}

function mapResources(
  resources: WorkspaceTreeFolderSource['resources'],
): NotesWorkspaceTreeItem[] {
  return [...resources]
    .filter((resource) => resource.type === 'note' || resource.type === 'mindmap')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((resource) => ({
      id: resource.id,
      name: resource.name,
      kind: resource.type as 'note' | 'mindmap',
      favorite: resolveResourceFavorite(resource),
      ...(typeof resource.updatedAt === 'number' ? { updatedAt: resource.updatedAt } : {}),
      canRename: true,
      canMove: true,
    } satisfies NotesWorkspaceTreeItem));
}

function compareByDefaultTreeOrder(a: NotesWorkspaceTreeItem, b: NotesWorkspaceTreeItem): number {
  const aFolder = isFolderItem(a);
  const bFolder = isFolderItem(b);
  if (aFolder !== bFolder) return aFolder ? -1 : 1;
  return a.name.localeCompare(b.name) || (a.path ?? a.id).localeCompare(b.path ?? b.id);
}

/**
 * Recursively sort `NotesWorkspaceTreeItem[]` according to `sortMode`:
 * - `'name'`: folders first, alphabetical by name.
 * - `'updated'`: folders first (by latest descendant/folder `updatedAt` desc), leaves by `updatedAt` desc.
 * - `'manual'`: preserves explicit sibling order per `folderKey` (`folderId ?? '__root__'`),
 *   falling back to default order for newly added items not yet in `customOrder`.
 */
export function sortWorkspaceTreeItems(
  items: readonly NotesWorkspaceTreeItem[],
  options: {
    sortMode: WorkspaceTreeSortMode;
    customOrder?: WorkspaceTreeCustomOrder;
    updatedAtById?: ReadonlyMap<string, number>;
  },
): NotesWorkspaceTreeItem[] {
  const { sortMode, customOrder, updatedAtById } = options;

  const computeEffectiveUpdated = (
    node: NotesWorkspaceTreeItem,
    cache: Map<string, number>,
  ): number => {
    const cached = cache.get(node.id);
    if (cached !== undefined) return cached;
    let best = updatedAtById?.get(node.id) ?? node.updatedAt ?? 0;
    if (node.children?.length) {
      for (const child of node.children) {
        const childUpdated = computeEffectiveUpdated(child, cache);
        if (childUpdated > best) best = childUpdated;
      }
    }
    cache.set(node.id, best);
    return best;
  };

  const updatedCache = sortMode === 'updated' ? new Map<string, number>() : null;

  const sortLevel = (
    nodes: readonly NotesWorkspaceTreeItem[],
    folderKey: string,
  ): NotesWorkspaceTreeItem[] => {
    const mapped = nodes.map((node) => {
      if (!node.children?.length) return node;
      const nextChildren = sortLevel(node.children, node.id);
      return nextChildren === node.children ? node : { ...node, children: nextChildren };
    });

    if (sortMode === 'manual') {
      const explicitIds = customOrder?.[folderKey];
      if (!explicitIds?.length) {
        return [...mapped].sort(compareByDefaultTreeOrder);
      }
      const rankById = new Map<string, number>();
      explicitIds.forEach((id, index) => {
        if (!rankById.has(id)) rankById.set(id, index);
      });
      return [...mapped].sort((a, b) => {
        const rankA = rankById.get(a.id);
        const rankB = rankById.get(b.id);
        if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
        if (rankA !== undefined) return -1;
        if (rankB !== undefined) return 1;
        return compareByDefaultTreeOrder(a, b);
      });
    }

    if (sortMode === 'updated' && updatedCache) {
      return [...mapped].sort((a, b) => {
        const aFolder = isFolderItem(a);
        const bFolder = isFolderItem(b);
        if (aFolder !== bFolder) return aFolder ? -1 : 1;
        const diff = computeEffectiveUpdated(b, updatedCache) - computeEffectiveUpdated(a, updatedCache);
        if (diff !== 0) return diff;
        return compareByDefaultTreeOrder(a, b);
      });
    }

    return [...mapped].sort(compareByDefaultTreeOrder);
  };

  return sortLevel(items, TREE_CUSTOM_ORDER_ROOT_KEY);
}

export function mapWorkspaceTreeFolder(
  folder: WorkspaceTreeFolderSource,
  options?: {
    includeRootChildrenOnly?: boolean;
    /**
     * Memory root folder (from `memory_get_config`). Folders inside it whose
     * stored title is a system-defined memory folder get a display-only
     * `displayNameKey`. When the id is unknown, a top-level folder titled like
     * the memory root is used as fallback.
     */
    memoryRoot?: MemoryRootRef | null;
    /**
     * When provided, only the folder matching `attachmentRoot.id` is localized
     * as the built-in attachment root. When omitted, a top-level folder titled
     * like the default attachment root is used as fallback.
     */
    attachmentRoot?: MemoryRootRef | null;
    sortMode?: WorkspaceTreeSortMode;
    customOrder?: WorkspaceTreeCustomOrder;
  },
): NotesWorkspaceTreeItem[] {
  const includeRootChildrenOnly = options?.includeRootChildrenOnly ?? true;
  const memoryRoot = options?.memoryRoot ?? null;
  const attachmentRoot = options?.attachmentRoot ?? null;
  const sortMode = options?.sortMode ?? 'name';

  const mapFolder = (
    node: WorkspaceTreeFolderSource,
    topLevel: boolean,
    parentInMemory: boolean,
  ): NotesWorkspaceTreeItem | null => {
    if (!node.id && !node.name) {
      // Virtual root — map children only.
      return null;
    }
    const inMemory = parentInMemory
      || isMemoryRootFolder({ id: node.id ?? null, title: node.name }, memoryRoot, { topLevel });
    const isAttachmentRoot =
      node.name.trim() === ATTACHMENT_ROOT_DEFAULT_TITLE &&
      (attachmentRoot?.id ? node.id === attachmentRoot.id : topLevel);
    const displayNameKey = inMemory
      ? getMemoryFolderLabelKey(node.name) ?? undefined
      : isAttachmentRoot
        ? ATTACHMENT_FOLDER_LABEL_KEY
        : undefined;
    const childFolders = listChildFolders(node.folders)
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
      .map((child) => mapFolder(child, false, inMemory))
      .filter((child): child is NotesWorkspaceTreeItem => child !== null);
    const children = [...childFolders, ...mapResources(node.resources)];

    if (!node.id) {
      // Synthetic path folders (no VFS id): keep them so path-grouped resources
      // remain visible, but disable rename/move (cannot target DSTU folder APIs).
      if (!node.name || children.length === 0) return null;
      return {
        id: `synth:${node.path}`,
        name: node.name,
        kind: 'folder',
        path: node.path,
        ...(typeof node.updatedAt === 'number' ? { updatedAt: node.updatedAt } : {}),
        children,
        canRename: false,
        canMove: false,
        ...(displayNameKey ? { displayNameKey } : {}),
      };
    }

    return {
      id: node.id,
      name: node.name,
      kind: 'folder',
      path: node.path,
      ...(typeof node.updatedAt === 'number' ? { updatedAt: node.updatedAt } : {}),
      children,
      canRename: true,
      canMove: true,
      ...(displayNameKey ? { displayNameKey } : {}),
    };
  };

  let result: NotesWorkspaceTreeItem[];
  if (includeRootChildrenOnly && !folder.id && !folder.name) {
    const childFolders = listChildFolders(folder.folders)
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
      .map((child) => mapFolder(child, true, false))
      .filter((child): child is NotesWorkspaceTreeItem => child !== null);
    result = [...childFolders, ...mapResources(folder.resources)];
  } else {
    const mapped = mapFolder(folder, true, false);
    result = mapped ? [mapped] : [];
  }

  if (sortMode !== 'name') {
    return sortWorkspaceTreeItems(result, {
      sortMode,
      customOrder: options?.customOrder,
    });
  }
  return result;
}

/**
 * Convert host `collapsedFolderPaths` + path→id map into `expandedIds`.
 * Folders whose path is NOT in the collapsed set are expanded.
 */
export function expandedIdsFromCollapsedPaths(
  folderEntries: ReadonlyArray<{ id: string; path: string }>,
  collapsedFolderPaths: ReadonlySet<string> | readonly string[],
): Set<string> {
  const collapsed = collapsedFolderPaths instanceof Set
    ? collapsedFolderPaths
    : new Set(collapsedFolderPaths);
  const expanded = new Set<string>();
  for (const entry of folderEntries) {
    if (!collapsed.has(entry.path)) expanded.add(entry.id);
  }
  return expanded;
}
