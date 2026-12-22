import { CommandError, definePlugin } from '../../kernel/api.ts';
import { AppError } from '../../platform/errors/api.ts';
import type { HttpRequestInit, HttpService } from '../../platform/http/api.ts';
import type { SettingsStore } from '../../platform/settings/api.ts';
import { createFeatureFlagCommands } from '../../platform/settings/feature-flag-commands.ts';
import type {} from '../../platform/storage/api.ts';
import { rustTrim } from '../../platform/util/portable.ts';
import type {} from '../agent-skills/api.ts';
import { artifactRoot } from '../agent-workspace/api.ts';
import type {} from '../vfs/api.ts';
import type {} from '../vfs-index/api.ts';
import type {} from '../vfs-repos/api.ts';
import type { AgentToolsService } from '../agent-skills/api.ts';
import type { VfsDatabase } from '../vfs/api.ts';
import type { PdfProcessingService, UnitBuilderService, VfsIndexService } from '../vfs-index/api.ts';
import type { VfsReposService } from '../vfs-repos/api.ts';
import type {
  BrowserCaptureRegionRect, BrowserCaptureRegionResult, BrowserCaptureVideoMomentResult,
  BrowserGrantLocalAccessResult, BrowserHandleDialogResult,
  BrowserImportDownloadToVfsResult, BrowserSavePageToVfsResult, BrowserVideoControlResult,
} from '../../../contracts/ipc/generated/L19-mcp-browser.ts';
import { browserToolPolicy, indexWebpageToolPolicy } from './api.ts';
import { BrowserToolExecutor } from './src/browser-tool-executor.ts';
import { createWebSearchFallback } from './src/web-search-fallback.ts';
import { IndexWebpageToolExecutor } from './src/index-webpage-executor.ts';
import {
  importDownloadToVfs as runLearningImportDownload,
  saveActivePageToVfs as runLearningSaveActivePage,
  type BrowserLearningVfsDeps,
} from './src/learning-bridge.ts';
import { doSearch, hasValidKeys, loadToolConfig, toolConfigFromEnv } from '../mcp/api.ts';
import { createWebSearchToolRegistry } from '../mcp/api.ts';
import type { SearchInput, SearchResult, ToolConfig } from '../mcp/api.ts';
import { isSafeRemoteUrl } from '../../platform/net-policy/node.ts';
import { networkProbe } from './src/network-probe.ts';
import { BrowserRuntimeService, type BrowserPlatform } from './src/browser-service.ts';
import { BrowserDatabase } from './src/database.ts';
import { CONTEXT_MENU_LEARNING_ACTION_EVENT, ShellBrowserSurface } from './src/surface-host.ts';
import { BrowserFailure } from './src/error.ts';
import { mapBrowserError, stateResult, type JsonValue } from './src/command-result.ts';
import { BROWSER_CONTENT_LABEL } from './src/session.ts';
import { nowTimestamp } from './src/time.ts';
import { registerSearchSettings } from './src/register-search-settings.ts';

function hasAnyKey(config: ToolConfig, engine: string): boolean {
  switch (engine) {
    case 'serpapi': return config.keys.serpapi !== null;
    case 'tavily': return config.keys.tavily !== null;
    case 'brave': return config.keys.brave !== null;
    case 'zhipu': return config.keys.zhipu !== null;
    case 'bocha': return config.keys.bocha !== null;
    case 'deepseek': return config.keys.deepseek !== null;
    default: return false;
  }
}
export default definePlugin({
  meta: {
    id: 'dstu.browser', lane: 'L19-mcp-browser',
    provides: ['webSearch', 'llmWebSearchFallback', 'browser', 'browserToolPolicy', 'webpageToolPolicy'],
    commands: [
      'get_cn_whitelist_config', 'get_provider_strategies_config', 'save_provider_strategies_config',
      'test_search_engine', 'test_web_search_connectivity', 'test_all_search_engines', 'network_probe',
      'browser_open_session', 'browser_promote_to_interactive', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload',
      'browser_get_state', 'browser_close', 'browser_focus', 'browser_release_surface_focus',
      'browser_set_surface_bounds', 'browser_set_surface_visibility', 'browser_get_surface_host_mode',
      'browser_content_user_input', 'browser_take_over', 'browser_share_tab',
      'browser_resume_agent_control', 'browser_snapshot', 'browser_click',
      'browser_type', 'browser_set_input_files', 'browser_list_downloads', 'browser_list_task_downloads',
      'browser_scroll', 'browser_screenshot', 'browser_list_tabs', 'browser_new_tab', 'browser_switch_tab',
      'browser_close_tab', 'browser_extract_content', 'browser_remote_input', 'browser_get_host_facts',
      'browser_save_page_to_vfs', 'browser_import_download_to_vfs', 'browser_handle_dialog',
      'browser_grant_local_access', 'browser_capture_region',
      'browser_video_control', 'browser_capture_video_moment',
      'browser_screencast_ack', 'browser_reconnect_remote'],
  },
  inject: ['settings', 'storage', 'log', 'featureFlags'],
  apply(ctx) {
    const searchLog = (message: string): void => {
      ctx.log?.logger?.('dstu_mcp::tools::web_search')?.warn?.(message);
    };
    // Optional `http` service routes web search through Host proxy & network policy when present,
    // while keeping minimal/test hosts without `http` working over `globalThis.fetch`.
    let optionalHttp: HttpService | undefined = ctx.get('http') as HttpService | undefined;
    ctx.inject(['http'], scoped => {
      optionalHttp = scoped.http;
      scoped.effect(() => () => { optionalHttp = undefined; });
    });
    const httpFetch: typeof fetch = (input, init) => {
      const http = optionalHttp ?? (ctx.get('http') as HttpService | undefined);
      if (http !== undefined && typeof http.fetch === 'function') {
        return http.fetch(input instanceof Request ? input.url : input, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body as HttpRequestInit['body'],
          signal: init?.signal ?? undefined,
          redirect: init?.redirect,
        });
      }
      return globalThis.fetch(input, init);
    };
    // L13 loads config before emitting its start event, then searches with the run signal.
    const webSearchDoSearch = async (
      first: SearchInput | ToolConfig, input?: SearchInput | AbortSignal, signal?: AbortSignal,
    ): Promise<SearchResult> => {
      if (input === undefined || 'aborted' in input) {
        return doSearch(await loadToolConfig(ctx.settings, searchLog), first as SearchInput, searchLog, input, httpFetch);
      }
      return doSearch(first as ToolConfig, input, searchLog, signal, httpFetch);
    };
    ctx.provide('webSearch', {
      loadConfig: async (settings: SettingsStore | null): Promise<ToolConfig> =>
        settings === null ? toolConfigFromEnv() : loadToolConfig(settings, searchLog),
      doSearch: webSearchDoSearch,
    });
    // tools/mod.rs:630-648 install_web_search_fallback: llm's supports_tools=false injection path.
    ctx.provide('llmWebSearchFallback', createWebSearchFallback({
      settings: ctx.settings,
      emit: (event, payload) => { ctx.backendEvents.emit(event, payload); },
      log: (level, message) => { ctx.log?.logger?.('dstu_mcp::tools')?.[level]?.(message); },
      searchLog,
      fetchImpl: httpFetch,
    }));
    const flagCommands = createFeatureFlagCommands({
      featureFlags: ctx.featureFlags, settings: ctx.settings, appVersion: ctx.app.version, debug: ctx.app.debug,
    });
    const featureFlagEnabled = (name: string): boolean => flagCommands.isFeatureEnabled({ featureName: name });
    const platform = ctx.app.platform as BrowserPlatform;
    const injectedSurface = ctx.get('browserSurface');
    const rawSurface = injectedSurface ?? new ShellBrowserSurface(ctx.shell, platform, ctx.backendEvents);
    const surface = injectedSurface !== undefined
      ? rawSurface
      : new Proxy(rawSurface, {
        get(target, prop, receiver) {
          if (prop === 'subscribe') {
            return (callbacks: Record<string, unknown>) => {
              const wrappedCallbacks = {
                ...callbacks,
                // Suppress stripped contextMenuLearningAction from ShellBrowserSurface when backendEvents carries full fields.
                ...(ctx.backendEvents !== undefined && typeof callbacks.contextMenuLearningAction === 'function'
                  ? { contextMenuLearningAction: undefined }
                  : {}),
              };
              const unsubInner = target.subscribe(wrappedCallbacks as Parameters<typeof target.subscribe>[0]);
              let activeRichHandler: ((arg: Record<string, unknown>) => void) | null =
                typeof callbacks.contextMenuLearningAction === 'function'
                  ? (callbacks.contextMenuLearningAction as (arg: Record<string, unknown>) => void)
                  : null;
              if (ctx.backendEvents !== undefined && activeRichHandler !== null) {
                ctx.backendEvents.listen(CONTEXT_MENU_LEARNING_ACTION_EVENT, (payload, source) => {
                  if (activeRichHandler === null) return;
                  if (source?.native !== true || source.webview !== BROWSER_CONTENT_LABEL) return;
                  const rec = (payload ?? {}) as Record<string, unknown>;
                  if (typeof rec.action !== 'string' || typeof rec.selectionText !== 'string') return;
                  activeRichHandler({
                    action: rec.action,
                    selectionText: rec.selectionText,
                    ...(typeof rec.selectionMarkdown === 'string' ? { selectionMarkdown: rec.selectionMarkdown } : {}),
                    ...(typeof rec.highlightUrl === 'string' ? { highlightUrl: rec.highlightUrl } : {}),
                    pageUrl: typeof rec.pageUrl === 'string' ? rec.pageUrl : (typeof rec.url === 'string' ? rec.url : null),
                    pageTitle: typeof rec.pageTitle === 'string' ? rec.pageTitle : (typeof rec.title === 'string' ? rec.title : null),
                    url: typeof rec.url === 'string' ? rec.url : (typeof rec.pageUrl === 'string' ? rec.pageUrl : null),
                    title: typeof rec.title === 'string' ? rec.title : (typeof rec.pageTitle === 'string' ? rec.pageTitle : null),
                  });
                });
              }
              return () => {
                activeRichHandler = null;
                unsubInner();
              };
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    const browserService = new BrowserRuntimeService({
      db: new BrowserDatabase({
        database: name => ctx.storage.database(name),
        pathOf: name => ctx.storage.pathOf(name),
      }),
      settings: ctx.settings,
      surface,
      ...(injectedSurface === undefined ? {
        cancelDownload: async ({ url, filename, savePath }) => {
          await ctx.shell.request('browser.cancelDownload', { url, filename, savePath });
        },
      } : {}),
      platform,
      featureFlags: { isEnabled: featureFlagEnabled },
      emit: (event, payload) => { ctx.backendEvents.emit(event, payload); },
      log: (level, message) => { ctx.log?.logger?.('dstu_browser')?.[level]?.(message); },
      // extensions.rs:186 ChatV2DownloadArtifactRoot: runtime_roots::artifact_root(app, id, true).path
      artifactRoot: async chatSessionId => artifactRoot(ctx.app.dataDir, chatSessionId, true).path,
    });
    ctx.effect(() => () => browserService.dispose());
    ctx.provide('browser', browserService);
    ctx.provide('browserToolPolicy', browserToolPolicy);
    ctx.provide('webpageToolPolicy', indexWebpageToolPolicy);
    // `test_search_engine`: shared by the IPC command and `dstu_config_search_test`.
    const testSearchEngine = async (engine: string) => {
      const started = performance.now();
      // cmd/web_search.rs:485-512: `num_results` is not a WebSearchTool field, so top_k stays 5.
      const registry = createWebSearchToolRegistry({ doSearch: (input, signal) => webSearchDoSearch(input, signal) });
      const [ok, , error] = await registry.callTool(
        'web_search',
        { query: 'AI artificial intelligence', num_results: 3, force_engine: engine },
        { supports_tools: true, mcp_client: null, stream_event: null, stage: 'test', memory_enabled: null },
      );
      const responseTime = Math.trunc(performance.now() - started);
      if (ok) return { ok: true, message: `${engine}搜索引擎连接正常`, response_time: responseTime, test_query: 'AI artificial intelligence' };
      const errorMessageText = error ?? '未知错误';
      return {
        ok: false, message: `${engine}搜索引擎测试失败: ${errorMessageText}`,
        response_time: responseTime, test_query: 'AI artificial intelligence', error_details: errorMessageText,
      };
    };
    const browserExecutor = new BrowserToolExecutor({
      service: () => browserService,
      settings: ctx.settings,
      featureFlagEnabled,
      searchConfig: {
        settings: ctx.settings,
        emit: (event, payload) => { ctx.backendEvents.emit(event, payload); },
        testEngine: engine => testSearchEngine(engine),
        log: (level, message) => { ctx.log?.logger?.('dstu_browser_search_config')?.[level]?.(message); },
      },
      runtimeRoots: () => ctx.get('runtimeRoots') ?? null,
      artifactRoot: chatSessionId => artifactRoot(ctx.app.dataDir, chatSessionId, true).path,
      log: (level, message) => { ctx.log?.logger?.('dstu_browser_agent')?.[level]?.(message); },
    });
    const vfsDatabase = (): VfsDatabase | undefined =>
      ctx.get('vfsDatabase') as VfsDatabase | undefined;
    const learningVfsDeps: BrowserLearningVfsDeps = {
      connection: () => {
        const database = vfsDatabase();
        if (database === undefined) return null;
        try { return database.getConnSafe(); }
        catch (error) {
          ctx.log?.logger?.('dstu_browser_agent')?.warn?.(
            `[BrowserLearningBridge] VFS connection unavailable: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      },
      blobsDir: () => vfsDatabase()?.blobsDir() ?? null,
      repos: () => (ctx.get('vfsRepo') as VfsReposService | undefined) ?? null,
      unitBuilder: () => (ctx.get('vfsUnitBuilder') as UnitBuilderService | undefined) ?? null,
      indexing: () => (ctx.get('vfsIndex') as VfsIndexService | undefined)?.indexing ?? null,
      pdfProcessing: () => (ctx.get('vfsPdfProcessing') as PdfProcessingService | undefined) ?? null,
      emit: (event, payload) => { ctx.backendEvents.emit(event, payload); },
      log: (level, message) => { ctx.log?.logger?.('dstu_browser_agent')?.[level]?.(message); },
    };
    browserService.setLearningBridge({
      savePageToVfs: async (request) => {
        const state = browserService.getState(request.sessionId) ?? browserService.getActiveState();
        const saved = await runLearningSaveActivePage(
          {
            ...learningVfsDeps,
            readActivePage: async () => {
              const extracted = await browserService.extractContent(request.sessionId, {
                mode: request.mode === 'full' ? 'article' : 'article',
              });
              const obj = extracted !== null && typeof extracted === 'object' && !Array.isArray(extracted)
                ? extracted as Record<string, JsonValue>
                : {};
              const url = typeof obj.url === 'string' && obj.url.trim() !== ''
                ? obj.url
                : (state?.url ?? '');
              const title = request.title
                ?? (typeof obj.title === 'string' && obj.title.trim() !== '' ? obj.title : state?.title ?? null);
              const markdown = typeof obj.markdown === 'string'
                ? obj.markdown
                : (typeof extracted === 'string' ? extracted : '');
              const metaTags: Array<{ name?: string | null; property?: string | null; content?: string | null }> = [];
              let html: string | null = typeof obj.html === 'string' ? obj.html : null;
              try {
                const metaRaw = await browserService.extractContent(request.sessionId, { mode: 'metadata' });
                if (metaRaw !== null && typeof metaRaw === 'object' && !Array.isArray(metaRaw)) {
                  const m = metaRaw as Record<string, JsonValue>;
                  if (typeof m.html === 'string' && html === null) html = m.html;
                  if (Array.isArray(m.metaTags)) {
                    for (const tag of m.metaTags) {
                      if (tag !== null && typeof tag === 'object' && !Array.isArray(tag)) {
                        const t = tag as Record<string, JsonValue>;
                        metaTags.push({
                          name: typeof t.name === 'string' ? t.name : null,
                          property: typeof t.property === 'string' ? t.property : null,
                          content: typeof t.content === 'string' ? t.content : null,
                        });
                      }
                    }
                  }
                  const hasMetaTag = (...names: string[]): boolean => {
                    const lower = new Set(names.map(item => item.toLowerCase()));
                    return metaTags.some(tag => lower.has((tag.name ?? tag.property ?? '').trim().toLowerCase()));
                  };
                  const metaObj = m.metadata !== null && typeof m.metadata === 'object' && !Array.isArray(m.metadata)
                    ? m.metadata as Record<string, JsonValue>
                    : m;
                  if (
                    !hasMetaTag('citation_title', 'dc.title', 'dcterms.title')
                    && typeof metaObj.title === 'string'
                    && metaObj.title.trim() !== ''
                  ) {
                    metaTags.push({ name: 'citation_title', content: metaObj.title.trim() });
                  }
                  if (!hasMetaTag('citation_author', 'dc.creator', 'dcterms.creator')) {
                    if (Array.isArray(metaObj.authors)) {
                      for (const author of metaObj.authors) {
                        if (typeof author === 'string' && author.trim() !== '') {
                          metaTags.push({ name: 'citation_author', content: author.trim() });
                        }
                      }
                    } else if (typeof metaObj.authors === 'string' && metaObj.authors.trim() !== '') {
                      for (const author of metaObj.authors.split(/[,;]/)) {
                        if (author.trim() !== '') {
                          metaTags.push({ name: 'citation_author', content: author.trim() });
                        }
                      }
                    }
                  }
                  if (
                    !hasMetaTag('citation_doi')
                    && typeof metaObj.doi === 'string'
                    && metaObj.doi.trim() !== ''
                  ) {
                    metaTags.push({ name: 'citation_doi', content: metaObj.doi.trim() });
                  }
                  if (
                    !hasMetaTag('citation_publication_date', 'citation_date', 'citation_year', 'dc.date', 'dcterms.issued')
                    && typeof metaObj.year === 'string'
                    && metaObj.year.trim() !== ''
                  ) {
                    metaTags.push({ name: 'citation_publication_date', content: metaObj.year.trim() });
                  }
                  if (
                    !hasMetaTag('citation_pdf_url', 'eprints.document_url', 'bepress_citation_pdf_url')
                    && typeof metaObj.pdfUrl === 'string'
                    && metaObj.pdfUrl.trim() !== ''
                  ) {
                    metaTags.push({ name: 'citation_pdf_url', content: metaObj.pdfUrl.trim() });
                  }
                  if (
                    !hasMetaTag(
                      'citation_journal_title',
                      'citation_conference_title',
                      'citation_inbook_title',
                      'citation_book_title',
                      'dc.source',
                      'dcterms.ispartof',
                    )
                    && typeof metaObj.venue === 'string'
                    && metaObj.venue.trim() !== ''
                  ) {
                    const venueTrimmed = metaObj.venue.trim();
                    const isConference = metaObj.entryType === 'inproceedings'
                      || /\b(?:proc\.|proceedings|conference|workshop|symposium|neurips|nips|icml|iclr|cvpr|iccv|eccv|acl|emnlp|naacl|aaai|ijcai|kdd|sigmod|vldb|osdi|sosp|chi|usenix)\b/i.test(venueTrimmed);
                    metaTags.push({
                      name: isConference ? 'citation_conference_title' : 'citation_journal_title',
                      content: venueTrimmed,
                    });
                  }
                }
              } catch (metaError) {
                ctx.log?.logger?.('dstu_browser_agent')?.debug?.(
                  `[BrowserLearningBridge] metadata extraction skipped: ${metaError instanceof Error ? metaError.message : String(metaError)}`,
                );
              }
              return {
                url,
                title,
                markdown,
                ...(html !== null ? { html } : {}),
                ...(metaTags.length > 0 ? { metaTags } : {}),
              };
            },
          },
          {
            title: request.title ?? null,
            folderId: request.folderId ?? null,
          },
        );
        if (!saved.ok) {
          return {
            ok: false,
            vfsPath: null,
            documentId: null,
            url: state?.url ?? '',
            title: request.title ?? state?.title ?? '',
            trustOrigin: 'web_untrusted',
            indexed: false,
            error: saved.error,
          };
        }
        return {
          ok: true,
          vfsPath: saved.path,
          documentId: saved.resourceId,
          fileId: saved.fileId,
          url: saved.academicMetadata?.url ?? state?.url ?? '',
          title: request.title ?? saved.academicMetadata?.title ?? state?.title ?? saved.path,
          trustOrigin: saved.trustOrigin,
          indexed: saved.indexed,
          disposition: saved.disposition,
          pdfUrl: saved.academicMetadata?.pdfUrl ?? null,
          bibtex: saved.academicMetadata?.bibtex ?? null,
          doi: saved.academicMetadata?.doi ?? null,
          academicMetadata: saved.academicMetadata
            ? {
              ...saved.academicMetadata,
              authors: [...saved.academicMetadata.authors],
              sources: [...saved.academicMetadata.sources],
            }
            : null,
        };
      },
      importDownloadToVfs: async (request) => {
        let downloadId = request.downloadId?.trim() ?? '';
        if (downloadId === '') {
          const all = browserService.listDownloads(request.sessionId);
          const latest = [...all].reverse().find(item => item.state === 'completed') ?? all.at(-1);
          downloadId = latest?.id ?? '';
        }
        if (downloadId === '') {
          return {
            ok: false,
            downloadId: '',
            vfsPath: null,
            documentId: null,
            filename: '',
            indexed: false,
            error: 'no_download_available: 当前浏览器会话暂无可导入的已完成下载',
          };
        }
        const imported = await runLearningImportDownload(
          {
            ...learningVfsDeps,
            downloads: browserService.downloadRuntime(),
          },
          {
            downloadId,
            folderId: request.folderId ?? null,
            browserSessionId: request.sessionId,
            ...(request.trustedUiImport
              ? {}
              : { chatSessionId: request.chatSessionId ?? '' }),
            title: request.title ?? null,
          },
        );
        if (!imported.ok) {
          return {
            ok: false,
            downloadId,
            vfsPath: null,
            documentId: null,
            filename: '',
            indexed: false,
            error: imported.error,
          };
        }
        return {
          ok: true,
          downloadId,
          vfsPath: imported.path,
          documentId: imported.resourceId,
          filename: imported.filename,
          sha256: imported.sha256,
          indexed: imported.indexed,
        };
      },
    });
    const indexExecutor = new IndexWebpageToolExecutor({
      connection: () => {
        const database = vfsDatabase();
        if (database === undefined) return null;
        try { return database.getConnSafe(); }
        catch (error) {
          ctx.log?.logger?.('dstu_browser_agent')?.warn?.(
            `[IndexWebpageToolExecutor] VFS connection unavailable: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      },
      blobsDir: () => vfsDatabase()?.blobsDir() ?? null,
      repos: () => (ctx.get('vfsRepo') as VfsReposService | undefined) ?? null,
      unitBuilder: () => (ctx.get('vfsUnitBuilder') as UnitBuilderService | undefined) ?? null,
      indexing: () => (ctx.get('vfsIndex') as VfsIndexService | undefined)?.indexing ?? null,
      statusSummary: () => {
        const index = ctx.get('vfsIndex') as VfsIndexService | undefined;
        return index?.getStatusSummary?.() ?? null;
      },
      log: (level, message) => { ctx.log?.logger?.('dstu_browser_agent')?.[level]?.(message); },
    });
    // L07 publishes the executor registration surface; L04's ToolExecutorRegistry
    // consumes `toolExecutors()` when it assembles dispatch. Register lazily so
    // plugin load order does not matter.
    let toolExecutorsRegistered = false;
    ctx.inject(['agentTools'], scoped => {
      if (toolExecutorsRegistered) return;
      const tools = scoped.get('agentTools') as AgentToolsService | undefined;
      if (tools === undefined || typeof tools.registerToolExecutors !== 'function') return;
      tools.registerToolExecutors([browserExecutor, indexExecutor]);
      toolExecutorsRegistered = true;
      scoped.effect(() => () => { toolExecutorsRegistered = false; });
    });
    const browserFail = (error: unknown): never => {
      if (error instanceof BrowserFailure) throw new CommandError(mapBrowserError(error.error));
      if (error instanceof CommandError) throw error;
      throw new CommandError(error instanceof Error ? error.message : String(error));
    };
    const browserState = async (sessionId: string) => {
      const state = browserService.getState(sessionId);
      if (state === null) throw new CommandError(`NOT_FOUND: session ${sessionId}`);
      return stateResult(
        state, browserService.getHistoryEntries(sessionId), platform, browserService.agentAutomationSupported(),
      );
    };
    ctx.commands.register<{ url: string; displayName?: string | null; chatSessionId?: string | null; reuseExisting?: boolean | null; fromAgent?: boolean | null }>(
      'browser_open_session', async args => {
        try {
          const state = await browserService.openSession({
            url: args.url, displayName: args.displayName ?? null,
            chatSessionId: args.chatSessionId ?? null,
            reuseExisting: args.reuseExisting ?? true, fromAgent: args.fromAgent ?? false,
          });
          return stateResult(
            state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
          );
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId: string }>('browser_promote_to_interactive', async ({ sessionId }) => {
      try {
        await browserService.promoteToInteractive(sessionId);
        return await browserState(sessionId);
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; url: string; replace?: boolean | null; fromAgent?: boolean | null }>(
      'browser_navigate', async args => {
        try {
          const state = await browserService.navigate(
            args.sessionId, args.url, args.replace ?? false, args.fromAgent ?? false,
          );
          return stateResult(
            state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
          );
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId: string }>('browser_back', async ({ sessionId }) => {
      try {
        const state = await browserService.back(sessionId);
        return stateResult(
          state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string }>('browser_forward', async ({ sessionId }) => {
      try {
        const state = await browserService.forward(sessionId);
        return stateResult(
          state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; hard?: boolean | null }>('browser_reload', async ({ sessionId }) => {
      try {
        const state = await browserService.reload(sessionId);
        return stateResult(
          state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId?: string | null }>('browser_get_state', async ({ sessionId }) => {
      try {
        await browserService.assertGatesOpen();
        if (sessionId !== undefined && sessionId !== null) return await browserState(sessionId);
        const state = browserService.getActiveState();
        return state === null ? null : stateResult(
          state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId?: string | null }>('browser_close', async ({ sessionId }) => {
      try {
        if (sessionId !== undefined && sessionId !== null) {
          const active = browserService.getActiveState();
          if (active === null || active.id !== sessionId) throw new CommandError(`NOT_FOUND: session ${sessionId}`);
        }
        await browserService.closeSession();
        return null;
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId?: string | null }>('browser_focus', async ({ sessionId }) => {
      try {
        await browserService.assertGatesOpen();
        let id = sessionId ?? null;
        if (id === null) {
          const active = browserService.getActiveState();
          if (active === null) throw new CommandError('NOT_FOUND: no active browser session');
          id = active.id;
        }
        await browserService.focus(id);
        return null;
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string }>('browser_release_surface_focus', async ({ sessionId }) => {
      try {
        await browserService.assertGatesOpen();
        await browserService.releaseSurfaceFocus(sessionId);
        return null;
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{
      sessionId: string; x: number; y: number; width: number; height: number;
      viewportWidth: number; viewportHeight: number;
      occlusions?: import('./api.ts').SurfaceCssOcclusion[] | null;
      inputOcclusions?: import('./api.ts').SurfaceCssOcclusion[] | null;
      sequence: number;
    }>('browser_set_surface_bounds', async args => {
      try {
        await browserService.assertGatesOpen();
        return await browserService.setSurfaceBounds(
          args.sessionId, args.x, args.y, args.width, args.height,
          args.viewportWidth, args.viewportHeight,
          args.occlusions ?? [], args.inputOcclusions ?? [], args.sequence,
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; visible: boolean; focus?: boolean | null }>(
      'browser_set_surface_visibility', async args => {
        try {
          await browserService.assertGatesOpen();
          return await browserService.setSurfaceVisibility(
            args.sessionId, args.visible, args.focus ?? false,
          );
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register('browser_get_surface_host_mode', () => browserService.getSurfaceHostMode());
    const isUntrustedBrowserContentLabel = (label?: string | null): boolean =>
      label === BROWSER_CONTENT_LABEL
      || (typeof label === 'string' && label.startsWith(`${BROWSER_CONTENT_LABEL}-`));

    ctx.commands.register<{ sessionId: string; nonce: string; kind: string }>(
      'browser_content_user_input', (args, call) => {
        try {
          if (!isUntrustedBrowserContentLabel(call.source.webview)) {
            throw new CommandError('FORBIDDEN: trusted browser input requires browser-content Webview');
          }
          browserService.contentUserInput(args.sessionId, args.nonce, args.kind);
          return null;
        } catch (error) { return browserFail(error); }
      });
    const assertTrustedAppUiCaller = (
      command: string,
      call?: { source?: { window?: string; webview?: string | null } },
    ): void => {
      if (
        isUntrustedBrowserContentLabel(call?.source?.webview)
        || isUntrustedBrowserContentLabel(call?.source?.window)
      ) {
        throw new CommandError(`FORBIDDEN: ${command} is restricted to trusted application UI`);
      }
    };
    ctx.commands.register('browser_take_over', async (_args, call) => {
      try {
        assertTrustedAppUiCaller('browser_take_over', call);
        await browserService.assertGatesOpen();
        const state = browserService.takeOver();
        return stateResult(
          state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{
      sessionId?: string | null;
      chatSessionId: string;
      tabId?: string | null;
      tabIds?: string[] | null;
      revoke?: boolean | null;
    }>('browser_share_tab', async (args, call) => {
      try {
        assertTrustedAppUiCaller('browser_share_tab', call);
        const state = await browserService.shareTab({
          sessionId: args.sessionId ?? null,
          chatSessionId: args.chatSessionId,
          tabId: args.tabId ?? null,
          tabIds: args.tabIds ?? null,
          revoke: args.revoke ?? false,
        });
        return stateResult(
          state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
        );
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{
      sessionId?: string | null;
      handoffId?: string | null;
      chatSessionId?: string | null;
      tabId?: string | null;
      cancel?: boolean | null;
    }>('browser_resume_agent_control', async (args, call) => {
      try {
        assertTrustedAppUiCaller('browser_resume_agent_control', call);
        return await browserService.resumeAgentControl({
          sessionId: args?.sessionId ?? null,
          handoffId: args?.handoffId ?? null,
          chatSessionId: args?.chatSessionId ?? null,
          tabId: args?.tabId ?? null,
          cancel: args?.cancel ?? false,
        });
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; maxChars?: number | null }>('browser_snapshot', async args => {
      try {
        return await browserService.snapshot(args.sessionId, args.maxChars ?? null);
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; ref: string }>('browser_click', async args => {
      try { return await browserService.click(args.sessionId, args.ref); }
      catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; ref: string; text: string; submit?: boolean | null }>(
      'browser_type', async args => {
        try { return await browserService.type(args.sessionId, args.ref, args.text, args.submit ?? false); }
        catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId: string; ref: string; files: JsonValue }>(
      'browser_set_input_files', async args => {
        try { return await browserService.setInputFiles(args.sessionId, args.ref, args.files); }
        catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId: string }>('browser_list_downloads', async ({ sessionId }) => {
      try {
        await browserService.assertGatesOpen();
        browserService.getState(sessionId);
        return browserService.listDownloads(sessionId);
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ chatSessionId: string }>('browser_list_task_downloads', async ({ chatSessionId }) => {
      try {
        await browserService.assertGatesOpen();
        return browserService.listTaskDownloads(chatSessionId);
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; direction?: string | null; amount?: number | null; ref?: string | null }>(
      'browser_scroll', async args => {
        try {
          return await browserService.scroll(
            args.sessionId, args.direction ?? null, args.amount ?? null, args.ref ?? null,
          );
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{
      sessionId: string; fullPage?: boolean | null; annotate?: boolean | null;
      maxWidth?: number | null; quality?: number | null;
    }>('browser_screenshot', async args => {
      try {
        return await browserService.screenshot(args.sessionId, {
          ...(args.fullPage != null ? { fullPage: args.fullPage } : {}),
          ...(args.annotate != null ? { annotate: args.annotate } : {}),
          ...(args.maxWidth != null ? { maxWidth: args.maxWidth } : {}),
          ...(args.quality != null ? { quality: args.quality } : {}),
        });
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string }>('browser_list_tabs', async ({ sessionId }) => {
      try { return await browserService.listTabs(sessionId); }
      catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; url: string; fromAgent?: boolean | null }>(
      'browser_new_tab', async args => {
        try { return await browserService.newTab(args.sessionId, args.url, args.fromAgent ?? false); }
        catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId: string; tabId: string }>('browser_switch_tab', async args => {
      try { return await browserService.switchTab(args.sessionId, args.tabId); }
      catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; tabId: string }>('browser_close_tab', async args => {
      try { return await browserService.closeTab(args.sessionId, args.tabId); }
      catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId: string; maxChars?: number | null; startIndex?: number | null; selectionOnly?: boolean | null }>(
      'browser_extract_content', async (args, call) => {
        try {
          if (args.selectionOnly === true) assertTrustedAppUiCaller('browser_extract_content', call);
          return await browserService.extractContent(args.sessionId, {
            ...(args.selectionOnly === true ? { selectionOnly: true } : {}),
            ...(args.maxChars != null ? { maxChars: args.maxChars } : {}),
            ...(args.startIndex != null ? { startIndex: args.startIndex } : {}),
          });
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId: string; event: import('./api.ts').BrowserRemoteInputEvent }>(
      'browser_remote_input', async args => {
        try {
          await browserService.remoteInput(args.sessionId, args.event);
          return null;
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId?: string | null }>('browser_get_host_facts', async ({ sessionId }) => {
      try {
        await browserService.assertGatesOpen();
        return browserService.getHostFacts(sessionId ?? null);
      } catch (error) { return browserFail(error); }
    });
    ctx.commands.register<{ sessionId?: string | null; folderId?: string | null }>(
      'browser_save_page_to_vfs', async (args, call): Promise<BrowserSavePageToVfsResult> => {
        try {
          assertTrustedAppUiCaller('browser_save_page_to_vfs', call);
          await browserService.assertGatesOpen();
          const active = args?.sessionId != null && args.sessionId !== ''
            ? browserService.getState(args.sessionId)
            : browserService.getActiveState();
          if (active === null) {
            return { ok: false, error: 'NOT_FOUND: no active browser session' };
          }
          const saved = await browserService.savePageToVfs({
            sessionId: active.id,
            chatSessionId: active.chatSessionId ?? active.sharedTab?.chatSessionId ?? '',
            folderId: args?.folderId ?? null,
          });
          if (!saved.ok) {
            return { ok: false, error: saved.error ?? 'save page failed' };
          }
          return {
            ok: true,
            ...(saved.documentId ? { resourceId: saved.documentId } : {}),
            ...(saved.fileId ? { fileId: saved.fileId } : {}),
            ...(saved.vfsPath ? { path: saved.vfsPath } : {}),
            ...(saved.title ? { title: saved.title } : {}),
            ...(saved.url ? { url: saved.url } : {}),
            ...(saved.disposition ? { disposition: saved.disposition } : {}),
            indexed: saved.indexed,
            ...(saved.pdfUrl !== undefined ? { pdfUrl: saved.pdfUrl } : {}),
            ...(saved.bibtex !== undefined ? { bibtex: saved.bibtex } : {}),
            ...(saved.doi !== undefined ? { doi: saved.doi } : {}),
            ...(saved.academicMetadata !== undefined ? { academicMetadata: saved.academicMetadata } : {}),
          };
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ downloadId: string; folderId?: string | null }>(
      'browser_import_download_to_vfs', async (args, call): Promise<BrowserImportDownloadToVfsResult> => {
        try {
          assertTrustedAppUiCaller('browser_import_download_to_vfs', call);
          await browserService.assertGatesOpen();
          const active = browserService.getActiveState();
          if (active === null) {
            return { ok: false, error: 'NOT_FOUND: no active browser session' };
          }
          const imported = await browserService.importDownloadToVfs({
            sessionId: active.id,
            chatSessionId: active.chatSessionId ?? active.sharedTab?.chatSessionId ?? null,
            downloadId: args.downloadId,
            folderId: args.folderId ?? null,
            trustedUiImport: true,
          });
          if (!imported.ok) {
            return { ok: false, error: imported.error ?? 'import download failed' };
          }
          return {
            ok: true,
            ...(imported.documentId ? { resourceId: imported.documentId } : {}),
            ...(imported.vfsPath ? { path: imported.vfsPath } : {}),
          };
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId?: string | null; accept: boolean; promptText?: string | null }>(
      'browser_handle_dialog', async (args, call): Promise<BrowserHandleDialogResult> => {
        try {
          assertTrustedAppUiCaller('browser_handle_dialog', call);
          await browserService.assertGatesOpen();
          const targetId = args.sessionId ?? browserService.getActiveState()?.id ?? null;
          if (targetId === null) {
            return { ok: false, error: 'NOT_FOUND: no active browser session' };
          }
          await browserService.handleDialog(targetId, {
            accept: args.accept,
            ...(args.promptText != null ? { promptText: args.promptText } : {}),
          });
          return { ok: true };
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ origin: string; scope: 'session' | 'once' }>(
      'browser_grant_local_access', async (args, call): Promise<BrowserGrantLocalAccessResult> => {
        try {
          assertTrustedAppUiCaller('browser_grant_local_access', call);
          await browserService.assertGatesOpen();
          return await browserService.grantLocalAccess(args.origin, args.scope);
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId?: string | null; rect?: BrowserCaptureRegionRect | null }>(
      'browser_capture_region', async (args, call): Promise<BrowserCaptureRegionResult> => {
        try {
          assertTrustedAppUiCaller('browser_capture_region', call);
          return await browserService.captureRegion(args?.sessionId ?? null, args?.rect ?? null);
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{
      sessionId?: string | null;
      action: 'inspect' | 'seek' | 'set_rate' | 'toggle_play' | 'play' | 'pause';
      timeSec?: number | null;
      playbackRate?: number | null;
    }>(
      'browser_video_control', async (args, call): Promise<BrowserVideoControlResult> => {
        try {
          assertTrustedAppUiCaller('browser_video_control', call);
          return await browserService.videoControl(args?.sessionId ?? null, {
            action: args.action,
            timeSec: args.timeSec ?? null,
            playbackRate: args.playbackRate ?? null,
          });
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{
      sessionId?: string | null;
      quality?: number | null;
      maxWidth?: number | null;
      hideOverlayChrome?: boolean | null;
    }>(
      'browser_capture_video_moment', async (args, call): Promise<BrowserCaptureVideoMomentResult> => {
        try {
          assertTrustedAppUiCaller('browser_capture_video_moment', call);
          return await browserService.captureVideoMoment(args?.sessionId ?? null, {
            quality: args?.quality ?? null,
            maxWidth: args?.maxWidth ?? null,
            hideOverlayChrome: args?.hideOverlayChrome ?? null,
          });
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{
      sessionId?: string | null;
      frameSeq?: number | null;
      timestamp?: number | null;
      frameSessionId?: number | null;
    }>(
      'browser_screencast_ack', async (args, call) => {
        try {
          assertTrustedAppUiCaller('browser_screencast_ack', call);
          return await browserService.screencastAck({
            sessionId: args?.sessionId ?? null,
            frameSeq: args?.frameSeq ?? null,
            timestamp: args?.timestamp ?? null,
            frameSessionId: args?.frameSessionId ?? null,
          });
        } catch (error) { return browserFail(error); }
      });
    ctx.commands.register<{ sessionId?: string | null }>(
      'browser_reconnect_remote', async (args, call) => {
        try {
          assertTrustedAppUiCaller('browser_reconnect_remote', call);
          const state = await browserService.reconnectRemote(args?.sessionId ?? null);
          return stateResult(
            state, browserService.getHistoryEntries(state.id), platform, browserService.agentAutomationSupported(),
          );
        } catch (error) { return browserFail(error); }
      });
    registerSearchSettings(ctx, () => {
      ctx.log?.logger?.('deep_student::cmd::web_search')?.info?.('Provider策略配置已保存');
    });

    ctx.commands.register<{ engine: string }>('test_search_engine', async ({ engine }) => {
      return await testSearchEngine(engine);
    });

    // RUST-FIX(RF-W05-web-search-connectivity-unregistered): cmd/web_search.rs:43 is a #[tauri::command] the
    // frontend wraps (settingsApi.ts), but Rust never put it in generate_handler!, so invoking it always failed.
    ctx.commands.register<{ engine?: string | null }>('test_web_search_connectivity', async ({ engine }) => {
      const config = await loadToolConfig(ctx.settings, searchLog);
      if (engine != null && rustTrim(engine) !== '') config.default_engine = engine;
      const result = await doSearch(config, {
        query: 'connectivity test', top_k: 1, engine: null, site: null,
        time_range: null, start: null, force_engine: null,
      }, searchLog, undefined, httpFetch);
      return result.ok ? { success: true, usage: result.usage ?? null } : { success: false, detail: result };
    });

    ctx.commands.register('test_all_search_engines', async () => {
      const config = await loadToolConfig(ctx.settings, searchLog);
      const engines: [string, string][] = [
        ['bing_rss', 'Bing RSS（免费）'], ['google_cse', 'Google CSE'], ['serpapi', 'SerpAPI'],
        ['tavily', 'Tavily'], ['brave', 'Brave'], ['searxng', 'SearXNG'],
        ['zhipu', '智谱 AI'], ['bocha', '博查 AI'], ['deepseek', 'DeepSeek 官方搜索'],
      ];
      const results: Record<string, unknown> = {};
      for (const [engineId, engineName] of engines) {
        const started = performance.now();
        const hasConfig = engineId === 'bing_rss' ? true
          : engineId === 'google_cse' ? config.keys.google_cse !== null && config.keys.google_cse_cx !== null
            : engineId === 'searxng' ? config.keys.searxng_endpoint !== null
              : hasAnyKey(config, engineId);
        if (!hasConfig) {
          results[engineId] = { name: engineName, status: 'not_configured', message: '缺少API密钥或端点配置', elapsed_ms: 0 };
          continue;
        }
        const result = await doSearch(config, {
          query: 'test connectivity', top_k: 1, engine: engineId, site: null,
          time_range: null, start: null, force_engine: null,
        }, searchLog, undefined, httpFetch);
        const elapsed = Math.trunc(performance.now() - started);
        if (result.ok) {
          results[engineId] = {
            name: engineName, status: 'success', message: '连接成功', elapsed_ms: elapsed,
            results_count: result.citations?.length ?? 0,
          };
        } else {
          const error = typeof result.error === 'string' ? result.error : '未知错误';
          results[engineId] = { name: engineName, status: 'failed', message: error, elapsed_ms: elapsed };
        }
      }
      const values = Object.values(results) as { status: string }[];
      const success = values.filter(entry => entry.status === 'success').length;
      const configured = values.filter(entry => entry.status !== 'not_configured').length;
      return {
        results,
        summary: { total: values.length, configured, success, failed: configured - success },
        timestamp: nowTimestamp(),
      };
    });

    ctx.commands.register<{ url: string; method?: string | null; timeoutMs?: number | null }>(
      'network_probe', async ({ url, method, timeoutMs }, call) => {
        assertTrustedAppUiCaller('network_probe', call);
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
          throw new CommandError(`仅支持 http/https URL: ${url}`);
        }
        const customLookup = ctx.get('networkProbeLookup' as never) as
          | ((hostname: string) => Promise<ReadonlyArray<{ readonly address: string } | string>>)
          | undefined;
        return networkProbe(url, method, timeoutMs, httpFetch, {
          isSafeUrl: targetUrl => isSafeRemoteUrl(targetUrl, {
            allowLoopback: false,
            ...(customLookup !== undefined ? { lookup: customLookup } : {}),
          }),
        });
      });
  },
});
