/**
 * 统一的输入法组词（IME Composition）按键守卫辅助函数。
 * 兼容原生 KeyboardEvent、React KeyboardEvent 以及 WebKit 选词确认时的 keyCode 229。
 */
export function isImeComposing(
  event: {
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    isComposing?: boolean;
    keyCode?: number;
  },
): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

/** Buttons and links own their activation keys, including a key sent from a nested icon. */
export function controlOwnsActivation(event: KeyboardEvent): boolean {
  if (!['Enter', ' ', 'Spacebar'].includes(event.key) && event.code !== 'Space') return false;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  return Boolean(target?.closest(
    'button, a[href], summary, input, select, textarea, [role="button"], [role="checkbox"], [role="radio"], [role="switch"], [role="menuitem"], [role="tab"]',
  ));
}
