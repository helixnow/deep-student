import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dstu, isInternalMemoryVfsNode, pathApi, type DstuNode } from '@/dstu';
import { useDebounce } from '@/hooks/useDebounce';
import { pMap } from '@/utils/concurrency';
import { getErrorMessage } from '@/utils/errorUtils';
import { isValidVfsResourceType } from '../../context/types';

export const COMPOSER_PICKER_FOLDER_LIMIT = 200;

interface Listing {
  items: DstuNode[] | null;
  nextOffset: number | null;
  loadingMore: boolean;
  loadError: string | null;
}

const emptyListing: Listing = { items: null, nextOffset: null, loadingMore: false, loadError: null };

// Mixed searches can return a PDF as both a textbook and a file.
function appendPickerItems(previous: DstuNode[], page: DstuNode[]): DstuNode[] {
  const byId = new Map(previous.map(node => [node.id, node]));
  for (const node of page) {
    if (byId.has(node.id) || isInternalMemoryVfsNode(node)) continue;
    if (node.type === 'folder' || node.type === 'mindmap' || isValidVfsResourceType(node.type)) {
      byId.set(node.id, node);
    }
  }
  return [...byId.values()];
}

export function useComposerResourceListing(folderId: string, query: string) {
  const keyword = query.trim();
  const debounced = useDebounce(keyword, 200);
  const queryPending = !!keyword && keyword !== debounced;
  const [listing, setListing] = useState(emptyListing);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (offset: number) => {
    if (request.current || queryPending) return;
    const controller = new AbortController();
    request.current = controller;
    const limit = COMPOSER_PICKER_FOLDER_LIMIT;
    const paged = !!keyword || folderId !== 'root';
    let retryOffset = offset;
    setListing(prev => offset ? { ...prev, loadingMore: true, loadError: null } : emptyListing);
    try {
      const result = keyword
        ? await dstu.search(keyword, offset ? { limit, offset } : { limit })
        : await dstu.list('/', paged ? { folderId, limit, offset } : { folderId });
      if (controller.signal.aborted) return;
      if (!result.ok) throw new Error(result.error.toUserMessage());
      // dstu_search applies the offset per type, so a mixed page can exceed the limit.
      // Folder pages also advance by the raw window, before filtering internal nodes.
      const nextOffset = paged && result.value.length >= limit ? offset + limit : null;
      setListing(prev => ({
        ...emptyListing,
        items: appendPickerItems(prev.items ?? [], result.value),
        nextOffset,
      }));
      // Search filters reserved names after applying LIMIT. Even the first
      // entry in the next window may be hidden. Keep this check bounded, and
      // don't delay rendering the current rows or discard them on failure.
      if (keyword && nextOffset === null) {
        retryOffset = offset + limit;
        const tail = await dstu.search(keyword, { offset: retryOffset, limit });
        if (controller.signal.aborted) return;
        if (!tail.ok) throw new Error(tail.error.toUserMessage());
        if (tail.value.length) {
          setListing(prev => {
            const seen = new Set(prev.items?.map(node => node.id));
            return tail.value.some(node => !seen.has(node.id)) ? { ...prev, nextOffset: retryOffset } : prev;
          });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setListing(prev => ({
          ...prev, nextOffset: retryOffset || null, loadingMore: false, loadError: getErrorMessage(error),
        }));
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [folderId, keyword, queryPending]);

  useLayoutEffect(() => {
    // Retire the old page as soon as the input changes, including during debounce.
    if (queryPending) setListing(emptyListing);
    else void load(0);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load, queryPending]);

  return { ...listing, loadNext: () => void load(listing.nextOffset ?? 0) };
}

function parentPath(node: DstuNode) {
  const slash = node.path?.lastIndexOf('/');
  return slash > 0 ? node.path.slice(0, slash) : '';
}

export async function getPickerFolder(node: DstuNode): Promise<string> {
  const sourceId = node.sourceId || node.id;
  const location = await pathApi.getResourceLocation(sourceId).catch(() => null);
  // fullPath can still contain the old folder name after an ancestor rename.
  return location?.id === sourceId ? location.folderPath || '/' : parentPath(node);
}

export interface PickerNameDetail {
  label: string;
  folder: string;
  cue: string;
}

function counts(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

export function usePickerNameDetails(items: DstuNode[] | null, language: string) {
  const groups = useMemo(() => {
    const byName = new Map<string, DstuNode[]>();
    for (const node of items ?? []) {
      const group = byName.get(node.name);
      if (group) group.push(node);
      else byName.set(node.name, [node]);
    }
    return [...byName.values()].filter(group => group.length > 1);
  }, [items]);
  const [folders, setFolders] = useState(new Map<DstuNode, string>());

  useEffect(() => {
    // Search usually supplies only /<sourceId>. Resolve just namesakes, without
    // blocking the rest of the list or starting more lookups after navigation.
    const namesakes = groups.flat();
    if (!namesakes.length) return;
    let cancelled = false;
    const next = new Map<DstuNode, string>();
    void pMap(namesakes, async node => {
      if (!cancelled) next.set(node, await getPickerFolder(node));
    }, 4).then(() => { if (!cancelled) setFolders(next); });
    return () => { cancelled = true; };
  }, [groups]);

  return useMemo(() => {
    const details = new Map<string, PickerNameDetail>();
    if (!groups.length) return { items, details };
    const number = new Intl.NumberFormat(language);
    const date = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
    for (const group of groups) {
      const descriptions = group.map(node => {
        const size = node.size ?? node.metadata?.size;
        const bytes = typeof size === 'number' ? `${number.format(size)} B` : '';
        const folder = folders.get(node) ?? parentPath(node);
        const updated = node.updatedAt && Number.isFinite(new Date(node.updatedAt).getTime()) && date.format(node.updatedAt);
        const label = [bytes, folder, updated].filter(Boolean).join(' · ');
        const ancestors = [...new Set(folder.split('/').filter(Boolean).reverse())];
        return { node, bytes, folder, ancestors, label };
      });
      const labels = counts(descriptions.map(item => item.label));
      const paths = counts(descriptions.map(item => item.folder));
      const foldersByName = counts(descriptions.flatMap(item => item.ancestors));
      const sizes = counts(descriptions.map(item => item.bytes));
      for (const { node, bytes, folder, ancestors, label } of descriptions) {
        // Keep the nearest distinguishing folder first on narrow chips, even
        // for paths like Course A/Final and Course B/Final.
        const cue = ancestors.find(name => foldersByName.get(name) === 1)
          ?? (bytes && sizes.get(bytes) === 1 ? bytes : folder && paths.get(folder) === 1 ? folder : node.id);
        const tied = labels.get(label) !== 1;
        details.set(node.id, { label: tied ? [label, node.id].filter(Boolean).join(' · ') : label, folder, cue });
      }
    }
    // A short search path can conceal an internal ancestor until location lookup.
    const visible = items?.filter(node => !isInternalMemoryVfsNode({ path: folders.get(node) }));
    return { items: visible ?? null, details };
  }, [items, groups, folders, language]);
}
