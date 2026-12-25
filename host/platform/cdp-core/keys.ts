/** Unified CDP keyboard descriptor, modifier bitmask, and key-event dispatching helpers. */
import type { CdpSessionTransport } from './transport.ts';

export const CDP_MODIFIER_ALT = 1;
export const CDP_MODIFIER_CONTROL = 2;
export const CDP_MODIFIER_META = 4;
export const CDP_MODIFIER_SHIFT = 8;

export interface CdpKeySpec {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
  modifiers: number;
}

const NAMED_KEYS: Readonly<Record<string, { key: string; code: string; vk: number; text?: string }>> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
};

const NON_SHIFT_MODS = CDP_MODIFIER_ALT | CDP_MODIFIER_CONTROL | CDP_MODIFIER_META;

export function modifierBitOf(token: string): number {
  switch (token.trim().toLowerCase()) {
    case 'alt': case 'option': return CDP_MODIFIER_ALT;
    case 'control': case 'ctrl': return CDP_MODIFIER_CONTROL;
    case 'meta': case 'cmd': case 'command': case 'super': return CDP_MODIFIER_META;
    case 'shift': return CDP_MODIFIER_SHIFT;
    default: return 0;
  }
}

export function modifiersToBitmask(modifiers?: readonly string[]): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let mask = 0;
  for (const mod of modifiers) mask |= modifierBitOf(mod);
  return mask;
}

export function resolveCdpKeySpec(
  rawKey: string,
  extraModifiers?: readonly string[],
  extraModifierMask = 0,
): CdpKeySpec {
  const safeExtraMask = Number.isFinite(extraModifierMask) ? (extraModifierMask | 0) : 0;
  let modifiers = modifiersToBitmask(extraModifiers) | safeExtraMask;
  let baseKey = rawKey;
  if (rawKey.includes('+') && rawKey.length > 1) {
    const parts = rawKey.split('+');
    const last = parts[parts.length - 1] ?? '';
    let comboModifiers = 0;
    let validCombo = last !== '';
    for (let i = 0; i < parts.length - 1 && validCombo; i += 1) {
      const bit = modifierBitOf(parts[i] ?? '');
      if (bit === 0) validCombo = false;
      else comboModifiers |= bit;
    }
    if (validCombo) {
      modifiers |= comboModifiers;
      baseKey = last;
    }
  }

  const hasNonShift = (modifiers & NON_SHIFT_MODS) !== 0;
  const named = NAMED_KEYS[baseKey.toLowerCase()];
  if (named) {
    return { key: named.key, code: named.code, windowsVirtualKeyCode: named.vk, ...(!hasNonShift && named.text !== undefined ? { text: named.text } : {}), modifiers };
  }

  const fMatch = /^f([1-9]|1[0-2])$/i.exec(baseKey);
  if (fMatch) {
    const num = Number(fMatch[1]);
    return { key: `F${num}`, code: `F${num}`, windowsVirtualKeyCode: 111 + num, modifiers };
  }

  if (baseKey.length === 1) {
    const codePoint = baseKey.charCodeAt(0);
    if (baseKey >= 'a' && baseKey <= 'z') {
      const upper = baseKey.toUpperCase();
      const key = (modifiers & CDP_MODIFIER_SHIFT) !== 0 ? upper : baseKey;
      return { key, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), ...(!hasNonShift ? { text: key } : {}), modifiers };
    }
    if (baseKey >= 'A' && baseKey <= 'Z') {
      const effectiveModifiers = hasNonShift ? modifiers : (modifiers | CDP_MODIFIER_SHIFT);
      const key = hasNonShift && (modifiers & CDP_MODIFIER_SHIFT) === 0 ? baseKey.toLowerCase() : baseKey;
      return { key, code: `Key${baseKey}`, windowsVirtualKeyCode: baseKey.charCodeAt(0), ...(!hasNonShift ? { text: baseKey } : {}), modifiers: effectiveModifiers };
    }
    if (baseKey >= '0' && baseKey <= '9') {
      return { key: baseKey, code: `Digit${baseKey}`, windowsVirtualKeyCode: codePoint, ...(!hasNonShift ? { text: baseKey } : {}), modifiers };
    }
    return { key: baseKey, code: '', windowsVirtualKeyCode: codePoint, ...(!hasNonShift ? { text: baseKey } : {}), modifiers };
  }

  return { key: baseKey, code: baseKey, windowsVirtualKeyCode: 0, modifiers };
}

export interface BuildKeyEventOptions {
  modifiers?: readonly string[];
  modifierMask?: number;
  explicitCode?: string;
  explicitText?: string;
  rawKeyDownWhenNoText?: boolean;
  includeNativeVirtualKeyCode?: boolean;
}

function formatCdpKeyEventParams(
  type: 'keyDown' | 'keyUp',
  spec: CdpKeySpec,
  options: BuildKeyEventOptions,
): Record<string, unknown> {
  const code = options.explicitCode !== undefined && options.explicitCode !== '' ? options.explicitCode : spec.code;
  const text = type === 'keyDown'
    ? (options.explicitText !== undefined ? options.explicitText : spec.text)
    : undefined;
  const eventType = type === 'keyDown' && options.rawKeyDownWhenNoText === true && text === undefined ? 'rawKeyDown' : type;
  return {
    type: eventType,
    key: spec.key,
    code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    ...(options.includeNativeVirtualKeyCode === true ? { nativeVirtualKeyCode: spec.windowsVirtualKeyCode } : {}),
    modifiers: spec.modifiers,
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
  };
}

export function buildCdpKeyEventParams(type: 'keyDown' | 'keyUp', rawKey: string, options: BuildKeyEventOptions = {}): Record<string, unknown> {
  const spec = resolveCdpKeySpec(rawKey, options.modifiers, options.modifierMask ?? 0);
  return formatCdpKeyEventParams(type, spec, options);
}

export async function dispatchCdpKeyPress(
  transport: CdpSessionTransport,
  rawKey: string,
  options: BuildKeyEventOptions & { sessionId?: string } = {},
): Promise<CdpKeySpec> {
  const spec = resolveCdpKeySpec(rawKey, options.modifiers, options.modifierMask ?? 0);
  await transport.send(
    'Input.dispatchKeyEvent',
    formatCdpKeyEventParams('keyDown', spec, { ...options, rawKeyDownWhenNoText: options.rawKeyDownWhenNoText ?? true }),
    options.sessionId,
  );
  await transport.send(
    'Input.dispatchKeyEvent',
    formatCdpKeyEventParams('keyUp', spec, options),
    options.sessionId,
  );
  return spec;
}
