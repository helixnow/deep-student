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
