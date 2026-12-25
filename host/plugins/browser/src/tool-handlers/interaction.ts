// Unified interaction & input browser primitives and standalone tool handlers:
// `browser_click`, `browser_type`, `browser_hover`, `browser_press_key`,
// `browser_select_option`, `browser_scroll`, `browser_wait_for`.
// Shared with `BatchActionRunner` so single-action and batched execution stay 100% DRY.

import type { JsonValue } from '../command-result.ts';
import type { BrowserTarget, BrowserWaitOptions } from '../remote-cdp-surface.ts';
import type { BrowserBatchStepAction } from '../tool-executor.ts';
import {
  exposedStateUrl, formatToolError, optionalBoolean, optionalNonEmptyString,
  requireRef, requireServiceMethod, resolveTarget,
  type BrowserToolHandler, type BrowserToolHandlerContext, type BrowserToolService,
} from './context.ts';

export type InteractionStepRuntime = Pick<BrowserToolHandlerContext, 'bridgeMaybeTakeover' | 'withRefHighlight'>;

function parseClickInput(args: Record<string, JsonValue>) {
  const target = resolveTarget(args);
  const doubleClick = optionalBoolean(args, 'double_click', false);
  const rawButton = args.button;
  const button: 'left' | 'middle' | 'right' | undefined =
    rawButton === 'left' || rawButton === 'middle' || rawButton === 'right' ? rawButton : undefined;
  const options = doubleClick || button !== undefined
    ? { ...(doubleClick ? { doubleClick: true } : {}), ...(button !== undefined ? { button } : {}) }
    : undefined;
  return { target, options };
}

function parseTypeInput(args: Record<string, JsonValue>) {
  const ref = requireRef(args);
  if (typeof args.text !== 'string') throw formatToolError('BROWSER_INVALID_ARGS', '缺少 text 参数');
  return { ref, text: args.text, clear: optionalBoolean(args, 'clear', false), submit: optionalBoolean(args, 'submit', false) };
}

function parsePressKeyInput(args: Record<string, JsonValue>) {
  if (typeof args.key !== 'string' || args.key.trim() === '') throw formatToolError('BROWSER_INVALID_ARGS', '缺少 key 参数');
  const modifiers = Array.isArray(args.modifiers)
    ? args.modifiers.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : undefined;
  return { key: args.key, modifiers };
}

function parseSelectOptionInput(args: Record<string, JsonValue>) {
  const ref = requireRef(args);
  const rawValues = args.values;
  if (!Array.isArray(rawValues) || rawValues.length === 0 || !rawValues.every((item): item is string => typeof item === 'string')) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'values 必须为非空字符串数组');
  }
  return { ref, values: rawValues };
}

function parseScrollInput(args: Record<string, JsonValue>) {
  return {
    direction: typeof args.direction === 'string' ? args.direction : null,
    amount: typeof args.amount === 'number' ? args.amount : null,
    ref: typeof args.ref === 'string' ? args.ref : null,
  };
}

function parseWaitForInput(args: Record<string, JsonValue>): BrowserWaitOptions {
  const text = typeof args.text === 'string' && args.text !== '' ? args.text : undefined;
  const selector = optionalNonEmptyString(args, 'selector') ?? undefined;
  const rawLoadState = args.load_state;
  const loadState = rawLoadState === 'load' || rawLoadState === 'domcontentloaded'
    || rawLoadState === 'networkidle' || rawLoadState === 'stable'
    ? rawLoadState : undefined;
  if (text === undefined && selector === undefined && loadState === undefined) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'wait_for 至少需要提供 text、selector 或 load_state 之一');
  }
  const rawTimeout = args.timeout_ms;
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
    ? Math.max(100, Math.min(30_000, Math.trunc(rawTimeout)))
    : 10_000;
  return {
    ...(text === undefined ? {} : { text }),
    ...(selector === undefined ? {} : { selector }),
    ...(loadState === undefined ? {} : { loadState }),
    timeoutMs,
  };
}

async function execClick(
  runtime: InteractionStepRuntime, service: BrowserToolService, sessionId: string,
  parsed: ReturnType<typeof parseClickInput>,
): Promise<JsonValue> {
  if ('ref' in parsed.target) {
    const ref = parsed.target.ref;
    return runtime.withRefHighlight(service, sessionId, ref, () => runtime.bridgeMaybeTakeover(
      service,
      () => (parsed.options === undefined ? service.click(sessionId, ref) : service.click(sessionId, ref, parsed.options)),
    ));
  }
  const clickAt = requireServiceMethod(service, 'clickAt', '当前浏览器面不支持按坐标点击');
  const { x, y } = parsed.target;
  return runtime.bridgeMaybeTakeover(service, () => clickAt(sessionId, x, y, parsed.options));
}

async function execType(
  runtime: InteractionStepRuntime, service: BrowserToolService, sessionId: string,
  parsed: ReturnType<typeof parseTypeInput>,
): Promise<JsonValue> {
  return runtime.withRefHighlight(service, sessionId, parsed.ref, () => runtime.bridgeMaybeTakeover(
    service,
    () => (parsed.clear
      ? service.type(sessionId, parsed.ref, parsed.text, parsed.submit, parsed.clear)
      : service.type(sessionId, parsed.ref, parsed.text, parsed.submit)),
  ));
}

async function execHover(
  runtime: InteractionStepRuntime, service: BrowserToolService, sessionId: string, target: BrowserTarget,
): Promise<JsonValue> {
  const hover = requireServiceMethod(service, 'hover', '当前浏览器面不支持悬停操作');
  return 'ref' in target
    ? runtime.withRefHighlight(service, sessionId, target.ref, () => runtime.bridgeMaybeTakeover(service, () => hover(sessionId, target)))
    : runtime.bridgeMaybeTakeover(service, () => hover(sessionId, target));
}

async function execPressKey(
  runtime: InteractionStepRuntime, service: BrowserToolService, sessionId: string,
  parsed: ReturnType<typeof parsePressKeyInput>,
): Promise<JsonValue> {
  const pressKey = requireServiceMethod(service, 'pressKey', '当前浏览器面不支持按键操作');
  return runtime.bridgeMaybeTakeover(service, () => pressKey(sessionId, parsed.key, parsed.modifiers));
}

async function execSelectOption(
  runtime: InteractionStepRuntime, service: BrowserToolService, sessionId: string,
  parsed: ReturnType<typeof parseSelectOptionInput>,
): Promise<JsonValue> {
  const selectOption = requireServiceMethod(service, 'selectOption', '当前浏览器面不支持下拉选择操作');
  return runtime.withRefHighlight(service, sessionId, parsed.ref, () => runtime.bridgeMaybeTakeover(
    service, () => selectOption(sessionId, parsed.ref, parsed.values),
  ));
}

/** Shared single-step dispatcher invoked by `BatchActionRunner`. */
export async function runInteractionStep(
  runtime: InteractionStepRuntime,
  service: BrowserToolService,
  sessionId: string,
  action: BrowserBatchStepAction,
  step: Record<string, JsonValue>,
): Promise<JsonValue> {
  switch (action) {
    case 'click': return execClick(runtime, service, sessionId, parseClickInput(step));
    case 'type': return execType(runtime, service, sessionId, parseTypeInput(step));
    case 'select_option': return execSelectOption(runtime, service, sessionId, parseSelectOptionInput(step));
    case 'press_key': return execPressKey(runtime, service, sessionId, parsePressKeyInput(step));
    case 'hover': return execHover(runtime, service, sessionId, resolveTarget(step));
    case 'scroll': {
      const p = parseScrollInput(step);
      return service.scroll(sessionId, p.direction, p.amount, p.ref);
    }
    case 'wait_for': return requireServiceMethod(service, 'waitFor', '当前浏览器面不支持 wait_for')(sessionId, parseWaitForInput(step));
  }
}

async function runStandaloneInteraction(
  runtime: BrowserToolHandlerContext,
  args: Record<string, JsonValue>,
  spec: {
    action: string;
    defaultInclude: boolean;
    autoDiff: boolean;
    extra?: Record<string, JsonValue>;
    run: (service: BrowserToolService, sessionId: string) => Promise<JsonValue>;
  },
): Promise<Record<string, JsonValue>> {
  const { service, state } = runtime.requireActiveSession();
  const result = await spec.run(service, state.id);
  const afterState = spec.autoDiff ? (service.getActiveState() ?? state) : state;
  const output: Record<string, JsonValue> = {
    ok: true,
    action: spec.action,
    ...(spec.extra ?? {}),
    result,
    url: exposedStateUrl(afterState),
    session_id: afterState.id,
  };
  await runtime.attachPostActionSnapshot(output, {
    service, beforeState: state, afterState, args,
    label: spec.action, defaultInclude: spec.defaultInclude, autoDiff: spec.autoDiff,
  });
  return output;
}

export const INTERACTION_HANDLERS: Readonly<Record<string, BrowserToolHandler>> = {
  browser_click: (runtime, { args }) => {
    const parsed = parseClickInput(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'click', defaultInclude: true, autoDiff: true,
      extra: { ...('ref' in parsed.target ? { ref: parsed.target.ref } : { x: parsed.target.x, y: parsed.target.y }), element: args.element ?? null },
      run: (service, sessionId) => execClick(runtime, service, sessionId, parsed),
    });
  },
  browser_type: (runtime, { args }) => {
    const parsed = parseTypeInput(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'type', defaultInclude: true, autoDiff: true,
      extra: { ref: parsed.ref, element: args.element ?? null, submit: parsed.submit },
      run: (service, sessionId) => execType(runtime, service, sessionId, parsed),
    });
  },
  browser_hover: (runtime, { args }) => {
    const target = resolveTarget(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'hover', defaultInclude: false, autoDiff: false,
      extra: { ...('ref' in target ? { ref: target.ref } : { x: target.x, y: target.y }), element: args.element ?? null },
      run: (service, sessionId) => execHover(runtime, service, sessionId, target),
    });
  },
  browser_press_key: (runtime, { args }) => {
    const parsed = parsePressKeyInput(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'press_key', defaultInclude: false, autoDiff: false,
      extra: { key: parsed.key, modifiers: parsed.modifiers ?? [] },
      run: (service, sessionId) => execPressKey(runtime, service, sessionId, parsed),
    });
  },
  browser_select_option: (runtime, { args }) => {
    const parsed = parseSelectOptionInput(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'select_option', defaultInclude: true, autoDiff: true,
      extra: { ref: parsed.ref, values: parsed.values, element: args.element ?? null },
      run: (service, sessionId) => execSelectOption(runtime, service, sessionId, parsed),
    });
  },
  browser_scroll: (runtime, { args }) => {
    const parsed = parseScrollInput(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'scroll', defaultInclude: true, autoDiff: true,
      run: (service, sessionId) => service.scroll(sessionId, parsed.direction, parsed.amount, parsed.ref),
    });
  },
  browser_wait_for: (runtime, { args }) => {
    const options = parseWaitForInput(args);
    return runStandaloneInteraction(runtime, args, {
      action: 'wait_for', defaultInclude: false, autoDiff: false,
      run: (service, sessionId) => requireServiceMethod(service, 'waitFor', '当前浏览器面不支持 wait_for')(sessionId, options),
    });
  },
};
