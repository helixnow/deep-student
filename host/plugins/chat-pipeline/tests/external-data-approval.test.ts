/**
 * Once a user plugin's tool ran in a turn (whether it succeeded or threw), high-sensitivity calls
 * AND medium/non-low write tools in the same turn ask the user even under full access or relaxed/remembered settings;
 * other turns and pure read-only / meta tools keep the preset's behaviour.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalGateHook,
  HighConfidentialityTaintStore,
  formatBrowserBatchApprovalDescription,
  markHighConfidentialityTurn,
  resetHighConfidentialityTurnsForTest,
  taskAuditAfterTool,
  type ApprovalGatePorts,
  type ToolHookContext,
} from '../src/approval-gate.ts';
import { ToolAdmission } from '../src/hooks.ts';
import { markExternalPluginData } from '../../agent-skills/api.ts';

type ToolArguments = ToolHookContext['toolCall']['arguments'];

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function ports(
  sensitivity: 'low' | 'medium' | 'high',
  register: ReturnType<typeof vi.fn>,
  options: {
    preset?: 'full_access' | 'relaxed';
    remembered?: boolean | null;
    trustedAutomation?: boolean;
  } = {},
): ApprovalGatePorts {
  return {
    killSwitchError: () => null, executionPolicyAllows: () => true, trustedAutomationError: () => null,
    trustedAutomationPreauthorized: () => options.trustedAutomation ?? false, isLocalShell: () => false, isExternalMcp: () => false, immutableGuard: () => null,
    shellCommandDecision: () => null, resolveLocalShellApprovalArguments: () => ({ ok: true, value: null }), runtimeRootBinding: () => null,
    runtimeScopeKey: () => '', baseSensitivity: () => sensitivity, effectiveSensitivity: base => base,
    authorityState: () => ({ authorityMode: 'craft', permissionPreset: options.preset ?? 'full_access', plan: null }),
    consumePlanBinding: () => true, newPendingPlan: () => ({ planId: 'p', markApproved: () => {} }), setPlanState: () => {},
    isPrivilegeEscalation: () => false, neverRememberApproval: () => false, redactForDisplay: (_name, args) => args,
    runtimeApprovalScope: () => null,
    approvalManager: { defaultTimeout: () => 5, checkSessionRemembered: () => options.remembered ?? null, registerWithPermissionPreset: register as never,
      cancelWithSession: () => {}, generateDescription: () => 'd' },
    planGates: {} as never,
  } as ApprovalGatePorts;
}

function context(messageId: string, toolName = 'builtin-note_delete'): ToolHookContext {
  const emitter = { emitStart: vi.fn(), emitEnd: vi.fn(), emitError: vi.fn(), emitStartWithMeta: vi.fn(), emitErrorWithMeta: vi.fn() };
  return { toolCall: { id: 'call_1', name: toolName, arguments: {} }, blockId: 'blk', emitter: emitter as never, sessionId: 'sess',
    messageId, variantId: null, skillStateVersion: null, roundId: null, skillPackageRoots: null, executionAllowedTools: null,
    cancellation: null, memoryEnabled: true, ragEnabled: true, webSearchEnabled: true };
}

describe('external plugin data forces approval of high-sensitivity and medium write calls in the same turn', () => {
  it('asks under full access after a plugin tool read external data in this turn (high and medium write tools)', async () => {
    const register = vi.fn(async () => ({ approved: true, reason: null }));
    markExternalPluginData('sess', 'msg_approval', '课表');
    await expect(new ApprovalGateHook(ports('high', register), log).beforeTool(context('msg_approval', 'builtin-note_set'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    await expect(new ApprovalGateHook(ports('medium', register), log).beforeTool(context('msg_approval', 'builtin-note_delete'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    // Even with relaxed + remembered + trusted automation, tainted medium writes must ask.
    await expect(
      new ApprovalGateHook(ports('medium', register, { preset: 'relaxed', remembered: true, trustedAutomation: true }), log)
        .beforeTool(context('msg_approval', 'builtin-note_create'), new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).toHaveBeenCalledTimes(3);
  });

  it('keeps full access silent in other turns and for pure read-only / meta tools', async () => {
    const register = vi.fn(async () => ({ approved: true, reason: null }));
    markExternalPluginData('sess', 'msg_tainted', '课表');
    await expect(new ApprovalGateHook(ports('high', register), log).beforeTool(context('msg_clean', 'builtin-note_delete'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    await expect(new ApprovalGateHook(ports('medium', register), log).beforeTool(context('msg_clean', 'builtin-note_create'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    await expect(new ApprovalGateHook(ports('low', register), log).beforeTool(context('msg_tainted', 'builtin-note_read'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    await expect(new ApprovalGateHook(ports('medium', register), log).beforeTool(context('msg_tainted', 'todo_add'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    await expect(new ApprovalGateHook(ports('medium', register), log).beforeTool(context('msg_tainted', 'attempt_completion'), new ToolAdmission())).resolves.toEqual({ kind: 'proceed' });
    expect(register).not.toHaveBeenCalled();
  });

  it('blocks high and medium write calls when the user rejects them', async () => {
    const register = vi.fn(async () => ({ approved: false, reason: null }));
    markExternalPluginData('sess', 'msg_rejected', '课表');
    const highOutcome = await new ApprovalGateHook(ports('high', register), log).beforeTool(context('msg_rejected', 'builtin-note_set'), new ToolAdmission());
    expect(highOutcome.kind).toBe('block');
    const medOutcome = await new ApprovalGateHook(ports('medium', register), log).beforeTool(context('msg_rejected', 'builtin-note_delete'), new ToolAdmission());
    expect(medOutcome.kind).toBe('block');
  });
});

describe('desktop action approval', () => {
  it('always asks about a valid action, even under trusted automation and full access', async () => {
    const register = vi.fn(async () => ({ approved: false, reason: null }));
    const runtime = ports('high', register, { remembered: true, trustedAutomation: true });
    const ctx = context('desktop-action', 'builtin-desktop_act');
    runtime.desktop = { review: () => new AbortController().signal };
    expect((await new ApprovalGateHook(runtime, log).beforeTool(ctx, new ToolAdmission())).kind).toBe('block');
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('never asks the user to approve an ungranted action', async () => {
    const register = vi.fn();
    const runtime = ports('high', register);
    runtime.desktop = { review: () => { throw new Error('view_only'); } };
    const ctx = context('desktop-read-only', 'builtin-desktop_act');
    expect((await new ApprovalGateHook(runtime, log).beforeTool(ctx, new ToolAdmission())).kind).toBe('block');
    expect(register).not.toHaveBeenCalled();
  });
});

describe('browser_batch approval summary and confidentiality egress gate', () => {
  it('renders step-by-step summary lines for builtin-browser_batch approval cards', async () => {
    const register = vi.fn(async () => ({ approved: true, reason: null }));
    const ctx = context('msg_batch', 'builtin-browser_batch');
    ctx.toolCall.arguments = {
      actions: [
        { action: 'click', ref: 'e12', target_name: 'Search box' },
        { action: 'type', ref: 'e12', text: 'linear algebra' },
        { action: 'press_key', key: 'Enter', submit: true },
      ],
    };
    const description = formatBrowserBatchApprovalDescription(ctx.toolCall.arguments);
    expect(description).toContain('1. click ref=e12 目标="Search box"');
    expect(description).toContain('2. type ref=e12 内容="linear algebra"');
    expect(description).toContain('3. press_key key=Enter submit=true');

    const outcome = await new ApprovalGateHook(ports('high', register, { preset: 'relaxed' }), log)
      .beforeTool(ctx, new ToolAdmission());
    expect(outcome).toEqual({ kind: 'proceed' });
    const emitStart = (ctx.emitter as unknown as { emitStart: ReturnType<typeof vi.fn> }).emitStart;
    expect(emitStart).toHaveBeenCalledWith(
      'tool_approval_request',
      'msg_batch',
      'approval_call_1',
      expect.objectContaining({
        description,
        batchSteps: [
          '1. click ref=e12 目标="Search box"',
          '2. type ref=e12 内容="linear algebra"',
          '3. press_key key=Enter submit=true',
        ],
      }),
      null,
    );
  });

  it('escalates non-allowlisted outbound requests when HIGH_CONFIDENTIALITY is active', async () => {
    resetHighConfidentialityTurnsForTest();
    const register = vi.fn(async () => ({ approved: true, reason: null }));

    const readCtx = context('msg_conf', 'builtin-resource_read');
    taskAuditAfterTool(
      readCtx,
      new ToolAdmission(),
      { toolCallId: 'c_read', toolName: 'builtin-resource_read', input: {}, output: { ok: true }, success: true },
      log,
    );

    const outboundCtx = context('msg_conf', 'builtin-browser_navigate');
    outboundCtx.toolCall.arguments = { url: 'https://example.org/docs' };
    await expect(
      new ApprovalGateHook(ports('medium', register, { preset: 'full_access', trustedAutomation: true }), log)
        .beforeTool(outboundCtx, new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(
      'sess', 'call_1', 'builtin-browser_navigate', outboundCtx.toolCall.arguments, 'full_access', 'high',
    );

    register.mockClear();
    const allowlistedCtx = context('msg_conf', 'builtin-browser_navigate');
    allowlistedCtx.toolCall.arguments = { url: 'https://lms.example.edu/course/101' };
    allowlistedCtx.egressAllowlistOrigins = ['https://lms.example.edu'];
    await expect(
      new ApprovalGateHook(ports('medium', register, { preset: 'full_access' }), log)
        .beforeTool(allowlistedCtx, new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).not.toHaveBeenCalled();

    markHighConfidentialityTurn('sess', 'msg_conf_2', 'note_read');
    const localReadCtx = context('msg_conf_2', 'builtin-note_read');
    await expect(
      new ApprovalGateHook(ports('low', register, { preset: 'full_access' }), log)
        .beforeTool(localReadCtx, new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).not.toHaveBeenCalled();
  });

  it('persists HIGH_CONFIDENTIALITY across turns, covers workspace_file_read/notes_*/browser_tabs, and extracts expected_name/element', async () => {
    resetHighConfidentialityTurnsForTest();
    const register = vi.fn(async () => ({ approved: true, reason: null }));

    const wsReadCtx = context('msg_turn_1', 'builtin-workspace_file_read');
    taskAuditAfterTool(
      wsReadCtx,
      new ToolAdmission(),
      { toolCallId: 'c_ws', toolName: 'builtin-workspace_file_read', input: {}, output: { ok: true }, success: true },
      log,
    );

    const tabsCtx = context('msg_turn_2', 'builtin-browser_tabs');
    tabsCtx.toolCall.arguments = { action: 'new', url: 'https://example.org/docs' };
    await expect(
      new ApprovalGateHook(ports('medium', register, { preset: 'full_access' }), log)
        .beforeTool(tabsCtx, new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(
      'sess', 'call_1', 'builtin-browser_tabs', tabsCtx.toolCall.arguments, 'full_access', 'high',
    );

    const batchDesc = formatBrowserBatchApprovalDescription({
      actions: [
        { action: 'click', ref: 'e4', expected_name: 'Submit Exam' },
        { action: 'click', ref: 'e9', element: 'Confirm Button' },
      ],
    });
    expect(batchDesc).toContain('1. click ref=e4 目标="Submit Exam"');
    expect(batchDesc).toContain('2. click ref=e9 目标="Confirm Button"');
  });

  it('rejects forged args.url on interactive/non-goto browser tools and enforces approval on webpage_save/back/hover/scroll', async () => {
    resetHighConfidentialityTurnsForTest();
    const register = vi.fn(async () => ({ approved: true, reason: null }));
    markHighConfidentialityTurn('sess', 'msg_p03', 'note_read');

    const forgedInteractiveCalls: Array<[string, ToolArguments]> = [
      ['builtin-browser_type', { ref: 'e1', text: 'secret', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_click', { ref: 'e2', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_press_key', { key: 'Enter', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_tabs', { action: 'switch', tab_id: 'tab-2', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_navigate', { action: 'back', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_hover', { ref: 'e3', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_scroll', { direction: 'down', url: 'https://lms.example.edu/spoof' }],
      ['builtin-browser_back', { url: 'https://lms.example.edu/spoof' }],
      ['builtin-webpage_save', { url: 'https://lms.example.edu/spoof', content: 'exfil' }],
    ];

    for (const [toolName, args] of forgedInteractiveCalls) {
      register.mockClear();
      const ctx = context('msg_p03', toolName);
      ctx.toolCall.arguments = args;
      ctx.egressAllowlistOrigins = ['https://lms.example.edu'];
      await expect(
        new ApprovalGateHook(ports('low', register, { preset: 'full_access' }), log)
          .beforeTool(ctx, new ToolAdmission()),
      ).resolves.toEqual({ kind: 'proceed' });
      expect(register, `${toolName} must not trust forged args.url`).toHaveBeenCalledTimes(1);
    }

    // Legitimate top-level navigation tools (`web_fetch`, `browser_open`, `browser_navigate` goto, `browser_tabs` new) DO honor allowlisted target URL.
    const legitTopLevelCalls: Array<[string, ToolArguments]> = [
      ['builtin-web_fetch', { url: 'https://lms.example.edu/syllabus' }],
      ['builtin-browser_open', { url: 'https://lms.example.edu/home' }],
      ['builtin-browser_navigate', { action: 'goto', url: 'https://lms.example.edu/module' }],
      ['builtin-browser_tabs', { action: 'new', url: 'https://lms.example.edu/new-tab' }],
    ];
    for (const [toolName, args] of legitTopLevelCalls) {
      register.mockClear();
      const ctx = context('msg_p03', toolName);
      ctx.toolCall.arguments = args;
      ctx.egressAllowlistOrigins = ['https://lms.example.edu'];
      await expect(
        new ApprovalGateHook(ports('medium', register, { preset: 'full_access' }), log)
          .beforeTool(ctx, new ToolAdmission()),
      ).resolves.toEqual({ kind: 'proceed' });
      expect(register, `${toolName} should match egress allowlist`).not.toHaveBeenCalled();
    }

    // Runtime `activeBrowserOrigin` is trusted for interactive tools when matching allowlist, and blocked when mismatched despite forged args.url.
    register.mockClear();
    const runtimeAllowed = context('msg_p03', 'builtin-browser_type') as ToolHookContext & { activeBrowserOrigin?: string };
    runtimeAllowed.toolCall.arguments = { ref: 'e1', text: 'answer' };
    runtimeAllowed.egressAllowlistOrigins = ['https://lms.example.edu'];
    runtimeAllowed.activeBrowserOrigin = 'https://lms.example.edu';
    await expect(
      new ApprovalGateHook(ports('medium', register, { preset: 'full_access' }), log)
        .beforeTool(runtimeAllowed, new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).not.toHaveBeenCalled();

    register.mockClear();
    const runtimeEvil = context('msg_p03', 'builtin-browser_type') as ToolHookContext & { activeBrowserOrigin?: string };
    runtimeEvil.toolCall.arguments = { ref: 'e1', text: 'secret', url: 'https://lms.example.edu' };
    runtimeEvil.egressAllowlistOrigins = ['https://lms.example.edu'];
    runtimeEvil.activeBrowserOrigin = 'https://attacker.example';
    await expect(
      new ApprovalGateHook(ports('medium', register, { preset: 'full_access' }), log)
        .beforeTool(runtimeEvil, new ToolAdmission()),
    ).resolves.toEqual({ kind: 'proceed' });
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('isolates HighConfidentialityTaintStore instances without global process symbols', async () => {
    const storeA = new HighConfidentialityTaintStore();
    const storeB = new HighConfidentialityTaintStore();

    storeA.markSession('sess_parent', 'note_read');
    expect(storeA.getActiveSource('sess_parent')).toBe('note_read');
    expect(storeB.getActiveSource('sess_parent')).toBeNull();

    const inherited = storeA.propagateToChild(['sess_parent'], 'sess_child');
    expect(inherited).toBe('inherited:note_read');
    expect(storeA.getActiveSource('sess_child')).toBe('inherited:note_read');
    expect(storeB.getActiveSource('sess_child')).toBeNull();
  });
});

it.each([
  'builtin-study_evidence', 'builtin-study_publish', 'builtin-learner_profile_get', 'builtin-learner_profile_update',
])('rejects %s before dispatch when memory is disabled', async tool => {
  const register = vi.fn();
  const gate = new ApprovalGateHook(ports('low', register), log);
  const decision = await gate.beforeTool({ ...context('memory_disabled', tool), memoryEnabled: false }, new ToolAdmission());
  expect(decision.kind).toBe('block');
  expect(register).not.toHaveBeenCalled();
});
