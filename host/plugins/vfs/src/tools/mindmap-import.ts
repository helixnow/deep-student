/** builtin_resource_executor.rs:2791-2915,3720-3893,3935-4265. */
import * as path from '../../../../platform/util/path.ts';
import type { Context } from '@deepseek-ai/cordis';
import { toRfc3339 } from '../../../../platform/time/index.ts';
import { utf8Decode } from '../../../../platform/crypto/encoding.ts';
import { rustTrim } from '../../../../platform/util/portable.ts';
import { ZipReader, memoryZipSource } from '../../../../platform/zip/core/index.ts';
import { fs } from '../local-runtime.ts';
import type { ChatRetrievalScope } from '../../../chat/api.ts';
import type { VfsDatabase } from '../../api.ts';
import type { VfsFile, VfsMindMap, VfsReposService } from '../../../vfs-repos/api.ts';
import { sourceIdForResource } from '../../repository/resource-tools.ts';
import { parseSerdeJson } from '../../repository/json.ts';
import { createdEvent } from '../dstu-types.ts';
import { mindmapToDstuNode } from '../node-converters.ts';
import { emitDstuWatchEvent } from '../locations.ts';
import { fixMindmapContent, recordOf, valueString } from './mindmap-document.ts';
import {
  detectImportFormat,
  MAX_IMPORT_BYTES,
  newImportStats,
  parseOutline,
  parseXmindJson,
  readImportZipEntry,
  validateJsonNode,
  type ImportNode,
  type ImportStats,
} from './mindmap-import-formats.ts';
import { parseMm, parseMmapXml, parseOpml, parseXmindXml, type MindmapXmlParser } from './mindmap-import-xml.ts';
import type { ResourceToolContext } from './resource-executor.ts';
import { toolVfsDatabase, toolVfsRepos } from './tool-services.ts';

const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
export interface VirtualFilePolicy { isVirtualUri(path: string): boolean }

const MAX_TRACKED_IMPORT_SESSIONS = 256;
const MAX_TRACKED_IDS_PER_SESSION = 4096;
const sessionImportedResources = new Map<string, Set<string>>();

export function recordSessionImportedResourceIds(
  sessionId: string | null | undefined,
  ids: readonly (string | null | undefined)[],
): void {
  const normalizedSessionId = typeof sessionId === 'string' ? rustTrim(sessionId) : '';
  if (normalizedSessionId === '') return;
  let bucket = sessionImportedResources.get(normalizedSessionId);
  if (bucket === undefined) {
    if (sessionImportedResources.size >= MAX_TRACKED_IMPORT_SESSIONS) {
      const oldestKey = sessionImportedResources.keys().next().value;
      if (oldestKey !== undefined) sessionImportedResources.delete(oldestKey);
    }
    bucket = new Set<string>();
  } else {
    sessionImportedResources.delete(normalizedSessionId);
  }
  sessionImportedResources.set(normalizedSessionId, bucket);
  for (const raw of ids) {
    const id = typeof raw === 'string' ? rustTrim(raw) : '';
    if (id === '') continue;
    if (bucket.size >= MAX_TRACKED_IDS_PER_SESSION) {
      const oldestId = bucket.values().next().value;
      if (oldestId !== undefined) bucket.delete(oldestId);
    }
    bucket.add(id);
  }
}

export function isSessionImportedResource(
  sessionId: string | null | undefined,
  candidateIds: readonly string[],
): boolean {
  const normalizedSessionId = typeof sessionId === 'string' ? rustTrim(sessionId) : '';
  if (normalizedSessionId === '') return false;
  const bucket = sessionImportedResources.get(normalizedSessionId);
  if (bucket === undefined) return false;
  return candidateIds.some((id) => bucket.has(id));
}

function stage<T>(prefix: string, work: () => T): T {
  try { return work(); } catch (error) { throw new Error(`${prefix}: ${detail(error)}`); }
}

async function stageAsync<T>(prefix: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) { throw new Error(`${prefix}: ${detail(error)}`); }
}

function resolveFile(ctx: Context, raw: string): [VfsFile, string[]] {
  const id = rustTrim(raw), db = toolVfsDatabase(ctx).getConnSafe();
  let source: string;
  if (id.startsWith('file_') || id.startsWith('att_')) source = id;
  else if (id.startsWith('res_')) {
    const resource = stage(`Failed to resolve resource '${id}'`, () => toolVfsRepos(ctx).resources.getResource(db, id));
    if (resource === null) throw new Error(`Resource not found: ${id}`);
    if (resource.sourceId?.startsWith('file_') || resource.sourceId?.startsWith('att_')) source = resource.sourceId;
    else {
      const found = sourceIdForResource(db, 'files', id);
      if (found === null) throw new Error(`Resource '${id}' does not resolve to a file_/att_ attachment`);
      source = found;
    }
  } else {
    throw new Error(`Unsupported resource id '${id}': mindmap_import 仅支持 file_/att_ 附件或映射到文件的 res_ 资源`);
  }
  const file = stage(`Failed to query import file '${source}'`, () => toolVfsRepos(ctx).files.getFile(db, source));
  if (file === null || file.status !== 'active') throw new Error(`Import file not found: ${id}`);
  const ids = new Set([id, file.id]);
  if (file.resourceId) ids.add(file.resourceId);
  return [file, [...ids]];
}

function readPath(file: string): Uint8Array {
  const info = stage('Failed to read import file metadata', () => fs.statSync(file));
  if (info.size > MAX_IMPORT_BYTES) throw new Error('导入文件超过大小上限（32 MB）');
  return stage('Failed to read import file', () => fs.readFileSync(file));
}

function loadBytes(ctx: Context, file: VfsFile): Uint8Array {
  const database = toolVfsDatabase(ctx), blobs = toolVfsRepos(ctx).blobs;
  for (const hash of [file.blobHash, rustTrim(file.sha256) !== '' ? file.sha256 : undefined]) {
    if (hash === undefined) continue;
    const target = stage(`Failed to resolve import blob '${file.id}'`, () => blobs.getBlobPath(database.getConnSafe(), database.blobsDir(), hash));
    if (target !== null) return readPath(target);
  }
  const original = file.originalPath;
  const policy = ctx.get('virtualFilePolicy') as VirtualFilePolicy;
  if (original !== undefined && !policy.isVirtualUri(original)) {
    const traversal = original.split(path.sep).includes('..');
    let regular = false;
    try { regular = fs.statSync(original).isFile(); } catch { regular = false; }
    if (!traversal && regular) return readPath(original);
  }
  throw new Error(`Import file '${file.id}' has no readable VFS blob or original path`);
}

async function xmind(parser: MindmapXmlParser, bytes: Uint8Array, title: string, stats: ImportStats): Promise<[ImportNode, ImportNode[]]> {
  const archive = await stageAsync('无效的 .xmind 文件（zip 解包失败）', () => ZipReader.open(memoryZipSource(bytes)));
  const json = await readImportZipEntry(archive, 'content.json');
  if (json !== null) return parseXmindJson(json, title, stats);
  const xml = await readImportZipEntry(archive, 'content.xml');
  if (xml !== null) return parseXmindXml(parser, xml, title, stats);
  throw new Error('无效的 .xmind 文件：缺少 content.json 或 content.xml');
}

async function mmap(parser: MindmapXmlParser, bytes: Uint8Array, stats: ImportStats): Promise<ImportNode> {
  const archive = await stageAsync('无效的 .mmap 文件（zip 解包失败）', () => ZipReader.open(memoryZipSource(bytes)));
  const xml = await readImportZipEntry(archive, 'Document.xml');
  if (xml === null) throw new Error('无效的 .mmap 文件：缺少 Document.xml');
  return parseMmapXml(parser, xml, stats);
}

interface ResolvedMindmapSessionScope {
  spaceId: string | null;
  spaceRootFolderId: string | null;
  seedFolderIds: string[];
  pinnedResourceIds: string[];
}

function resolveMindmapSessionScope(
  ctx: ResourceToolContext,
  services: Context,
  sessionId: string,
): ResolvedMindmapSessionScope {
  const seedFolders = new Set<string>();
  const pinnedIds = new Set<string>();
  let spaceId: string | null = null;
  let spaceRootFolderId: string | null = null;

  const addFolder = (value: string | null | undefined) => {
    const trimmed = typeof value === 'string' ? rustTrim(value) : '';
    if (trimmed !== '' && trimmed.startsWith('fld_')) seedFolders.add(trimmed);
  };
  const addPinned = (value: string | null | undefined) => {
    const trimmed = typeof value === 'string' ? rustTrim(value) : '';
    if (trimmed !== '') {
      if (trimmed.startsWith('fld_')) seedFolders.add(trimmed);
      else pinnedIds.add(trimmed);
    }
  };

  if (ctx.study_context) {
    if (ctx.study_context.spaceId) spaceId = ctx.study_context.spaceId;
    if (ctx.study_context.rootFolderId) {
      spaceRootFolderId = ctx.study_context.rootFolderId;
      addFolder(ctx.study_context.rootFolderId);
    }
    for (const fid of ctx.study_context.folderIds ?? []) addFolder(fid);
  }

  const retrievalScope = services.get('chatRetrievalScope') as ChatRetrievalScope | undefined;
  if (ctx.chat_v2_db != null && sessionId !== '') {
    if (retrievalScope?.resolveTurnStudyContext) {
      try {
        const resolved = retrievalScope.resolveTurnStudyContext(ctx.chat_v2_db, sessionId);
        if (resolved.kind === 'resolved') {
          if (spaceId === null && resolved.value.spaceId) spaceId = resolved.value.spaceId;
          if (spaceRootFolderId === null && resolved.value.rootFolderId) {
            spaceRootFolderId = resolved.value.rootFolderId;
          }
          addFolder(resolved.value.rootFolderId);
          for (const fid of resolved.value.folderIds) addFolder(fid);
        } else if (resolved.reason !== 'session_not_found') {
          throw new Error(`学习空间上下文当前不可用（${resolved.reason}），已拒绝导入思维导图`);
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('学习空间上下文当前不可用')) {
          throw error;
        }
        services.logger('vfs.mindmap-import').debug(
          'resolveTurnStudyContext fallback for %s: %s',
          sessionId,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (retrievalScope) {
      const ragScope = retrievalScope.loadSessionRagScope(ctx.chat_v2_db, sessionId);
      if (ragScope !== null) {
        for (const id of ragScope) addPinned(id);
      }
    }
    try {
      const session = services.chatSession.getSession(sessionId);
      if (session?.groupId && rustTrim(session.groupId) !== '') {
        if (spaceId === null) spaceId = rustTrim(session.groupId);
      }
    } catch (error) {
      services.logger('vfs.mindmap-import').debug(
        'getSession fallback for %s: %s',
        sessionId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (spaceId !== null) {
    try {
      const vfsConn = toolVfsDatabase(services).getConnSafe();
      const profile = toolVfsRepos(services).studySpaces.getProfile(vfsConn, spaceId);
      if (profile !== null) {
        if (spaceRootFolderId === null && rustTrim(profile.rootFolderId) !== '') {
          spaceRootFolderId = rustTrim(profile.rootFolderId);
        }
        addFolder(profile.rootFolderId);
      }
    } catch (error) {
      services.logger('vfs.mindmap-import').debug(
        'StudySpace profile lookup skipped for %s: %s',
        spaceId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return {
    spaceId,
    spaceRootFolderId,
    seedFolderIds: [...seedFolders],
    pinnedResourceIds: [...pinnedIds],
  };
}

function isAuthorizedByStudySpace(
  services: Context,
  file: VfsFile,
  candidateIds: readonly string[],
  scope: ResolvedMindmapSessionScope,
): boolean {
  if (candidateIds.some((id) => scope.pinnedResourceIds.includes(id))) return true;
  const vfsConn = toolVfsDatabase(services).getConnSafe();
  const repos = toolVfsRepos(services);
  if (scope.spaceId !== null) {
    const spaceMounts = repos.studySpaces.listMounts(vfsConn, { spaceId: scope.spaceId });
    for (const mount of spaceMounts) {
      if (mount.itemType !== 'folder' && candidateIds.includes(mount.itemId)) return true;
      if (mount.itemType === 'folder') {
        const mountedTree = repos.folders.getFolderIdsRecursive(vfsConn, mount.itemId);
        const fileItem = repos.folders.getFolderItemByItemId(vfsConn, 'file', file.id)
          ?? repos.folders.getFolderItemByItemId(vfsConn, 'image', file.id);
        if (fileItem?.folderId && mountedTree.includes(fileItem.folderId)) return true;
      }
    }
  }
  if (scope.seedFolderIds.length === 0) return false;
  const mountScope = repos.studySpaces.resolveMountScopeForFolders(vfsConn, scope.seedFolderIds);
  if (candidateIds.some((id) => mountScope.mountedResourceIds.includes(id))) return true;
  if (mountScope.mountedItemKeys.has(`file:${file.id}`) || mountScope.mountedItemKeys.has(`image:${file.id}`)) {
    return true;
  }
  const folderItem = repos.folders.getFolderItemByItemId(vfsConn, 'file', file.id)
    ?? repos.folders.getFolderItemByItemId(vfsConn, 'image', file.id);
  if (folderItem?.folderId && mountScope.effectiveFolderIds.includes(folderItem.folderId)) {
    return true;
  }
  return false;
}

function normalizeMindmapSemanticKey(content: string): string | null {
  try {
    const parsed = recordOf(parseSerdeJson(content));
    if (parsed === null || !Object.hasOwn(parsed, 'root')) return null;
    const associations = Array.isArray(parsed.associations) ? parsed.associations : [];
    return JSON.stringify({ root: parsed.root, associations });
  } catch {
    return null;
  }
}

export interface MindmapBytesImportDeps {
  database: VfsDatabase;
  repos: VfsReposService;
  log: Context['logger'];
  emit?: (event: string, payload: unknown) => void;
}

export interface MindmapBytesImportOptions {
  bytes: Uint8Array;
  fileName: string;
  customTitle?: string;
  folderId: string | null;
  deduplicateInFolder?: boolean;
}

export interface MindmapBytesImportOutcome {
  mindmap: VfsMindMap;
  reused: boolean;
  format: string;
  stats: ImportStats;
  associationCount: number;
  versionId: string | null;
}

export async function importMindmapBytesToFolder(
  deps: MindmapBytesImportDeps,
  parser: MindmapXmlParser,
  options: MindmapBytesImportOptions,
): Promise<MindmapBytesImportOutcome> {
  const { bytes, fileName, folderId } = options;
  if (bytes.length > MAX_IMPORT_BYTES) {
    throw new Error('导入文件超过大小上限（32 MB）');
  }
  const customTitle = rustTrim(options.customTitle ?? '');
  const dot = fileName.lastIndexOf('.');
  const stem = dot < 0 ? '' : fileName.slice(0, dot);
  const fallback = rustTrim(stem) !== '' ? stem : fileName;
  const detected = detectImportFormat(fileName, bytes);
  const text = () => utf8Decode(bytes);
  let stats = newImportStats();
  let root: ImportNode;
  let associations: ImportNode[] = [];
  let format = detected;

  switch (detected) {
    case 'xmind':
      [root, associations] = await xmind(parser, bytes, fallback, stats);
      break;
    case 'mmap':
      root = await mmap(parser, bytes, stats);
      break;
    case 'zip': {
      try {
        [root, associations] = await xmind(parser, bytes, fallback, stats);
        format = 'xmind';
      } catch (error) {
        stats = newImportStats();
        try {
          root = await mmap(parser, bytes, stats);
          format = 'mmap';
        } catch (other) {
          throw new Error(`无法识别的 zip 导图文件。.xmind 解析: ${detail(error)}；.mmap 解析: ${detail(other)}`);
        }
      }
      break;
    }
    case 'opml':
      root = parseOpml(parser, text(), fallback, stats);
      break;
    case 'mm':
      [root, associations] = parseMm(parser, text(), fallback, stats);
      break;
    case 'json': {
      const parsed = stage('无效的导图 JSON', () => parseSerdeJson(text()));
      const doc = recordOf(parsed);
      if (doc === null || !Object.hasOwn(doc, 'root')) throw new Error('无效的导图 JSON：缺少 root 字段');
      const value = structuredClone(doc.root);
      validateJsonNode(value, 0, stats, { value: 0 });
      root = value as ImportNode;
      associations = Array.isArray(doc.associations) ? structuredClone(doc.associations) as ImportNode[] : [];
      break;
    }
    default:
      root = parseOutline(text(), fallback, stats);
      format = detected === 'text' ? 'text' : 'markdown';
  }

  const title = customTitle || rustTrim(valueString(root.text) ?? '') || fallback;
  const doc = {
    version: '1.0',
    root,
    meta: { createdAt: toRfc3339() },
    ...(associations.length === 0 ? {} : { associations }),
  };
  const content = fixMindmapContent(JSON.stringify(doc), deps.log);
  let associationCount = 0;
  try {
    const assoc = recordOf(parseSerdeJson(content))?.associations;
    associationCount = Array.isArray(assoc) ? assoc.length : 0;
  } catch {
    associationCount = 0;
  }

  const repo = deps.repos.mindmaps;
  const db = deps.database.getConnSafe();

  if (options.deduplicateInFolder === true && folderId !== null) {
    const semanticKey = normalizeMindmapSemanticKey(content);
    if (semanticKey !== null) {
      const existingList = repo.listMindmapsByFolder(db, folderId, 200, 0);
      for (const candidate of existingList) {
        if (candidate.title !== title) continue;
        const candidateContent = repo.getMindmapContent(db, candidate.id);
        if (candidateContent !== null && normalizeMindmapSemanticKey(candidateContent) === semanticKey) {
          return {
            mindmap: candidate,
            reused: true,
            format,
            stats,
            associationCount,
            versionId: null,
          };
        }
      }
    }
  }

  const mindmap = stage('Failed to create mindmap from import', () =>
    repo.createMindmapInFolder(db, { title, description: null, content, defaultView: 'mindmap', theme: null }, folderId),
  );
  const node = mindmapToDstuNode(mindmap);
  emitDstuWatchEvent(
    { database: deps.database, log: deps.log, emit: deps.emit },
    createdEvent(node.path, node),
  );
  let initial: string | null;
  try { initial = repo.getMindmapContent(db, mindmap.id); } catch { initial = null; }
  let versionId: string | null = null;
  if (initial !== null) {
    try {
      versionId = repo.createVersion(db, mindmap.id, initial, mindmap.title, null, 'chat_create').versionId;
    } catch (error) {
      deps.log.warn('[BuiltinResourceExecutor] Failed to create initial version for imported mindmap %s: %s', mindmap.id, detail(error));
    }
  }

  return {
    mindmap,
    reused: false,
    format,
    stats,
    associationCount,
    versionId,
  };
}

export async function importToolMindmap(
  ctx: ResourceToolContext,
  args: Record<string, unknown>,
  parser: MindmapXmlParser,
  turnScope?: import('./resource-scope.ts').ResolvedResourceTurnScope,
): Promise<Record<string, unknown>> {
  const services = ctx.services;
  if (!services.get('vfsDatabase')) throw new Error('VFS database not available');
  const { enforceScopedTargetFolder, isHiddenResourceTitle, resolveResourceTurnScope } = await import('./resource-scope.ts');
  const effectiveTurnScope = turnScope ?? resolveResourceTurnScope(ctx);
  const rawId = rustTrim(valueString(Object.hasOwn(args, 'resourceId') ? args.resourceId : args.resource_id) ?? '');
  if (rawId === '') {
    throw new Error("Missing required parameter 'resourceId'. 请传入当前会话附件或当前学习空间内的思维导图资源 ID（file_/att_/res_）。");
  }
  const customTitle = rustTrim(valueString(args.title) ?? '');
  if (customTitle !== '' && isHiddenResourceTitle(customTitle)) {
    throw new Error('思维导图标题不允许使用系统保留前缀后缀（__*__）。');
  }
  const rawFolder = valueString(Object.hasOwn(args, 'targetFolderId') ? args.targetFolderId : args.folder_id);
  const requestedFolder = rawFolder === undefined || rawFolder === null || rustTrim(rawFolder) === '' || rustTrim(rawFolder) === 'root'
    ? null
    : rustTrim(rawFolder);

  const start = performance.now();
  const [file, ids] = resolveFile(services, rawId);
  const vfsDb = toolVfsDatabase(services).getConnSafe();
  if (isHiddenResourceTitle(file.fileName)) {
    throw new Error(`Resource '${rawId}' is reserved for system data.`);
  }
  if (ctx.chat_v2_db == null) throw new Error('Chat database not available for import resource ownership check');
  stage('Failed to open chat database', () => ctx.chat_v2_db!.getConnSafe());

  const sessionId = rustTrim(ctx.session_id ?? '');
  const messages = stage('Failed to load session messages', () => services.chatSession.getSessionMessages(sessionId));
  const ownedByMessage = [...messages].reverse().some((message) =>
    message._meta?.contextSnapshot?.userRefs?.some((ref) => ids.includes(ref.resourceId)),
  );
  const ownedBySessionImport = isSessionImportedResource(sessionId, ids);
  const scope = resolveMindmapSessionScope(ctx, services, sessionId);
  const ownedByStudySpace = !ownedByMessage && !ownedBySessionImport && isAuthorizedByStudySpace(services, file, ids, scope);

  if (!ownedByMessage && !ownedBySessionImport && !ownedByStudySpace) {
    throw new Error(
      `Resource '${rawId}' is not available in the current chat session or Study Space. 只能导入当前会话上下文中的附件、本会话刚导入的目录文件或当前学习空间（含跨空间挂载）内的导图文件。`,
    );
  }

  const foldersRepo = toolVfsRepos(services).folders;
  const effectiveFolder = enforceScopedTargetFolder(requestedFolder ?? scope.spaceRootFolderId ?? null, effectiveTurnScope);
  if (effectiveFolder !== null) {
    if (!foldersRepo.folderExists(vfsDb, effectiveFolder)) {
      throw new Error(`Target folder not found: ${effectiveFolder}`);
    }
    if (requestedFolder !== null && scope.spaceRootFolderId !== null) {
      const allowedFolders = foldersRepo.getFolderIdsRecursive(vfsDb, scope.spaceRootFolderId);
      if (!allowedFolders.includes(requestedFolder)) {
        throw new Error(
          `Target folder '${requestedFolder}' is outside the current Study Space root folder '${scope.spaceRootFolderId}'.`,
        );
      }
    }
  }

  const bytes = loadBytes(services, file);
  const outcome = await importMindmapBytesToFolder(
    {
      database: toolVfsDatabase(services),
      repos: toolVfsRepos(services),
      log: services.logger,
      emit: (name, payload) => services.backendEvents.emit(name, payload),
    },
    parser,
    {
      bytes,
      fileName: file.fileName,
      customTitle,
      folderId: effectiveFolder,
    },
  );

  const { mindmap, format, stats, associationCount, versionId } = outcome;
  services.logger.info(
    '[BuiltinResourceExecutor] mindmap_import: resource=%s, format=%s, nodes=%d, associations=%d',
    rawId,
    format,
    stats.nodeCount,
    associationCount,
  );
  const durationMs = Math.floor(performance.now() - start);
  services.logger.info('[BuiltinResourceExecutor] mindmap_import completed: id=%s in %dms', mindmap.id, durationMs);

  return {
    success: true,
    mindmap: {
      id: mindmap.id,
      title: mindmap.title,
      description: mindmap.description ?? null,
      defaultView: mindmap.defaultView,
      theme: mindmap.theme ?? null,
      createdAt: mindmap.createdAt,
      updatedAt: mindmap.updatedAt,
    },
    importStats: {
      format,
      sourceFileName: file.fileName,
      nodeCount: stats.nodeCount,
      associationCount,
      droppedImages: stats.droppedImages,
      droppedSummaries: stats.droppedSummaries,
      droppedBoundaries: stats.droppedBoundaries,
      droppedHyperlinks: stats.droppedHyperlinks,
    },
    notice: '样式/主题/图片等信息不导入；请根据 importStats 如实向用户汇报被忽略的内容。',
    durationMs,
    ...(versionId === null
      ? {}
      : {
          versionId,
          citation: `[思维导图:${versionId}:${mindmap.title}]`,
          hint: '请在回复中使用上方 citation 字段的引用文本，让用户可以点击查看导图。回答聚焦某个具体节点时，在 ID 后紧跟 #节点文字（如 [思维导图:mv_xxx#AllReduce 同步梯度:标题]），点击后会直接定位并高亮该节点；节点文字中不要出现半角冒号。',
        }),
  };
}
