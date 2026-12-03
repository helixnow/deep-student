/**
 * Portable Agent tool executor and shared service entry for Bilibili lecture links:
 * - `builtin-media_bilibili_probe` (`low` sensitivity, `read_only`)
 * - `builtin-media_bilibili_add` (`medium` sensitivity, `serial`)
 *
 * Zero Node runtime imports: shared across desktop (`register-bilibili.ts`) and mobile (`register-mobile-bilibili.ts`).
 */
import { stripToolNamespace } from '../../../agent-skills/portable.ts';
import { rustTrim } from '../../../../platform/util/portable.ts';
import type {
  ExecutionContext,
  ToolCall,
  ToolConcurrency,
  ToolExecutor,
  ToolResultInfo,
} from '../../../chat/api.ts';
import {
  attachmentToDstuNode,
  createdEvent,
  ensureVfsItemFolderPlacement,
  recordSessionImportedResourceIds,
  type VfsDatabase,
  type VfsItemPlacementReceipt,
} from '../../../vfs/api.ts';
import type { VfsAttachment, VfsReposService } from '../../../vfs-repos/api.ts';
import type { BilibiliLinkImportArgs, BilibiliLinkImportReceipt } from '../../api.ts';
import { descriptorFromLookup, type BiliLookup, type BiliLookupClient } from '../bilibili-client.ts';
import { findLinkItem, linkItemRepos, upsertLinkItem } from '../bilibili-link-items.ts';
import { descriptorToBytes, pageUrl, pickTrack } from '../bilibili-links.ts';
import { loadMediaFile, type MediaFileInfo } from '../media-commands.ts';
import { BILIBILI_LINK_EXTENSION } from '../media-types.ts';
import { parseSubtitle } from '../subtitle.ts';

const PROBE_ALLOWED_ARGS = ['input', 'page'] as const;
const ADD_ALLOWED_ARGS = ['input', 'page', 'lan', 'folder_id', 'space_id', 'allow_without_subtitle'] as const;
const MAX_PROBE_PAGES_PREVIEW = 50;

export interface BilibiliToolResolvedSession {
  lookup: BiliLookup;
  client: BiliLookupClient;
  route: string;
  verifyIdentity?: () => Promise<void>;
}

export interface BilibiliToolExecutorDeps {
  database(): VfsDatabase;
  repos(): VfsReposService;
  withLookup<R>(run: (resolve: (input: string, page: number | null) => Promise<BilibiliToolResolvedSession>) => Promise<R>): Promise<R>;
  withCreateLock?<R>(run: () => Promise<R>): Promise<R>;
  persistDescriptorBlob?(bytes: Uint8Array): Promise<string | undefined>;
  onItemSaved(info: MediaFileInfo, hasImportedSubtitle: boolean): Promise<void> | void;
  emitCreated(attachment: VfsAttachment, windowLabel?: string | null): void;
  log: {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseObjectArgs(raw: unknown, allowedKeys: readonly string[], toolLabel: string): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`INVALID_ARGUMENT: ${toolLabel} arguments must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.includes(key)) {
      throw new Error(`INVALID_ARGUMENT: unknown argument '${key}' for ${toolLabel}`);
    }
  }
  return obj;
}

function requireNonEmptyString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || rustTrim(value) === '') {
    throw new Error(`INVALID_ARGUMENT: '${key}' must be a non-empty string`);
  }
  return rustTrim(value);
}

function optionalTrimmedString(obj: Record<string, unknown>, key: string): string | null {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return null;
  if (typeof obj[key] !== 'string') {
    throw new Error(`INVALID_ARGUMENT: '${key}' must be a string`);
  }
  const trimmed = rustTrim(obj[key] as string);
  return trimmed === '' ? null : trimmed;
}

function optionalPositivePage(obj: Record<string, unknown>, key: string): number | null {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return null;
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 99_999) {
    throw new Error(`INVALID_ARGUMENT: '${key}' must be a positive integer (1-based episode index)`);
  }
  return value;
}

function optionalBoolean(obj: Record<string, unknown>, key: string, defaultValue: boolean): boolean {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return defaultValue;
  if (typeof obj[key] !== 'boolean') {
    throw new Error(`INVALID_ARGUMENT: '${key}' must be a boolean`);
  }
  return obj[key] as boolean;
}

function buildSubtitleNotice(
  subtitleImported: boolean,
  subtitleState: BiliLookup['subtitleState'],
  subtitleErrorMessage: string | null,
): string | null {
  if (subtitleImported) return null;
  if (subtitleState === 'login_required') {
    return '视频条目已加入资料库，但 B 站当前要求登录账号后才能拉取字幕；可在「音视频」页直接播放，或扫码登录 B 站账号后点击「获取字幕」。';
  }
  if (subtitleErrorMessage && rustTrim(subtitleErrorMessage) !== '') {
    return `视频条目已加入资料库，但暂未获取到字幕（${rustTrim(subtitleErrorMessage)}）；可在「音视频」页直接播放、手动导入字幕或发起转写。`;
  }
  return '视频条目已加入资料库，该分 P 暂无公开字幕轨；可在「音视频」页直接播放或导入外部字幕文件。';
}

export async function probeBilibiliLinkForTool(
  deps: BilibiliToolExecutorDeps,
  input: string,
  page: number | null,
): Promise<Record<string, unknown>> {
  return deps.withLookup(async (resolve) => {
    const resolved = await resolve(input, page);
    const { lookup, route } = resolved;
    const database = deps.database();
    const repos = deps.repos();
    const existingFileId = findLinkItem(
      database,
      linkItemRepos(repos),
      lookup.video.bvid,
      lookup.page.page,
    );
    const existingSegments = existingFileId !== null
      ? repos.mediaTranscripts.listSegments(database.getConnSafe(), existingFileId).length
      : 0;
    const defaultTrack = pickTrack(lookup.tracks, null);
    return {
      ok: true,
      action: 'media_bilibili_probe',
      bvid: lookup.video.bvid,
      aid: lookup.video.aid,
      title: lookup.video.title,
      owner: lookup.video.owner,
      durationMs: lookup.video.durationMs,
      page: lookup.page.page,
      part: lookup.page.part,
      pageDurationMs: lookup.page.durationMs,
      pageCount: lookup.video.pages.length,
      pages: lookup.video.pages.slice(0, MAX_PROBE_PAGES_PREVIEW).map((item) => ({
        page: item.page,
        cid: item.cid,
        part: item.part,
        durationMs: item.durationMs,
      })),
      pagesTruncated: lookup.video.pages.length > MAX_PROBE_PAGES_PREVIEW,
      url: pageUrl(lookup.video.bvid, lookup.page.page),
      existingFileId,
      existingSegments,
      subtitleState: lookup.subtitleState,
      subtitleError: lookup.subtitleError?.message ?? null,
      tracks: lookup.tracks.map(({ lan, lanDoc, ai }) => ({ lan, lanDoc, ai })),
      defaultLan: defaultTrack?.lan ?? null,
      route,
    };
  });
}

export async function addBilibiliLinkWithReceipt(
  deps: BilibiliToolExecutorDeps,
  args: BilibiliLinkImportArgs,
): Promise<BilibiliLinkImportReceipt> {
  const input = rustTrim(args.input);
  if (input === '') {
    throw new Error('INVALID_ARGUMENT: input must be a non-empty Bilibili URL, share text, or BV ID');
  }
  const page = args.page ?? null;
  const lan = args.lan ? rustTrim(args.lan) || null : null;
  const targetFolderId =
    typeof args.folderId === 'string' && rustTrim(args.folderId) !== '' && rustTrim(args.folderId) !== 'root'
      ? rustTrim(args.folderId)
      : null;
  const spaceId = typeof args.spaceId === 'string' && rustTrim(args.spaceId) !== '' ? rustTrim(args.spaceId) : null;
  const sessionId = typeof args.sessionId === 'string' && rustTrim(args.sessionId) !== '' ? rustTrim(args.sessionId) : null;
  const allowWithoutSubtitle = args.allowWithoutSubtitle !== false;

  const executeBody = () =>
    deps.withLookup(async (resolve) => {
      const database = deps.database();
      const repos = deps.repos();
      if (targetFolderId !== null && !repos.folders.folderExists(database.getConnSafe(), targetFolderId)) {
        throw new Error(`FOLDER_NOT_FOUND: Target folder does not exist: ${targetFolderId}`);
      }

      const resolved = await resolve(input, page);
      const { lookup, client } = resolved;
      const links = linkItemRepos(repos);
      const existingFileId = findLinkItem(database, links, lookup.video.bvid, lookup.page.page);
      const existingSegments = existingFileId !== null
        ? repos.mediaTranscripts.listSegments(database.getConnSafe(), existingFileId).length
        : 0;

      let subtitleBytes: Uint8Array | null = null;
      let importedTrack: { lan: string; lanDoc: string; ai: boolean } | null = null;
      let subtitleFetchError: string | null = lookup.subtitleError?.message ?? null;

      if (existingFileId === null || existingSegments === 0) {
        if (lookup.tracks.length > 0) {
          try {
            const [track, bytes] = await client.subtitleBytes(lookup, lan);
            parseSubtitle('bilibili.json', bytes);
            subtitleBytes = bytes;
            importedTrack = { lan: track.lan, lanDoc: track.lanDoc, ai: track.ai };
          } catch (error) {
            if (!allowWithoutSubtitle) throw error;
            subtitleFetchError = describeError(error);
          }
        } else if (!allowWithoutSubtitle) {
          // Delegate to `subtitleBytes` so it throws the canonical MediaError with `subtitleState` message.
          await client.subtitleBytes(lookup, lan);
        }
      }

      await resolved.verifyIdentity?.();

      const descriptor = descriptorFromLookup(lookup);
      const persistedPath = existingFileId === null && deps.persistDescriptorBlob
        ? await deps.persistDescriptorBlob(descriptorToBytes(descriptor))
        : undefined;

      const { info, attachment } = upsertLinkItem(database, links, descriptor, subtitleBytes, persistedPath);

      let placementReceipt: VfsItemPlacementReceipt | null = null;
      if (targetFolderId !== null) {
        placementReceipt = database.getConnSafe().transaction((conn) =>
          ensureVfsItemFolderPlacement(conn, repos, {
            itemType: 'file',
            itemId: info.fileId,
            targetFolderId,
            spaceId,
          }),
        );
      }

      const refreshedInfo = loadMediaFile(database.getConnSafe(), info.fileId);
      await deps.onItemSaved(refreshedInfo, subtitleBytes !== null);
      if (attachment !== null) {
        deps.emitCreated(attachment, args.windowLabel ?? null);
      }

      recordSessionImportedResourceIds(sessionId, [refreshedInfo.fileId, refreshedInfo.resourceId]);

      const segments = repos.mediaTranscripts.listSegments(database.getConnSafe(), refreshedInfo.fileId).length;
      const subtitleImported = segments > 0;
      const effectiveSubtitleState = subtitleImported ? 'available' : lookup.subtitleState;

      deps.log.info(
        '[media::bilibili::tool] %s %s (%s p%d, segments=%d, folder=%s)',
        attachment !== null ? 'imported' : 'reused',
        refreshedInfo.fileId,
        lookup.video.bvid,
        lookup.page.page,
        segments,
        placementReceipt?.folderId ?? 'none',
      );

      return {
        ok: true,
        action: 'media_bilibili_add',
        status: attachment !== null ? 'imported' : 'reused',
        fileId: refreshedInfo.fileId,
        resourceId: refreshedInfo.resourceId,
        name: refreshedInfo.fileName,
        bvid: lookup.video.bvid,
        page: lookup.page.page,
        pageCount: lookup.video.pages.length,
        title: lookup.video.title,
        part: lookup.page.part,
        owner: lookup.video.owner,
        durationMs: lookup.page.durationMs || lookup.video.durationMs,
        url: pageUrl(lookup.video.bvid, lookup.page.page),
        folderId: placementReceipt?.folderId ?? targetFolderId ?? null,
        placement: placementReceipt?.placement ?? null,
        ...(placementReceipt?.mountId ? { mountId: placementReceipt.mountId } : {}),
        subtitleImported,
        segments,
        lan: importedTrack?.lan ?? null,
        lanDoc: importedTrack?.lanDoc ?? null,
        aiSubtitle: importedTrack?.ai ?? false,
        subtitleState: effectiveSubtitleState,
        subtitleNotice: buildSubtitleNotice(subtitleImported, lookup.subtitleState, subtitleFetchError),
        citationFormat: `[媒体@${refreshedInfo.fileId}:mm:ss]`,
      } satisfies BilibiliLinkImportReceipt;
    });

  if (deps.withCreateLock) {
    return deps.withCreateLock(executeBody);
  }
  return executeBody();
}

export function emitBilibiliAttachmentCreated(
  emit: (channel: string, payload: unknown, windowLabel?: string | null) => void,
  log: { warn(message: string, ...args: unknown[]): void },
  attachment: VfsAttachment,
  windowLabel?: string | null,
): void {
  const node = attachmentToDstuNode(attachment);
  const event = createdEvent(node.path, node);
  for (const channel of [`dstu:change:${node.path}`, 'dstu:change']) {
    try {
      emit(channel, event, windowLabel);
    } catch (error) {
      log.warn('[media::bilibili] emit %s failed: %s', channel, describeError(error));
    }
  }
}

export class BilibiliToolExecutor implements ToolExecutor {
  private readonly deps: BilibiliToolExecutorDeps;

  constructor(deps: BilibiliToolExecutorDeps) {
    this.deps = deps;
  }

  name(): string {
    return 'BilibiliToolExecutor';
  }

  canHandle(toolName: string): boolean {
    const short = stripToolNamespace(toolName);
    return short === 'media_bilibili_probe' || short === 'media_bilibili_add';
  }

  sensitivityLevel(toolName: string): 'low' | 'medium' {
    return stripToolNamespace(toolName) === 'media_bilibili_probe' ? 'low' : 'medium';
  }

  concurrencyClass(toolName: string): ToolConcurrency {
    return stripToolNamespace(toolName) === 'media_bilibili_probe' ? 'read_only' : 'serial';
  }

  async execute(call: ToolCall, execCtx: ExecutionContext): Promise<ToolResultInfo> {
    const started = performance.now();
    execCtx.emitToolCallStart(call.name, call.arguments, call.id);
    let result: ToolResultInfo;
    try {
      const output = await this.dispatch(call, execCtx);
      const durationMs = Math.floor(performance.now() - started);
      execCtx.emitter.emitEndWithMeta(
        'tool_call',
        execCtx.block_id,
        { result: output, durationMs },
        execCtx.variant_id,
        execCtx.skill_state_version,
        execCtx.round_id,
      );
      result = {
        toolCallId: call.id,
        blockId: execCtx.block_id,
        toolName: call.name,
        input: call.arguments,
        output,
        success: true,
        durationMs,
      };
    } catch (error) {
      const detail = describeError(error);
      const durationMs = Math.floor(performance.now() - started);
      execCtx.emitter.emitErrorWithMeta(
        'tool_call',
        execCtx.block_id,
        detail,
        execCtx.variant_id,
        execCtx.skill_state_version,
        execCtx.round_id,
      );
      result = {
        toolCallId: call.id,
        blockId: execCtx.block_id,
        toolName: call.name,
        input: call.arguments,
        output: null,
        success: false,
        error: detail,
        durationMs,
      };
    }
    try {
      execCtx.saveToolBlock(result);
    } catch (error) {
      this.deps.log.warn('[BilibiliToolExecutor] failed to save tool block: %s', describeError(error));
    }
    return result;
  }

  private async dispatch(call: ToolCall, execCtx: ExecutionContext): Promise<unknown> {
    const short = stripToolNamespace(call.name);
    if (short === 'media_bilibili_probe') {
      const args = parseObjectArgs(call.arguments, PROBE_ALLOWED_ARGS, 'builtin-media_bilibili_probe');
      const input = requireNonEmptyString(args, 'input');
      const page = optionalPositivePage(args, 'page');
      return probeBilibiliLinkForTool(this.deps, input, page);
    }
    if (short === 'media_bilibili_add') {
      const args = parseObjectArgs(call.arguments, ADD_ALLOWED_ARGS, 'builtin-media_bilibili_add');
      const input = requireNonEmptyString(args, 'input');
      const page = optionalPositivePage(args, 'page');
      const lan = optionalTrimmedString(args, 'lan');
      const folderId = optionalTrimmedString(args, 'folder_id') ?? execCtx.study_context?.rootFolderId ?? null;
      const spaceId = optionalTrimmedString(args, 'space_id') ?? execCtx.study_context?.spaceId ?? null;
      const allowWithoutSubtitle = optionalBoolean(args, 'allow_without_subtitle', true);
      return addBilibiliLinkWithReceipt(this.deps, {
        input,
        page,
        lan,
        folderId,
        spaceId,
        sessionId: execCtx.session_id ?? null,
        windowLabel: execCtx.tauri_window?.window ?? null,
        allowWithoutSubtitle,
      });
    }
    throw new Error(`Unsupported Bilibili tool: ${call.name}`);
  }
}
