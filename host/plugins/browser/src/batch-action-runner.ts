// Controlled multi-step browser batch state machine (`browser_batch`).
// Enforces step limits, terminal action ordering, fail-closed baseline snapshots,
// inter-step modal/semantic drift verification, unexpected navigation halts,
// JS dialog halts, and foldable top-level snapshot observation.

import type { ExecutionContext } from '../../../kernel/agent-api.ts';
import type { BrowserSessionState } from '../../../../contracts/ipc/generated/L19-mcp-browser.ts';
import type { JsonValue } from './command-result.ts';
import { boundSharedTitle } from './session.ts';
import {
  BROWSER_BATCH_ALLOWED_ACTIONS, BROWSER_BATCH_MAX_STEPS,
  formatBrowserBatchApprovalSummary, isTerminalBatchStep, normalizeBridgeErrorCandidate,
  type BrowserBatchStepAction,
} from './tool-executor.ts';
import {
  MAX_SNAPSHOT_MAX_CHARS,
  errorText, exposedStateUrl, formatToolError, isObject, mapAnyError,
  requireRef, snapshotArgs, snapshotText,
  type BrowserToolHandlerContext, type BrowserToolHandlerInvocation, type BrowserToolService,
} from './tool-handlers/context.ts';
import { runInteractionStep } from './tool-handlers/interaction.ts';

export interface ParsedRefSemantics {
  readonly role: string;
  readonly name: string;
}

export interface ParsedSnapshotSemantics {
  readonly refs: Map<string, ParsedRefSemantics>;
  readonly dialogs: Set<string>;
}

export type BatchReturnObservation = 'diff' | 'snapshot' | 'none';

export interface ValidatedBatchRequest {
  readonly steps: readonly { readonly action: BrowserBatchStepAction; readonly raw: Record<string, JsonValue> }[];
  readonly returnObservation: BatchReturnObservation;
}

export type BatchRunnerRuntime = Pick<
  BrowserToolHandlerContext,
  'requireActiveSession' | 'assertNotTakenOver' | 'bridgeMaybeTakeover' | 'withRefHighlight' | 'takeSnapshot' | 'log'
>;

const SNAPSHOT_REF_PREFIX_RE = /^\s*(?:[-*]\s+)?\[(?:ref=)?(e[0-9]+)\]\s+([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?/;
const SNAPSHOT_REF_SUFFIX_RE = /^\s*(?:[-*]\s+)?([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?[^\n]*?\[(?:ref=)?(e[0-9]+)\]/;
const SNAPSHOT_DIALOG_RE = /\brole\s*=\s*["']?(alertdialog|dialog)["']?|^\s*(?:[-*]\s+)?(?:\[(?:ref=)?e[0-9]+\]\s+)?(alertdialog|dialog)\b/i;

export function parseSnapshotSemantics(rawSnapshot: string): ParsedSnapshotSemantics {
  const refs = new Map<string, ParsedRefSemantics>();
  const dialogs = new Set<string>();
  for (const line of rawSnapshot.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (SNAPSHOT_DIALOG_RE.test(trimmed)) {
      dialogs.add(trimmed.replace(/\[(?:ref=)?e[0-9]+\]/g, '').replace(/\s+/g, ' ').trim().toLowerCase());
    }
    const prefixMatch = SNAPSHOT_REF_PREFIX_RE.exec(line);
    if (prefixMatch !== null) {
      refs.set(prefixMatch[1]!, { role: prefixMatch[2]!.toLowerCase(), name: (prefixMatch[3] ?? '').trim() });
      continue;
    }
    const suffixMatch = SNAPSHOT_REF_SUFFIX_RE.exec(line);
    if (suffixMatch !== null) {
      refs.set(suffixMatch[3]!, { role: suffixMatch[1]!.toLowerCase(), name: (suffixMatch[2] ?? '').trim() });
    }
  }
  return { refs, dialogs };
}

export function hasNewModalDialog(baseline: ReadonlySet<string>, current: ReadonlySet<string>): boolean {
  for (const sig of current) if (!baseline.has(sig)) return true;
  return false;
}

export function normalizeUrlForNavigationCheck(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.trim();
  }
}

export function isJsDialogBridgeError(error: unknown): boolean {
  const candidate = normalizeBridgeErrorCandidate(error);
  if (candidate !== null && candidate.kind === 'Bridge') {
    const code = candidate.code.toUpperCase();
    if (code === 'JS_DIALOG' || code === 'DIALOG_OPEN' || code === 'JAVASCRIPT_DIALOG') return true;
  }
  return /javascript\s+dialog|js_dialog|dialog_open/i.test(errorText(error));
}

export function validateBatchRequest(args: Record<string, JsonValue>): ValidatedBatchRequest {
  const rawActions = args.actions;
  if (!Array.isArray(rawActions) || rawActions.length === 0) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'actions 必须为非空数组');
  }
  if (rawActions.length > BROWSER_BATCH_MAX_STEPS) {
    throw formatToolError('BROWSER_INVALID_ARGS', `browser_batch 单批最多允许 ${BROWSER_BATCH_MAX_STEPS} 步，当前请求 ${rawActions.length} 步`);
  }
  const rawReturnObs = typeof args.return_observation === 'string' ? args.return_observation.trim().toLowerCase() : 'diff';
  if (!['diff', 'snapshot', 'none'].includes(rawReturnObs)) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'return_observation 必须为 diff、snapshot 或 none');
  }

  const steps: Array<{ action: BrowserBatchStepAction; raw: Record<string, JsonValue> }> = [];
  for (let i = 0; i < rawActions.length; i += 1) {
    const entry = rawActions[i];
    if (!isObject(entry)) throw formatToolError('BROWSER_INVALID_ARGS', `actions[${i}] 必须为对象`);
    const action = typeof entry.action === 'string' ? entry.action.trim().toLowerCase() : '';
    if (!(BROWSER_BATCH_ALLOWED_ACTIONS as readonly string[]).includes(action)) {
      throw formatToolError('BROWSER_INVALID_ARGS', `actions[${i}] 不支持的动作类型: ${action || '(empty)'}`);
    }
    const terminalCheck = isTerminalBatchStep(entry);
    if (terminalCheck.terminal && i < rawActions.length - 1) {
      throw formatToolError('BROWSER_INVALID_ARGS', `actions[${i}]（${terminalCheck.reason}）属于提交/高风险终止动作，必须作为 browser_batch 的最后一步`);
    }
    steps.push({ action: action as BrowserBatchStepAction, raw: entry });
  }
  return { steps, returnObservation: rawReturnObs as BatchReturnObservation };
}

export function verifySnapshotRefSemantics(
  step: Record<string, JsonValue>,
  ref: string,
  baselineSemantics: ParsedSnapshotSemantics,
  currentSemantics: ParsedSnapshotSemantics,
  isFirstStep: boolean,
): { ok: true; resolvedName: string | null } | { ok: false; reason: string } {
  const baseEntry = baselineSemantics.refs.get(ref);
  const currEntry = currentSemantics.refs.get(ref);
  const expectedRole = typeof step.expected_role === 'string' && step.expected_role.trim() !== '' ? step.expected_role.trim().toLowerCase() : null;
  const expectedName = typeof step.expected_name === 'string' && step.expected_name.trim() !== '' ? step.expected_name.trim().toLowerCase() : null;

  if (!isFirstStep && baseEntry !== undefined) {
    if (currEntry === undefined) return { ok: false, reason: `元素 ${ref} 已从页面消失` };
    if (currEntry.role !== baseEntry.role || currEntry.name.toLowerCase() !== baseEntry.name.toLowerCase()) {
      return { ok: false, reason: `元素 ${ref} 状态已变化: ${baseEntry.role} "${baseEntry.name}" -> ${currEntry.role} "${currEntry.name}"` };
    }
  }
  const checkEntry = currEntry ?? baseEntry;
  if (checkEntry !== undefined) {
    if (expectedRole !== null && checkEntry.role !== expectedRole) {
      return { ok: false, reason: `元素 ${ref} 类型不匹配: 期望 ${expectedRole}，实际 ${checkEntry.role}` };
    }
    if (expectedName !== null && checkEntry.name.toLowerCase() !== expectedName) {
      return { ok: false, reason: `元素 ${ref} 名称不匹配: 期望 "${expectedName}"，实际 "${checkEntry.name}"` };
    }
  }
  return { ok: true, resolvedName: checkEntry?.name ?? null };
}

function buildBatchOutput(
  state: BrowserSessionState,
  args: Record<string, JsonValue>,
  totalSteps: number,
  stepResults: Array<Record<string, JsonValue>>,
  halted: boolean,
  haltCode: string | null,
  haltReason: string | null,
): Record<string, JsonValue> {
  const executedCount = stepResults.filter(s => s.status === 'ok').length;
  return {
    ok: !halted || executedCount > 0,
    action: 'batch',
    session_id: state.id,
    url: exposedStateUrl(state),
    title: boundSharedTitle(state.title),
    total_steps: totalSteps,
    executed_count: executedCount,
    halted,
    halt_code: haltCode,
    halt_reason: haltReason,
    approval_summary: formatBrowserBatchApprovalSummary(args),
    steps: stepResults,
  };
}

export class BatchActionRunner {
  private readonly runtime: BatchRunnerRuntime;

  constructor(runtime: BatchRunnerRuntime) {
    this.runtime = runtime;
  }

  private async verifyInterStepState(
    service: BrowserToolService,
    sessionId: string,
    step: Record<string, JsonValue>,
    baselineSemantics: ParsedSnapshotSemantics,
    baselineModalCount: number | null,
  ): Promise<
    | { ok: true; currentSemantics: ParsedSnapshotSemantics; usedPointVerify: boolean }
    | { ok: false; haltCode: string; haltReason: string; ref?: string }
  > {
    // 1. Prefer real DOM modal dialog check (immune to interactiveOnly pruning & ref drift)
    let modalCheckedViaDom = false;
    if (baselineModalCount !== null && typeof service.hasNewModalDialog === 'function') {
      try {
        const modalCheck = await service.hasNewModalDialog(sessionId, baselineModalCount);
        if (modalCheck !== null) {
          modalCheckedViaDom = true;
          if (modalCheck.hasNew) {
            return { ok: false, haltCode: 'MODAL_DIALOG_OPENED', haltReason: '页面弹出新对话框，已停止后续批量操作' };
          }
        }
      } catch (modalError) {
        return { ok: false, haltCode: 'MODAL_CHECK_FAILED', haltReason: `页面对话框状态检查失败，已停止后续批量操作: ${mapAnyError(modalError)}` };
      }
    }

    // 2. Prefer single-point verifyRefSemantics (~10ms, zero full-tree rebuild & zero ref drift)
    let usedPointVerify = false;
    const stepRef = typeof step.ref === 'string' && step.ref.trim() !== '' ? requireRef(step) : null;
    if (stepRef !== null && typeof service.verifyRefSemantics === 'function') {
      const baseEntry = baselineSemantics.refs.get(stepRef);
      const expectedRole = typeof step.expected_role === 'string' && step.expected_role.trim() !== ''
        ? step.expected_role.trim() : (baseEntry?.role ?? '');
      const expectedName = typeof step.expected_name === 'string' && step.expected_name.trim() !== ''
        ? step.expected_name.trim() : (baseEntry?.name ?? '');
      try {
        const pointResult = await service.verifyRefSemantics(sessionId, { ref: stepRef, expectedRole, expectedName });
        if (pointResult !== null) {
          usedPointVerify = true;
          if (!pointResult.ok) {
            return {
              ok: false,
              haltCode: 'STALE_SEMANTIC_TARGET',
              haltReason: pointResult.reason
                ?? `元素 ${stepRef} 状态校验未通过（当前类型: ${pointResult.actualRole ?? '未知'}，当前名称: ${pointResult.actualName ?? ''}）`,
              ref: stepRef,
            };
          }
        }
      } catch (pointError) {
        return {
          ok: false, haltCode: 'STALE_SEMANTIC_TARGET', ref: stepRef,
          haltReason: `目标元素状态检查失败，已停止后续批量操作: ${mapAnyError(pointError)}`,
        };
      }
    }

    // 3. Fallback only when surface lacks single-point DOM/CDP probes (fail-closed on error)
    let currentSemantics = baselineSemantics;
    if (!modalCheckedViaDom || (stepRef !== null && !usedPointVerify)) {
      try {
        const liveSnap = await service.snapshot(sessionId, MAX_SNAPSHOT_MAX_CHARS, true);
        currentSemantics = parseSnapshotSemantics(snapshotText(liveSnap.snapshot));
        if (!modalCheckedViaDom && hasNewModalDialog(baselineSemantics.dialogs, currentSemantics.dialogs)) {
          return { ok: false, haltCode: 'MODAL_DIALOG_OPENED', haltReason: '页面弹出新对话框，已停止后续批量操作' };
        }
      } catch (liveSnapError) {
        return { ok: false, haltCode: 'SEMANTIC_CHECK_FAILED', haltReason: `步骤间页面状态检查失败，已停止后续批量操作: ${mapAnyError(liveSnapError)}` };
      }
    }
    return { ok: true, currentSemantics, usedPointVerify };
  }

  async run(
    args: Record<string, JsonValue>,
    ctx: ExecutionContext,
    initialGeneration?: number,
  ): Promise<Record<string, JsonValue>> {
    const { steps, returnObservation } = validateBatchRequest(args);
    const { service, state: initialState } = this.runtime.requireActiveSession();
    this.runtime.assertNotTakenOver(service, 'browser_batch', initialGeneration);

    const baselineUrl = normalizeUrlForNavigationCheck(initialState.url);
    let baselineSemantics: ParsedSnapshotSemantics;
    try {
      const baseSnap = await service.snapshot(initialState.id, MAX_SNAPSHOT_MAX_CHARS, true);
      baselineSemantics = parseSnapshotSemantics(snapshotText(baseSnap.snapshot));
    } catch (baselineError) {
      // Fail-Closed: refuse to run batch actions without a verified baseline snapshot.
      const skipped = steps.map((step, index) => ({
        index, action: step.action, status: 'skipped_due_to_halt', reason: 'BASELINE_SNAPSHOT_FAILED',
      }));
      return {
        ...buildBatchOutput(
          initialState, args, steps.length, skipped, true, 'BASELINE_SNAPSHOT_FAILED',
          `无法获取页面初始状态快照，已停止后续批量操作: ${mapAnyError(baselineError)}`,
        ),
        snapshot: null,
      };
    }

    let baselineModalCount: number | null = null;
    if (typeof service.hasNewModalDialog === 'function') {
      try {
        const modalBase = await service.hasNewModalDialog(initialState.id, 0);
        if (modalBase !== null) baselineModalCount = modalBase.currentCount;
      } catch (modalInitError) {
        this.runtime.log('warn', `[BrowserToolExecutor] baseline modal count probe failed: ${errorText(modalInitError)}`);
      }
    }

    const stepResults: Array<Record<string, JsonValue>> = [];
    let halted = false;
    let haltCode: string | null = null;
    let haltReason: string | null = null;

    const recordSkippedHalt = (
      index: number, action: BrowserBatchStepAction, code: string, reason: string, ref?: string,
    ): void => {
      halted = true;
      haltCode = code;
      haltReason = reason;
      stepResults.push({
        index, action, ...(ref === undefined ? {} : { ref }), status: 'skipped_due_to_halt', reason: code,
      });
    };

    for (let i = 0; i < steps.length; i += 1) {
      const { action, raw: step } = steps[i]!;
      if (halted) {
        stepResults.push({ index: i, action, status: 'skipped_due_to_halt', reason: haltCode ?? 'halted' });
        continue;
      }
      if (ctx.isCancelled()) {
        recordSkippedHalt(i, action, 'BROWSER_CANCELLED', '操作已取消');
        continue;
      }
      this.runtime.assertNotTakenOver(service, 'browser_batch', initialGeneration);

      const currentState = service.getActiveState() ?? initialState;
      let currentSemantics = baselineSemantics;
      let usedPointVerify = false;

      if (i > 0) {
        const interStep = await this.verifyInterStepState(
          service, currentState.id, step, baselineSemantics, baselineModalCount,
        );
        if (!interStep.ok) {
          recordSkippedHalt(i, action, interStep.haltCode, interStep.haltReason, interStep.ref);
          continue;
        }
        currentSemantics = interStep.currentSemantics;
        usedPointVerify = interStep.usedPointVerify;
      }

      let resolvedName: string | null = null;
      if (typeof step.ref === 'string' && step.ref.trim() !== '') {
        const ref = requireRef(step);
        if (!usedPointVerify) {
          const check = verifySnapshotRefSemantics(step, ref, baselineSemantics, currentSemantics, i === 0);
          if (!check.ok) {
            recordSkippedHalt(i, action, 'STALE_SEMANTIC_TARGET', check.reason, ref);
            continue;
          }
          resolvedName = check.resolvedName;
        } else {
          resolvedName = baselineSemantics.refs.get(ref)?.name ?? null;
        }
      }

      const runtimeTerminal = isTerminalBatchStep(step, resolvedName);
      let stepResult: JsonValue = null;
      try {
        stepResult = await runInteractionStep(this.runtime, service, currentState.id, action, step);
      } catch (stepError) {
        if (service.isBlockedByUserTakeover()) throw stepError;
        if (isJsDialogBridgeError(stepError)) {
          halted = true;
          haltCode = 'JS_DIALOG_OPENED';
          haltReason = mapAnyError(stepError);
          stepResults.push({ index: i, action, status: 'halted', reason: haltCode, error: haltReason });
          continue;
        }
        throw stepError;
      }

      stepResults.push({
        index: i, action, ...(typeof step.ref === 'string' ? { ref: step.ref } : {}), status: 'ok', result: stepResult,
      });
      this.runtime.assertNotTakenOver(service, 'browser_batch', initialGeneration);

      if (isObject(stepResult) && (stepResult.dialogOpened === true || stepResult.jsDialog !== undefined)) {
        halted = true;
        haltCode = 'JS_DIALOG_OPENED';
        haltReason = '页面弹出浏览器提示框，已停止后续批量操作';
        continue;
      }
      if (i < steps.length - 1) {
        const afterState = service.getActiveState();
        if (afterState !== null && normalizeUrlForNavigationCheck(afterState.url) !== baselineUrl) {
          halted = true;
          haltCode = 'UNEXPECTED_NAVIGATION';
          haltReason = '执行过程中发生页面跳转，已停止后续批量操作';
          continue;
        }
        if (runtimeTerminal.terminal) {
          halted = true;
          haltCode = 'TERMINAL_SUBMIT_ACTION';
          haltReason = `步骤 ${i} 触达提交或高风险操作（${runtimeTerminal.reason}），已停止后续自动步骤`;
        }
      }
    }

    const finalState = service.getActiveState() ?? initialState;
    const output = buildBatchOutput(finalState, args, steps.length, stepResults, halted, haltCode, haltReason);

    if (returnObservation !== 'none') {
      try {
        const snapshot = await this.runtime.takeSnapshot(
          service, finalState, snapshotArgs(returnObservation === 'diff' ? { diff: true } : {}), initialGeneration,
        );
        // Strictly reuse top-level `snapshot` with `kind="browser_snapshot"` for browser-snapshot-folding.ts
        output.snapshot = snapshot.snapshot ?? null;
        output.title = snapshot.title ?? output.title ?? null;
        output.ref_epoch = snapshot.ref_epoch ?? null;
      } catch (error) {
        this.runtime.log('warn', `[BrowserToolExecutor] batch snapshot failed: ${errorText(error)}`);
        output.snapshot = null;
      }
    }
    return output;
  }
}

export async function handleBatch(
  runtime: BrowserToolHandlerContext,
  { args, ctx, initialGeneration }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  return new BatchActionRunner(runtime).run(args, ctx, initialGeneration);
}
