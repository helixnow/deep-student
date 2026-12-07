// `IndexWebpageToolExecutor` (`chat_v2/tools/index_webpage_executor.rs`) over
// the published VFS repositories, unit builder and indexing service. The
// executor reads/writes the same VFS SSOT as the production index pipeline; it
// does not keep a chat-only copy.

import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  executeAgentToolWithLifecycle,
  type AgentToolCall, type AgentToolResultInfo, type ExecutionContext,
} from '../../../kernel/agent-api.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { with_localized_message } from '../../../platform/errors/api.ts';
import { strip_tool_namespace } from '../../../platform/errors/api.ts';
import type {
  UnitBuilderService, VfsIndexingApi, VfsIndexStatusSummary,
} from '../../vfs-index/api.ts';
import type {
  VfsFile, VfsReposService, VfsResourceMetadata,
} from '../../vfs-repos/api.ts';
import { fileToDstuNode } from '../../vfs/api.ts';
import { updateResourceMetadata } from '../repository/vfs-metadata.ts';
import type { JsonValue } from './command-result.ts';
import {
  DEFAULT_PAGE_SIZE, INDEX_STATUS_TOOL, MAX_OCR_PAGES, MAX_PAGE_SIZE,
  MAX_TITLE_CHARS, MAX_URL_CHARS,
  WEBPAGE_SAVE_TOOL, INDEX_REBUILD_TOOL, argumentsObject, boundedText,
  deriveWebpageTitle, formatWebpageFileName, formatWebpageMarkdown, optionalId,
  optionalResourceId, optionalString, optionalU32, parseOcrPages, requiredResourceId,
  requiredString, validateWebUrl, type IndexToolArgumentError,
} from './index-webpage.ts';
import { isBlockedForAgent, isInternalIp, isLoopbackHost, parseIp } from './policy.ts';
import type { IpAddress } from './policy.ts';

const MAX_PREVIEW_CHARS = 2_000;
const MAX_UNIT_PREVIEW_CHARS = 500;
const MAX_OCR_PAGE_PREVIEW_CHARS = 500;
const MAX_WEBPAGE_CONTENT_BYTES_LIMIT = 4 * 1024 * 1024;
const MAX_WEBPAGE_CONTENT_CHARS_LIMIT = 1_000_000;
const TRUNCATION_MARKER = '<truncated>Content truncated.';
const MESSAGE_TRUNCATE_CHARS = 2_000;

/** Public L12 `index_service.rs::IndexStatusSummary` (camelCase wire). */
export type IndexStatusSummary = VfsIndexStatusSummary;

export interface IndexWebpageExecutorPorts {
  /** VFS connection; null until L11/F3 has started. */
  connection(): SqlExecutor | null;
  blobsDir(): string | null;
  repos(): VfsReposService | null;
  unitBuilder(): UnitBuilderService | null;
  indexing(): VfsIndexingApi | null;
  /** L12 `VfsIndexService::get_status_summary`; null only before service startup. */
  statusSummary(): IndexStatusSummary | null;
  log?(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  /** Optional DNS lookup override for testing; defaults to `node:dns/promises`. */
  dnsLookup?(hostname: string): Promise<readonly string[]>;
}

interface PersistedWebpage {
  file: VfsFile;
  resourceId: string;
  unitsCreated: number;
  disposition: 'Created' | 'Restored' | 'Existing';
  zeroWriteDedupe?: boolean;
  alreadyIndexedOrQueued?: boolean;
}

interface OcrSnapshot {
  hasOcr: boolean;
  activeSource: 'ocr' | 'extracted' | 'none';
  ocrText: string;
  ocrTextTruncated: boolean;
  ocrTextLength: number;
  extractedText: string;
  extractedTextTruncated: boolean;
  extractedTextLength: number;
  ocrPages: Array<{
    pageIndex: number;
    text: string;
    textTruncated: boolean;
    charCount: number;
    isFailed: boolean;
  }>;
  ocrPagesTotal: number;
  ocrPagesTruncated: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asArguments(value: unknown): JsonValue {
  return value === undefined ? {} : value as JsonValue;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toolError(code: string, message: string, hint: string, retryable: boolean): string {
  const [bounded, truncated] = boundedText(message, MESSAGE_TRUNCATE_CHARS);
  const messageKey = `chat.tools.index_webpage.errors.${code.toLowerCase()}`;
  const zh = (() => {
    switch (code) {
      case 'INVALID_ARGUMENT': return `工具参数无效：${bounded}`;
      case 'RESOURCE_NOT_FOUND': return '未找到指定的 VFS 资源。';
      case 'FOLDER_NOT_FOUND': return '未找到指定的 VFS 文件夹。';
      case 'DEPENDENCY_UNAVAILABLE': return '索引依赖尚未可用，请等待应用启动完成后重试。';
      case 'INDEX_STATUS_FAILED': return `读取索引状态失败：${bounded}`;
      case 'INDEX_REBUILD_FAILED': return `重建索引失败：${bounded}`;
      case 'WEBPAGE_SAVE_FAILED': return `保存网页失败：${bounded}`;
      case 'INCOMPLETE_WEB_FETCH': return '网页正文仍含抓取截断标记；必须读取并拼接全部分页后再保存。';
      case 'CANCELLED': return '操作已在写入前取消。';
      default: return `工具执行失败（${code}）：${bounded}`;
    }
  })();
  return JSON.stringify(with_localized_message({
    code,
    message_key: messageKey,
    message_truncated: truncated,
    hint,
    retryable,
  }, messageKey, { code }, zh, bounded));
}

function tryToolError(code: string, message: string, hint: string, retryable: boolean): string {
  return toolError(code, message, hint, retryable);
}

function invalidArgument(field: string, reason: string): string {
  return tryToolError('INVALID_ARGUMENT', `Invalid '${field}': ${reason}.`,
    'Correct the arguments to match the tool schema.', false);
}

function backendError(code: string, message: string, retryable: boolean): string {
  return tryToolError(code, message, 'Retry the operation after checking VFS availability.', retryable);
}

function localizedSuccess(
  payload: Record<string, JsonValue>, key: string, params: JsonValue, zh: string, en: string,
): Record<string, JsonValue> {
  return with_localized_message(payload, key, params, zh, en);
}

function dependencyError(what: string): string {
  return tryToolError(
    'DEPENDENCY_UNAVAILABLE',
    `${what} is unavailable.`,
    'Retry after the desktop app finishes starting.',
    true,
  );
}

function defaultIndexState(): JsonValue {
  return { state: 'pending', hash: null, error: null, indexedAt: null, retryCount: 0 };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
}

export async function validateWebUrlForSave(
  url: string,
  dnsLookup?: (hostname: string) => Promise<readonly string[]>,
): Promise<void> {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch (error) {
    throw invalidArgument('url', errorText(error));
  }
  const scheme = parsed.protocol.endsWith(':') ? parsed.protocol.slice(0, -1).toLowerCase() : parsed.protocol.toLowerCase();
  if ((scheme !== 'http' && scheme !== 'https') || parsed.hostname === '') {
    throw invalidArgument('url', 'must be an absolute HTTP or HTTPS URL');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw invalidArgument('url', 'must not contain embedded credentials');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  // Align with host/platform/net-policy: block loopback (localhost, 127/8, ::1,
  // IPv4-mapped loopback) as well as all non-global/private/link-local targets.
  if (isBlockedForAgent(url) || isLoopbackHost(hostname)) {
    throw invalidArgument('url', 'resolves to a blocked internal or loopback IP address');
  }
  const literal = parseIp(hostname);
  if (literal !== null) {
    if (isInternalIp(literal)) {
      throw invalidArgument('url', 'resolves to a blocked internal or loopback IP address');
    }
    validateWebUrl(url);
    return;
  }
  try {
    const rawAddresses = dnsLookup
      ? await dnsLookup(hostname)
      : (await lookup(hostname, { all: true, verbatim: true })).map(entry => entry.address);
    const mapped = rawAddresses
      .map(address => parseIp(address))
      .filter((address): address is IpAddress => address !== null);
    if (mapped.length === 0 || mapped.some(address => isInternalIp(address))) {
      throw invalidArgument('url', 'resolves to a blocked internal or loopback IP address');
    }
    validateWebUrl(url, () => mapped);
  } catch (error) {
    if (typeof error === 'string') throw error;
    if (error instanceof Error && error.name === 'IndexToolArgumentError') throw error;
    throw invalidArgument('url', `DNS resolution failed: ${errorText(error)}`);
  }
}

function ocrSnapshot(
  repos: VfsReposService, conn: SqlExecutor, resourceId: string, file: VfsFile | null,
): OcrSnapshot {
  const ocrText = repos.resources.getOcrText(conn, resourceId) ?? '';
  const [ocrPreview, ocrTruncated] = boundedText(ocrText, MAX_PREVIEW_CHARS);
  const extracted = file?.extractedText ?? '';
  const [extractedPreview, extractedTruncated] = boundedText(extracted, MAX_PREVIEW_CHARS);
  const parsed = typeof file?.ocrPagesJson === 'string' ? parseOcrPages(file.ocrPagesJson) : null;
  const pages = (parsed ?? []).slice(0, MAX_OCR_PAGES).map(page => {
    const [text, truncated] = boundedText(page.text, MAX_OCR_PAGE_PREVIEW_CHARS);
    return {
      pageIndex: page.index,
      text,
      textTruncated: truncated,
      charCount: [...page.text].length,
      isFailed: page.failed,
    };
  });
  const activeSource = ocrText.trim() !== ''
    ? 'ocr'
    : extracted.trim() !== '' ? 'extracted' : 'none';
  return {
    hasOcr: ocrText.trim() !== '' || pages.length > 0,
    activeSource,
    ocrText: ocrPreview,
    ocrTextTruncated: ocrTruncated,
    ocrTextLength: [...ocrText].length,
    extractedText: extractedPreview,
    extractedTextTruncated: extractedTruncated,
    extractedTextLength: [...extracted].length,
    ocrPages: pages,
    ocrPagesTotal: parsed?.length ?? 0,
    ocrPagesTruncated: (parsed?.length ?? 0) > MAX_OCR_PAGES,
  };
}

function unitStatusJson(unit: import('../../vfs-repos/api.ts').VfsIndexUnit): Record<string, JsonValue> {
  const [preview, truncated] = boundedText(unit.textContent, MAX_UNIT_PREVIEW_CHARS);
  return {
    unitId: unit.id,
    resourceId: unit.resourceId,
    unitIndex: unit.unitIndex,
    hasImage: unit.imageBlobHash !== null,
    hasText: unit.textContent !== null,
    textSource: unit.textSource,
    textRequired: unit.textRequired,
    textState: unit.textState,
    textError: unit.textError,
    textChunkCount: unit.textChunkCount,
    textEmbeddingDim: unit.textEmbeddingDim,
    mmRequired: unit.mmRequired,
    mmState: unit.mmState,
    mmError: unit.mmError,
    mmEmbeddingDim: unit.mmEmbeddingDim,
    updatedAt: unit.updatedAt,
    textPreview: preview,
    textPreviewTruncated: truncated,
  };
}

/**
 * `IndexWebpageToolExecutor`: argument validation, real VFS persistence and
 * production index rebuild dispatch.
 */
export class IndexWebpageToolExecutor {
  private readonly ports: IndexWebpageExecutorPorts;

  constructor(ports: IndexWebpageExecutorPorts) {
    this.ports = ports;
  }

  canHandle(toolName: string): boolean {
    return [INDEX_STATUS_TOOL, INDEX_REBUILD_TOOL, WEBPAGE_SAVE_TOOL]
      .includes(strip_tool_namespace(toolName));
  }

  sensitivityLevel(toolName: string): 'low' | 'medium' | 'high' {
    switch (strip_tool_namespace(toolName)) {
      case INDEX_REBUILD_TOOL: return 'high';
      case WEBPAGE_SAVE_TOOL: return 'medium';
      default: return 'low';
    }
  }

  sensitivityLevelForCall(toolName: string): 'low' | 'medium' | 'high' {
    return this.sensitivityLevel(toolName);
  }

  concurrencyClass(toolName: string): 'read_only' | 'safe_parallel' | 'serial' {
    return strip_tool_namespace(toolName) === INDEX_STATUS_TOOL ? 'read_only' : 'serial';
  }

  name(): string { return 'IndexWebpageToolExecutor'; }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    this.ports.log?.(level, message);
  }

  async execute(call: AgentToolCall, ctx: ExecutionContext): Promise<AgentToolResultInfo> {
    return executeAgentToolWithLifecycle(call, ctx, () => this.dispatch(call, ctx), {
      roundDuration: Math.trunc,
      formatError: error => typeof error === 'string' ? error : backendError(
        'WEBPAGE_SAVE_FAILED', messageOf(error), true,
      ),
      warn: message => this.log('warn', `[IndexWebpageToolExecutor] ${message}`),
    });
  }

  private async dispatch(call: AgentToolCall, ctx: ExecutionContext): Promise<Record<string, JsonValue>> {
    const toolName = strip_tool_namespace(call.name);
    switch (toolName) {
      case INDEX_STATUS_TOOL: return this.executeStatus(asArguments(call.arguments));
      case INDEX_REBUILD_TOOL: return this.executeRebuild(asArguments(call.arguments), ctx);
      case WEBPAGE_SAVE_TOOL: return this.executeWebpageSave(asArguments(call.arguments), ctx);
      default:
        throw tryToolError('UNKNOWN_TOOL', `Unknown index/webpage tool '${call.name}'.`,
          'Use one of the registered index/webpage tools.', false);
    }
  }

  private requireVfs(): {
    conn: SqlExecutor; repos: VfsReposService; blobsDir: string; unitBuilder: UnitBuilderService;
  } {
    const conn = this.ports.connection();
    const repos = this.ports.repos();
    const blobsDir = this.ports.blobsDir();
    const unitBuilder = this.ports.unitBuilder();
    if (conn === null) throw dependencyError('The VFS database');
    if (repos === null) throw dependencyError('The VFS repositories');
    if (blobsDir === null) throw dependencyError('The VFS blob directory');
    if (unitBuilder === null) throw dependencyError('The VFS unit builder');
    return { conn, repos, blobsDir, unitBuilder };
  }

  private async executeStatus(argumentsValue: JsonValue): Promise<Record<string, JsonValue>> {
    const args = argumentsObject(argumentsValue, ['resource_id', 'page', 'page_size']);
    const page = optionalU32(args, 'page', 1, 1, 0xffff_ffff);
    const pageSize = optionalU32(args, 'page_size', DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    const resourceId = optionalResourceId(args, 'resource_id');
    let summary: IndexStatusSummary | null;
    try { summary = this.ports.statusSummary(); }
    catch (error) { throw backendError('INDEX_STATUS_FAILED', messageOf(error), true); }
    if (summary === null) throw dependencyError('VfsIndexService.get_status_summary');
    // Outbound serde shape, from the owner's typed result (not an inbound decode).
    const summaryJson: JsonValue = {
      totalUnits: summary.totalUnits,
      textStats: { ...summary.textStats },
      mmStats: { ...summary.mmStats },
      dimensions: summary.dimensions.map(entry => ({ ...entry })),
    };
    if (resourceId === null) {
      return localizedSuccess({
        success: true,
        scope: 'all',
        summary: summaryJson,
        units: [],
        page,
        pageSize,
        totalUnits: 0,
        hasMore: false,
      }, 'chat.tools.index.status', { scope: 'all' },
      '已读取全局索引状态。', 'Read the global index status.');
    }

    const { conn, repos } = this.requireVfs();
    const resource = repos.resources.getResource(conn, resourceId);
    if (resource === null) {
      throw tryToolError('RESOURCE_NOT_FOUND', `Resource '${resourceId}' was not found.`,
        'Use a current VFS resource ID and retry.', false);
    }
    const indexState = repos.indexStates.getIndexState(conn, resourceId) ?? defaultIndexState();
    const file = resource.sourceId === undefined
      ? null : repos.files.getFile(conn, resource.sourceId);
    const ocr = ocrSnapshot(repos, conn, resourceId, file);
    const allUnits = repos.embeddingUnits.getByResource(conn, resourceId);
    const offset = (page - 1) * pageSize;
    const units = allUnits.slice(offset, offset + pageSize).map(unitStatusJson);
    return localizedSuccess({
      success: true,
      scope: resourceId,
      summary: summaryJson,
      resourceId,
      resourceType: resource.type,
      resourceMetadata: (resource.metadata ?? null) as unknown as JsonValue,
      indexState: indexState as unknown as JsonValue,
      ocr: ocr as unknown as JsonValue,
      units: units as unknown as JsonValue,
      page,
      pageSize,
      totalUnits: allUnits.length,
      hasMore: offset + pageSize < allUnits.length,
    }, 'chat.tools.index.status', { scope: resourceId },
    '已读取资源索引、OCR 和提取文本状态。',
    'Read the resource index, OCR, and extracted-text status.');
  }

  private ensureRebuildTarget(resourceId: string): void {
    const conn = this.ports.connection();
    const repos = this.ports.repos();
    if (conn === null) throw dependencyError('The VFS database');
    if (repos === null) throw dependencyError('The VFS repositories');
    if (!repos.resources.exists(conn, resourceId)) {
      throw tryToolError('RESOURCE_NOT_FOUND', `Resource '${resourceId}' was not found.`,
        'Use a current VFS resource ID and retry.', false);
    }
  }

  private async executeRebuild(
    argumentsValue: JsonValue, ctx: ExecutionContext,
  ): Promise<Record<string, JsonValue>> {
    const args = argumentsObject(argumentsValue, ['resource_id', 'folder_id']);
    const resourceId = requiredResourceId(args, 'resource_id');
    const folderId = optionalId(args, 'folder_id');
    if (ctx.isCancelled()) {
      throw tryToolError('CANCELLED',
        'Index rebuild was cancelled before any index mutation.',
        'Retry only if the resource still needs rebuilding.', true);
    }
    this.ensureRebuildTarget(resourceId);
    if (ctx.isCancelled()) {
      throw tryToolError('CANCELLED',
        'Index rebuild was cancelled after target validation, before any index mutation.',
        'Retry only if the resource still needs rebuilding.', true);
    }
    const indexing = this.ports.indexing();
    if (indexing === null) throw dependencyError('The VFS indexing service');
    if (ctx.isCancelled()) {
      throw tryToolError('CANCELLED',
        'Index rebuild was cancelled after preflight, before any index mutation.',
        'Retry only if the resource still needs rebuilding.', true);
    }

    const emit = (event: string, payload: unknown): void => {
      try { ctx.host.emit(event, payload); }
      catch (error) { this.log('warn', `[IndexWebpageToolExecutor] emit ${event} failed: ${errorText(error)}`); }
    };
    emit('vfs-index-progress', {
      type: 'agent_rebuild_started',
      resourceId,
      blockId: ctx.ids.blockId ?? null,
    });

    const started = performance.now();
    try {
      const [chunks, embeddingDim] = await indexing.reindexResource(
        resourceId,
        folderId,
        (done, total) => {
          const progress = total === 0 ? 0 : Math.round((done / total) * 100);
          emit('vfs-index-progress', {
            type: 'agent_rebuild_progress',
            resourceId,
            blockId: ctx.ids.blockId ?? null,
            current: done,
            total,
            progress,
          });
        },
      );
      const durationMs = Math.trunc(performance.now() - started);
      emit('vfs-index-progress', {
        type: 'agent_rebuild_completed',
        resourceId,
        blockId: ctx.ids.blockId ?? null,
        chunks,
        embeddingDim,
      });
      return localizedSuccess({
        success: true,
        resourceId,
        status: 'indexed',
        chunks,
        embeddingDim,
        durationMs,
        blockId: ctx.ids.blockId ?? null,
        progressEvent: 'vfs-index-progress',
      }, 'chat.tools.index.rebuild', { resourceId },
      '已完成资源索引重建。', 'Rebuilt the resource index.');
    } catch (error) {
      emit('vfs-index-progress', {
        type: 'agent_rebuild_failed',
        resourceId,
        blockId: ctx.ids.blockId ?? null,
        error: messageOf(error),
      });
      throw backendError('INDEX_REBUILD_FAILED', messageOf(error), true);
    }
  }

  private async executeWebpageSave(
    argumentsValue: JsonValue, ctx: ExecutionContext,
  ): Promise<Record<string, JsonValue>> {
    const args = argumentsObject(
      argumentsValue, ['url', 'title', 'content', 'content_type', 'folder_id'],
    );
    const url = requiredString(args, 'url', MAX_URL_CHARS);
    await validateWebUrlForSave(url, this.ports.dnsLookup);
    const content = requiredString(args, 'content', MAX_WEBPAGE_CONTENT_CHARS_LIMIT);
    if (content.includes(TRUNCATION_MARKER)) {
      throw tryToolError('INCOMPLETE_WEB_FETCH',
        'The content still contains a web_fetch truncation marker.',
        'Fetch and concatenate every page until hasMore=false, remove pagination markers, then save the complete content.',
        false);
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_WEBPAGE_CONTENT_BYTES_LIMIT) {
      throw invalidArgument('content', `content exceeds ${MAX_WEBPAGE_CONTENT_BYTES_LIMIT} bytes`);
    }
    const title = (() => {
      if (!Object.hasOwn(args, 'title')) return deriveWebpageTitle(url);
      const value = args.title;
      if (typeof value !== 'string') throw invalidArgument('title', 'expected a string');
      if (value.trim() === '') throw invalidArgument('title', 'must not be empty');
      if ([...value].length > MAX_TITLE_CHARS) {
        throw invalidArgument('title', `must be at most ${MAX_TITLE_CHARS} characters`);
      }
      return value;
    })();
    const contentType = optionalString(args, 'content_type', 200);
    const folderId = optionalId(args, 'folder_id');
    if (ctx.isCancelled()) {
      throw tryToolError('CANCELLED',
        'Webpage save was cancelled before any VFS mutation.',
        'Retry only if the webpage still needs to be archived.', true);
    }

    // Strip HTML comments, script/style/template/noscript blocks, and nested hidden DOM containers in a bounded loop.
    const sanitizedContent = (() => {
      if (!/<!--|<(?:script|style|template|noscript)\b|<[a-z][a-z0-9-]*\b[^>]*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?\b|font-size\s*:\s*0(?:px|em|rem|%)?\b|aria-hidden\s*=\s*["']?true|\bhidden\b)/i.test(content)) {
        return content;
      }
      let current = content.replace(/<!--[\s\S]*?-->/g, '');
      const inertBlockRe = /<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
      const unclosedInertRe = /<(?:script|style|template|noscript)\b[^>]*>[\s\S]*$/gi;
      const hiddenAttrPattern = '(?:display\\s*:\\s*none|visibility\\s*:\\s*(?:hidden|collapse)|opacity\\s*:\\s*0(?:\\.0+)?\\b|font-size\\s*:\\s*0(?:px|em|rem|%)?\\b|aria-hidden\\s*=\\s*["\']?true|\\bhidden(?:\\s*=\\s*["\']?(?:hidden|true|until-found|)["\']?|(?=\\s|>|\\/)))';
      const leafHiddenTagRe = new RegExp(
        `<([a-z][a-z0-9-]*)\\b[^>]*${hiddenAttrPattern}[^>]*>(?:(?!<\\1\\b)[\\s\\S])*?<\\/\\1\\s*>`,
        'gi',
      );
      for (let pass = 0; pass < 32; pass += 1) {
        const next = current
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(inertBlockRe, '')
          .replace(leafHiddenTagRe, '');
        if (next === current) {
          current = next;
          break;
        }
        current = next;
      }
      // Second sweep for hidden outer wrappers containing different nested tags that still have an opening same-tag sibling.
      const anyHiddenTagRe = new RegExp(
        `<([a-z][a-z0-9-]*)\\b[^>]*${hiddenAttrPattern}[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
        'gi',
      );
      const innerBalancedNonHiddenRe = /<([a-z][a-z0-9-]*)\b(?![^>]*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?\b|font-size\s*:\s*0(?:px|em|rem|%)?\b|aria-hidden\s*=\s*["']?true|\bhidden\b))[^>]*>(?:(?!<\1\b)[\s\S])*?<\/\1\s*>/gi;
      if (new RegExp(`<([a-z][a-z0-9-]*)\\b[^>]*${hiddenAttrPattern}`, 'i').test(current)) {
        // Iteratively remove hidden subtrees using stack-aware tag matching for any remaining nested same-tag blocks.
        const voidHtmlTags = new Set([
          'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
          'link', 'meta', 'param', 'source', 'track', 'wbr',
        ]);
        const openHiddenRe = new RegExp(`<([a-z][a-z0-9-]*)\\b[^>]*${hiddenAttrPattern}[^>]*>`, 'i');
        for (let guard = 0; guard < 64; guard += 1) {
          const match = openHiddenRe.exec(current);
          if (match === null) break;
          const tag = match[1]!.toLowerCase();
          const startIdx = match.index;
          if (voidHtmlTags.has(tag) || /\/\s*>$/.test(match[0])) {
            current = current.slice(0, startIdx) + current.slice(startIdx + match[0].length);
            continue;
          }
          const tagTokenRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
          tagTokenRe.lastIndex = startIdx + match[0].length;
          let depth = 1;
          let endIdx = -1;
          let tok: RegExpExecArray | null;
          while ((tok = tagTokenRe.exec(current)) !== null) {
            const fullToken = tok[0];
            const isClosing = tok[1] === '/';
            const isSelfClosing = !isClosing && /\/\s*>$/.test(fullToken);
            if (isClosing) {
              depth -= 1;
              if (depth === 0) {
                endIdx = tok.index + fullToken.length;
                break;
              }
            } else if (!isSelfClosing) {
              depth += 1;
            }
          }
          if (endIdx > startIdx) {
            current = current.slice(0, startIdx) + current.slice(endIdx);
          } else {
            current = current.replace(anyHiddenTagRe, '');
            void innerBalancedNonHiddenRe;
            break;
          }
        }
      }
      return current.replace(unclosedInertRe, '');
    })();
    const markdown = formatWebpageMarkdown(title, url, sanitizedContent);
    if (Buffer.byteLength(markdown, 'utf8') > MAX_WEBPAGE_CONTENT_BYTES_LIMIT) {
      throw invalidArgument('content',
        `the archived Markdown, including source metadata, exceeds ${MAX_WEBPAGE_CONTENT_BYTES_LIMIT} bytes`);
    }
    const { conn, repos, blobsDir, unitBuilder } = this.requireVfs();
    if (ctx.isCancelled()) {
      throw tryToolError('CANCELLED',
        'Webpage save was cancelled before any VFS mutation.',
        'Retry only if the webpage still needs to be archived.', true);
    }

    const persisted = this.persistWebpage({
      conn, repos, blobsDir, unitBuilder, title, url, contentType, markdown, folderId,
    });
    const indexing = this.ports.indexing();
    let indexQueued = false;
    if (indexing !== null) {
      if (persisted.zeroWriteDedupe && persisted.alreadyIndexedOrQueued) {
        indexQueued = true;
      } else {
        try {
          indexing.markResourcePending(persisted.resourceId);
          indexQueued = true;
          void indexing.indexResource(persisted.resourceId, folderId).catch(error => {
            this.log('warn', `[IndexWebpageToolExecutor] async indexResource(${persisted.resourceId}) failed: ${errorText(error)}`);
          });
        } catch (error) {
          this.log('warn', `[IndexWebpageToolExecutor] enqueue vector index failed: ${errorText(error)}`);
        }
      }
    }
    if (!persisted.zeroWriteDedupe) {
      const node = fileToDstuNode(persisted.file);
      const event = {
        type: persisted.disposition === 'Created' ? 'created'
          : persisted.disposition === 'Restored' ? 'restored' : 'updated',
        path: node.path,
        node,
      };
      for (const eventName of [`dstu:change:${node.path}`, 'dstu:change']) {
        try { ctx.host.emit(eventName, event); }
        catch (error) { this.log('warn', `[IndexWebpageToolExecutor] emit ${eventName} failed: ${errorText(error)}`); }
      }
    }

    const disposition = persisted.disposition === 'Created' ? 'created'
      : persisted.disposition === 'Restored' ? 'restored' : 'deduplicated';
    const messages = persisted.disposition === 'Created'
      ? ['网页已保存到知识库；文本单元已同步，向量索引异步进行中，可用 index_status 查询进度。',
        'Saved the webpage to the knowledge base; text units are synced and vector indexing continues asynchronously. Check progress with index_status.']
      : persisted.disposition === 'Restored'
        ? ['相同内容此前已被删除，现已恢复保存到知识库；向量索引异步进行中，可用 index_status 查询进度。',
          'Identical content existed before but had been removed; it was re-saved to the knowledge base. Vector indexing continues asynchronously; check progress with index_status.']
        : ['网页内容已存在于知识库（按内容哈希去重），已复核索引单元；向量状态可用 index_status 查询。',
          'Identical webpage content already exists (content-hash deduplication); index units were re-verified. Check vector status with index_status.'];

    return localizedSuccess({
      success: true,
      fileId: persisted.file.id,
      resourceId: persisted.resourceId,
      title,
      url,
      blobHash: persisted.file.blobHash ?? null,
      unitsCreated: persisted.unitsCreated,
      indexState: 'units_synced',
      vectorIndexPending: true,
      indexStatusTool: 'builtin-index_status',
      disposition,
      deduplicated: persisted.disposition === 'Existing',
      indexQueued,
      trustOrigin: 'web_untrusted',
    }, 'chat.tools.index.webpage_saved', { url, disposition },
    messages[0]!, messages[1]!);
  }

  private persistWebpage(input: {
    conn: SqlExecutor;
    repos: VfsReposService;
    blobsDir: string;
    unitBuilder: UnitBuilderService;
    title: string;
    url: string;
    contentType: string | null;
    markdown: string;
    folderId: string | null;
  }): PersistedWebpage {
    const { conn, repos, blobsDir, unitBuilder, title, url, contentType, markdown, folderId } = input;
    const sha256 = sha256Hex(markdown);
    const existing = repos.files.getBySha256(conn, sha256);
    if (folderId !== null && !repos.folders.folderExists(conn, folderId)) {
      throw tryToolError('FOLDER_NOT_FOUND', `Folder '${folderId}' was not found.`,
        'Use a current VFS folder ID or omit folder_id to save at the root.', false);
    }

    const disposition: 'Created' | 'Existing' | 'Restored' = existing === null
      ? 'Created'
      : existing.status === 'active' ? 'Existing' : 'Restored';

    if (
      disposition === 'Existing'
      && existing !== null
      && existing.resourceId != null
      && existing.blobHash != null
    ) {
      const folderItem = typeof repos.folders.getFolderItemByItemId === 'function'
        ? repos.folders.getFolderItemByItemId(conn, 'file', existing.id)
        : undefined;
      const inTargetFolder = folderItem === undefined
        || (folderItem !== null && (folderItem.folderId ?? null) === folderId);
      const currentRes = typeof repos.resources.getResource === 'function'
        ? repos.resources.getResource(conn, existing.resourceId)
        : null;
      const rawMeta = currentRes !== null
        ? ((currentRes as unknown as { metadataJson?: unknown; metadata?: unknown }).metadataJson
          ?? (currentRes as unknown as { metadata?: unknown }).metadata)
        : null;
      let currentObj: Record<string, unknown> | null = null;
      if (typeof rawMeta === 'string') {
        try {
          currentObj = JSON.parse(rawMeta) as Record<string, unknown>;
        } catch (parseErr) {
          this.log('debug', `[IndexWebpageToolExecutor] existing metadata parse skipped: ${errorText(parseErr)}`);
        }
      } else if (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
        currentObj = rawMeta as Record<string, unknown>;
      }
      const existingExtra = currentObj?.extra !== null && typeof currentObj?.extra === 'object' && !Array.isArray(currentObj?.extra)
        ? (currentObj.extra as Record<string, unknown>)
        : null;
      const existingUnits = typeof repos.embeddingUnits?.getByResource === 'function'
        ? repos.embeddingUnits.getByResource(conn, existing.resourceId)
        : null;
      if (
        inTargetFolder
        && existingExtra?.trust_origin === 'web_untrusted'
        && (existingUnits === null || existingUnits.length > 0)
      ) {
        const idxState = typeof repos.indexStates?.getIndexState === 'function'
          ? repos.indexStates.getIndexState(conn, existing.resourceId)
          : null;
        return {
          file: existing,
          resourceId: existing.resourceId,
          unitsCreated: existingUnits?.length ?? 0,
          disposition: 'Existing',
          zeroWriteDedupe: true,
          alreadyIndexedOrQueued: idxState !== null
            && (idxState.state === 'indexed' || idxState.state === 'indexing' || idxState.state === 'pending'),
        };
      }
    }

    const needsBlob = existing === null || existing.blobHash === null;
    const blobExistedBefore = typeof repos.blobs.blobExists === 'function'
      ? repos.blobs.blobExists(conn, sha256)
      : !needsBlob;
    const handle = conn as Partial<DatabaseHandle>;
    const canUseHandleTx = typeof handle.transaction === 'function' && conn.inTransaction !== true;
    const canUseSavepoint = !canUseHandleTx && typeof conn.exec === 'function';
    let writtenBlobHash: string | null = null;

    const executeInTx = (txConn: SqlExecutor): PersistedWebpage => {
      let blobHash = existing?.blobHash ?? null;
      if (needsBlob) {
        const blob = repos.blobs.storeBlob(
          txConn, blobsDir, new TextEncoder().encode(markdown),
          'text/markdown; charset=utf-8', 'md',
        );
        blobHash = blob.hash;
        writtenBlobHash = blob.hash;
      }

      const [file] = repos.files.createFileWithDocDataInFolderOutcome(
        txConn, sha256, formatWebpageFileName(title), Buffer.byteLength(markdown, 'utf8'),
        'document', 'text/markdown', blobHash, null, folderId, null, markdown, null,
      );
      const resourceId = file.resourceId ?? null;
      if (resourceId === null) {
        throw tryToolError('WEBPAGE_SAVE_FAILED', 'The saved file has no VFS resource ID.',
          'Retry the save operation; no index was queued.', true);
      }

      const metadata: VfsResourceMetadata = {
        name: title,
        title,
        mimeType: 'text/markdown',
        size: Buffer.byteLength(markdown, 'utf8'),
        source: url,
        extra: {
          sourceUrl: url,
          archivedBy: 'builtin-webpage_save',
          contentType,
          trust_origin: 'web_untrusted',
        },
      };
      if (disposition !== 'Existing') {
        updateResourceMetadata(txConn, resourceId, JSON.stringify(metadata), Date.now());
      } else {
        const currentRes = typeof repos.resources.getResource === 'function'
          ? repos.resources.getResource(txConn, resourceId)
          : null;
        const rawMeta = currentRes !== null
          ? ((currentRes as unknown as { metadataJson?: unknown; metadata?: unknown }).metadataJson
            ?? (currentRes as unknown as { metadata?: unknown }).metadata)
          : null;
        let currentObj: Record<string, unknown> | null = null;
        if (typeof rawMeta === 'string') {
          try { currentObj = JSON.parse(rawMeta) as Record<string, unknown>; }
          catch (parseErr) { this.log('debug', `[IndexWebpageToolExecutor] existing metadata parse skipped: ${errorText(parseErr)}`); }
        } else if (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
          currentObj = rawMeta as Record<string, unknown>;
        }
        const existingExtra = currentObj?.extra !== null && typeof currentObj?.extra === 'object' && !Array.isArray(currentObj?.extra)
          ? (currentObj.extra as Record<string, unknown>)
          : null;
        if (existingExtra?.trust_origin !== 'web_untrusted') {
          const nextExtra = (metadata.extra ?? {}) as Record<string, unknown>;
          const merged = {
            ...(currentObj ?? metadata),
            extra: { ...(existingExtra ?? {}), ...nextExtra },
          };
          updateResourceMetadata(txConn, resourceId, JSON.stringify(merged), Date.now());
        }
      }
      const units = unitBuilder.syncResourceUnits({
        resourceId,
        resourceType: 'file',
        data: null,
        ocrText: null,
        ocrPagesJson: null,
        blobHash,
        pageCount: null,
        extractedText: markdown,
        previewJson: null,
      });
      return {
        file,
        resourceId,
        unitsCreated: units.length,
        disposition,
      };
    };

    try {
      if (canUseHandleTx) {
        return handle.transaction!(tx => executeInTx(tx), { behavior: 'immediate' });
      }
      if (canUseSavepoint) {
        conn.exec('SAVEPOINT webpage_save_tx');
        try {
          const res = executeInTx(conn);
          conn.exec('RELEASE SAVEPOINT webpage_save_tx');
          return res;
        } catch (err) {
          try {
            conn.exec('ROLLBACK TO SAVEPOINT webpage_save_tx');
          } catch (rbErr) {
            this.log('debug', `[IndexWebpageToolExecutor] savepoint rollback failed: ${errorText(rbErr)}`);
          }
          try {
            conn.exec('RELEASE SAVEPOINT webpage_save_tx');
          } catch (relErr) {
            this.log('debug', `[IndexWebpageToolExecutor] savepoint release failed: ${errorText(relErr)}`);
          }
          throw err;
        }
      }
      return executeInTx(conn);
    } catch (error) {
      if ((canUseHandleTx || canUseSavepoint) && !blobExistedBefore && writtenBlobHash !== null && typeof repos.blobs.removeUnregisteredBlobFile === 'function') {
        try {
          repos.blobs.removeUnregisteredBlobFile(conn, blobsDir, writtenBlobHash);
        } catch (cleanupError) {
          this.log('warn', `[IndexWebpageToolExecutor] orphan blob cleanup failed: ${errorText(cleanupError)}`);
        }
      }
      if (error instanceof Error && error.message.includes('WEBPAGE_SAVE_FAILED')) {
        throw error;
      }
      throw backendError('WEBPAGE_SAVE_FAILED', messageOf(error), true);
    }
  }
}

export { fileToDstuNode };

/** Keep the imported error type available to declaration consumers. */
export type { IndexToolArgumentError };
