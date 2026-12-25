/** Browser chrome ↔ register 共享事件名与跨组件常量（避免兄弟模块循环/反向依赖） */
export const BROWSER_FOCUS_ADDRESS_EVENT = 'workbench:browser:focus-address';

/**
 * Guard window after `compositionend` during which trailing Enter keystrokes
 * from CJK IMEs (notably macOS 120Hz) are ignored by both the address bar and
 * the remote screencast viewport.
 */
export const IME_TRAILING_ENTER_GUARD_MS = 80;

export interface BrowserFocusAddressEventDetail {
  windowId: string;
  acknowledge: (focused: boolean) => void;
}
