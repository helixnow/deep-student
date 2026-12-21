const EDITOR_VIEWPORT_SELECTOR = '[data-overlayscrollbars-viewport], .scroll-area--native';
const CARET_MARGIN = 12;

export type EditorViewLike = {
  dom: HTMLElement;
  state: { selection: {
    head: number;
    from?: number;
    to?: number;
    $to?: { nodeBefore: { nodeSize: number } | null };
  } };
  nodeDOM?: (pos: number) => Node | null;
  coordsAtPos: (pos: number, side?: number) => {
    left: number;
    right: number;
    top: number;
    bottom: number;
  };
};

export interface ScrollSelectionViewportOptions {
  behavior?: ScrollBehavior;
}

export interface VisualViewportLike {
  height: number;
  offsetTop: number;
  addEventListener: (type: 'resize', listener: () => void) => void;
  removeEventListener: (type: 'resize', listener: () => void) => void;
}

export interface BindVisualViewportCaretRevealOptions {
  debounceMs?: number;
  visualViewport?: VisualViewportLike | null;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

/**
 * 视口底缘的可见下界（P0-3）：
 * 移动端底部工具条（position:fixed，键盘弹出时 transform 抬升）与软键盘都会
 * 遮住滚动容器的下部。caret reveal 若只看容器 rect，光标会被顶进遮挡区。
 * 取「容器底边 / 工具条上边 / visualViewport 底边」三者最小值。
 */
function resolveVisibleBottom(boundsTop: number, boundsBottom: number): number {
  let bottom = boundsBottom;

  if (typeof document !== 'undefined') {
    const toolbar = document.querySelector<HTMLElement>('.mobile-editor-toolbar');
    if (toolbar && !toolbar.hasAttribute('data-collapsed')) {
      const rect = toolbar.getBoundingClientRect();
      if (rect.height > 0 && rect.top < bottom) {
        bottom = rect.top;
      }
    }
  }

  if (typeof window !== 'undefined' && window.visualViewport) {
    const vv = window.visualViewport;
    const vvBottom = vv.offsetTop + vv.height;
    if (vvBottom < bottom) {
      bottom = vvBottom;
    }
  }

  // 遮挡极端大时保证仍有一行可见空间，避免除零式的反复滚动
  return Math.max(bottom, boundsTop + CARET_MARGIN * 2);
}

/** Keep ProseMirror caret reveal inside its real editor viewport. */
export function scrollSelectionIntoEditorViewport(
  view: EditorViewLike,
  options?: ScrollSelectionViewportOptions,
): boolean {
  const viewport = view.dom.closest<HTMLElement>(EDITOR_VIEWPORT_SELECTOR);
  if (!viewport) return false;

  const selection = view.state.selection;
  const bounds = viewport.getBoundingClientRect();
  const visibleTop = Math.max(0, bounds.top, window.visualViewport?.offsetTop ?? 0);
  const visibleBottom = resolveVisibleBottom(visibleTop, bounds.bottom);
  let caret: { top: number; bottom: number } | undefined;
  // Block selections point *outside* the selected nodes. A backwards selection
  // moved down can otherwise vanish beneath the toolbar even with its head visible.
  // Only measure the two endpoints; never traverse the intervening document.
  if (view.nodeDOM && selection.from !== undefined && selection.to !== undefined &&
      view.dom.classList.contains('ds-block-selecting')) {
    const size = selection.$to?.nodeBefore?.nodeSize;
    const first = view.nodeDOM(selection.from);
    const last = size ? view.nodeDOM(selection.to - size) : null;
    if (first instanceof HTMLElement && last instanceof HTMLElement) {
      const a = first.getBoundingClientRect();
      const b = last.getBoundingClientRect();
      if (a.height && b.height) {
        caret = b.bottom - a.top <= visibleBottom - visibleTop - 2 * CARET_MARGIN
          ? { top: a.top, bottom: b.bottom }
          : selection.head === selection.from
            ? { top: a.top, bottom: Math.min(a.bottom, a.top + 24) }
            : { top: Math.max(b.top, b.bottom - 24), bottom: b.bottom };
      }
    }
  }
  caret ??= view.coordsAtPos(selection.head, 1);
  let deltaY = 0;

  if (caret.top < visibleTop + CARET_MARGIN) {
    deltaY = caret.top - visibleTop - CARET_MARGIN;
  } else if (caret.bottom > visibleBottom - CARET_MARGIN) {
    deltaY = caret.bottom - visibleBottom + CARET_MARGIN;
  }

  if (deltaY !== 0) {
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const targetTop = Math.max(0, Math.min(viewport.scrollTop + deltaY, maxScrollTop));
    if (options?.behavior === 'smooth' && !prefersReducedMotion() && typeof viewport.scrollTo === 'function') {
      viewport.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      viewport.scrollTop = targetTop;
    }
  }

  // A viewport was found, so ProseMirror must not continue through hidden OS-window ancestors.
  return true;
}

/**
 * Listen to `window.visualViewport` resize (debounced 60ms by default):
 * when `.ProseMirror` holds focus and the visual viewport shrinks (soft keyboard rising),
 * reveal the caret smoothly above the soft keyboard and mobile formatting toolbar.
 */
export function bindVisualViewportCaretReveal(
  getView: () => (EditorViewLike & { hasFocus?: () => boolean; isDestroyed?: boolean }) | null | undefined,
  options: BindVisualViewportCaretRevealOptions = {},
): () => void {
  const vv = options.visualViewport !== undefined
    ? options.visualViewport
    : (typeof window !== 'undefined' ? window.visualViewport : null);
  if (!vv) return () => {};

  const debounceMs = options.debounceMs ?? 60;
  let settledHeight = vv.height;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onResize = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const nextHeight = vv.height;
      const didShrink = nextHeight < settledHeight;
      settledHeight = nextHeight;
      if (!didShrink) return;

      const view = getView();
      if (!view || view.isDestroyed) return;
      const focused = typeof view.hasFocus === 'function'
        ? view.hasFocus()
        : (typeof document !== 'undefined'
          && (document.activeElement === view.dom || view.dom.contains(document.activeElement)));
      if (!focused) return;

      try {
        scrollSelectionIntoEditorViewport(view, { behavior: 'smooth' });
      } catch {
        // Ignore transient view layout errors while the soft keyboard animates.
      }
    }, debounceMs);
  };

  vv.addEventListener('resize', onResize);
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    vv.removeEventListener('resize', onResize);
  };
}
