// `BrowserToolExecutor` (`chat_v2/tools/browser_executor.rs`) over the published
// browser runtime service. Coordinates agent gates, tab-scoped access control,
// takeover guards, snapshot diff tracking, Node artifact I/O, and dispatch via
// `BROWSER_TOOL_HANDLERS` + `BatchActionRunner`.

import { webcrypto } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative as relativePath, sep } from 'node:path';
import {
  PRE_BUDGET_OUTPUT,
  type AgentToolCall, type AgentToolResultInfo, type ExecutionContext,
} from '../../../kernel/agent-api.ts';
import { strip_tool_namespace } from '../../../platform/errors/api.ts';
import type { BrowserSessionState } from '../../../../contracts/ipc/generated/L19-mcp-browser.ts';
import type { JsonValue } from './command-result.ts';
import { isPathInsideDownloadQuarantine } from './download-runtime.ts';
import type { BrowserTabInfo } from './remote-cdp-surface.ts';
import { SearchConfigToolExecutor } from './search-config-executor.ts';
import { boundSharedTitle, sanitizeSharedOrigin } from './session.ts';
import {
  BROWSER_TOOLS,
  annotateControlClaim, browserToolConcurrency, browserToolSensitivity,
  browserToolSensitivityForCall, browserUserTakeoverError,
  formatBrowserBatchApprovalSummary, isMutatingBrowserTool,
  isPasswordBlockedBridgeError, mapBrowserToolBridgeError,
  normalizeBridgeErrorCandidate, type AgentControlClaim,
} from './tool-executor.ts';
import {
  argsOf, authorizedUserSharedTabs, canonicalSnapshotPageKey, errorText,
  exposedStateUrl, formatToolError, isTruthy, mapAnyError, optionalBoolean,
  snapshotArgs, snapshotText, truncateSnapshot, wrapUntrustedSnapshot,
  type BrowserToolExecutorPorts, type BrowserToolHandlerContext, type BrowserToolService,
  type DelegatedShareGrant, type PostActionSnapshotOptions, type SnapshotArgs,
} from './tool-handlers/context.ts';
import { BROWSER_TOOL_HANDLERS } from './tool-handlers/index.ts';

export type { BrowserToolExecutorPorts, BrowserToolService } from './tool-handlers/context.ts';
export { exposedStateUrl, mapBrowserToolBridgeError };

const FLAG_BROWSER_AGENT = 'tools.browser_agent';
const SETTING_BROWSER_AGENT_CONTROL = 'desktop.workbenchBrowserAgentControl';

function assertDelegatedReadOnly(
  toolName: string,
  args: Record<string, JsonValue>,
  sharedScope: boolean,
): void {
  if (!isMutatingBrowserTool(toolName, args)) return;
  throw formatToolError(
    'BROWSER_UNAUTHORIZED',
    sharedScope
      ? '当前仅持有父对话共享标签页的只读委托（delegatedShareGrant），禁止执行写入或交互操作'
      : '当前仅持有父对话的只读委托（delegatedShareGrant），禁止执行写入或交互操作',
  );
}

/**
 * `BrowserToolExecutor` execution surface. `canHandle`/sensitivity/concurrency
 * are shared with `BrowserToolPolicy` so the policy and execution paths cannot
 * drift.
 */
export class BrowserToolExecutor {
  private readonly ports: BrowserToolExecutorPorts;
  private readonly searchConfig: SearchConfigToolExecutor | null;
  private readonly lastSnapshotPageBySession = new Map<string, string>();
  private readonly handlerContext: BrowserToolHandlerContext;

  constructor(ports: BrowserToolExecutorPorts) {
    this.ports = ports;
    this.searchConfig = ports.searchConfig === undefined ? null : new SearchConfigToolExecutor(ports.searchConfig);
    this.handlerContext = {
      ports: this.ports,
      service: () => this.service(),
      requireActiveSession: (code, message) => this.requireActiveSession(code, message),
      now: () => this.now(),
      log: (level, message) => this.log(level, message),
      assertNotTakenOver: (service, toolName, gen) => this.assertNotTakenOver(service, toolName, gen),
      bridgeMaybeTakeover: (service, call) => this.bridgeMaybeTakeover(service, call),
      withRefHighlight: (service, sessionId, ref, op) => this.withRefHighlight(service, sessionId, ref, op),
      takeSnapshot: (service, state, args, gen) => this.takeSnapshot(service, state, args, gen),
      attachPostActionSnapshot: (output, opts) => this.attachPostActionSnapshot(output, opts),
      clearLastSnapshotPage: (sessionId) => { this.lastSnapshotPageBySession.delete(sessionId); },
      resolveScreenshotRoot: (chatSessionId, service) => this.resolveScreenshotRoot(chatSessionId, service),
      writeScreenshotArtifact: (rootDir, fileName, base64) => this.writeScreenshotArtifact(rootDir, fileName, base64),
      readAuthorizedUploadFile: (input) => this.readAuthorizedUploadFile(input),
    };
  }

  canHandle(toolName: string): boolean {
    return this.searchConfig?.canHandle(toolName) === true || BROWSER_TOOLS.includes(strip_tool_namespace(toolName));
  }
  sensitivityLevel(toolName: string): 'low' | 'medium' | 'high' {
    return this.searchConfig?.canHandle(toolName) === true
      ? this.searchConfig.sensitivityLevel(toolName) : browserToolSensitivity(toolName);
  }
  sensitivityLevelForCall(toolName: string, args: unknown): 'low' | 'medium' | 'high' {
    return this.searchConfig?.canHandle(toolName) === true
      ? this.searchConfig.sensitivityLevel(toolName) : browserToolSensitivityForCall(toolName, args);
  }
  formatApprovalSummary(toolName: string, args: unknown): string | null {
    return strip_tool_namespace(toolName) === 'browser_batch' ? formatBrowserBatchApprovalSummary(args) : null;
  }
  concurrencyClass(toolName: string): 'read_only' | 'safe_parallel' | 'serial' {
    return this.searchConfig?.canHandle(toolName) === true
      ? this.searchConfig.concurrencyClass(toolName) : browserToolConcurrency(toolName);
  }
  name(): string { return 'BrowserToolExecutor'; }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    this.ports.log?.(level, message);
  }

  private service(): BrowserToolService {
    const service = this.ports.service();
    if (service === null) throw formatToolError('BROWSER_SERVICE_UNAVAILABLE', '内置浏览器服务未注册');
    return service;
  }

  private requireActiveSession(
    code = 'BROWSER_NO_CONTEXT',
    message = '请先调用 browser_open',
  ): { service: BrowserToolService; state: BrowserSessionState } {
    const service = this.service();
    const state = service.getActiveState();
    if (state === null) throw formatToolError(code, message);
    return { service, state };
  }

  private now(): Date { return this.ports.now?.() ?? new Date(); }

  /** `map_bridge_err_maybe_takeover`: password BLOCKED forces user take_over; the error is then mapped as usual. */
  private async bridgeMaybeTakeover(service: BrowserToolService, call: () => Promise<JsonValue>): Promise<JsonValue> {
    try {
      return await call();
    } catch (error) {
      const normalized = !(error instanceof Error && 'error' in error) ? normalizeBridgeErrorCandidate(error) : null;
      if (normalized !== null && isPasswordBlockedBridgeError(normalized)) {
        try {
          service.takeOverWithReason('password_blocked');
          this.log('info', '[BrowserToolExecutor] password BLOCKED → forced user take_over');
        } catch (takeError) {
          this.log('warn', `[BrowserToolExecutor] password BLOCKED take_over failed: ${errorText(takeError)}`);
        }
        throw normalized;
      }
      throw error;
    }
  }

  private assertNotTakenOver(service: BrowserToolService, toolName: string, initialGeneration?: number): void {
    const generationChanged = initialGeneration !== undefined
      && typeof service.getTakeoverGeneration === 'function'
      && service.getTakeoverGeneration() !== initialGeneration;
    if (service.isBlockedByUserTakeover() || generationChanged) {
      this.log('info', `[BrowserToolExecutor] agent op blocked by user takeover (${toolName})`);
      throw browserUserTakeoverError();
    }
  }

  private async withRefHighlight<T>(
    service: BrowserToolService, sessionId: string, ref: string, operation: () => Promise<T>,
  ): Promise<T> {
    if (typeof service.highlightRef === 'function') {
      try { await service.highlightRef(sessionId, ref); }
      catch (error) { this.log('warn', `[BrowserToolExecutor] highlightRef(${ref}) failed: ${errorText(error)}`); }
    }
    try {
      return await operation();
    } finally {
      if (typeof service.hideHighlight === 'function') {
        try { await service.hideHighlight(sessionId); }
        catch (error) { this.log('warn', `[BrowserToolExecutor] hideHighlight failed: ${errorText(error)}`); }
      }
    }
  }

  private async verifySessionAccessForChat(
    service: BrowserToolService,
    toolName: string,
    args: Record<string, JsonValue>,
    chatSessionId: string,
    initialGeneration?: number,
    delegatedShareGrant?: DelegatedShareGrant | null,
  ): Promise<void> {
    this.assertNotTakenOver(service, toolName, initialGeneration);
    const state = service.getActiveState();
    if (state === null) return;

    const shared = state.sharedTab ?? null;
    const sharedTabsList = authorizedUserSharedTabs(state);
    if (shared !== null) {
      if (shared.chatSessionId !== chatSessionId) {
        const delegatedMatch = delegatedShareGrant !== null
          && delegatedShareGrant !== undefined
          && delegatedShareGrant.browserSessionId === state.id
          && delegatedShareGrant.parentSessionId === shared.chatSessionId
          && (!delegatedShareGrant.tabId || delegatedShareGrant.tabId === shared.tabId
            || sharedTabsList.some(item => item.tabId === delegatedShareGrant.tabId));
        if (delegatedMatch) { assertDelegatedReadOnly(toolName, args, true); return; }
        if (toolName === 'browser_open' && optionalBoolean(args, 'new_context', false)) return;
        throw formatToolError(
          'BROWSER_UNAUTHORIZED',
          '当前浏览器标签页已共享给其他对话，请先在当前对话重新共享或使用 new_context 打开新会话',
        );
      }
      if (shared.kind === 'user_tab') {
        const authorizedMap = new Map(sharedTabsList.map(item => [item.tabId, item]));
        if (authorizedMap.size === 0) authorizedMap.set(shared.tabId, shared);
        const tabsAction = toolName === 'browser_tabs' && typeof args.action === 'string'
          ? args.action.trim().toLowerCase() : '';
        const requestedSwitchTabId = tabsAction === 'switch' && typeof args.tab_id === 'string' ? args.tab_id.trim() : '';
        const isAuthorizedTabDiscoveryOrSwitch = tabsAction === 'list'
          || (tabsAction === 'switch' && requestedSwitchTabId !== '' && authorizedMap.has(requestedSwitchTabId));

        if (typeof service.resolveLiveTab === 'function') {
          const liveTab = await service.resolveLiveTab(state.id);
          this.assertNotTakenOver(service, toolName, initialGeneration);
          const activeGrant = authorizedMap.get(liveTab.tabId);
          if (activeGrant === undefined) {
            if (!isAuthorizedTabDiscoveryOrSwitch) {
              throw formatToolError(
                'BROWSER_TAB_CHANGED',
                '已共享的浏览器标签页不再是当前活动标签页，旧元素引用已失效；请确认并重新共享当前标签页',
              );
            }
          } else {
            const liveOrigin = sanitizeSharedOrigin(liveTab.url);
            if ((liveOrigin === null || liveOrigin !== activeGrant.origin) && !isAuthorizedTabDiscoveryOrSwitch) {
              throw formatToolError(
                'BROWSER_ORIGIN_CHANGED',
                '已共享标签页的站点已变更，旧元素引用与共享授权已失效；请确认并重新共享当前标签页',
              );
            }
          }
        }
        if (toolName === 'browser_close') {
          throw formatToolError('BROWSER_UNAUTHORIZED', '当前仅授权协作查看与操作该用户共享标签页，禁止由智能体关闭用户浏览器会话');
        }
        if (toolName === 'browser_tabs') {
          if (tabsAction === 'new') {
            throw formatToolError('BROWSER_UNAUTHORIZED', '当前仅授权受控共享标签页集，禁止在用户共享会话中自动新建其他标签页');
          }
          if (tabsAction === 'close') {
            throw formatToolError('BROWSER_UNAUTHORIZED', '当前仅授权协作查看与操作该用户共享标签页，禁止由智能体关闭用户标签页');
          }
          if (tabsAction === 'switch' && requestedSwitchTabId !== '' && !authorizedMap.has(requestedSwitchTabId)) {
            throw formatToolError('BROWSER_UNAUTHORIZED', '禁止切换到未授权的其他浏览器标签页');
          }
        }
      }
      return;
    }

    if (state.chatSessionId === null) {
      if (toolName === 'browser_open' || toolName === 'browser_close') return;
      throw formatToolError(
        'BROWSER_TAB_NOT_SHARED',
        '当前浏览器标签页尚未共享给本对话；请点击浏览器工具栏的「共享此标签页」，或使用 browser_open 打开页面',
      );
    }
    if (state.chatSessionId !== chatSessionId) {
      const delegatedMatch = delegatedShareGrant !== null
        && delegatedShareGrant !== undefined
        && delegatedShareGrant.browserSessionId === state.id
        && delegatedShareGrant.parentSessionId === state.chatSessionId;
      if (delegatedMatch) { assertDelegatedReadOnly(toolName, args, false); return; }
      if (toolName === 'browser_open' && args.new_context === true) return;
      throw formatToolError(
        'BROWSER_UNAUTHORIZED',
        '当前浏览器会话归属其他对话，禁止跨对话读取或操作（如需新建独立会话请传入 new_context: true）',
      );
    }
  }

  private assertAgentGates(): void {
    if (!isTruthy(this.ports.settings.get(SETTING_BROWSER_AGENT_CONTROL) ?? 'false')) {
      throw formatToolError('BROWSER_DISABLED', 'Agent 浏览器操控未开启（desktop.workbenchBrowserAgentControl）');
    }
    if (!this.ports.featureFlagEnabled(FLAG_BROWSER_AGENT)) {
      throw formatToolError('BROWSER_DISABLED', 'Agent 浏览器硬闸未开启（tools.browser_agent）');
    }
  }

  private ensureAgentControlForMutate(toolName: string): AgentControlClaim {
    const service = this.service();
    if (toolName === 'browser_open' && service.getActiveState() === null) {
      return { claimedFromUser: false, reclaimedAfterUserTakeover: false };
    }
    if (service.isBlockedByUserTakeover()) {
      this.log('info', `[BrowserToolExecutor] agent op blocked by user takeover (${toolName})`);
      throw browserUserTakeoverError();
    }
    const state = service.getActiveState();
    if (state !== null && state.controlMode === 'user') {
      service.setAgentControl();
      const reclaimed = service.consumeTakeoverNotice(state.id);
      this.log('debug', `[BrowserToolExecutor] claimed agent control for ${toolName} (after_user_takeover=${reclaimed})`);
      return { claimedFromUser: true, reclaimedAfterUserTakeover: reclaimed };
    }
    return { claimedFromUser: false, reclaimedAfterUserTakeover: false };
  }

  private async takeSnapshot(
    service: BrowserToolService, state: BrowserSessionState, args: SnapshotArgs, initialGeneration?: number,
  ): Promise<Record<string, JsonValue>> {
    this.assertNotTakenOver(service, 'browser_snapshot', initialGeneration);
    if (state.sharedTab?.kind === 'user_tab' && typeof service.listTabs === 'function') {
      try {
        const tabsRaw = await service.listTabs(state.id);
        const tabsList = Array.isArray(tabsRaw)
          ? (tabsRaw as BrowserTabInfo[])
          : (tabsRaw && typeof tabsRaw === 'object' && Array.isArray((tabsRaw as Record<string, unknown>).tabs)
            ? ((tabsRaw as Record<string, unknown>).tabs as BrowserTabInfo[])
            : []);
        const activeLiveTab = tabsList.find(t => t.active);
        const allowedIds = new Set<string>([state.sharedTab.tabId, ...((state.sharedTabs ?? []).map(item => item.tabId))]);
        if (activeLiveTab && !allowedIds.has(activeLiveTab.tabId) && typeof service.switchTab === 'function') {
          await service.switchTab(state.id, state.sharedTab.tabId);
        }
      } catch (tabCheckErr) {
        this.log('debug', `[BrowserToolExecutor] shared tab check skipped: ${errorText(tabCheckErr)}`);
      }
    }
    const extra: { diff?: boolean; selector?: string } = {};
    if (args.diff) extra.diff = true;
    if (args.selector !== undefined) extra.selector = args.selector;
    const data = Object.keys(extra).length > 0
      ? await service.snapshot(state.id, null, args.interactiveOnly, extra)
      : await service.snapshot(state.id, null, args.interactiveOnly);
    this.assertNotTakenOver(service, 'browser_snapshot', initialGeneration);

    const latestState = service.getActiveState() ?? state;
    const shared = latestState.sharedTab ?? state.sharedTab ?? null;
    const sanitizedOrigin = shared?.origin || sanitizeSharedOrigin(data.url || latestState.url);
    const exposedUrl = shared?.kind === 'user_tab' ? (sanitizedOrigin || '') : (data.url || latestState.url);
    const pageKey = canonicalSnapshotPageKey(data.url || latestState.url);
    if (!args.diff && pageKey !== '') this.lastSnapshotPageBySession.set(latestState.id, pageKey);
    const [slice, truncated, totalChars] = truncateSnapshot(snapshotText(data.snapshot), args.startIndex, args.maxChars);
    const body = truncated ? `${slice}\n[truncated] Use start_index=${args.startIndex + args.maxChars} to continue` : slice;
    return {
      ok: true,
      url: exposedUrl,
      origin: sanitizedOrigin,
      tab_id: shared?.tabId ?? latestState.activeTabId ?? latestState.id,
      title: boundSharedTitle(data.title || latestState.title),
      session_id: latestState.id,
      ref_epoch: data.epoch ?? latestState.refEpoch ?? null,
      snapshot: wrapUntrustedSnapshot(exposedUrl, body, this.now()),
      truncated,
      total_chars: totalChars,
      start_index: args.startIndex,
      max_chars: args.maxChars,
      hints: { next_start_index: truncated ? args.startIndex + args.maxChars : null },
    };
  }

  private resolvePostActionDiff(
    args: Record<string, JsonValue>, service: BrowserToolService, beforeState: BrowserSessionState,
  ): boolean {
    if (typeof args.diff_snapshot === 'boolean') return args.diff_snapshot;
    const baselineKey = this.lastSnapshotPageBySession.get(beforeState.id);
    if (baselineKey === undefined || baselineKey === '') return false;
    const afterState = service.getActiveState() ?? beforeState;
    return !afterState.loading && canonicalSnapshotPageKey(afterState.url) === baselineKey;
  }

  private async attachPostActionSnapshot(output: Record<string, JsonValue>, options: PostActionSnapshotOptions): Promise<void> {
    if (!optionalBoolean(options.args, 'include_snapshot', options.defaultInclude)) return;
    const diffSnapshot = options.autoDiff
      ? this.resolvePostActionDiff(options.args, options.service, options.beforeState) : false;
    try {
      const snapshot = await this.takeSnapshot(options.service, options.afterState, snapshotArgs(diffSnapshot ? { diff: true } : {}));
      output.snapshot = snapshot.snapshot ?? null;
      output.title = snapshot.title ?? null;
      output.ref_epoch = snapshot.ref_epoch ?? null;
    } catch (error) {
      this.log('warn', `[BrowserToolExecutor] ${options.label} snapshot failed: ${errorText(error)}`);
    }
  }

  private async resolveScreenshotRoot(chatSessionId: string, service: BrowserToolService): Promise<string | null> {
    if (typeof this.ports.artifactRoot === 'function') {
      try {
        const resolved = await this.ports.artifactRoot(chatSessionId);
        if (typeof resolved === 'string' && resolved.trim() !== '') return resolved;
      } catch (error) {
        this.log('warn', `[BrowserToolExecutor] artifactRoot resolution failed: ${errorText(error)}`);
      }
    }
    const roots = this.ports.runtimeRoots?.() ?? null;
    if (roots !== null) {
      try { return roots.rootById('artifacts', { session_id: chatSessionId }).path; }
      catch (error) { this.log('warn', `[BrowserToolExecutor] runtimeRoots artifacts lookup failed: ${errorText(error)}`); }
    }
    if (typeof service.activeDir === 'function') {
      const dir = service.activeDir();
      if (typeof dir === 'string' && dir.trim() !== '') return dir;
    }
    return null;
  }

  private async writeScreenshotArtifact(rootDir: string, fileName: string, dataBase64: string) {
    const bytes = Buffer.from(dataBase64, 'base64');
    const screenshotsDir = join(rootDir, 'browser-screenshots');
    mkdirSync(screenshotsDir, { recursive: true });
    const artifactPath = join(screenshotsDir, fileName);
    await writeFile(artifactPath, bytes);
    const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
    return { artifactPath, sizeBytes: bytes.length, sha256 };
  }

  private async readAuthorizedUploadFile(input: {
    rootCanonical: string; normalizedRel: string; currentTotalBytes: number; maxTotalBytes: number;
  }) {
    let targetCanonical: string;
    try { targetCanonical = realpathSync(join(input.rootCanonical, input.normalizedRel)); }
    catch (error) { throw formatToolError('BROWSER_FILE_NOT_FOUND', errorText(error)); }
    const inside = relativePath(input.rootCanonical, targetCanonical);
    let isFile = false;
    let statSize = 0;
    try {
      const stats = statSync(targetCanonical);
      isFile = stats.isFile();
      statSize = stats.size;
    } catch { isFile = false; }
    if (inside === '' || inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside) || !isFile) {
      throw formatToolError('BROWSER_FILE_UNAUTHORIZED', '文件不在所选 runtime root 内或不是普通文件');
    }
    if (isPathInsideDownloadQuarantine(targetCanonical) || isPathInsideDownloadQuarantine(input.normalizedRel)) {
      throw formatToolError('BROWSER_FILE_UNAUTHORIZED', '禁止将浏览器下载隔离区中的文件回传上传至外部站点');
    }
    if (input.currentTotalBytes + statSize > input.maxTotalBytes) {
      throw formatToolError('BROWSER_FILE_TOO_LARGE', '单次浏览器上传总大小不得超过 16 MiB');
    }
    let bytes: Buffer;
    try { bytes = await readFile(targetCanonical); }
    catch (error) { throw formatToolError('BROWSER_FILE_READ_FAILED', errorText(error)); }
    if (input.currentTotalBytes + bytes.length > input.maxTotalBytes) {
      throw formatToolError('BROWSER_FILE_TOO_LARGE', '单次浏览器上传总大小不得超过 16 MiB');
    }
    const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
    return {
      name: basename(targetCanonical),
      targetCanonical,
      relativeDisplay: input.normalizedRel.split(sep).join('/'),
      base64: bytes.toString('base64'),
      sha256,
      sizeBytes: bytes.length,
    };
  }

  async execute(call: AgentToolCall, ctx: ExecutionContext): Promise<AgentToolResultInfo> {
    if (this.searchConfig?.canHandle(call.name) === true) return this.searchConfig.execute(call, ctx);
    const toolName = strip_tool_namespace(call.name);
    const started = performance.now();
    const rawBlockId = ctx.ids?.blockId;
    const base = {
      toolCallId: call.id,
      ...(rawBlockId !== undefined ? { blockId: rawBlockId } : {}),
      toolName: call.name,
      input: call.arguments,
    };
    const hooks = ctx as unknown as {
      variantId?: string | null;
      emitToolCallStart?: (name: string, input: unknown, toolCallId: string | null) => void;
      emitToolCallEnd?: (payload: { result: unknown; durationMs: number }) => void;
      emitToolCallError?: (error: string) => void;
      saveToolBlock?: (result: AgentToolResultInfo) => void;
    };
    const safeHook = (label: string, fn: () => void): void => {
      try { fn(); }
      catch (hookError) { this.ports.log?.('warn', `[BrowserToolExecutor] ${label}: ${errorText(hookError)}`); }
    };

    const runCore = async (): Promise<Record<string, JsonValue>> => {
      if (ctx.isCancelled()) throw formatToolError('BROWSER_CANCELLED', '操作已取消');
      this.assertAgentGates();
      const args = argsOf(call.arguments);
      const service = this.service();
      const initialGeneration = service.getTakeoverGeneration?.();
      const rawDelegated = (ctx as unknown as { delegatedShareGrant?: DelegatedShareGrant | null }).delegatedShareGrant ?? null;
      await this.verifySessionAccessForChat(service, toolName, args, ctx.ids.sessionId, initialGeneration, rawDelegated);

      const handler = BROWSER_TOOL_HANDLERS[toolName];
      if (handler === undefined) throw formatToolError('BROWSER_INVALID_ARGS', `未知浏览器工具: ${toolName}`);
      const claim = isMutatingBrowserTool(toolName, args) ? this.ensureAgentControlForMutate(toolName) : null;
      const output = await handler(this.handlerContext, { args, ctx, initialGeneration });
      this.assertNotTakenOver(service, toolName, initialGeneration);
      if (claim !== null) annotateControlClaim(output, claim);
      return output;
    };

    safeHook('tool_call start emit failed', () => { hooks.emitToolCallStart?.(call.name, call.arguments, call.id ?? null); });

    let result: AgentToolResultInfo;
    try {
      const output = await runCore();
      const internalPreBudget = (output as Record<symbol, unknown>)[PRE_BUDGET_OUTPUT];
      const durationMs = Math.trunc(performance.now() - started);
      safeHook('tool_call end emit failed', () => { hooks.emitToolCallEnd?.({ result: output, durationMs }); });
      result = {
        ...base, output, success: true, durationMs,
        ...(internalPreBudget !== undefined ? { [PRE_BUDGET_OUTPUT]: internalPreBudget } : {}),
      } as AgentToolResultInfo;
    } catch (error) {
      const formatted = typeof error === 'string' ? error : mapAnyError(error);
      const service = this.ports.service();
      const active = service?.getActiveState() ?? null;
      if (service !== null && active !== null && service.isBlockedByUserTakeover()) {
        if (typeof service.promoteToInteractive === 'function') {
          try { await service.promoteToInteractive(active.id); }
          catch (promoteError) { this.ports.log?.('warn', `[BrowserToolExecutor] promoteToInteractive failed: ${errorText(promoteError)}`); }
        }
        const refreshed = service.getActiveState() ?? active;
        const rawCtxVariant = (ctx as unknown as { variant_id?: unknown }).variant_id;
        const variantId = typeof rawCtxVariant === 'string'
          ? rawCtxVariant : typeof hooks.variantId === 'string' ? hooks.variantId : null;
        const handoff = service.bindPendingHandoffContext?.({
          chatSessionId: ctx.ids.sessionId, messageId: ctx.ids.messageId, variantId,
          blockId: rawBlockId ?? null, toolCallId: call.id ?? null,
          tabId: refreshed.activeTabId ?? refreshed.id,
          origin: sanitizeSharedOrigin(refreshed.url),
          reason: refreshed.takeoverReason ?? 'user_takeover',
        }) ?? refreshed.pendingHandoff ?? null;
        const durationMs = Math.trunc(performance.now() - started);
        const waitingOutput: Record<string, JsonValue> = {
          ok: false, status: 'waiting_user', waiting_user: true, error: formatted,
          reason: refreshed.takeoverReason ?? 'user_takeover',
          handoff_id: handoff?.handoffId ?? null,
          waiting_user_reason: {
            kind: 'browser_takeover', browserSessionId: refreshed.id,
            tabId: handoff?.tabId ?? refreshed.activeTabId ?? refreshed.id,
            origin: handoff?.origin ?? sanitizeSharedOrigin(refreshed.url),
            message: formatted,
          },
          chat_session_id: ctx.ids.sessionId, message_id: ctx.ids.messageId, variant_id: variantId,
          block_id: rawBlockId ?? null, tool_call_id: call.id ?? null,
        };
        safeHook('tool_call end emit failed', () => { hooks.emitToolCallEnd?.({ result: waitingOutput, durationMs }); });
        result = { ...base, output: waitingOutput, success: true, durationMs };
      } else {
        const durationMs = Math.trunc(performance.now() - started);
        safeHook('tool_call error emit failed', () => { hooks.emitToolCallError?.(formatted); });
        result = { ...base, output: null, success: false, error: formatted, durationMs };
      }
    }

    safeHook('saveToolBlock failed', () => { hooks.saveToolBlock?.(result); });
    return result;
  }
}
