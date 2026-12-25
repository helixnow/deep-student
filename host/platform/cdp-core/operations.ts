/**
 * Shared high-level CDP protocol workflows built on top of `CdpOperationContext`.
 */
import { CDP_MODIFIER_CONTROL, CDP_MODIFIER_META, CDP_MODIFIER_SHIFT, dispatchCdpKeyPress } from './keys.ts';
import {
  BASE64_FILE_UPLOAD_FUNCTION_DECLARATION,
  buildAriaComboboxOptionSearchScript,
  buildStabilityProbeCleanupScript,
  buildStabilityProbeInstallScript,
  buildStabilityProbeReadScript,
  buildWaitForSelectorScript,
  buildWaitForTextScript,
  CHECK_OCCLUSION_FUNCTION_DECLARATION,
  CLEAR_STANDARD_INPUT_FUNCTION_DECLARATION,
  DETECT_MODAL_DIALOGS_SCRIPT,
  READ_SCROLL_TELEMETRY_SCRIPT,
  SELECT_CONTENTEDITABLE_FOR_CLEAR_FUNCTION_DECLARATION,
  SELECT_OPTION_FUNCTION_DECLARATION,
} from './scripts.ts';
import {
  assertNodeNotPasswordOrOtp,
  isPasswordOrOtpAttributes,
  isPasswordOrOtpNode,
  parseFlatAttributes,
  resolveNodeAtViewportPoint,
  type CdpDescribedNode,
} from './security.ts';
import { axValueString, computeScrollMetrics, type CdpAXNode, type CdpScrollTelemetry } from './snapshot.ts';
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  errorMessageOf,
  MAX_BASE64_UPLOAD_FILES,
  MAX_BASE64_UPLOAD_TOTAL_CHARS,
  MAX_WAIT_TIMEOUT_MS,
  mouseButtonsBitmask,
  quadBoundingBox,
  quadCenter,
  type CdpBase64FilePayload,
  type CdpLocationNodeResult,
  type CdpModalDialogDetectionResult,
  type CdpOperationContext,
  type CdpRefBox,
  type CdpRefSemanticsCheckResult,
  type CdpSessionTransport,
} from './transport.ts';

const delayMs = (ms: number): Promise<void> => new Promise<void>((resolve) => { globalThis.setTimeout(resolve, ms); });

export async function dispatchMouseMove(
  transport: CdpSessionTransport,
  x: number,
  y: number,
  options: { sessionId?: string; button?: 'none' | 'left' | 'right' | 'middle'; buttons?: number; modifiers?: number } = {},
): Promise<void> {
  await transport.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: options.button ?? 'none',
    ...(options.buttons !== undefined ? { buttons: options.buttons } : {}),
    ...(options.modifiers !== undefined ? { modifiers: options.modifiers } : {}),
  }, options.sessionId);
}

export async function dispatchMouseClick(
  transport: CdpSessionTransport,
  x: number,
  y: number,
  options: { sessionId?: string; button?: 'left' | 'middle' | 'right'; doubleClick?: boolean; includeButtonsMask?: boolean; modifiers?: number } = {},
): Promise<void> {
  const button = options.button ?? 'left';
  const clicks = options.doubleClick === true ? 2 : 1;
  const incBtn = options.includeButtonsMask === true;
  const buttons = mouseButtonsBitmask(button);
  const mod = options.modifiers !== undefined ? { modifiers: options.modifiers } : {};
  await transport.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', ...(incBtn ? { buttons: 0 } : {}), ...mod }, options.sessionId);
  for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
    await transport.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, ...(incBtn ? { buttons } : {}), ...mod, clickCount }, options.sessionId);
    await transport.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, ...(incBtn ? { buttons: 0 } : {}), ...mod, clickCount }, options.sessionId);
  }
}

export async function dispatchMouseWheel(
  transport: CdpSessionTransport,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
  options: { sessionId?: string; modifiers?: number } = {},
): Promise<void> {
  await transport.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x, y, deltaX, deltaY, ...(options.modifiers !== undefined ? { modifiers: options.modifiers } : {}),
  }, options.sessionId);
}

export async function scrollIntoViewBestEffort(transport: CdpSessionTransport, backendNodeId: number, sessionId?: string): Promise<void> {
  try { await transport.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, sessionId); }
  catch (error) { transport.log?.('debug', `[cdp-core] scrollIntoViewIfNeeded skipped: ${errorMessageOf(error)}`); }
}

export async function resolveElementCenter(
  ctx: CdpOperationContext,
  options: {
    backendNodeId: number;
    ref?: string;
    sessionId?: string;
    preferBorderQuad?: boolean;
    roundResult?: boolean;
    fallbackBox?: CdpRefBox;
    errorCode?: string;
    errorMessage?: string;
  },
): Promise<{ x: number; y: number }> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  await scrollIntoViewBestEffort(ctx.transport, options.backendNodeId, sid);
  try {
    const boxModel = await ctx.transport.send<{ model?: { content?: number[]; border?: number[]; padding?: number[] } }>('DOM.getBoxModel', { backendNodeId: options.backendNodeId }, sid);
    const quad = options.preferBorderQuad === true
      ? (boxModel?.model?.border ?? boxModel?.model?.content ?? boxModel?.model?.padding)
      : (boxModel?.model?.content ?? boxModel?.model?.border ?? boxModel?.model?.padding);
    if (Array.isArray(quad)) {
      const center = quadCenter(quad);
      if (center !== null) return options.roundResult ? { x: Math.round(center.x), y: Math.round(center.y) } : center;
    }
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] DOM.getBoxModel fallback: ${errorMessageOf(error)}`);
  }

  if (options.fallbackBox && options.fallbackBox.w >= 0.5 && options.fallbackBox.h >= 0.5) {
    let scrollX = 0;
    let scrollY = 0;
    try {
      const scroll = await ctx.transport.evaluate<{ x?: number; y?: number }>(
        '({ x: window.scrollX || (document.documentElement && document.documentElement.scrollLeft) || 0, y: window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0 })',
        { sessionId: sid },
      );
      if (scroll && typeof scroll.x === 'number' && Number.isFinite(scroll.x)) scrollX = scroll.x;
      if (scroll && typeof scroll.y === 'number' && Number.isFinite(scroll.y)) scrollY = scroll.y;
    } catch (error) {
      ctx.transport.log?.('debug', `[cdp-core] scroll offset fallback skipped: ${errorMessageOf(error)}`);
    }
    const cx = options.fallbackBox.x + options.fallbackBox.w / 2 - scrollX;
    const cy = options.fallbackBox.y + options.fallbackBox.h / 2 - scrollY;
    return options.roundResult ? { x: Math.round(cx), y: Math.round(cy) } : { x: cx, y: cy };
  }

  throw ctx.errors.createBridgeError(
    options.errorCode ?? 'STALE_REF',
    options.errorMessage ?? `element box could not be resolved${options.ref ? ` for ref: ${options.ref}` : ''}`,
    options.ref ? { ref: options.ref } : null,
  );
}

/** Unified occlusion + password-hit verification before clicking a resolved ref. */
export async function assertRefNotOccluded(
  ctx: CdpOperationContext,
  options: { ref: string; role?: string; name?: string; targetBackendNodeId: number; x: number; y: number; sessionId?: string; mapViewportToPageCoords?: boolean },
): Promise<void> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const roundedX = Math.round(options.x);
  const roundedY = Math.round(options.y);
  let hitBackendNodeId: number | undefined;
  try {
    hitBackendNodeId = (await resolveNodeAtViewportPoint(ctx.transport, roundedX, roundedY, {
      sessionId: sid, ignorePointerEventsNone: true, mapViewportToPageCoords: options.mapViewportToPageCoords,
    }))?.backendNodeId;
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] occlusion hit-test skipped for ${options.ref}: ${errorMessageOf(error)}`);
    return;
  }
  if (typeof hitBackendNodeId !== 'number' || hitBackendNodeId <= 0 || hitBackendNodeId === options.targetBackendNodeId) return;

  let hitNode: CdpDescribedNode | undefined;
  try {
    hitNode = (await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { backendNodeId: hitBackendNodeId, depth: -1, pierce: true }, sid))?.node;
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] occlusion describeNode skipped for ${options.ref}: ${errorMessageOf(error)}`);
  }

  if (isPasswordOrOtpNode(hitNode)) {
    throw ctx.errors.createBridgeError('BLOCKED', 'password/OTP fields cannot be interacted with by agent bridge', {
      reason: 'password_field', takeoverRequired: true, ref: options.ref, point: { x: roundedX, y: roundedY },
    });
  }

  let verdict: { occluded: boolean; blockerTag?: string; blockerRole?: string; blockerLabel?: string } | undefined;
  try {
    const [targetRes, hitRes] = await Promise.all([
      ctx.transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: options.targetBackendNodeId }, sid),
      ctx.transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: hitBackendNodeId }, sid),
    ]);
    const targetObjId = targetRes?.object?.objectId;
    const hitObjId = hitRes?.object?.objectId;
    if (typeof targetObjId === 'string' && typeof hitObjId === 'string' && targetObjId !== hitObjId) {
      const rel = await ctx.transport.send<{ result?: { value?: { occluded?: boolean; related?: boolean; blockerTag?: string; blockerRole?: string; blockerLabel?: string } } }>(
        'Runtime.callFunctionOn',
        { objectId: targetObjId, arguments: [{ objectId: hitObjId }], returnByValue: true, functionDeclaration: CHECK_OCCLUSION_FUNCTION_DECLARATION },
        sid,
      );
      const val = rel?.result?.value;
      if (val !== undefined) {
        verdict = {
          occluded: val.occluded === true || val.related === false,
          ...(val.blockerTag !== undefined ? { blockerTag: val.blockerTag } : {}),
          ...(val.blockerRole !== undefined ? { blockerRole: val.blockerRole } : {}),
          ...(val.blockerLabel !== undefined ? { blockerLabel: val.blockerLabel } : {}),
        };
      }
    }
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] occlusion containment check skipped for ${options.ref}: ${errorMessageOf(error)}`);
  }

  if (verdict === undefined && hitNode) {
    const attrs = parseFlatAttributes(hitNode.attributes);
    const hitRole = (attrs.get('role') ?? '').trim().toLowerCase();
    const hitClass = (attrs.get('class') ?? '').trim().toLowerCase();
    const hitTag = (hitNode.nodeName ?? '').trim().toLowerCase();
    if (hitRole === 'dialog' || hitRole === 'alertdialog' || (attrs.get('aria-modal') ?? '').trim().toLowerCase() === 'true' || hitTag === 'dialog' || /(^|\s|[-_])(modal|backdrop|overlay|mask|drawer)($|\s|[-_])/.test(hitClass)) {
      verdict = {
        occluded: true,
        blockerTag: hitTag || 'div',
        ...(hitRole !== '' ? { blockerRole: hitRole } : {}),
        blockerLabel: (attrs.get('aria-label') ?? attrs.get('id') ?? hitClass ?? hitTag).slice(0, 120),
      };
    }
  }

  if (verdict?.occluded === true) {
    const blockerSummary = [verdict.blockerRole ? `role="${verdict.blockerRole}"` : '', verdict.blockerLabel ? `"${verdict.blockerLabel}"` : verdict.blockerTag ?? 'overlay'].filter(Boolean).join(' ');
    const targetDesc = options.role ? `${options.ref} (${options.role}${options.name ? ` "${options.name}"` : ''})` : options.ref;
    throw ctx.errors.createBridgeError(
      'ELEMENT_OCCLUDED',
      `[ELEMENT_OCCLUDED] ref ${targetDesc} at (${roundedX}, ${roundedY}) is occluded by ${blockerSummary || 'another element'}. Close or dismiss the blocking modal/overlay first, then take a fresh snapshot.`,
      {
        ref: options.ref, point: { x: roundedX, y: roundedY }, x: roundedX, y: roundedY,
        targetBackendNodeId: options.targetBackendNodeId, hitBackendNodeId,
        ...(verdict.blockerTag ? { blockerTag: verdict.blockerTag } : {}),
        ...(verdict.blockerRole ? { blockerRole: verdict.blockerRole } : {}),
        ...(verdict.blockerLabel ? { blockerLabel: verdict.blockerLabel } : {}),
      },
    );
  }
}

export interface PerformTypeTextResult { isContentEditable: boolean; cleared: boolean; submitted: boolean; }

export async function performTypeTextOnRef(
  ctx: CdpOperationContext,
  options: {
    ref: string;
    backendNodeId: number;
    text: string;
    clear?: boolean;
    submit?: boolean;
    sessionId?: string;
    cachedIsPassword?: boolean;
    onDetectedPassword?: () => void;
    fallbackBox?: CdpRefBox;
    blockedMessage: string;
    preferBorderQuad?: boolean;
    roundCenter?: boolean;
    includeButtonsMask?: boolean;
  },
): Promise<PerformTypeTextResult> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const clear = options.clear === true;
  const submit = options.submit === true;

  if (options.cachedIsPassword === true) {
    throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, { reason: 'password_field', ref: options.ref });
  }

  let inspected;
  try {
    inspected = await assertNodeNotPasswordOrOtp(ctx, {
      backendNodeId: options.backendNodeId, sessionId: sid, blockedMessage: options.blockedMessage, blockedDetails: { reason: 'password_field', ref: options.ref },
    });
  } catch (err) {
    if (ctx.errors.isBridgeError(err)) options.onDetectedPassword?.();
    throw err;
  }

  const isFormField = inspected.tagName === 'INPUT' || inspected.tagName === 'TEXTAREA' || inspected.tagName === 'SELECT';
  let isContentEditable = inspected.isContentEditable;
  let resolvedObjectId: string | undefined;
  const ensureObjectId = async (): Promise<string | undefined> => {
    if (resolvedObjectId !== undefined) return resolvedObjectId;
    resolvedObjectId = (await ctx.transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: options.backendNodeId }, sid))?.object?.objectId;
    return resolvedObjectId;
  };

  if (!isFormField && !isContentEditable) {
    try {
      const objId = await ensureObjectId();
      if (typeof objId === 'string') {
        const probe = await ctx.transport.send<{ result?: { value?: boolean } }>('Runtime.callFunctionOn', {
          objectId: objId, functionDeclaration: 'function() { return Boolean(this && this.isContentEditable); }', returnByValue: true,
        }, sid);
        isContentEditable = probe?.result?.value === true;
      }
    } catch (error) {
      ctx.transport.log?.('debug', `[cdp-core] contenteditable probe skipped: ${errorMessageOf(error)}`);
    }
    if (isContentEditable) {
      const editableAttrs = new Map(inspected.attrs);
      editableAttrs.set('contenteditable', 'true');
      if (isPasswordOrOtpAttributes(editableAttrs, inspected.tagName)) {
        options.onDetectedPassword?.();
        throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, { reason: 'password_field', ref: options.ref });
      }
    }
  }

  await scrollIntoViewBestEffort(ctx.transport, options.backendNodeId, sid);

  if (isContentEditable) {
    try {
      const center = await resolveElementCenter(ctx, {
        backendNodeId: options.backendNodeId, ref: options.ref, sessionId: sid,
        preferBorderQuad: options.preferBorderQuad, roundResult: options.roundCenter, fallbackBox: options.fallbackBox,
      });
      await dispatchMouseClick(ctx.transport, center.x, center.y, { sessionId: sid, button: 'left', includeButtonsMask: options.includeButtonsMask });
    } catch (error) {
      ctx.transport.log?.('debug', `[cdp-core] contenteditable center click fallback to DOM.focus: ${errorMessageOf(error)}`);
      await ctx.transport.send('DOM.focus', { backendNodeId: options.backendNodeId }, sid);
    }

    if (clear) {
      try {
        const objId = await ensureObjectId();
        if (typeof objId === 'string') {
          await ctx.transport.send('Runtime.callFunctionOn', { objectId: objId, functionDeclaration: SELECT_CONTENTEDITABLE_FOR_CLEAR_FUNCTION_DECLARATION, returnByValue: true }, sid);
        }
      } catch (error) {
        ctx.transport.log?.('debug', `[cdp-core] contenteditable selection clear fallback: ${errorMessageOf(error)}`);
      }
      await dispatchCdpKeyPress(ctx.transport, 'Backspace', { sessionId: sid });
    }

    if (options.text !== '') {
      const normalized = options.text.replace(/\r\n/g, '\n');
      if (normalized.includes('\n')) {
        const segments = normalized.split('\n');
        for (let idx = 0; idx < segments.length; idx += 1) {
          if (segments[idx]) await ctx.transport.send('Input.insertText', { text: segments[idx] }, sid);
          if (idx < segments.length - 1) {
            await dispatchCdpKeyPress(ctx.transport, 'Enter', { sessionId: sid, modifierMask: CDP_MODIFIER_SHIFT, includeNativeVirtualKeyCode: true, rawKeyDownWhenNoText: false });
          }
        }
      } else {
        await ctx.transport.send('Input.insertText', { text: options.text }, sid);
      }
    }
  } else {
    await ctx.transport.send('DOM.focus', { backendNodeId: options.backendNodeId }, sid);
    if (clear) {
      const isDarwin = ctx.platform === 'darwin';
      const selectAllMod = isDarwin ? CDP_MODIFIER_META : CDP_MODIFIER_CONTROL;
      await ctx.transport.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: selectAllMod, ...(isDarwin ? { commands: ['selectAll'] } : {}) }, sid);
      await ctx.transport.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: selectAllMod }, sid);
      await dispatchCdpKeyPress(ctx.transport, 'Backspace', { sessionId: sid });
      try {
        const objId = await ensureObjectId();
        if (typeof objId === 'string') {
          await ctx.transport.send('Runtime.callFunctionOn', { objectId: objId, functionDeclaration: CLEAR_STANDARD_INPUT_FUNCTION_DECLARATION, returnByValue: true }, sid);
        }
      } catch (error) {
        ctx.transport.log?.('debug', `[cdp-core] standard input clear fallback skipped: ${errorMessageOf(error)}`);
      }
    }
    if (options.text !== '') await ctx.transport.send('Input.insertText', { text: options.text }, sid);
  }

  if (submit) {
    await dispatchCdpKeyPress(ctx.transport, 'Enter', { sessionId: sid, includeNativeVirtualKeyCode: true, rawKeyDownWhenNoText: false });
  }
  return { isContentEditable, cleared: clear, submitted: submit };
}

export interface SelectOptionResultData {
  mode: 'native' | 'aria-combobox';
  selected: string[];
  selectedValues: string[];
  selectedLabels: string[];
  rawNativeValue?: Record<string, unknown>;
}

export async function selectOptionOnRef(
  ctx: CdpOperationContext,
  options: {
    ref: string; role: string; backendNodeId: number; values: readonly string[];
    sessionId?: string; fallbackBox?: CdpRefBox; resolveErrorCode?: string; ariaNotFoundErrorCode?: string;
    ariaExpandDelayMs?: number; preferBorderQuad?: boolean; roundCenter?: boolean; includeButtonsMask?: boolean;
  },
): Promise<SelectOptionResultData> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const objectId = (await ctx.transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: options.backendNodeId }, sid))?.object?.objectId;
  if (typeof objectId !== 'string') {
    throw ctx.errors.createBridgeError(options.resolveErrorCode ?? 'STALE_REF', `could not resolve DOM object for ref: ${options.ref}`, { ref: options.ref });
  }

  const callResult = await ctx.transport.send<{
    result?: { value?: { ok?: boolean; code?: string; error?: string; isAriaCombobox?: boolean; alreadyExpanded?: boolean; expanded?: boolean; controlsId?: string; selected?: string[]; selectedValues?: string[]; selectedLabels?: string[] } };
  }>('Runtime.callFunctionOn', { objectId, arguments: [{ value: [...options.values] }], returnByValue: true, functionDeclaration: SELECT_OPTION_FUNCTION_DECLARATION }, sid);

  const payload = callResult?.result?.value;
  if (payload?.ok === true) {
    const selectedValues = payload.selectedValues ?? payload.selected ?? [];
    return { mode: 'native', selected: payload.selected ?? selectedValues, selectedValues, selectedLabels: payload.selectedLabels ?? selectedValues, rawNativeValue: payload as Record<string, unknown> };
  }

  if (payload?.isAriaCombobox === true || payload?.code === 'ARIA_COMBOBOX_FALLBACK' || (payload?.ok === false && (options.role === 'combobox' || options.role === 'listbox'))) {
    if (payload?.alreadyExpanded !== true && payload?.expanded !== true) {
      const trigger = await resolveElementCenter(ctx, {
        backendNodeId: options.backendNodeId, ref: options.ref, sessionId: sid,
        preferBorderQuad: options.preferBorderQuad, roundResult: options.roundCenter, fallbackBox: options.fallbackBox,
      });
      await dispatchMouseClick(ctx.transport, trigger.x, trigger.y, { sessionId: sid, button: 'left', includeButtonsMask: options.includeButtonsMask });
      await delayMs(options.ariaExpandDelayMs ?? 45);
    }

    const opt = await ctx.transport.evaluate<{ found: boolean; x?: number; y?: number; value?: string; label?: string; availableOptions?: string[] } | null>(
      buildAriaComboboxOptionSearchScript(options.values, payload?.controlsId ?? ''),
      { sessionId: sid },
    );
    if (opt?.found === true && typeof opt.x === 'number' && Number.isFinite(opt.x) && typeof opt.y === 'number' && Number.isFinite(opt.y)) {
      await dispatchMouseClick(ctx.transport, opt.x, opt.y, { sessionId: sid, button: 'left', includeButtonsMask: options.includeButtonsMask });
      const val = opt.value ?? opt.label ?? options.values[0] ?? '';
      const lbl = opt.label ?? opt.value ?? options.values[0] ?? '';
      return { mode: 'aria-combobox', selected: [val], selectedValues: [val], selectedLabels: [lbl] };
    }
    throw ctx.errors.createBridgeError(options.ariaNotFoundErrorCode ?? 'INVALID_TARGET', `no matching ARIA combobox option found for ${options.ref}`, {
      ref: options.ref, values: [...options.values], ...(opt?.availableOptions ? { availableOptions: opt.availableOptions } : {}),
    });
  }

  throw ctx.errors.createBridgeError(typeof payload?.code === 'string' ? payload.code : 'INVALID_TARGET', payload?.error ?? `selectOption failed for ${options.ref}`, { ref: options.ref, values: [...options.values] });
}

export async function readScrollTelemetry(
  transport: CdpSessionTransport,
  options: { sessionId?: string; targetBackendNodeId?: number; defaultViewportHeight?: number; preferLayoutMetricsFirst?: boolean; bottomTolerancePx?: number } = {},
): Promise<CdpScrollTelemetry> {
  const sid = options.sessionId;
  let scrollTop = 0;
  let clientHeight = options.defaultViewportHeight ?? 0;
  let scrollHeight = clientHeight;
  let resolved = false;

  if (typeof options.targetBackendNodeId === 'number' && options.targetBackendNodeId > 0) {
    try {
      const objectId = (await transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: options.targetBackendNodeId }, sid))?.object?.objectId;
      if (typeof objectId === 'string') {
        const val = (await transport.send<{ result?: { value?: { scrollTop?: number; scrollHeight?: number; clientHeight?: number } } }>('Runtime.callFunctionOn', {
          objectId, returnByValue: true,
          functionDeclaration: 'function(){return{scrollTop:Number(this.scrollTop||0),scrollHeight:Number(this.scrollHeight||0),clientHeight:Number(this.clientHeight||0)};}',
        }, sid))?.result?.value;
        if (val && typeof val.scrollHeight === 'number' && val.scrollHeight > 0) {
          scrollTop = Math.max(0, val.scrollTop ?? 0);
          clientHeight = Math.max(1, val.clientHeight ?? clientHeight);
          scrollHeight = Math.max(clientHeight, val.scrollHeight);
          resolved = true;
        }
      }
    } catch (error) {
      transport.log?.('debug', `[cdp-core] element scroll telemetry skipped: ${errorMessageOf(error)}`);
    }
  }

  const tryLayoutMetrics = async (): Promise<void> => {
    try {
      const m = await transport.send<{
        cssVisualViewport?: { pageY?: number; clientHeight?: number }; cssLayoutViewport?: { pageY?: number; clientHeight?: number };
        visualViewport?: { pageY?: number; clientHeight?: number }; cssContentSize?: { height?: number }; contentSize?: { height?: number };
      }>('Page.getLayoutMetrics', {}, sid);
      const vpH = m?.cssVisualViewport?.clientHeight ?? m?.cssLayoutViewport?.clientHeight ?? m?.visualViewport?.clientHeight;
      const pageY = m?.cssVisualViewport?.pageY ?? m?.cssLayoutViewport?.pageY ?? m?.visualViewport?.pageY;
      const contentH = m?.cssContentSize?.height ?? m?.contentSize?.height;
      if (typeof vpH === 'number' && vpH > 0) clientHeight = Math.max(1, Math.round(vpH));
      if (typeof pageY === 'number' && Number.isFinite(pageY) && typeof contentH === 'number' && contentH > 0) {
        scrollTop = Math.max(0, Math.round(pageY));
        scrollHeight = Math.max(clientHeight, Math.round(contentH));
        resolved = true;
      }
    } catch (error) {
      transport.log?.('debug', `[cdp-core] getLayoutMetrics scroll telemetry skipped: ${errorMessageOf(error)}`);
    }
  };

  const tryEvalTelemetry = async (): Promise<void> => {
    try {
      const ev = await transport.evaluate<{ scrollTop?: number; scrollHeight?: number; clientHeight?: number }>(READ_SCROLL_TELEMETRY_SCRIPT, { sessionId: sid });
      if (ev && typeof ev.scrollHeight === 'number' && ev.scrollHeight > 0) {
        if (typeof ev.scrollTop === 'number' && Number.isFinite(ev.scrollTop)) scrollTop = Math.max(0, ev.scrollTop);
        if (typeof ev.clientHeight === 'number' && Number.isFinite(ev.clientHeight) && ev.clientHeight > 0) clientHeight = Math.max(1, ev.clientHeight);
        scrollHeight = Math.max(clientHeight, ev.scrollHeight);
        resolved = true;
      }
    } catch (error) {
      transport.log?.('debug', `[cdp-core] window scroll telemetry fallback skipped: ${errorMessageOf(error)}`);
    }
  };

  if (!resolved) {
    if (options.preferLayoutMetricsFirst) { await tryLayoutMetrics(); if (!resolved) await tryEvalTelemetry(); }
    else { await tryEvalTelemetry(); if (!resolved && sid === undefined) await tryLayoutMetrics(); }
  }
  return computeScrollMetrics(scrollTop, scrollHeight, clientHeight, options.bottomTolerancePx ?? 1);
}

export interface PerformScrollResult {
  direction: string;
  amount: number;
  point: { x: number; y: number };
  deltaX: number;
  deltaY: number;
  movedPx: number;
  scrollPercent: number;
  atTop: boolean;
  atBottom: boolean;
}

/** Unified scroll workflow supporting top/bottom jumps, directional wheel scrolls, ref containers, and before/after telemetry. */
export async function performScroll(
  ctx: CdpOperationContext,
  options: {
    direction?: string | null;
    amount?: number | null;
    targetBackendNodeId?: number;
    targetRef?: string | null;
    sessionId?: string;
    resolveDefaultCenter: () => Promise<{ x: number; y: number }>;
    resolveTargetCenter?: () => Promise<{ x: number; y: number }>;
    defaultViewportHeight?: number;
    preferLayoutMetricsFirst?: boolean;
    bottomTolerancePx?: number;
  },
): Promise<PerformScrollResult> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const direction = (options.direction ?? 'down').toLowerCase();
  const readTel = () => readScrollTelemetry(ctx.transport, {
    sessionId: sid, targetBackendNodeId: options.targetBackendNodeId,
    defaultViewportHeight: options.defaultViewportHeight, preferLayoutMetricsFirst: options.preferLayoutMetricsFirst, bottomTolerancePx: options.bottomTolerancePx,
  });

  if (direction === 'top' || direction === 'bottom') {
    const before = await readTel();
    if (typeof options.targetBackendNodeId === 'number' && options.targetBackendNodeId > 0) {
      const objectId = (await ctx.transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: options.targetBackendNodeId }, sid))?.object?.objectId;
      if (typeof objectId !== 'string') {
        throw ctx.errors.createBridgeError('NOT_INTERACTABLE', `could not resolve DOM object for ${options.targetRef ?? 'target'}`, options.targetRef ? { ref: options.targetRef } : null);
      }
      await ctx.transport.send('Runtime.callFunctionOn', {
        objectId, arguments: [{ value: direction }],
        functionDeclaration: "function(dir){this.scrollTop=dir==='top'?0:this.scrollHeight;}",
      }, sid);
    } else {
      await ctx.transport.evaluate(
        direction === 'top'
          ? '(window.scrollTo(0, 0), true)'
          : '(window.scrollTo(0, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)), true)',
        { sessionId: sid },
      );
    }
    const after = await readTel();
    return { direction, amount: 0, point: { x: 0, y: 0 }, deltaX: 0, deltaY: 0, movedPx: Math.round(after.scrollTop - before.scrollTop), scrollPercent: after.scrollPercent, atTop: after.atTop, atBottom: after.atBottom };
  }

  const center = options.resolveTargetCenter ? await options.resolveTargetCenter() : await options.resolveDefaultCenter();
  const amount = typeof options.amount === 'number' && Number.isFinite(options.amount) && options.amount > 0 ? Math.abs(options.amount) : 480;
  const before = await readTel();
  const deltaX = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
  const deltaY = direction === 'up' ? -amount : (direction === 'left' || direction === 'right') ? 0 : amount;
  await dispatchMouseWheel(ctx.transport, center.x, center.y, deltaX, deltaY, { sessionId: sid });
  const after = await readTel();
  return {
    direction, amount, point: { x: Math.round(center.x), y: Math.round(center.y) }, deltaX, deltaY,
    movedPx: Math.round(after.scrollTop - before.scrollTop), scrollPercent: after.scrollPercent, atTop: after.atTop, atBottom: after.atBottom,
  };
}

export async function verifyRefSemantics(
  ctx: CdpOperationContext,
  options: { ref: string; backendNodeId: number; expectedRole: string; expectedName: string; sessionId?: string },
): Promise<CdpRefSemanticsCheckResult> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  let actualRole = '';
  let actualName = '';
  let resolved = false;

  try {
    const partial = await ctx.transport.send<{ nodes?: CdpAXNode[] }>('Accessibility.getPartialAXTree', { backendNodeId: options.backendNodeId, fetchRelatives: false }, sid);
    const nodes = Array.isArray(partial?.nodes) ? partial.nodes : [];
    const matched = nodes.find((n) => n.backendDOMNodeId === options.backendNodeId) ?? nodes.find((n) => n.ignored !== true) ?? nodes[0];
    if (matched) { actualRole = axValueString(matched.role); actualName = axValueString(matched.name); resolved = true; }
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] getPartialAXTree fallback: ${errorMessageOf(error)}`);
  }

  if (!resolved) {
    try {
      const node = (await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { backendNodeId: options.backendNodeId, pierce: true }, sid))?.node;
      if (node) {
        const attrs = parseFlatAttributes(node.attributes);
        actualRole = (attrs.get('role') ?? node.nodeName ?? '').toLowerCase();
        actualName = (attrs.get('aria-label') ?? attrs.get('title') ?? attrs.get('placeholder') ?? '').trim();
        resolved = true;
      }
    } catch (error) {
      ctx.transport.log?.('debug', `[cdp-core] describeNode fallback: ${errorMessageOf(error)}`);
    }
  }

  const normRole = (v: string): string => v.trim().toLowerCase();
  const normName = (v: string): string => v.replace(/\s+/g, ' ').trim().toLowerCase();
  const ok = resolved && (normRole(options.expectedRole) === '' || normRole(actualRole) === normRole(options.expectedRole)) && normName(actualName) === normName(options.expectedName);
  if (!ok) {
    throw ctx.errors.createBridgeError(
      'STALE_SEMANTIC_TARGET',
      `semantic target drifted for ${options.ref}: expected (${options.expectedRole}, "${options.expectedName}"), got (${actualRole}, "${actualName}")`,
      { ref: options.ref, expectedRole: options.expectedRole, expectedName: options.expectedName, actualRole, actualName, resolved },
    );
  }
  return { ok: true, ref: options.ref, expectedRole: options.expectedRole, expectedName: options.expectedName, actualRole, actualName };
}

export async function detectNewModalDialogs(transport: CdpSessionTransport, prevDialogCount: number, sessionId?: string): Promise<CdpModalDialogDetectionResult> {
  const safePrev = Math.max(0, Math.round(Number.isFinite(prevDialogCount) ? prevDialogCount : 0));
  const dialogs = await transport.evaluate<Array<{ role: string; label: string }>>(DETECT_MODAL_DIALOGS_SCRIPT, { sessionId });
  const list = Array.isArray(dialogs) ? dialogs : [];
  return { hasNewModal: list.length > safePrev, currentCount: list.length, prevCount: safePrev, dialogs: list };
}

export async function getNodeForLocation(
  ctx: CdpOperationContext,
  x: number,
  y: number,
  options: {
    sessionId?: string; mapViewportToPageCoords?: boolean; includeAxLookup?: boolean;
    lookupRefByBackendId?: (backendId: number) => { ref: string; role?: string; name?: string; box?: CdpRefBox } | undefined;
  } = {},
): Promise<CdpLocationNodeResult> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw ctx.errors.createBridgeError('INVALID_ARGS', 'getNodeForLocation requires finite x and y coordinates', { x, y });
  }
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const roundedX = Math.round(x);
  const roundedY = Math.round(y);
  const located = await resolveNodeAtViewportPoint(ctx.transport, roundedX, roundedY, { sessionId: sid, ignorePointerEventsNone: false, mapViewportToPageCoords: options.mapViewportToPageCoords });
  const backendDOMNodeId = located?.backendNodeId;
  if (typeof backendDOMNodeId !== 'number' || backendDOMNodeId <= 0) return { found: false, x: roundedX, y: roundedY };

  let tagName: string | undefined;
  let role: string | undefined;
  let name: string | undefined;
  let text: string | undefined;
  let box: CdpRefBox | undefined;

  try {
    const node = (await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { backendNodeId: backendDOMNodeId, pierce: true }, sid))?.node;
    if (node) {
      if (typeof node.nodeName === 'string' && node.nodeName !== '') tagName = node.nodeName.toLowerCase();
      const attrs = parseFlatAttributes(node.attributes);
      if (attrs.has('role')) role = attrs.get('role');
      const attrName = (attrs.get('aria-label') ?? attrs.get('title') ?? attrs.get('placeholder') ?? '').trim();
      if (attrName !== '') name = attrName;
      if (typeof node.nodeValue === 'string' && node.nodeValue.trim() !== '') text = node.nodeValue.trim().slice(0, 200);
    }
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] getNodeForLocation describeNode skipped: ${errorMessageOf(error)}`);
  }

  if (options.includeAxLookup !== false) {
    try {
      const partial = await ctx.transport.send<{ nodes?: CdpAXNode[] }>('Accessibility.getPartialAXTree', { backendNodeId: backendDOMNodeId, fetchRelatives: false }, sid);
      const axNode = partial?.nodes?.find((n) => n.backendDOMNodeId === backendDOMNodeId) ?? partial?.nodes?.[0];
      if (axNode) {
        const axRole = axValueString(axNode.role);
        const axName = axValueString(axNode.name);
        if (axRole !== '') role = axRole;
        if (axName !== '') name = axName;
      }
    } catch (error) {
      ctx.transport.log?.('debug', `[cdp-core] getNodeForLocation getPartialAXTree skipped: ${errorMessageOf(error)}`);
    }
  }

  try {
    const model = (await ctx.transport.send<{ model?: { border?: number[]; content?: number[]; padding?: number[] } }>('DOM.getBoxModel', { backendNodeId: backendDOMNodeId }, sid))?.model;
    const quad = model?.border ?? model?.content ?? model?.padding;
    if (Array.isArray(quad)) box = quadBoundingBox(quad) ?? undefined;
  } catch (error) {
    ctx.transport.log?.('debug', `[cdp-core] getNodeForLocation getBoxModel skipped: ${errorMessageOf(error)}`);
  }

  let matchedRef: string | undefined;
  const matched = options.lookupRefByBackendId?.(backendDOMNodeId);
  if (matched) {
    matchedRef = matched.ref;
    if (!role && matched.role) role = matched.role;
    if (!name && matched.name) name = matched.name;
    if (!box && matched.box) box = matched.box;
  }

  return {
    found: true, x: roundedX, y: roundedY, backendDOMNodeId,
    ...(typeof located?.nodeId === 'number' ? { nodeId: located.nodeId } : {}),
    ...(typeof located?.frameId === 'string' && located.frameId !== '' ? { frameId: located.frameId } : {}),
    ...(tagName !== undefined ? { tagName } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(box !== undefined ? { box } : {}),
    ...(matchedRef !== undefined ? { matchedRef } : {}),
  };
}

export async function highlightBackendNode(
  transport: CdpSessionTransport,
  backendNodeId: number,
  options: { sessionId?: string; ensureOverlayEnabled?: () => Promise<void> } = {},
): Promise<void> {
  if (options.ensureOverlayEnabled) await options.ensureOverlayEnabled();
  await transport.send('Overlay.highlightNode', {
    backendNodeId,
    highlightConfig: {
      showInfo: false, showRulers: false, showExtensionLines: false, showStyles: false,
      contentColor: { r: 59, g: 130, b: 246, a: 0.14 }, paddingColor: { r: 59, g: 130, b: 246, a: 0.06 }, borderColor: { r: 59, g: 130, b: 246, a: 0.9 },
    },
  }, options.sessionId);
}

export async function handleJavaScriptDialogWithRetry(
  ctx: CdpOperationContext,
  options: { accept: boolean; promptText?: string; sessionId?: string; retryDelayMs?: number; retryOnlyOnNoDialogError?: boolean; errorCode?: string },
): Promise<{ retried: boolean }> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const accepted = Boolean(options.accept);
  const params: Record<string, unknown> = { accept: accepted, ...(typeof options.promptText === 'string' ? { promptText: options.promptText } : {}) };
  try {
    await ctx.transport.send('Page.handleJavaScriptDialog', params, sid);
    return { retried: false };
  } catch (firstError) {
    const firstMsg = errorMessageOf(firstError);
    if (options.retryOnlyOnNoDialogError && !/No dialog is showing/i.test(firstMsg)) {
      throw ctx.errors.createBridgeError(options.errorCode ?? 'DIALOG_HANDLE_FAILED', `Page.handleJavaScriptDialog failed: ${firstMsg}`, { accept: accepted });
    }
    ctx.transport.log?.('debug', `[cdp-core] Page.handleJavaScriptDialog race retry: ${firstMsg}`);
    await delayMs(options.retryDelayMs ?? 50);
    try {
      await ctx.transport.send('Page.handleJavaScriptDialog', params, sid);
      return { retried: true };
    } catch (retryError) {
      throw ctx.errors.createBridgeError(options.errorCode ?? 'DIALOG_HANDLE_FAILED', `failed to handle JavaScript dialog: ${errorMessageOf(retryError)}`, { accept: accepted, retried: true });
    }
  }
}

export async function resolveSelectorBackendId(transport: CdpSessionTransport, selector: string, options: { sessionId?: string; depth?: number } = {}): Promise<number | null> {
  const rootNodeId = (await transport.send<{ root?: { nodeId?: number } }>('DOM.getDocument', { depth: options.depth ?? 1, pierce: true }, options.sessionId))?.root?.nodeId;
  if (typeof rootNodeId !== 'number') return null;
  const nodeId = (await transport.send<{ nodeId?: number }>('DOM.querySelector', { nodeId: rootNodeId, selector }, options.sessionId))?.nodeId;
  if (typeof nodeId !== 'number' || nodeId <= 0) return null;
  const backendNodeId = (await transport.send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', { nodeId, pierce: true }, options.sessionId))?.node?.backendNodeId;
  return typeof backendNodeId === 'number' ? backendNodeId : null;
}

export async function waitForPageConditions(
  ctx: CdpOperationContext,
  options: {
    text?: string; selector?: string; loadState?: 'load' | 'domcontentloaded' | 'networkidle' | 'stable';
    timeoutMs?: number; pollIntervalMs?: number; requireVisibleSelector?: boolean; sessionId?: string;
    getInflightCount: () => number; getLastNetworkActivityAt: () => number;
  },
): Promise<{ elapsedMs: number }> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const timeoutMs = Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
  const pollMs = options.pollIntervalMs ?? 120;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let idleSince: number | null = null;

  for (;;) {
    let satisfied = true;
    try {
      if (options.loadState !== undefined) {
        const ready = await ctx.transport.evaluate<string>('document.readyState', { sessionId: sid });
        if (options.loadState === 'domcontentloaded') satisfied = ready === 'interactive' || ready === 'complete';
        else if (options.loadState === 'load') satisfied = ready === 'complete';
        else {
          const now = Date.now();
          if (ready !== 'complete' || options.getInflightCount() > 0) { idleSince = null; satisfied = false; }
          else {
            if (idleSince === null) idleSince = now;
            if (options.getLastNetworkActivityAt() > idleSince) idleSince = options.getLastNetworkActivityAt();
            if (now - idleSince < 400) satisfied = false;
          }
        }
      }
      if (satisfied && options.selector) {
        satisfied = (await ctx.transport.evaluate<boolean>(buildWaitForSelectorScript(options.selector, options.requireVisibleSelector === true), { sessionId: sid })) === true;
      }
      if (satisfied && options.text) {
        satisfied = (await ctx.transport.evaluate<boolean>(buildWaitForTextScript(options.text), { sessionId: sid })) === true;
      }
    } catch (error) {
      if (ctx.errors.isBridgeError(error)) throw error;
      if (/context.*destroyed|cannot find context|frame.*detached|inspected target navigated/i.test(errorMessageOf(error))) {
        satisfied = false; idleSince = null;
      } else throw error;
    }
    if (satisfied) return { elapsedMs: Date.now() - startedAt };
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delayMs(Math.min(pollMs, remaining));
  }

  const details = {
    timeoutMs,
    ...(options.text !== undefined ? { text: options.text } : {}),
    ...(options.selector !== undefined ? { selector: options.selector } : {}),
    ...(options.loadState !== undefined ? { loadState: options.loadState } : {}),
  };
  if (ctx.errors.createTimeoutError) throw ctx.errors.createTimeoutError(timeoutMs, details);
  throw ctx.errors.createBridgeError('TIMEOUT', `waitFor timed out after ${timeoutMs}ms`, details);
}

export interface PageStabilityOutcome {
  stable: boolean;
  timedOut: boolean;
  elapsedMs: number;
  signals: { domSettled: boolean; inflightNetworkSettled: boolean; layoutSettled: boolean };
  inflightRequests: number;
  readyState: string | null;
}

export async function waitForPageStability(
  transport: CdpSessionTransport,
  options: {
    timeoutMs?: number; domSettleMs?: number; networkQuietMs?: number; layoutSettleMs?: number; pollIntervalMs?: number;
    useDomMutationProbe?: boolean; sessionId?: string; getActiveInflightCount: (now: number) => number; getLastNetworkActivityAt: () => number;
  },
): Promise<PageStabilityOutcome> {
  const sid = options.sessionId;
  const timeoutMs = Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? 5_000)));
  const domSettleMs = Math.max(20, Math.min(5_000, Math.trunc(options.domSettleMs ?? 200)));
  const networkQuietMs = Math.max(20, Math.min(5_000, Math.trunc(options.networkQuietMs ?? 250)));
  const layoutSettleMs = Math.max(20, Math.min(5_000, Math.trunc(options.layoutSettleMs ?? 150)));
  const pollMs = Math.max(15, Math.min(250, Math.trunc(options.pollIntervalMs ?? 50)));
  const useProbe = options.useDomMutationProbe !== false;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const probeKey = `__dsStabilityProbe_${startedAt}_${Math.random().toString(36).slice(2, 8)}`;

  let probeInstalled = false;
  if (useProbe) {
    try { await transport.evaluate<boolean>(buildStabilityProbeInstallScript(probeKey), { sessionId: sid }); probeInstalled = true; }
    catch (error) { transport.log?.('debug', `[cdp-core] waitForStability probe install fallback: ${errorMessageOf(error)}`); }
  }

  let networkQuietSince: number | null = null;
  let domSettled = false;
  let inflightNetworkSettled = false;
  let layoutSettled = false;
  let lastReadyState: string | null = null;

  try {
    for (;;) {
      const now = Date.now();
      let domQuietMs = now - startedAt;
      let layoutQuietMs = now - startedAt;
      let readyState = 'complete';

      if (useProbe) {
        if (probeInstalled) {
          try {
            const s = await transport.evaluate<{ domQuietMs?: number; layoutQuietMs?: number; readyState?: string }>(buildStabilityProbeReadScript(probeKey), { sessionId: sid });
            if (typeof s?.domQuietMs === 'number' && Number.isFinite(s.domQuietMs)) domQuietMs = s.domQuietMs;
            if (typeof s?.layoutQuietMs === 'number' && Number.isFinite(s.layoutQuietMs)) layoutQuietMs = s.layoutQuietMs;
            if (typeof s?.readyState === 'string') readyState = s.readyState;
          } catch (error) { transport.log?.('debug', `[cdp-core] waitForStability probe read skipped: ${errorMessageOf(error)}`); }
        }
      } else {
        try {
          const rs = await transport.evaluate<string>('document.readyState', { sessionId: sid });
          readyState = typeof rs === 'string' ? rs : 'loading';
        } catch (error) {
          transport.log?.('debug', `[cdp-core] waitForStability readyState read skipped: ${errorMessageOf(error)}`);
          readyState = 'loading';
        }
      }

      lastReadyState = readyState;
      const docReady = useProbe ? (readyState === 'interactive' || readyState === 'complete') : readyState === 'complete';
      domSettled = useProbe ? (docReady && domQuietMs >= domSettleMs) : docReady;
      layoutSettled = useProbe ? (docReady && layoutQuietMs >= layoutSettleMs) : docReady;

      const inflight = options.getActiveInflightCount(now);
      if (inflight === 0 && docReady) {
        if (networkQuietSince === null) networkQuietSince = now;
        inflightNetworkSettled = now - Math.max(networkQuietSince, options.getLastNetworkActivityAt()) >= networkQuietMs;
      } else {
        networkQuietSince = null;
        inflightNetworkSettled = false;
      }

      if (domSettled && inflightNetworkSettled && layoutSettled) {
        return { stable: true, timedOut: false, elapsedMs: Math.max(0, now - startedAt), signals: { domSettled, inflightNetworkSettled, layoutSettled }, inflightRequests: inflight, readyState: lastReadyState };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { stable: false, timedOut: true, elapsedMs: Math.max(0, Date.now() - startedAt), signals: { domSettled, inflightNetworkSettled, layoutSettled }, inflightRequests: options.getActiveInflightCount(Date.now()), readyState: lastReadyState };
      }
      await delayMs(Math.min(pollMs, remaining));
    }
  } finally {
    if (probeInstalled) {
      try { await transport.evaluate<boolean>(buildStabilityProbeCleanupScript(probeKey), { sessionId: sid }); }
      catch (error) { transport.log?.('debug', `[cdp-core] waitForStability probe cleanup skipped: ${errorMessageOf(error)}`); }
    }
  }
}

export async function uploadBase64FilesToRef(
  ctx: CdpOperationContext,
  options: { ref: string; backendNodeId: number; files: readonly CdpBase64FilePayload[]; sessionId?: string },
): Promise<Array<{ name: string; size: number; type: string }>> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  if (options.files.length > MAX_BASE64_UPLOAD_FILES) {
    throw ctx.errors.createBridgeError('TOO_MANY_FILES', `too many files (${options.files.length} > ${MAX_BASE64_UPLOAD_FILES})`, { ref: options.ref, maxFiles: MAX_BASE64_UPLOAD_FILES });
  }
  const normalized: CdpBase64FilePayload[] = [];
  let totalChars = 0;
  for (const item of options.files) {
    if (typeof item !== 'object' || item === null || typeof item.name !== 'string' || typeof item.base64 !== 'string') {
      throw ctx.errors.createBridgeError('INVALID_ARGS', 'file payload requires path or { name, base64 }', { ref: options.ref });
    }
    totalChars += item.base64.length;
    if (totalChars > MAX_BASE64_UPLOAD_TOTAL_CHARS) {
      throw ctx.errors.createBridgeError('PAYLOAD_TOO_LARGE', 'file upload payload exceeds size limit', { ref: options.ref });
    }
    normalized.push({
      name: item.name, base64: item.base64,
      ...(typeof item.mimeType === 'string' && item.mimeType !== '' ? { mimeType: item.mimeType } : {}),
      ...(typeof item.lastModified === 'number' && Number.isFinite(item.lastModified) ? { lastModified: item.lastModified } : {}),
    });
  }

  const objectId = (await ctx.transport.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: options.backendNodeId }, sid))?.object?.objectId;
  if (typeof objectId !== 'string') {
    throw ctx.errors.createBridgeError('STALE_REF', `could not resolve DOM object for ref: ${options.ref}`, { ref: options.ref });
  }
  const payload = (await ctx.transport.send<{ result?: { value?: { ok: boolean; code?: string; error?: string; files?: Array<{ name: string; size: number; type: string }> } } }>(
    'Runtime.callFunctionOn',
    { objectId, arguments: [{ value: normalized }], returnByValue: true, functionDeclaration: BASE64_FILE_UPLOAD_FUNCTION_DECLARATION },
    sid,
  ))?.result?.value;
  if (!payload || payload.ok !== true) {
    throw ctx.errors.createBridgeError(payload?.code ?? 'FILE_SET_FAILED', payload?.error ?? 'setInputFiles failed', { ref: options.ref });
  }
  return payload.files ?? [];
}
