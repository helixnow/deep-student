/** ViewLayerRenderer 在退出、背景和保活层上标记 pointer-events-none。
 * 直接读壳层标记，避免同步重算样式。入场首帧即使透明也要接管返回键。 */
export function isInteractiveViewShell(shell: HTMLElement): boolean {
  return !shell.classList.contains('pointer-events-none') &&
    shell.style.display !== 'none' &&
    shell.style.visibility !== 'hidden' &&
    shell.style.pointerEvents !== 'none';
}

/** 保活页、离场动画和未聚焦的工作台窗口可能仍有布局盒。检查实际宿主，
 * 不能只看 portal 到 body 的内容。 */
export function isBackHostActive(element: Element | null): element is Element {
  if (!element?.isConnected || element.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  const shell = element.closest<HTMLElement>('[data-view-layer-shell]');
  if (shell && !isInteractiveViewShell(shell)) return false;
  const host = element.closest('[data-wb-window]');
  return !host || host.getAttribute('data-focused') === 'true';
}

function isVisibleTarget(element: Element | null): element is Element {
  if (!isBackHostActive(element)) return false;
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ visibilityProperty: true });
  }
  // 兼容不支持 checkVisibility 的 WebView。display:none 不继承。
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.contentVisibility === 'hidden') {
      return false;
    }
  }
  return true;
}

export function isBackTargetActive(element: Element | null): element is Element {
  if (!isVisibleTarget(element)) return false;
  // portal 不继承原窗口的隐藏标记。Radix 兜底探测和输入法焦点也要核对宿主。
  const hostId = element.closest('[data-back-host]')?.getAttribute('data-back-host');
  return !hostId || isVisibleTarget(element.ownerDocument.getElementById(hostId));
}

/** 鼠标后退由 window 上的导航快捷键统一分发，不能先按外部点击关闭浮层。 */
export function isMouseBack(event: Event): boolean {
  return event instanceof MouseEvent && event.button === 3;
}
