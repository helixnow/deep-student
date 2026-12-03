import type { Context } from '@deepseek-ai/cordis';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { SendOptions } from '../../../../contracts/ipc/generated/_shared.ts';
import {
  getGroupWithConn,
  getSessionWithConn,
  type CompanionDescriptor,
  type TurnStudyContext,
} from '../../chat/api.ts';
import type {} from '../../notes/api.ts';
import type {} from '../../vfs/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type { PipelineContext } from './pipeline-context.ts';
import {
  CanvasNoteInfo,
  MAX_MINDMAP_ANCESTRY_DEPTH,
  MAX_MINDMAP_NODE_TEXT_CHARS,
  MAX_MINDMAP_OUTLINE_LINES,
  truncateContent,
  type CompanionMindmapNodeContext,
} from './prompt-builder.ts';

type SendOptionsWithCompanion = SendOptions & {
  companion?: CompanionDescriptor | null;
};

interface ParsedMindmapNode {
  readonly id: string;
  readonly text: string;
  readonly note: string | null;
  readonly children: readonly ParsedMindmapNode[];
}

interface ParsedMindmapSummary {
  readonly nodeCount: number;
  readonly outlineLines: readonly string[];
  readonly selectedNode: CompanionMindmapNodeContext | null;
}

const MAX_COMPANION_CACHE_ENTRIES = 32;
const MAX_MINDMAP_WALK_DEPTH = 100;
const MAX_MINDMAP_WALK_NODES = 10_000;

const companionSnapshotCache = new Map<string, CanvasNoteInfo | null>();

function rememberCompanionSnapshot(key: string | null, value: CanvasNoteInfo | null): CanvasNoteInfo | null {
  if (key === null) return value;
  if (companionSnapshotCache.has(key)) {
    companionSnapshotCache.delete(key);
  } else if (companionSnapshotCache.size >= MAX_COMPANION_CACHE_ENTRIES) {
    const oldest = companionSnapshotCache.keys().next().value;
    if (oldest !== undefined) {
      companionSnapshotCache.delete(oldest);
    }
  }
  companionSnapshotCache.set(key, value);
  return value;
}

export function clearCompanionSnapshotCache(): void {
  companionSnapshotCache.clear();
}

export function normalizeSendCompanionOptions(options: SendOptions | undefined): CompanionDescriptor | null {
  if (!options) return null;
  const typed = options as SendOptionsWithCompanion;
  const raw = typed.companion;
  if (raw !== undefined && raw !== null) {
    if (raw.kind !== 'note' && raw.kind !== 'mindmap') {
      typed.companion = null;
      options.canvasNoteId = undefined;
      return null;
    }
    const cleanId = typeof raw.id === 'string' ? rustTrim(raw.id) : '';
    if (cleanId === '') {
      typed.companion = null;
      options.canvasNoteId = undefined;
      return null;
    }
    const normalized: CompanionDescriptor = {
      kind: raw.kind,
      id: cleanId,
      ...(typeof raw.selectedNodeId === 'string' && rustTrim(raw.selectedNodeId) !== ''
        ? { selectedNodeId: rustTrim(raw.selectedNodeId) }
        : {}),
      ...(typeof raw.revision === 'string' && rustTrim(raw.revision) !== ''
        ? { revision: rustTrim(raw.revision) }
        : {}),
      ...(typeof raw.dirty === 'boolean' ? { dirty: raw.dirty } : {}),
      ...(typeof raw.selectionText === 'string' && rustTrim(raw.selectionText) !== ''
        ? { selectionText: rustTrim(raw.selectionText) }
        : {}),
    };
    typed.companion = normalized;
    options.canvasNoteId = normalized.kind === 'note' ? normalized.id : undefined;
    return normalized;
  }

  const fallbackNoteId = typeof options.canvasNoteId === 'string' ? rustTrim(options.canvasNoteId) : '';
  if (fallbackNoteId !== '') {
    return { kind: 'note', id: fallbackNoteId };
  }
  return null;
}

function buildCompanionCacheKey(execution: PipelineContext, descriptor: CompanionDescriptor): string | null {
  const assistantId = rustTrim(execution.assistantMessageId);
  const sessionId = rustTrim(execution.sessionId);
  if (assistantId === '' || sessionId === '') return null;
  return [
    sessionId,
    assistantId,
    descriptor.kind,
    descriptor.id,
    descriptor.selectedNodeId ?? '',
    descriptor.revision ?? '',
    descriptor.dirty === true ? '1' : '0',
    descriptor.selectionText ?? '',
  ].join('\0');
}

interface EffectiveStudyBoundary {
  readonly restricted: boolean;
  readonly denied: boolean;
  readonly spaceId: string | null;
  readonly seedFolderIds: readonly string[];
  readonly pinnedIds: ReadonlySet<string>;
}

function resolveStudyBoundary(
  ctx: Context,
  execution: PipelineContext,
  vfsConn: SqlExecutor,
  vfsRepo: VfsReposService,
): EffectiveStudyBoundary {
  const pinnedIds = new Set<string>();
  for (const id of execution.options.groupPinnedResourceIds ?? []) {
    if (typeof id === 'string' && rustTrim(id) !== '') pinnedIds.add(rustTrim(id));
  }
  for (const ref of execution.userContextRefs) {
    if (typeof ref.resourceId === 'string' && rustTrim(ref.resourceId) !== '') {
      pinnedIds.add(rustTrim(ref.resourceId));
    }
  }

  const chatSession = ctx.get('chatSession');
  const scopeService = ctx.get('chatRetrievalScope');

  if (chatSession && scopeService && typeof scopeService.resolveTurnStudyContext === 'function') {
    let resolution: ReturnType<NonNullable<typeof scopeService.resolveTurnStudyContext>>;
    try {
      resolution = scopeService.resolveTurnStudyContext(chatSession.database, execution.sessionId);
    } catch (error) {
      ctx.logger.warn(
        `[ChatV2::companion] resolveTurnStudyContext failed for session=${execution.sessionId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      return { restricted: true, denied: true, spaceId: null, seedFolderIds: [], pinnedIds };
    }
    if (resolution.kind === 'unavailable') {
      ctx.logger.info(
        `[ChatV2::companion] TurnStudyContext unavailable for session=${execution.sessionId} (${resolution.reason}); skipping companion`,
      );
      return { restricted: true, denied: true, spaceId: null, seedFolderIds: [], pinnedIds };
    }
    const turnCtx: TurnStudyContext = resolution.value;
    if (turnCtx.spaceId !== null) {
      try {
        const group = getGroupWithConn(chatSession.database.getConnSafe(), turnCtx.spaceId);
        for (const id of group?.pinnedResourceIds ?? []) {
          if (typeof id === 'string' && rustTrim(id) !== '') pinnedIds.add(rustTrim(id));
        }
      } catch (error) {
        ctx.logger.debug(
          `[ChatV2::companion] Optional group pinned lookup skipped for space=${turnCtx.spaceId}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const seedFolderIds = [
      ...(turnCtx.rootFolderId !== null && rustTrim(turnCtx.rootFolderId) !== '' ? [rustTrim(turnCtx.rootFolderId)] : []),
      ...turnCtx.folderIds.filter(id => typeof id === 'string' && rustTrim(id) !== ''),
    ];
    const restricted = turnCtx.spaceId !== null || seedFolderIds.length > 0;
    return {
      restricted,
      denied: false,
      spaceId: turnCtx.spaceId,
      seedFolderIds: [...new Set(seedFolderIds)],
      pinnedIds,
    };
  }

  // Standalone fallback when WP-1's `resolveTurnStudyContext` is not installed yet.
  let spaceId: string | null = typeof execution.options.groupId === 'string' && rustTrim(execution.options.groupId) !== ''
    ? rustTrim(execution.options.groupId)
    : null;
  const seedFolderIds: string[] = [];

  if (chatSession) {
    try {
      const chatConn = chatSession.database.getConnSafe();
      const session = getSessionWithConn(chatConn, execution.sessionId);
      if (session?.groupId !== undefined && session.groupId !== null && rustTrim(session.groupId) !== '') {
        spaceId = rustTrim(session.groupId);
      }
      if (spaceId !== null) {
        const group = getGroupWithConn(chatConn, spaceId);
        if (group?.rootFolderId !== undefined && group.rootFolderId !== null && rustTrim(group.rootFolderId) !== '') {
          seedFolderIds.push(rustTrim(group.rootFolderId));
        }
        for (const id of group?.pinnedResourceIds ?? []) {
          if (typeof id === 'string' && rustTrim(id) !== '') pinnedIds.add(rustTrim(id));
        }
      }
    } catch (error) {
      ctx.logger.debug(
        `[ChatV2::companion] Session group fallback lookup skipped for session=${execution.sessionId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (scopeService && typeof scopeService.loadSessionRagScope === 'function') {
      try {
        const ragFolders = scopeService.loadSessionRagScope(chatSession.database, execution.sessionId);
        if (Array.isArray(ragFolders)) {
          for (const folderId of ragFolders) {
            if (typeof folderId === 'string' && rustTrim(folderId) !== '') {
              seedFolderIds.push(rustTrim(folderId));
            }
          }
        }
      } catch (error) {
        ctx.logger.debug(
          `[ChatV2::companion] loadSessionRagScope fallback skipped for session=${execution.sessionId}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (spaceId !== null && typeof vfsRepo.studySpaces?.getProfile === 'function') {
    try {
      const profile = vfsRepo.studySpaces.getProfile(vfsConn, spaceId);
      if (profile?.rootFolderId && rustTrim(profile.rootFolderId) !== '') {
        seedFolderIds.push(rustTrim(profile.rootFolderId));
      }
    } catch (error) {
      ctx.logger.debug(
        `[ChatV2::companion] studySpaces.getProfile fallback skipped for space=${spaceId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const dedupedSeeds = [...new Set(seedFolderIds)];
  return {
    restricted: dedupedSeeds.length > 0,
    denied: false,
    spaceId,
    seedFolderIds: dedupedSeeds,
    pinnedIds,
  };
}

function isEntityAuthorizedInBoundary(
  ctx: Context,
  vfsConn: SqlExecutor,
  vfsRepo: VfsReposService,
  boundary: EffectiveStudyBoundary,
  itemKind: 'note' | 'mindmap',
  itemId: string,
  resourceId: string | undefined,
  folderId: string | null,
): boolean {
  if (boundary.denied) return false;
  if (!boundary.restricted) return true;

  if (boundary.pinnedIds.has(itemId) || (resourceId !== undefined && boundary.pinnedIds.has(resourceId))) {
    return true;
  }

  const expandedFolders = new Set<string>();
  for (const seed of boundary.seedFolderIds) {
    expandedFolders.add(seed);
    if (typeof vfsRepo.folders?.getFolderIdsRecursive === 'function') {
      try {
        for (const subId of vfsRepo.folders.getFolderIdsRecursive(vfsConn, seed)) {
          expandedFolders.add(subId);
        }
      } catch (error) {
        ctx.logger.debug(
          `[ChatV2::companion] getFolderIdsRecursive failed for folder=${seed}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (expandedFolders.size > 0 && typeof vfsRepo.studySpaces?.resolveMountScopeForFolders === 'function') {
    try {
      const mountScope = vfsRepo.studySpaces.resolveMountScopeForFolders(vfsConn, [...expandedFolders]);
      for (const effId of mountScope.effectiveFolderIds) {
        expandedFolders.add(effId);
      }
      if (mountScope.mountedItemKeys.has(`${itemKind}:${itemId}`)) {
        return true;
      }
      if (resourceId !== undefined && mountScope.mountedResourceIds.includes(resourceId)) {
        return true;
      }
    } catch (error) {
      ctx.logger.debug(
        `[ChatV2::companion] resolveMountScopeForFolders failed: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (boundary.spaceId !== null && typeof vfsRepo.studySpaces?.listMounts === 'function') {
    try {
      const directMounts = vfsRepo.studySpaces.listMounts(vfsConn, {
        spaceId: boundary.spaceId,
        itemType: itemKind,
        itemId,
      });
      if (directMounts.length > 0) {
        return true;
      }
    } catch (error) {
      ctx.logger.debug(
        `[ChatV2::companion] listMounts check failed for space=${boundary.spaceId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return folderId !== null && expandedFolders.has(folderId);
}

function parseMindmapNode(raw: unknown, depth: number, counter: { count: number }): ParsedMindmapNode | null {
  if (
    depth > MAX_MINDMAP_WALK_DEPTH
    || counter.count >= MAX_MINDMAP_WALK_NODES
    || raw === null
    || typeof raw !== 'object'
    || Array.isArray(raw)
  ) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && rustTrim(obj.id) !== '' ? rustTrim(obj.id) : `node_${counter.count + 1}`;
  const text = typeof obj.text === 'string' ? rustTrim(obj.text).replaceAll(/\s+/g, ' ') : '';
  const noteText = typeof obj.note === 'string' && rustTrim(obj.note) !== ''
    ? rustTrim(obj.note)
    : typeof obj.cardNote === 'string' && rustTrim(obj.cardNote) !== ''
      ? rustTrim(obj.cardNote)
      : null;
  counter.count += 1;

  const rawChildren = Array.isArray(obj.children) ? obj.children : [];
  const children: ParsedMindmapNode[] = [];
  for (const child of rawChildren) {
    if (counter.count >= MAX_MINDMAP_WALK_NODES) break;
    const parsedChild = parseMindmapNode(child, depth + 1, counter);
    if (parsedChild !== null) children.push(parsedChild);
  }
  return { id, text, note: noteText, children };
}

function summarizeMindmapContent(rawContent: string, selectedNodeId?: string | null): ParsedMindmapSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const rootRaw = (parsed as Record<string, unknown>).root;
  const counter = { count: 0 };
  const root = parseMindmapNode(rootRaw, 0, counter);
  if (root === null) {
    return null;
  }

  const outlineLines: string[] = [];
  let selectedNode: CompanionMindmapNodeContext | null = null;
  const wantedNodeId = selectedNodeId !== undefined && selectedNodeId !== null && rustTrim(selectedNodeId) !== ''
    ? rustTrim(selectedNodeId)
    : null;

  const walk = (
    node: ParsedMindmapNode,
    depth: number,
    ancestry: readonly { readonly id: string; readonly text: string }[],
  ): void => {
    if (outlineLines.length < MAX_MINDMAP_OUTLINE_LINES) {
      const indent = '  '.repeat(Math.min(depth, 6));
      const label = node.text !== ''
        ? truncateContent(node.text, MAX_MINDMAP_NODE_TEXT_CHARS)
        : '（未命名节点）';
      outlineLines.push(`${indent}- [${node.id}] ${label}`);
    }
    if (wantedNodeId !== null && selectedNode === null && node.id === wantedNodeId) {
      const boundedAncestry = ancestry.length <= MAX_MINDMAP_ANCESTRY_DEPTH
        ? ancestry
        : [ancestry[0]!, ...ancestry.slice(-(MAX_MINDMAP_ANCESTRY_DEPTH - 1))];
      selectedNode = {
        id: node.id,
        text: node.text !== '' ? node.text : '（未命名节点）',
        note: node.note,
        ancestry: boundedAncestry,
      };
    }
    const nextAncestry = [...ancestry, { id: node.id, text: node.text !== '' ? node.text : '（未命名节点）' }];
    for (const child of node.children) {
      walk(child, depth + 1, nextAncestry);
    }
  };

  walk(root, 0, []);
  if (counter.count > outlineLines.length) {
    if (outlineLines.length >= MAX_MINDMAP_OUTLINE_LINES) {
      outlineLines[MAX_MINDMAP_OUTLINE_LINES - 1] = `…（共 ${counter.count} 个节点，其余已省略）`;
    } else {
      outlineLines.push(`…（共 ${counter.count} 个节点，其余已省略）`);
    }
  }

  return {
    nodeCount: counter.count,
    outlineLines,
    selectedNode,
  };
}

/**
 * Resolves the optional split-screen companion (`<canvas_note>` or `<companion_mindmap>`)
 * attached to `turnVolatile` on the current user message while keeping `stableSystem` byte-identical.
 */
export async function resolveCompanionPromptBlock(
  ctx: Context,
  execution: PipelineContext,
): Promise<CanvasNoteInfo | null> {
  const descriptor = normalizeSendCompanionOptions(execution.options);
  if (descriptor === null) {
    return null;
  }

  const cacheKey = buildCompanionCacheKey(execution, descriptor);
  if (cacheKey !== null && companionSnapshotCache.has(cacheKey)) {
    const cached = companionSnapshotCache.get(cacheKey) ?? null;
    if (cached === null || cached.kind !== 'note') {
      execution.options.canvasNoteId = undefined;
    }
    return cached;
  }

  const vfs = ctx.get('vfs');
  const vfsRepo = ctx.get('vfsRepo');
  if (!vfs || !vfsRepo) {
    execution.options.canvasNoteId = undefined;
    return rememberCompanionSnapshot(cacheKey, null);
  }

  let vfsConn: SqlExecutor;
  try {
    vfsConn = vfs.database.getConnSafe();
  } catch (error) {
    ctx.logger.warn(
      `[ChatV2::companion] VFS database unavailable for session=${execution.sessionId}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
    execution.options.canvasNoteId = undefined;
    return rememberCompanionSnapshot(cacheKey, null);
  }

  const boundary = resolveStudyBoundary(ctx, execution, vfsConn, vfsRepo);
  if (boundary.denied) {
    execution.options.canvasNoteId = undefined;
    return rememberCompanionSnapshot(cacheKey, null);
  }

  if (descriptor.kind === 'note') {
    const notesSvc = ctx.get('notes');
    if (!notesSvc) {
      execution.options.canvasNoteId = undefined;
      return rememberCompanionSnapshot(cacheKey, null);
    }

    let loaded: ReturnType<typeof notesSvc.repository.getNoteWithContent>;
    try {
      loaded = notesSvc.repository.getNoteWithContent(descriptor.id, vfsConn);
    } catch (error) {
      ctx.logger.warn(
        `[ChatV2::companion] Failed to read companion note id=${descriptor.id}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      execution.options.canvasNoteId = undefined;
      return rememberCompanionSnapshot(cacheKey, null);
    }
    if (loaded === null) {
      execution.options.canvasNoteId = undefined;
      return rememberCompanionSnapshot(cacheKey, null);
    }

    const [note, content] = loaded;
    let folderId: string | null = null;
    try {
      folderId = notesSvc.repository.getNoteLocation(note.id, vfsConn)?.folderId
        ?? vfsRepo.folders?.getFolderItemByItemId?.(vfsConn, 'note', note.id)?.folderId
        ?? null;
    } catch (error) {
      ctx.logger.debug(
        `[ChatV2::companion] Note location lookup skipped for note=${note.id}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!isEntityAuthorizedInBoundary(ctx, vfsConn, vfsRepo, boundary, 'note', note.id, note.resourceId, folderId)) {
      ctx.logger.info(
        `[ChatV2::companion] Rejected out-of-scope companion note id=${note.id} for session=${execution.sessionId}`,
      );
      execution.options.canvasNoteId = undefined;
      return rememberCompanionSnapshot(cacheKey, null);
    }

    const info = new CanvasNoteInfo(note.id, note.title, content, {
      kind: 'note',
      revision: note.updatedAt,
      dirty: descriptor.dirty === true,
      selectionText: descriptor.selectionText ?? null,
    });
    return rememberCompanionSnapshot(cacheKey, info);
  }

  // descriptor.kind === 'mindmap'
  execution.options.canvasNoteId = undefined;
  if (!vfsRepo.mindmaps) {
    return rememberCompanionSnapshot(cacheKey, null);
  }

  let mindmap: ReturnType<typeof vfsRepo.mindmaps.getMindmap>;
  let rawContent: string | null;
  try {
    mindmap = vfsRepo.mindmaps.getMindmap(vfsConn, descriptor.id);
    if (mindmap === null || mindmap.deletedAt !== undefined) {
      return rememberCompanionSnapshot(cacheKey, null);
    }
    rawContent = vfsRepo.mindmaps.getMindmapContent(vfsConn, descriptor.id);
  } catch (error) {
    ctx.logger.warn(
      `[ChatV2::companion] Failed to read companion mindmap id=${descriptor.id}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
    return rememberCompanionSnapshot(cacheKey, null);
  }
  if (rawContent === null) {
    return rememberCompanionSnapshot(cacheKey, null);
  }

  let folderId: string | null = null;
  try {
    folderId = vfsRepo.folders?.getFolderItemByItemId?.(vfsConn, 'mindmap', mindmap.id)?.folderId ?? null;
  } catch (error) {
    ctx.logger.debug(
      `[ChatV2::companion] Mindmap location lookup skipped for mindmap=${mindmap.id}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isEntityAuthorizedInBoundary(ctx, vfsConn, vfsRepo, boundary, 'mindmap', mindmap.id, mindmap.resourceId, folderId)) {
    ctx.logger.info(
      `[ChatV2::companion] Rejected out-of-scope companion mindmap id=${mindmap.id} for session=${execution.sessionId}`,
    );
    return rememberCompanionSnapshot(cacheKey, null);
  }

  const parsed = summarizeMindmapContent(rawContent, descriptor.selectedNodeId);
  if (parsed === null) {
    ctx.logger.warn(`[ChatV2::companion] Malformed JSON content in companion mindmap id=${mindmap.id}`);
    return rememberCompanionSnapshot(cacheKey, null);
  }

  const info = new CanvasNoteInfo(mindmap.id, mindmap.title, rawContent, {
    kind: 'mindmap',
    revision: mindmap.updatedAt,
    dirty: descriptor.dirty === true,
    selectionText: descriptor.selectionText ?? null,
    nodeCount: parsed.nodeCount,
    selectedNode: parsed.selectedNode,
    outlineLines: parsed.outlineLines,
  });
  return rememberCompanionSnapshot(cacheKey, info);
}
