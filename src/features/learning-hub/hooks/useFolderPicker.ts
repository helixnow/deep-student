import { useCallback, useLayoutEffect, useReducer, useState } from 'react';
import { folderApi } from '@/dstu';
import type { FolderTreeNode } from '@/dstu/types/folder';
import { err, map, toVfsError, type Result } from '@/shared/result';

export function useFolderPicker(
  open: boolean,
  isReserved: (title: string) => boolean,
  initialExpansion: 'first' | 'all',
) {
  const [result, setResult] = useState<Result<FolderTreeNode[]> | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState(() => new Set<string>());
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);

  // Reset before the reopened picker can paint or confirm the previous destination.
  useLayoutEffect(() => {
    if (!open) return;
    let active = true;
    setResult(null);
    setSelectedId(null);

    async function load() {
      try {
        const response = await folderApi.getFolderTree();
        if (!active) return;
        const expanded = new Set<string>();
        function visibleFolders(nodes: FolderTreeNode[], topLevel = true): FolderTreeNode[] {
          return nodes.filter(node => !isReserved(node.folder.title)).map(node => {
            const children = visibleFolders(node.children ?? [], false);
            if (children.length && (topLevel || initialExpansion === 'all')) expanded.add(node.folder.id);
            return { ...node, children };
          });
        }
        setResult(map(response, visibleFolders));
        setExpandedIds(expanded);
      } catch (error) {
        if (active) setResult(err(toVfsError(error)));
      }
    }

    void load();
    return () => { active = false; };
  }, [open, attempt, isReserved, initialExpansion]);

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return {
    tree: result?.value ?? [],
    isLoading: result === null,
    error: result?.error,
    retry,
    selectedId,
    setSelectedId,
    expandedIds,
    handleToggleExpand,
  };
}
