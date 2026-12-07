/**
 * mindmapStore slice：查找替换、搜索导航、搜索过滤与展开到节点。
 */

import type { MindMapNode } from '../../types';
import {
  mergeRanges,
  validateRanges,
  remapRangesAfterTextEdit,
} from '../../utils/node/blankRanges';
import { traverseDFS } from '../../utils/node/traverse';
import { searchMindMapNodeIds, type SearchOptions } from '../../utils/searchFilter';
import {
  getCachedNodeIndex,
  collectSteinerAncestorIds,
  resolveDraftNodesById,
} from '../mindmapStoreHelpers';
import { getNodeExcerptMetaMap } from '../../utils/nodeAnchors';
import { syncMindMapAnchorEdges } from '../../utils/excerptIngest';
import {
  reconcileMindMapProjectedFlashcards,
  scheduleMindMapInteropSync,
} from '../../interop/mindmapCardProjection';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

export const createReplaceSlice: MindMapSliceCreator<'replaceInMindMap'> = (set, get, rt) => {
  const { applyMutation } = rt;

  return {
    // P2：查找替换。先在只读树上规划补丁，再单次 applyMutation 仅沿命中祖先脊柱修改 Draft（一次 undo）
    replaceInMindMap: (query, replacement, options) => {
      if (!query) return 0;
      const caseSensitive = options?.caseSensitive ?? false;
      const includeNotes = options?.includeNotes ?? true;
      const scope = options?.nodeIds ? new Set(options.nodeIds) : null;

      /** 大小写不敏感时手动扫描替换（避免动态 RegExp 的转义问题） */
      const replaceAllOccurrences = (source: string): string => {
        if (caseSensitive) return source.split(query).join(replacement);
        const haystack = source.toLowerCase();
        const needle = query.toLowerCase();
        let result = '';
        let cursor = 0;
        while (cursor <= source.length - needle.length) {
          const idx = haystack.indexOf(needle, cursor);
          if (idx === -1) break;
          result += source.slice(cursor, idx) + replacement;
          cursor = idx + needle.length;
        }
        return result + source.slice(cursor);
      };

      const { document } = get();
      const plans: Array<{ id: string; text?: string; note?: string }> = [];
      const targetIds = new Set<string>();
      traverseDFS(document.root, (node) => {
        if (scope && !scope.has(node.id)) return;
        const nextText = replaceAllOccurrences(node.text ?? '');
        const nextNote =
          includeNotes && node.note ? replaceAllOccurrences(node.note) : undefined;
        const textChanged = nextText !== (node.text ?? '');
        const noteChanged = nextNote !== undefined && nextNote !== node.note;
        if (!textChanged && !noteChanged) return;
        targetIds.add(node.id);
        plans.push({
          id: node.id,
          ...(textChanged ? { text: nextText } : {}),
          ...(noteChanged ? { note: nextNote } : {}),
        });
      });
      if (plans.length === 0) return 0;

      const treeIndex = getCachedNodeIndex(document.root);
      const steinerAncestors = collectSteinerAncestorIds(treeIndex, targetIds);

      applyMutation((state) => {
        const liveNodeById = resolveDraftNodesById(state.document.root, targetIds, steinerAncestors);
        for (const plan of plans) {
          const node = liveNodeById.get(plan.id);
          if (!node) continue;
          if (plan.text !== undefined) {
            if (node.blankedRanges?.length) {
              const prevRanges = mergeRanges(
                validateRanges(node.blankedRanges, node.text.length),
              );
              const remapped = remapRangesAfterTextEdit(node.text, plan.text, prevRanges);
              if (remapped.length === 0) {
                delete node.blankedRanges;
                delete state.revealedBlanks[plan.id];
              } else {
                node.blankedRanges = remapped;
                if (remapped.length !== prevRanges.length) {
                  delete state.revealedBlanks[plan.id];
                }
              }
            }
            node.text = plan.text;
          }
          if (plan.note !== undefined) {
            node.note = plan.note;
          }
        }
      });

      const after = get();
      if (after.mindmapId) {
        const expectedMindmapId = after.mindmapId;
        scheduleMindMapInteropSync(expectedMindmapId, () => {
          const latest = get();
          if (!latest.mindmapId || latest.mindmapId !== expectedMindmapId) return;
          if (getNodeExcerptMetaMap(latest.document.root).size > 0) {
            syncMindMapAnchorEdges(latest.mindmapId, latest.document.root, { styleId: latest.styleId });
          }
          reconcileMindMapProjectedFlashcards(latest.mindmapId, latest.document.root);
        });
      }

      return plans.length;
    },
  };
};

export const createSearchSlice: MindMapSliceCreator<
  | 'search'
  | 'nextSearchResult'
  | 'prevSearchResult'
  | 'clearSearch'
  | 'setSearchFilterMode'
  | 'expandToNode'
> = (set, get, rt) => {
  const { applyMutation, reconcileFilteredInteractionState } = rt;

  return {
    // 搜索节点
    search: (query: string, options?: SearchOptions) => {
      const searchOptions = options ?? {};
      if (!query.trim()) {
        set((state) => {
          state.searchQuery = '';
          state.searchOptions = searchOptions;
          state.searchResults = [];
          state.currentSearchIndex = -1;
        });
        return;
      }

      const { document } = get();
      const results = searchMindMapNodeIds(document.root, query, searchOptions);

      set((state) => {
        state.searchQuery = query;
        state.searchOptions = searchOptions;
        state.searchResults = results;
        state.currentSearchIndex = results.length > 0 ? 0 : -1;
        reconcileFilteredInteractionState(state);
      });

      if (results.length > 0) {
        get().expandToNode(results[0], { silent: true });
        set((state) => {
          state.focusedNodeId = results[0];
        });
      }
    },

    // 下一个搜索结果
    nextSearchResult: () => {
      const { searchResults, currentSearchIndex } = get();
      if (searchResults.length === 0) return;

      const nextIndex = (currentSearchIndex + 1) % searchResults.length;
      const nodeId = searchResults[nextIndex];

      get().expandToNode(nodeId, { silent: true });
      set((state) => {
        state.currentSearchIndex = nextIndex;
        state.focusedNodeId = nodeId;
      });
    },

    // 上一个搜索结果
    prevSearchResult: () => {
      const { searchResults, currentSearchIndex } = get();
      if (searchResults.length === 0) return;

      const prevIndex =
        currentSearchIndex <= 0 ? searchResults.length - 1 : currentSearchIndex - 1;
      const nodeId = searchResults[prevIndex];

      get().expandToNode(nodeId, { silent: true });
      set((state) => {
        state.currentSearchIndex = prevIndex;
        state.focusedNodeId = nodeId;
      });
    },

    // 清除搜索
    clearSearch: () => {
      set((state) => {
        state.searchQuery = '';
        state.searchOptions = {};
        state.searchResults = [];
        state.currentSearchIndex = -1;
      });
    },

    setSearchFilterMode: (enabled: boolean) => {
      set((state) => {
        state.searchFilterMode = enabled;
        if (enabled) reconcileFilteredInteractionState(state);
      });
    },

    // 展开到指定节点（O(depth) 索引祖先回溯；若祖先均未折叠则零拷贝直接返回）
    expandToNode: (nodeId: string, options) => {
      const { document } = get();
      const treeIndex = getCachedNodeIndex(document.root);
      if (!treeIndex.nodeById.has(nodeId)) return;

      const collapsedAncestorIds = new Set<string>();
      let currentParent: MindMapNode | null = treeIndex.parentById.get(nodeId) ?? null;
      while (currentParent) {
        if (currentParent.collapsed === true) {
          collapsedAncestorIds.add(currentParent.id);
        }
        currentParent = treeIndex.parentById.get(currentParent.id) ?? null;
      }

      if (collapsedAncestorIds.size === 0) return;

      if (!options?.silent) {
        for (const id of collapsedAncestorIds) {
          rt.autoFoldedNodeIds.delete(id);
        }
      }
      const steinerAncestors = collectSteinerAncestorIds(treeIndex, collapsedAncestorIds);
      applyMutation((state) => {
        const liveNodes = resolveDraftNodesById(
          state.document.root,
          collapsedAncestorIds,
          steinerAncestors,
        );
        for (const id of collapsedAncestorIds) {
          const node = liveNodes.get(id);
          if (node) {
            node.collapsed = false;
          }
        }
      }, {
        skipHistory: options?.silent ?? false,
        skipSave: options?.silent ?? false,
        markDirty: !(options?.silent ?? false),
      });
    },
  };
};
