/**
 * 统一右侧栏「图谱」页：当前笔记的 1-2 度局部链接图。
 *
 * 数据链路（后端优先）：notes_get_backlinks / notes_get_outgoing_links
 * 读持久 note_links 图（见 backlinksBackend.ts）。后端不可用（VFS 未配置、
 * 纯 Web 环境）时回退为有界的客户端正文扫描。
 *
 * 渲染层（@xyflow/react）经 React.lazy 懒加载，不进启动 chunk。
 */

import { watchNoteFolderChanges } from '@/dstu/watchNoteFolderChanges';
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleNotch, Graph } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { dstu, type DstuNode } from '@/dstu';
import { DsButton } from '@/components/ui/DsButton';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { pLimit } from '@/utils/concurrency';
import { getErrorMessage as formatSystemError } from '@/utils/errorUtils';
import { learningPropsFromMetadata } from '@/features/notes/noteLearningProps';
import {
  createWikiLinkIndex,
  extractNoteAliases,
  isNoteReference,
  resolveNoteLink,
  type WikiLink,
  getWikiLinkRelationships,
  parseNoteLinks,
} from '@/features/notes/wikilinks';
import {
  fetchBacklinksFromBackend,
  fetchOutgoingLinksFromBackend,
} from '../backlinksBackend';
import {
  buildLocalGraph,
  detectDirectedCycles,
  ghostNodeId,
  type LocalGraphData,
  type LocalGraphNodeDatum,
} from './localGraph';
import type {
  GlobalGraphEdgeInput,
  GlobalGraphMasteryBand,
  GlobalGraphNodeInput,
} from './NotesGlobalGraphCanvas';
import './NotesLocalGraph.css';

const NotesLocalGraphView = React.lazy(() => import('./NotesLocalGraphView'));
const NotesGlobalGraphCanvas = React.lazy(() =>
  import('./NotesGlobalGraphCanvas').then((mod) => ({ default: mod.NotesGlobalGraphCanvas })),
);

export type LocalGraphDepth = 1 | 2;
export type GraphScopeMode = 'local' | 'global';

export interface NotesGraphScopeRequest {
  mode: GraphScopeMode;
  requestId: number;
}

type GraphLoadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: LocalGraphData; source: 'backend' | 'client' }
  | { status: 'error'; message: string };

const GRAPH_DEPTH_STORAGE_KEY = 'notes-local-graph:depth';
const GRAPH_WATCH_REFRESH_DEBOUNCE_MS = 400;
const GLOBAL_GRAPH_WATCH_DEBOUNCE_MS = 1200;
const MAX_GLOBAL_CLIENT_SCAN_NOTES = 200;

type OutgoingTargetEntry = { targetId: string; kind: 'wikilink' | 'noteref' };

function toGlobalMasteryBand(raw: unknown): GlobalGraphMasteryBand {
  if (raw === 'mastered') return 'mastered';
  if (raw === 'needs-review') return 'reviewing';
  if (raw === 'learning') return 'learning';
  return 'unlearned';
}

function projectEdgesFromOutgoingMap(
  workspaceNotes: readonly DstuNode[],
  outgoingBySource: ReadonlyMap<string, readonly OutgoingTargetEntry[]>,
): GlobalGraphEdgeInput[] {
  if (workspaceNotes.length <= 1) return [];
  const noteIds = new Set(workspaceNotes.map((node) => node.id));
  const edges: GlobalGraphEdgeInput[] = [];
  const edgeKeys = new Set<string>();

  for (const node of workspaceNotes) {
    const targets = outgoingBySource.get(node.id);
    if (!targets) continue;
    for (const { targetId, kind } of targets) {
      if (!noteIds.has(targetId) || node.id === targetId) continue;
      const key = `${node.id}->${targetId}:${kind}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push({ id: `ge-${edges.length}`, source: node.id, target: targetId, kind });
    }
  }
  return edges;
}

interface GlobalOutgoingPopulationResult {
  outgoingBySource: Map<string, OutgoingTargetEntry[]>;
  source: 'backend' | 'client';
  backendError: unknown | null;
  clientAllFailed: boolean;
}

async function populateGlobalOutgoingMap(
  workspaceNotes: readonly DstuNode[],
  existingCache: Map<string, OutgoingTargetEntry[]> | null,
  dirtySourceIds: ReadonlySet<string> | null,
): Promise<GlobalOutgoingPopulationResult> {
  const validIds = new Set(workspaceNotes.map((node) => node.id));
  if (existingCache && dirtySourceIds && dirtySourceIds.size > 0) {
    const nextCache = new Map<string, OutgoingTargetEntry[]>();
    for (const [sourceId, entries] of existingCache.entries()) {
      if (validIds.has(sourceId)) {
        nextCache.set(sourceId, entries);
      }
    }
    const nodesToRefresh = workspaceNotes.filter(
      (node) => dirtySourceIds.has(node.id) || !nextCache.has(node.id),
    );
    if (nodesToRefresh.length === 0) {
      return {
        outgoingBySource: nextCache,
        source: 'backend',
        backendError: null,
        clientAllFailed: false,
      };
    }
    try {
      const limit = pLimit(12);
      const refreshed = await Promise.all(
        nodesToRefresh.map((node) =>
          limit(async () => {
            const rows = await fetchOutgoingLinksFromBackend(node.id);
            return {
              sourceId: node.id,
              entries: rows
                .filter((row): row is typeof row & { targetId: string } => Boolean(row.targetId))
                .map((row) => ({
                  targetId: row.targetId,
                  kind: (row.linkType === 'noteref' ? 'noteref' : 'wikilink') as 'wikilink' | 'noteref',
                })),
            };
          }),
        ),
      );
      for (const { sourceId, entries } of refreshed) {
        nextCache.set(sourceId, entries);
      }
      return {
        outgoingBySource: nextCache,
        source: 'backend',
        backendError: null,
        clientAllFailed: false,
      };
    } catch {
      // Fall through to full rebuild / client fallback if backend became unavailable
    }
  }

  const nextCache = new Map<string, OutgoingTargetEntry[]>();
  if (workspaceNotes.length <= 1) {
    return {
      outgoingBySource: nextCache,
      source: 'backend',
      backendError: null,
      clientAllFailed: false,
    };
  }

  try {
    const limit = pLimit(12);
    const results = await Promise.all(
      workspaceNotes.map((node) =>
        limit(async () => ({
          sourceId: node.id,
          rows: await fetchOutgoingLinksFromBackend(node.id),
        })),
      ),
    );
    for (const { sourceId, rows } of results) {
      nextCache.set(
        sourceId,
        rows
          .filter((row): row is typeof row & { targetId: string } => Boolean(row.targetId))
          .map((row) => ({
            targetId: row.targetId,
            kind: row.linkType === 'noteref' ? 'noteref' : 'wikilink',
          })),
      );
    }
    return {
      outgoingBySource: nextCache,
      source: 'backend',
      backendError: null,
      clientAllFailed: false,
    };
  } catch (backendError) {
    // 后端链接图不可用时降级为有界并发扫描客户端正文双链；若正文读取也全部失败则显式进入错误态
    const index = createWikiLinkIndex(
      workspaceNotes.map((node) => ({ id: node.id, title: node.name, path: node.path, metadata: node.metadata })),
    );
    const limit = pLimit(8);
    const candidateNotes = workspaceNotes.slice(0, MAX_GLOBAL_CLIENT_SCAN_NOTES);
    let readableCount = 0;
    const scanned = await Promise.all(
      candidateNotes.map((node) =>
        limit(async () => {
          try {
            const res = await dstu.getContent(node.path);
            if (!res.ok) return { sourceId: node.id, content: '' };
            const content = typeof res.value === 'string' ? res.value : await res.value.text();
            readableCount += 1;
            return { sourceId: node.id, content };
          } catch {
            return { sourceId: node.id, content: '' };
          }
        }),
      ),
    );
    for (const { sourceId, content } of scanned) {
      if (!content) continue;
      const entries: OutgoingTargetEntry[] = [];
      for (const link of parseNoteLinks(content)) {
        const resolved = resolveNoteLink(index, link);
        if (resolved.noteId) {
          const isNoteref = isNoteReference(link);
          entries.push({ targetId: resolved.noteId, kind: isNoteref ? 'noteref' : 'wikilink' });
        }
      }
      nextCache.set(sourceId, entries);
    }
    return {
      outgoingBySource: nextCache,
      source: 'client',
      backendError,
      clientAllFailed: candidateNotes.length > 0 && readableCount === 0,
    };
  }
}

function readInitialDepth(): LocalGraphDepth {
  try {
    return window.localStorage.getItem(GRAPH_DEPTH_STORAGE_KEY) === '1' ? 1 : 2;
  } catch {
    return 2;
  }
}

function writeDepth(depth: LocalGraphDepth): void {
  try {
    window.localStorage.setItem(GRAPH_DEPTH_STORAGE_KEY, String(depth));
  } catch {
    // localStorage unavailable: keep the in-memory selection only.
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'toUserMessage' in error) {
    const toUserMessage = (error as { toUserMessage?: unknown }).toUserMessage;
    if (typeof toUserMessage === 'function') {
      const message = toUserMessage.call(error);
      if (typeof message === 'string' && message.trim()) return formatSystemError(message);
    }
  }
  if (error === null || error === undefined) return fallback;
  const formatted = formatSystemError(error);
  return formatted && formatted.trim() ? formatted : fallback;
}

const MAX_CLIENT_FALLBACK_NOTES = 60;

async function readNoteTextSafe(notePath: string): Promise<string> {
  const result = await dstu.getContent(notePath);
  if (!result.ok) return '';
  return typeof result.value === 'string'
    ? result.value
    : await result.value.text();
}

/** 客户端降级：按 depth(1/2) 构建当前笔记的双向链接局部图（含未解析幽灵目标）。 */
async function buildClientFallbackGraph(
  activeNote: DstuNode,
  notes: readonly DstuNode[],
  depth: LocalGraphDepth,
): Promise<LocalGraphData> {
  const contentResult = await dstu.getContent(activeNote.path);
  if (!contentResult.ok) throw contentResult.error;
  const activeContent = typeof contentResult.value === 'string'
    ? contentResult.value
    : await contentResult.value.text();

  const workspaceNotes = notes
    .filter((node) => node.type === 'note' && node.id !== activeNote.id && !node.path.startsWith('/_trash'))
    .slice(0, MAX_CLIENT_FALLBACK_NOTES);

  const limit = pLimit(6);
  const fetchedEntries = await Promise.all(
    workspaceNotes.map((node) =>
      limit(async () => [node.id, {
        title: node.name, path: node.path, metadata: node.metadata,
        content: await readNoteTextSafe(node.path).catch(() => ''),
      }] as const),
    ),
  );

  const noteEntries = new Map([
    [activeNote.id, { title: activeNote.name, path: activeNote.path, metadata: activeNote.metadata, content: activeContent }] as const,
    ...fetchedEntries,
  ]);
  const relationships = getWikiLinkRelationships(noteEntries);

  const nodesById = new Map<string, LocalGraphNodeDatum>();
  const edges: LocalGraphData['edges'] = [];
  const edgeKeys = new Set<string>();
  const titleById = new Map<string, string>([
    ...notes.map((node) => [node.id, node.name] as const),
    [activeNote.id, activeNote.name],
  ]);

  const addNode = (datum: LocalGraphNodeDatum) => {
    const existing = nodesById.get(datum.id);
    if (!existing) {
      nodesById.set(datum.id, datum);
    } else if (datum.degree < existing.degree) {
      nodesById.set(datum.id, { ...existing, degree: datum.degree });
    }
  };

  const addEdge = (source: string, target: string, link: WikiLink) => {
    if (source === target) return;
    const kind = isNoteReference(link) ? 'noteref' : 'wikilink';
    const key = `${source}->${target}:${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: `e-${edges.length}`, source, target, kind });
  };

  addNode({ id: activeNote.id, title: activeNote.name, degree: 0, exists: true });

  const oneHopExistingIds: string[] = [];
  for (const rel of relationships.outboundByNoteId[activeNote.id] ?? []) {
    if (rel.targetId === activeNote.id) continue;
    addNode({
      id: rel.targetId,
      title: titleById.get(rel.targetId) ?? rel.link.target,
      degree: 1,
      exists: true,
    });
    addEdge(activeNote.id, rel.targetId, rel.link);
    oneHopExistingIds.push(rel.targetId);
  }
  for (const inbound of relationships.inboundByNoteId[activeNote.id] ?? []) {
    if (inbound.sourceId === activeNote.id) continue;
    addNode({
      id: inbound.sourceId,
      title: titleById.get(inbound.sourceId) ?? inbound.sourceId,
      degree: 1,
      exists: true,
    });
    addEdge(inbound.sourceId, activeNote.id, inbound.link);
    oneHopExistingIds.push(inbound.sourceId);
  }
  for (const unresolved of relationships.unresolved) {
    if (unresolved.sourceId !== activeNote.id) continue;
    const id = ghostNodeId(unresolved.link.target);
    addNode({ id, title: unresolved.link.target, degree: 1, exists: false });
    addEdge(activeNote.id, id, unresolved.link);
  }

  if (depth === 2) {
    const visitedOneHop = new Set(oneHopExistingIds);
    for (const hopId of visitedOneHop) {
      for (const rel of relationships.outboundByNoteId[hopId] ?? []) {
        if (rel.targetId === hopId) continue;
        addNode({
          id: rel.targetId,
          title: titleById.get(rel.targetId) ?? rel.link.target,
          degree: 2,
          exists: true,
        });
        addEdge(hopId, rel.targetId, rel.link);
      }
      for (const inbound of relationships.inboundByNoteId[hopId] ?? []) {
        if (inbound.sourceId === hopId) continue;
        addNode({
          id: inbound.sourceId,
          title: titleById.get(inbound.sourceId) ?? inbound.sourceId,
          degree: 2,
          exists: true,
        });
        addEdge(inbound.sourceId, hopId, inbound.link);
      }
      for (const unresolved of relationships.unresolved) {
        if (unresolved.sourceId !== hopId) continue;
        const id = ghostNodeId(unresolved.link.target);
        addNode({ id, title: unresolved.link.target, degree: 2, exists: false });
        addEdge(hopId, id, unresolved.link);
      }
    }
  }

  return {
    nodes: Array.from(nodesById.values()),
    edges,
    truncated: false,
    ...detectDirectedCycles(edges),
  };
}

export interface NotesGraphTabProps {
  /** 图谱页是否可见（面板打开且当前页签为图谱） */
  open: boolean;
  activeResource: DstuNode | null;
  /** 工作区资源列表：解析节点标题 / 点击打开时定位真实节点 */
  notes: readonly DstuNode[];
  onOpenResource: (resource: DstuNode) => void | Promise<void>;
  /** 宿主外部请求切换到局部或全库图谱（如响应全局命令事件） */
  requestedScope?: NotesGraphScopeRequest | null;
}

export const NotesGraphTab: React.FC<NotesGraphTabProps> = ({
  open,
  activeResource,
  notes,
  onOpenResource,
  requestedScope = null,
}) => {
  const { t } = useTranslation('workbench');
  const [graphScope, setGraphScope] = useState<GraphScopeMode>('local');
  const [depth, setDepth] = useState<LocalGraphDepth>(readInitialDepth);
  const [loadState, setLoadState] = useState<GraphLoadState>({ status: 'idle' });
  const [globalEdges, setGlobalEdges] = useState<GlobalGraphEdgeInput[]>([]);
  const [globalLoadStatus, setGlobalLoadStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [globalBackendError, setGlobalBackendError] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [openError, setOpenError] = useState<string | null>(null);
  const loadSequenceRef = useRef(0);
  const globalSequenceRef = useRef(0);
  const hasLoadedGlobalOnceRef = useRef(false);
  const appliedScopeRequestIdRef = useRef<number | null>(null);
  const watchTimerRef = useRef<number | null>(null);
  const globalOutgoingCacheRef = useRef<Map<string, OutgoingTargetEntry[]> | null>(null);
  const dirtyGlobalNoteIdsRef = useRef<Set<string>>(new Set());
  const globalNodeMemoByIdRef = useRef<Map<string, GlobalGraphNodeInput>>(new Map());
  const prevGlobalNodesArrayRef = useRef<GlobalGraphNodeInput[]>([]);
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const tRef = useRef(t);
  tRef.current = t;

  const activeNote = activeResource?.type === 'note' ? activeResource : null;
  const activeNoteId = activeNote?.id ?? null;

  useEffect(() => {
    if (!requestedScope || appliedScopeRequestIdRef.current === requestedScope.requestId) return;
    appliedScopeRequestIdRef.current = requestedScope.requestId;
    setGraphScope(requestedScope.mode);
  }, [requestedScope]);

  const switchToGlobalGraph = useCallback(() => {
    setGraphScope('global');
  }, []);

  const changeDepth = useCallback((next: LocalGraphDepth) => {
    setDepth(next);
    writeDepth(next);
  }, []);

  const refresh = useCallback(() => {
    globalOutgoingCacheRef.current = null;
    dirtyGlobalNoteIdsRef.current.clear();
    setRefreshVersion((value) => value + 1);
  }, []);

  const scheduleWatchRefresh = useCallback(
    (changedNoteId?: string) => {
      // A read overtaken by this event must not commit or clear dirty IDs.
      ++loadSequenceRef.current;
      ++globalSequenceRef.current;
      if (typeof changedNoteId === 'string' && changedNoteId) {
        dirtyGlobalNoteIdsRef.current.add(changedNoteId);
      } else {
        globalOutgoingCacheRef.current = null;
      }
      if (watchTimerRef.current !== null) window.clearTimeout(watchTimerRef.current);
      const debounceMs =
        graphScope === 'global' ? GLOBAL_GRAPH_WATCH_DEBOUNCE_MS : GRAPH_WATCH_REFRESH_DEBOUNCE_MS;
      watchTimerRef.current = window.setTimeout(() => {
        watchTimerRef.current = null;
        setRefreshVersion((value) => value + 1);
      }, debounceMs);
    },
    [graphScope],
  );

  // 图谱可见期间监听笔记更新：保存/改名/幽灵节点创建后延迟刷新（全库模式仅增量拉取变更笔记出链）
  useEffect(() => {
    if (!open || (!activeNoteId && graphScope === 'local')) return undefined;
    const unwatchFolder = watchNoteFolderChanges(scheduleWatchRefresh);
    const unwatch = dstu.watch('*', (event) => {
      const node = event.node;
      if (node?.type && node.type !== 'note' && node.type !== 'folder') return;
      // A title, alias or folder change can resolve links in other notes.
      // Keep the single-source fast path for ordinary content saves.
      if (event.type === 'updated' && node?.type === 'note') {
        const previous = notesRef.current.find((entry) => entry.id === node.id);
        if (previous?.name === node.name &&
          JSON.stringify(extractNoteAliases(previous)) === JSON.stringify(extractNoteAliases(node))) {
          scheduleWatchRefresh(node.id);
          return;
        }
      }
      scheduleWatchRefresh();
    });
    return () => {
      unwatchFolder();
      unwatch();
      if (watchTimerRef.current !== null) {
        window.clearTimeout(watchTimerRef.current);
        watchTimerRef.current = null;
      }
    };
  }, [activeNoteId, graphScope, open, scheduleWatchRefresh]);

  useEventRegistry(
    open
      ? [
        ...(activeNoteId || graphScope === 'global'
          ? [{
              target: 'window' as const,
              type: 'notes:created',
              listener: () => scheduleWatchRefresh(),
            }]
          : []),
        { target: 'window' as const, type: 'notes:open-global-graph', listener: switchToGlobalGraph },
      ]
      : [],
    [activeNoteId, graphScope, open, scheduleWatchRefresh, switchToGlobalGraph],
  );

  const globalNodes = useMemo<GlobalGraphNodeInput[]>(() => {
    if (!open || graphScope !== 'global') return [];
    const prevById = globalNodeMemoByIdRef.current;
    const nextById = new Map<string, GlobalGraphNodeInput>();
    const projected: GlobalGraphNodeInput[] = [];

    for (const node of notes) {
      if (node.type !== 'note' || node.path.startsWith('/_trash')) continue;
      const props = learningPropsFromMetadata(node.metadata);
      const courseName =
        typeof props.course === 'string' && props.course.trim()
          ? props.course.trim()
          : undefined;
      const masteryBand = toGlobalMasteryBand(props.mastery);
      const prev = prevById.get(node.id);
      if (
        prev &&
        prev.title === node.name &&
        prev.courseId === courseName &&
        prev.courseName === courseName &&
        prev.masteryBand === masteryBand
      ) {
        nextById.set(node.id, prev);
        projected.push(prev);
      } else {
        const created: GlobalGraphNodeInput = {
          id: node.id,
          title: node.name,
          exists: true,
          courseId: courseName,
          courseName,
          masteryBand,
          updatedAt: node.updatedAt,
        };
        nextById.set(node.id, created);
        projected.push(created);
      }
    }

    globalNodeMemoByIdRef.current = nextById;
    const prevArr = prevGlobalNodesArrayRef.current;
    if (
      prevArr.length === projected.length &&
      projected.every((item, idx) => item === prevArr[idx])
    ) {
      return prevArr;
    }
    prevGlobalNodesArrayRef.current = projected;
    return projected;
  }, [graphScope, notes, open]);

  useEffect(() => {
    if (!open || graphScope !== 'global') return undefined;
    const seq = ++globalSequenceRef.current;
    let disposed = false;
    const workspaceNotes = notesRef.current.filter(
      (node) => node.type === 'note' && !node.path.startsWith('/_trash'),
    );
    const dirtySnapshot =
      dirtyGlobalNoteIdsRef.current.size > 0 ? new Set(dirtyGlobalNoteIdsRef.current) : null;
    if (workspaceNotes.length <= 1) {
      globalOutgoingCacheRef.current = null;
      dirtyGlobalNoteIdsRef.current.clear();
      hasLoadedGlobalOnceRef.current = true;
      setGlobalEdges([]);
      setGlobalBackendError(null);
      setGlobalLoadStatus('ready');
      return undefined;
    }

    if (!hasLoadedGlobalOnceRef.current || !globalOutgoingCacheRef.current) {
      setGlobalLoadStatus('loading');
    }

    void populateGlobalOutgoingMap(
      workspaceNotes,
      globalOutgoingCacheRef.current,
      dirtySnapshot,
    ).then((result) => {
      if (disposed || seq !== globalSequenceRef.current) return;
      // Partial client results must never seed a successful incremental load.
      globalOutgoingCacheRef.current = result.source === 'backend' ? result.outgoingBySource : null;
      dirtyGlobalNoteIdsRef.current.clear();
      setGlobalEdges(projectEdgesFromOutgoingMap(workspaceNotes, result.outgoingBySource));
      if (result.backendError) {
        const msg = getErrorMessage(
          result.backendError,
          tRef.current('notesWorkspace.graph.loadFailed', { defaultValue: '无法加载局部图谱。' }),
        );
        setGlobalBackendError(msg);
        if (result.clientAllFailed) {
          setGlobalLoadStatus('error');
          return;
        }
      } else {
        setGlobalBackendError(null);
      }
      hasLoadedGlobalOnceRef.current = true;
      setGlobalLoadStatus('ready');
    });
    return () => {
      disposed = true;
    };
  }, [globalNodes, graphScope, open, refreshVersion]);

  useEffect(() => {
    const sequence = ++loadSequenceRef.current;
    if (!open || graphScope !== 'local' || !activeNote) {
      if (graphScope === 'local') {
        setLoadState({ status: 'idle' });
      }
      setOpenError(null);
      return undefined;
    }
    let disposed = false;
    const isCurrent = () => !disposed && sequence === loadSequenceRef.current;
    setLoadState({ status: 'loading' });
    setOpenError(null);

    void (async () => {
      try {
        let data: LocalGraphData | null = null;
        let source: 'backend' | 'client' = 'backend';
        try {
          data = await buildLocalGraph(
            { id: activeNote.id, title: activeNote.name },
            depth,
            async (noteId) => {
              const [backlinks, outgoing] = await Promise.all([
                fetchBacklinksFromBackend(noteId),
                fetchOutgoingLinksFromBackend(noteId),
              ]);
              return { backlinks, outgoing };
            },
          );
        } catch {
          data = null;
        }
        if (!isCurrent()) return;
        if (!data) {
          source = 'client';
          data = await buildClientFallbackGraph(activeNote, notesRef.current, depth);
        }
        if (!isCurrent()) return;
        setLoadState({ status: 'ready', data, source });
      } catch (error) {
        if (!isCurrent()) return;
        setLoadState({
          status: 'error',
          message: getErrorMessage(
            error,
            tRef.current('notesWorkspace.graph.loadFailed', { defaultValue: '无法加载局部图谱。' }),
          ),
        });
      }
    })();

    return () => {
      disposed = true;
    };
    // activeNote 对象在纯内容保存时不会被替换，且严禁将 5k 规模 notes 数组放入依赖以免无关变动引发重拉
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNoteId, activeNote?.name, depth, graphScope, open, refreshVersion]);

  const openGraphNode = useCallback(async (
    graphNode: Pick<LocalGraphNodeDatum, 'id' | 'title'> & { exists?: boolean },
    allowActive = false,
  ) => {
    if (graphNode.exists === false || (!allowActive && graphNode.id === activeNoteId)) return;
    setOpenError(null);
    const known = notesRef.current.find((node) => node.type === 'note' && node.id === graphNode.id);
    const resource: DstuNode = known ?? {
      id: graphNode.id,
      sourceId: graphNode.id,
      path: `/${graphNode.id}`,
      name: graphNode.title,
      type: 'note',
      createdAt: 0,
      updatedAt: 0,
    };
    try {
      await onOpenResource(resource);
    } catch (error) {
      setOpenError(getErrorMessage(
        error,
        tRef.current('notesWorkspace.backlinks.openFailed'),
      ));
    }
  }, [activeNoteId, onOpenResource]);

  if (!open) return null;

  const isEmptyGraph = loadState.status === 'ready'
    && loadState.data.nodes.length <= 1
    && loadState.data.edges.length === 0;

  // 纯双链图不出图例；只有真的存在引用链接（note://）时才需要区分两类边
  const hasNoterefEdges = graphScope === 'local'
    && loadState.status === 'ready'
    && loadState.data.edges.some((edge) => edge.kind === 'noteref');
  const hasDirectedCycle = graphScope === 'local'
    && loadState.status === 'ready'
    && !isEmptyGraph
    && Boolean(loadState.data.hasCycle);

  const isGlobalInitialLoading =
    graphScope === 'global'
    && globalNodes.length > 1
    && (globalLoadStatus === 'loading' || globalLoadStatus === 'idle')
    && !hasLoadedGlobalOnceRef.current;
  const isGlobalFatalError =
    graphScope === 'global' && globalLoadStatus === 'error' && Boolean(globalBackendError);
  const hasLocalCanvas = graphScope === 'local' && Boolean(activeNote) && loadState.status === 'ready' && !isEmptyGraph;
  const hasGlobalCanvas =
    graphScope === 'global'
    && globalNodes.length > 0
    && !isGlobalInitialLoading
    && !isGlobalFatalError;
  const hasCanvasGraph = hasLocalCanvas || hasGlobalCanvas;
  const graphDensity =
    hasLocalCanvas && loadState.status === 'ready' && loadState.data.nodes.length <= 4
      ? 'compact'
      : 'regular';

  return (
    <div className="notes-graph-tab" data-notes-graph-tab data-graph-scope={graphScope}>
      <div className="notes-graph-toolbar">
        <div
          className="notes-graph-depth"
          role="group"
          aria-label={t('notesWorkspace.graph.scopeLabel', { defaultValue: '图谱范围' })}
        >
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="notes-graph-scope-local"
            data-active={graphScope === 'local' ? 'true' : undefined}
            aria-pressed={graphScope === 'local'}
            onClick={() => setGraphScope('local')}
          >
            {t('notesWorkspace.graph.scopeLocal', { defaultValue: '局部图谱' })}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="notes-graph-scope-global"
            data-active={graphScope === 'global' ? 'true' : undefined}
            aria-pressed={graphScope === 'global'}
            onClick={() => setGraphScope('global')}
          >
            {t('notesWorkspace.graph.scopeGlobal', { defaultValue: '全库图谱' })}
          </DsButton>
        </div>
        {graphScope === 'local' && activeNote && (
          <div
            className="notes-graph-depth"
            role="group"
            aria-label={t('notesWorkspace.graph.depthLabel', { defaultValue: '图谱深度' })}
          >
            <DsButton
              variant="ghost"
              size="sm"
              data-active={depth === 1 ? 'true' : undefined}
              aria-pressed={depth === 1}
              onClick={() => changeDepth(1)}
            >
              {t('notesWorkspace.graph.depth1', { defaultValue: '1 度' })}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              data-active={depth === 2 ? 'true' : undefined}
              aria-pressed={depth === 2}
              onClick={() => changeDepth(2)}
            >
              {t('notesWorkspace.graph.depth2', { defaultValue: '2 度' })}
            </DsButton>
          </div>
        )}
        {hasDirectedCycle && (
          <span
            className="notes-graph-cycle-badge"
            data-testid="notes-graph-cycle-badge"
            role="status"
          >
            {t('notes:workspace.graphCycleDetected', { defaultValue: '检测到引用环路' })}
          </span>
        )}
        {hasNoterefEdges && (
          <div
            className="notes-graph-legend"
            data-notes-graph-legend
            role="note"
            aria-label={t('notesWorkspace.graph.legendLabel', { defaultValue: '边类型图例' })}
          >
            <span className="notes-graph-legend-item">
              <i className="notes-graph-legend-swatch is-wikilink" aria-hidden="true" />
              {t('notesWorkspace.graph.legendWikilink', { defaultValue: '双链' })}
            </span>
            <span className="notes-graph-legend-item">
              <i className="notes-graph-legend-swatch is-noteref" aria-hidden="true" />
              {t('notesWorkspace.graph.legendNoteref', { defaultValue: '引用' })}
            </span>
          </div>
        )}
      </div>

      {graphScope === 'global' && globalBackendError && !isGlobalFatalError && (
        <div
          className="notes-global-graph-error-banner"
          data-testid="notes-global-graph-error-banner"
          role="alert"
        >
          <span>{globalBackendError}</span>
          <DsButton variant="ghost" size="sm" onClick={refresh}>
            {t('notesWorkspace.backlinks.retry')}
          </DsButton>
        </div>
      )}

      <div
        className="notes-graph-body"
        data-state={hasCanvasGraph ? 'canvas' : 'message'}
        data-density={hasCanvasGraph ? graphDensity : undefined}
      >
        {graphScope === 'global' ? (
          globalNodes.length === 0 ? (
            <div className="notes-backlinks-panel-message">
              <Graph size={22} aria-hidden="true" />
              {t('notesWorkspace.graph.globalEmpty', { defaultValue: '当前知识库还没有笔记节点。' })}
            </div>
          ) : isGlobalInitialLoading ? (
            <div
              className="notes-global-graph-skeleton"
              data-testid="notes-global-graph-loading"
              role="status"
              aria-label={t('notesWorkspace.graph.loading', { defaultValue: '正在构建图谱…' })}
            >
              <div className="notes-global-graph-skeleton-bar" />
              <div className="notes-global-graph-skeleton-stage" aria-hidden="true">
                <i className="notes-global-graph-skeleton-node is-hub" />
                <i className="notes-global-graph-skeleton-node is-sat-1" />
                <i className="notes-global-graph-skeleton-node is-sat-2" />
                <i className="notes-global-graph-skeleton-node is-sat-3" />
              </div>
              <span className="notes-global-graph-skeleton-label">
                {t('notesWorkspace.graph.loading', { defaultValue: '正在构建图谱…' })}
              </span>
            </div>
          ) : isGlobalFatalError ? (
            <div className="notes-backlinks-panel-message notes-backlinks-panel-message-error" role="alert">
              <span>{globalBackendError}</span>
              <DsButton variant="ghost" size="sm" onClick={refresh}>
                {t('notesWorkspace.backlinks.retry')}
              </DsButton>
            </div>
          ) : (
            <Suspense
              fallback={(
                <div className="notes-graph-lazy-loading" aria-hidden="true">
                  <i /><i /><i />
                </div>
              )}
            >
              <NotesGlobalGraphCanvas
                nodes={globalNodes}
                edges={globalEdges}
                activeNoteId={activeNoteId}
                onOpenNode={(node) => void openGraphNode({ id: node.id, title: node.title }, true)}
                ariaLabel={t('notesWorkspace.graph.globalCanvasAria', {
                  defaultValue: '全库知识图谱',
                })}
              />
            </Suspense>
          )
        ) : !activeNote ? (
          <div className="notes-backlinks-panel-message">
            <Graph size={22} aria-hidden="true" />
            {t('notesWorkspace.graph.noActiveNote', { defaultValue: '选择一篇笔记以查看图谱。' })}
          </div>
        ) : loadState.status === 'loading' || loadState.status === 'idle' ? (
          <div className="notes-backlinks-panel-message" role="status">
            <CircleNotch className="notes-backlinks-panel-spinner" size={16} aria-hidden="true" />
            {t('notesWorkspace.graph.loading', { defaultValue: '正在构建图谱…' })}
          </div>
        ) : loadState.status === 'error' ? (
          <div className="notes-backlinks-panel-message notes-backlinks-panel-message-error" role="alert">
            <span>{loadState.message}</span>
            <DsButton variant="ghost" size="sm" onClick={refresh}>
              {t('notesWorkspace.backlinks.retry')}
            </DsButton>
          </div>
        ) : isEmptyGraph ? (
          <div className="notes-backlinks-panel-message">
            <Graph size={22} aria-hidden="true" />
            {t('notesWorkspace.graph.empty', { defaultValue: '本篇还没有任何链接，输入 [[ 即可创建双链。' })}
          </div>
        ) : (
          <Suspense
            fallback={(
              <div className="notes-graph-lazy-loading" aria-hidden="true">
                <i /><i /><i />
              </div>
            )}
          >
            <NotesLocalGraphView
              data={loadState.data}
              onOpenNode={(node) => void openGraphNode(node)}
              ariaLabel={t('notesWorkspace.graph.canvasAria', {
                defaultValue: '「{{title}}」的局部链接图',
                title: activeNote.name,
              })}
            />
          </Suspense>
        )}
      </div>

      {graphScope === 'local'
        && activeNote
        && loadState.status === 'ready'
        && (loadState.data.truncated || loadState.source === 'client') && (
          <p className="notes-graph-hint" role="status">
            {loadState.source === 'client'
              ? t('notesWorkspace.graph.clientFallback', {
                defaultValue: '图谱服务不可用，仅显示当前笔记的出链。',
              })
              : t('notesWorkspace.graph.truncated', {
                defaultValue: '连接较多，仅显示部分节点。',
              })}
          </p>
        )}
      {openError && <p className="notes-backlinks-panel-open-error" role="alert">{openError}</p>}
    </div>
  );
};

export default NotesGraphTab;
