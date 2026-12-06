// Port of the pure classification/error helpers in src/chat_v2/tools/browser_executor.rs.
// Executing the tools needs the native browser service and stays unregistered.

import type { ToolConcurrency, ToolSensitivity } from '../../../kernel/agent-api.ts';
import { strip_tool_namespace } from '../../../platform/errors/api.ts';
import type { BridgeError, JsonValue } from './command-result.ts';

export const BROWSER_TOOLS: readonly string[] = [
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_click',
  'browser_type',
  'browser_hover',
  'browser_press_key',
  'browser_select_option',
  'browser_wait_for',
  'browser_extract_content',
  'browser_file_upload',
  'browser_downloads',
  'browser_scroll',
  'browser_back',
  'browser_close',
  'browser_tabs',
  'browser_observe',
  'browser_batch',
  'browser_save_page',
  'browser_import_download',
];

export const BROWSER_MUTATING_TOOLS: readonly string[] = [
  'browser_open',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_hover',
  'browser_press_key',
  'browser_select_option',
  'browser_file_upload',
  'browser_scroll',
  'browser_back',
  'browser_close',
  'browser_tabs',
  'browser_batch',
  'browser_save_page',
  'browser_import_download',
];

export const BROWSER_BATCH_MAX_STEPS = 5;

export const BROWSER_BATCH_ALLOWED_ACTIONS = [
  'click',
  'type',
  'select_option',
  'press_key',
  'hover',
  'scroll',
  'wait_for',
] as const;

export type BrowserBatchStepAction = (typeof BROWSER_BATCH_ALLOWED_ACTIONS)[number];

export const SUBMIT_OR_DESTRUCTIVE_TARGET_RE =
  /提交|发送|删除|确认|交卷|选课|支付|付款|结账|购买|转账|下单|注销|清空|確認|刪除|發送|結帳|購買|轉帳|註銷|繳交|送出|\b(submit|send|delete|remove|confirm|checkout|pay|purchase|order|enroll|register|apply|save|post|publish|finish|complete|buy|book|transfer|drop|withdraw|approve|authorize|destroy|reset|revoke)\b/i;

export const BROWSER_PASSWORD_BLOCKED = 'BROWSER_PASSWORD_BLOCKED';
export const BROWSER_USER_TAKEOVER = 'USER_TAKEOVER';

export type RuntimeRootKind =
  | 'workspace' | 'authorized' | 'skill_package' | 'artifact' | 'temp' | 'host';

export interface AgentControlClaim {
  /** This call moved control from the user to the agent. */
  claimedFromUser: boolean;
  /** The user had explicitly taken over; this is the first post-cooldown operation. */
  reclaimedAfterUserTakeover: boolean;
}

function formatToolError(code: string, message: string): string {
  return `[${code}] ${message}`;
}

export function isBrowserTool(toolName: string): boolean {
  return BROWSER_TOOLS.includes(strip_tool_namespace(toolName));
}

const SENSITIVITY_RANK: Record<ToolSensitivity, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

function maxSensitivity(a: ToolSensitivity, b: ToolSensitivity): ToolSensitivity {
  return SENSITIVITY_RANK[b] > SENSITIVITY_RANK[a] ? b : a;
}

function asRecord(value: unknown): Record<string, JsonValue> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, JsonValue>
    : null;
}

export function isTerminalBatchStep(
  step: Record<string, JsonValue>,
  resolvedTargetName?: string | null,
): { terminal: boolean; reason: string | null } {
  const action = typeof step.action === 'string' ? step.action.trim().toLowerCase() : '';
  if (action === 'press_key') {
    const key = typeof step.key === 'string' ? step.key.trim().toLowerCase() : '';
    if (key === 'enter' || key === 'return') {
      return { terminal: true, reason: 'press_key_enter' };
    }
  }
  if (action === 'type' && step.submit === true) {
    return { terminal: true, reason: 'type_submit' };
  }
  if (action === 'click') {
    const elementLabel = typeof step.element === 'string' ? step.element.trim() : '';
    const expectedLabel = typeof step.expected_name === 'string' ? step.expected_name.trim() : '';
    const resolvedLabel = typeof resolvedTargetName === 'string' ? resolvedTargetName.trim() : '';
    const candidates = [elementLabel, expectedLabel, resolvedLabel];
    for (const label of candidates) {
      if (label !== '' && SUBMIT_OR_DESTRUCTIVE_TARGET_RE.test(label)) {
        return { terminal: true, reason: 'submit_or_destructive_click' };
      }
    }
    if (elementLabel === '' && expectedLabel === '' && resolvedLabel === '') {
      return { terminal: true, reason: 'unlabeled_click' };
    }
  }
  return { terminal: false, reason: null };
}

export function browserBatchStepSensitivity(step: unknown): ToolSensitivity {
  const rec = asRecord(step);
  if (rec === null) return 'medium';
  const action = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : '';
  switch (action) {
    case 'hover':
    case 'scroll':
    case 'wait_for':
      return 'low';
    case 'click':
    case 'type':
    case 'press_key':
      return isTerminalBatchStep(rec).terminal ? 'high' : 'medium';
    case 'select_option':
      return 'medium';
    default:
      return 'medium';
  }
}

export function formatBrowserBatchApprovalSummary(args: unknown): string {
  const rec = asRecord(args);
  const actions = rec !== null && Array.isArray(rec.actions) ? rec.actions : [];
  if (actions.length === 0) return 'browser_batch (empty)';
  return actions.map((raw, idx) => {
    const step = asRecord(raw);
    if (step === null) return `${idx + 1}. <invalid step>`;
    const action = typeof step.action === 'string' ? step.action : 'unknown';
    const ref = typeof step.ref === 'string' ? ` [${step.ref}]` : '';
    const coords = typeof step.x === 'number' && typeof step.y === 'number'
      ? ` (${step.x},${step.y})` : '';
    const label = typeof step.expected_name === 'string' && step.expected_name.trim() !== ''
      ? ` "${step.expected_name.trim()}"`
      : typeof step.element === 'string' && step.element.trim() !== ''
        ? ` "${step.element.trim()}"`
        : '';
    const detailParts: string[] = [];
    if (action === 'type' && typeof step.text === 'string') {
      const preview = step.text.length > 24 ? `${step.text.slice(0, 23)}…` : step.text;
      detailParts.push(`text="${preview}"`);
      if (step.submit === true) detailParts.push('submit=true');
    } else if (action === 'press_key' && typeof step.key === 'string') {
      detailParts.push(`key=${step.key}`);
    } else if (action === 'select_option' && Array.isArray(step.values)) {
      detailParts.push(`values=[${step.values.map(v => String(v)).join(', ')}]`);
    } else if (action === 'scroll' && typeof step.direction === 'string') {
      detailParts.push(`direction=${step.direction}`);
    } else if (action === 'wait_for') {
      if (typeof step.text === 'string') detailParts.push(`text="${step.text}"`);
      if (typeof step.selector === 'string') detailParts.push(`selector="${step.selector}"`);
      if (typeof step.load_state === 'string') detailParts.push(`load_state=${step.load_state}`);
    }
    const suffix = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : '';
    return `${idx + 1}. ${action}${ref}${coords}${label}${suffix}`;
  }).join('\n');
}

export function browserToolSensitivity(toolName: string): ToolSensitivity {
  switch (strip_tool_namespace(toolName)) {
    case 'browser_open':
    case 'browser_file_upload':
      return 'high';
    case 'browser_navigate':
    case 'browser_click':
    case 'browser_type':
    case 'browser_press_key':
    case 'browser_select_option':
    case 'browser_tabs':
    case 'browser_close':
    case 'browser_batch':
    case 'browser_save_page':
    case 'browser_import_download':
      return 'medium';
    case 'browser_hover':
    case 'browser_scroll':
    case 'browser_back':
    default:
      return 'low';
  }
}

export function browserToolSensitivityForCall(toolName: string, args: unknown): ToolSensitivity {
  const bare = strip_tool_namespace(toolName);
  const rec = asRecord(args);
  if (bare === 'browser_tabs' && rec !== null) {
    const action = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : '';
    if (action === 'list') return 'low';
  }
  if (bare === 'browser_navigate' && rec !== null) {
    const action = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : '';
    if (action === 'back' || action === 'forward' || action === 'reload') return 'low';
  }
  if (bare === 'browser_batch' && rec !== null && Array.isArray(rec.actions) && rec.actions.length > 0) {
    let highest: ToolSensitivity = 'low';
    for (const step of rec.actions) {
      highest = maxSensitivity(highest, browserBatchStepSensitivity(step));
    }
    return highest;
  }
  return browserToolSensitivity(toolName);
}

/** One shared session: never parallelise (avoids double clicks / duplicate typing). */
export function browserToolConcurrency(_toolName: string): ToolConcurrency {
  return 'serial';
}

export function isMutatingBrowserTool(toolName: string, args?: Record<string, JsonValue>): boolean {
  const bare = strip_tool_namespace(toolName);
  if (bare === 'browser_tabs' && args !== undefined) {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (action === 'list') return false;
  }
  if (bare === 'browser_batch' && args !== undefined && Array.isArray(args.actions) && args.actions.length > 0) {
    const allWaitOnly = args.actions.every((raw) => {
      const step = asRecord(raw);
      return step !== null && typeof step.action === 'string' && step.action.trim().toLowerCase() === 'wait_for';
    });
    if (allWaitOnly) return false;
  }
  return BROWSER_MUTATING_TOOLS.includes(bare);
}

export function isUploadRootKind(kind: RuntimeRootKind): boolean {
  return kind === 'workspace' || kind === 'authorized' || kind === 'artifact';
}

export function mimeTypeForName(name: string): string {
  const dot = name.lastIndexOf('.');
  const extension = dot < 0 ? null : name.slice(dot + 1).toLowerCase();
  switch (extension) {
    case 'pdf': return 'application/pdf';
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'txt':
    case 'md': return 'text/plain';
    case 'csv': return 'text/csv';
    case 'json': return 'application/json';
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'pptx': return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'zip': return 'application/zip';
    default: return 'application/octet-stream';
  }
}

function detailsObject(details: JsonValue | null): Record<string, JsonValue> | null {
  return details !== null && typeof details === 'object' && !Array.isArray(details) ? details : null;
}

function bridgeBlockedReason(error: BridgeError): string {
  if (error.kind !== 'Bridge') return '';
  const reason = detailsObject(error.details)?.reason;
  return typeof reason === 'string' ? reason : '';
}

const PASSWORD_OR_OTP_MESSAGE_RE =
  /password|passwd|passcode|\botp\b|one[-_ ]?time|\btotp\b|\b2fa\b|\bmfa\b|verification[-_ ]?code|验证码|密码/i;

/** Normalize native or serialized remote bridge errors into a canonical `BridgeError` when recognizable. */
export function normalizeBridgeErrorCandidate(error: unknown): BridgeError | null {
  if (error === null || typeof error !== 'object') return null;
  if ('kind' in error && typeof (error as { kind?: unknown }).kind === 'string') {
    const kind = (error as { kind: string }).kind;
    if (
      kind === 'Bridge' || kind === 'Unsupported' || kind === 'WebviewNotFound'
      || kind === 'Eval' || kind === 'Timeout' || kind === 'InvalidJson'
      || kind === 'ChannelClosed' || kind === 'Other'
    ) {
      return error as BridgeError;
    }
  }
  const record = error as { code?: unknown; message?: unknown; details?: unknown; data?: unknown };
  if (record.data !== null && typeof record.data === 'object') {
    const data = record.data as { code?: unknown; message?: unknown; details?: unknown };
    if (typeof data.code === 'string' && typeof data.message === 'string') {
      return {
        kind: 'Bridge',
        code: data.code,
        message: data.message,
        details: (data.details ?? null) as JsonValue,
      };
    }
  }
  if (typeof record.code === 'string' && typeof record.message === 'string') {
    return {
      kind: 'Bridge',
      code: record.code,
      message: record.message,
      details: (record.details ?? null) as JsonValue,
    };
  }
  if (error instanceof Error) {
    const match = /^bridge error ([A-Z0-9_]+):\s*(.+)$/i.exec(error.message.trim());
    if (match !== null) {
      const code = match[1]!.toUpperCase();
      const message = match[2]!;
      return {
        kind: 'Bridge',
        code,
        message,
        details: PASSWORD_OR_OTP_MESSAGE_RE.test(message) ? { reason: 'password_field' } : null,
      };
    }
  }
  return null;
}

/** Bridge `BLOCKED` + `password_field` (or OTP/password rejection) triggers persistent user takeover. */
export function isPasswordBlockedBridgeError(error: BridgeError): boolean {
  if (error.kind !== 'Bridge') return false;
  const code = error.code.toLowerCase();
  const reason = bridgeBlockedReason(error).toLowerCase();
  if (code === 'password_field' || code === 'browser_password_blocked') return true;
  if (code !== 'blocked') return false;
  return reason === 'password_field'
    || reason === 'otp_field'
    || PASSWORD_OR_OTP_MESSAGE_RE.test(error.message);
}

/** `BrowserToolExecutor::map_bridge_err`: agent-facing structured bridge errors. */
export function mapBrowserToolBridgeError(error: BridgeError): string {
  if (error.kind === 'Bridge') {
    if (isPasswordBlockedBridgeError(error)) {
      return formatToolError(
        BROWSER_PASSWORD_BLOCKED,
        '密码/OTP 输入框禁止 Agent 代填，请用户接管后自行输入',
      );
    }
    const mapped = error.code === 'STALE_REF' || error.code === 'STALE'
      ? 'BROWSER_STALE_REF'
      : error.code === 'NOT_FOUND' || error.code === 'REF_NOT_FOUND'
        ? 'BROWSER_REF_NOT_FOUND'
        : error.code === 'NOT_INTERACTABLE'
          ? 'BROWSER_NOT_INTERACTABLE'
          : error.code === 'NOT_READY'
            ? 'BROWSER_BRIDGE_NOT_READY'
            : error.code === 'BLOCKED' ? 'BROWSER_BLOCKED' : error.code;
    let message = `[${mapped}] ${error.message}`;
    if (error.details !== null) message += ` | details=${JSON.stringify(error.details)}`;
    return mapped.startsWith('BROWSER_') ? message : `[BROWSER_${mapped}] ${error.message}`;
  }
  switch (error.kind) {
    case 'Unsupported':
      return formatToolError('BROWSER_BRIDGE_UNSUPPORTED', error.message);
    case 'WebviewNotFound':
      return formatToolError('BROWSER_NO_CONTEXT', '浏览器内容窗不存在，请先 browser_open');
    case 'Timeout':
      return formatToolError('BROWSER_TIMEOUT', '浏览器桥调用超时');
    case 'Eval':
    case 'InvalidJson':
      return formatToolError('BROWSER_BRIDGE_ERROR', error.message);
    case 'ChannelClosed':
      return formatToolError('BROWSER_BRIDGE_ERROR', '桥结果通道已关闭');
    case 'Other':
      return formatToolError('BROWSER_BRIDGE_ERROR', error.message);
  }
}

/** Structured USER_TAKEOVER error returned to the model during the cooldown. */
export function browserUserTakeoverError(): string {
  return JSON.stringify({
    code: BROWSER_USER_TAKEOVER,
    message: '用户已接管浏览器',
    hint: '用户已接管浏览器，请询问用户或稍后再试',
    retryable: true,
  });
}

/** Add control-switch notices to a successful tool payload. */
export function annotateControlClaim(
  output: Record<string, JsonValue>, claim: AgentControlClaim,
): void {
  if (!claim.claimedFromUser) return;
  output.control_claimed_from_user = true;
  output.control_notice = '已从用户手中接管浏览器控制';
  if (claim.reclaimedAfterUserTakeover) {
    output.resumed_after_user_takeover = true;
    output.user_takeover_notice = '用户此前显式接管过浏览器；这是接管冷却结束后 Agent 的首次操作，请在回复中告知用户已恢复自动控制';
  }
}

/**
 * `BrowserToolExecutor` 的策略面（`browser_executor.rs:78-208,1069-1223`）。
 *
 * 工具分发由 L04 的 `ToolExecutorRegistry` 组装；本 lane 先把无副作用的
 * can_handle / 敏感度 / 并发 / 错误映射 / 控制权回执作为服务发布，供注册表
 * 与上层执行器复用，避免两条实现漂移。
 */
export class BrowserToolPolicy {
  canHandle(toolName: string): boolean { return isBrowserTool(toolName); }
  sensitivityLevel(toolName: string): ToolSensitivity { return browserToolSensitivity(toolName); }
  sensitivityLevelForCall(toolName: string, args: unknown): ToolSensitivity {
    return browserToolSensitivityForCall(toolName, args);
  }
  formatApprovalSummary(toolName: string, args: unknown): string | null {
    return strip_tool_namespace(toolName) === 'browser_batch'
      ? formatBrowserBatchApprovalSummary(args)
      : null;
  }
  concurrencyClass(toolName: string): ToolConcurrency { return browserToolConcurrency(toolName); }
  isMutating(toolName: string, args?: Record<string, JsonValue>): boolean {
    return isMutatingBrowserTool(toolName, args);
  }
  isUploadRootKind(kind: RuntimeRootKind): boolean { return isUploadRootKind(kind); }
  mimeTypeForName(name: string): string { return mimeTypeForName(name); }
  isPasswordBlocked(error: BridgeError): boolean { return isPasswordBlockedBridgeError(error); }
  mapBridgeError(error: BridgeError): string { return mapBrowserToolBridgeError(error); }
  userTakeoverError(): string { return browserUserTakeoverError(); }
  annotateControlClaim(output: Record<string, JsonValue>, claim: AgentControlClaim): void {
    annotateControlClaim(output, claim);
  }
  name(): string { return 'BrowserToolExecutor'; }
}

export const browserToolPolicy = new BrowserToolPolicy();
