/**
 * Inline Math Live KaTeX Preview & Chinese IME Enter Guard Plugin.
 *
 * Targets Crepe's `.milkdown-latex-inline-edit` tooltip (`LatexInlineTooltip` in
 * `@milkdown/crepe/feature/latex`):
 * 1. Mounts a non-intrusive live KaTeX preview strip (`katex.renderToString(..., { throwOnError: false })`)
 *    above or below the inline LaTeX input container, updating in real time as the user types.
 * 2. Intercepts capture-phase `keydown` events inside `.milkdown-latex-inline-edit`: when
 *    `isComposingKeyEvent(event)` is true (or an active IME composition session is confirming),
 *    prevents upstream ProseMirror `Enter` keymap from prematurely committing & closing the popup
 *    while typing Chinese inside `\text{...}`.
 */

import i18next from 'i18next';
import type { KatexOptions } from 'katex';
import { NodeSelection, Plugin, PluginKey } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { ensureCrepeKatexLoaded, getLoadedCrepeKatex } from '../../lazyKatex';
import './mathLivePreview.css';

export const MATH_LIVE_PREVIEW_PLUGIN_KEY = new PluginKey('DS_MATH_LIVE_PREVIEW');

const INLINE_EDIT_SELECTOR = '.milkdown-latex-inline-edit';
const PREVIEW_CLASS = 'crepe-math-live-preview';
const PREVIEW_BADGE_CLASS = 'crepe-math-live-preview-badge';
const PREVIEW_OUTPUT_CLASS = 'crepe-math-live-preview-output';
const ZERO_WIDTH_SPACE_RE = /\u200b/g;

export type MathLivePreviewPlacement = 'top' | 'bottom';

export interface MathLivePreviewOptions {
  /** Position of the live KaTeX preview strip inside `.milkdown-latex-inline-edit`. Default: `'bottom'`. */
  placement?: MathLivePreviewPlacement;
  /** Additional KaTeX rendering options (`throwOnError` is always forced to `false`). */
  katexOptions?: KatexOptions;
  /** Allow pressing non-composing `Escape` inside the inline math editor to return focus to the document. Default: `true`. */
  closeOnEscape?: boolean;
  /** Custom host root resolver (defaults to `editorView.dom.parentElement ?? document.body`). */
  resolveRoot?: (view: EditorView) => HTMLElement | null;
}

export interface MathPreviewRenderResult {
  normalized: string;
  html: string;
  isEmpty: boolean;
  hasError: boolean;
}

export interface MathLivePreviewHostOptions extends Omit<MathLivePreviewOptions, 'resolveRoot'> {
  getFallbackLatex?: () => string;
  onRequestClose?: () => void;
}

export interface MathLivePreviewController {
  syncNow: () => void;
  destroy: () => void;
}

function isZhLanguage(): boolean {
  const lang = (i18next.resolvedLanguage || i18next.language || 'zh-CN').toLowerCase();
  return lang.startsWith('zh');
}

function getPreviewBadgeLabel(hasError: boolean): string {
  if (hasError) {
    return i18next.t('notes:mathLivePreview.syntaxHint', {
      defaultValue: isZhLanguage() ? '待闭合' : 'Syntax',
    });
  }
  return i18next.t('notes:mathLivePreview.badge', {
    defaultValue: isZhLanguage() ? '预览' : 'Preview',
  });
}

function getEmptyPreviewHint(): string {
  return i18next.t('notes:mathLivePreview.emptyHint', {
    defaultValue: isZhLanguage() ? '输入 LaTeX 公式实时预览' : 'Type LaTeX to preview',
  });
}

/**
 * Strips zero-width IME placeholders and outer whitespace from inline formula text.
 */
export function normalizeInlineLatexInput(raw: string): string {
  return raw.replace(ZERO_WIDTH_SPACE_RE, '').trim();
}

function escapeMathFallbackHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Pure KaTeX live preview renderer (`throwOnError: false` enforced).
 * Uses the cached KaTeX runtime when already loaded, or triggers an on-demand load
 * and returns a safe escaped fallback until the chunk resolves.
 */
export function renderMathPreviewHtml(
  rawLatex: string,
  katexOptions?: KatexOptions,
): MathPreviewRenderResult {
  const normalized = normalizeInlineLatexInput(rawLatex);
  if (!normalized) {
    return {
      normalized: '',
      html: '',
      isEmpty: true,
      hasError: false,
    };
  }

  const loadedKatex = getLoadedCrepeKatex();
  if (!loadedKatex) {
    void ensureCrepeKatexLoaded().catch(() => null);
    return {
      normalized,
      html: `<code>${escapeMathFallbackHtml(normalized)}</code>`,
      isEmpty: false,
      hasError: false,
    };
  }

  const html = loadedKatex.renderToString(normalized, {
    ...katexOptions,
    displayMode: katexOptions?.displayMode ?? false,
    strict: katexOptions?.strict ?? 'ignore',
    trust: false,
    throwOnError: false,
  });

  const hasError = html.includes('katex-error');
  return {
    normalized,
    html,
    isEmpty: false,
    hasError,
  };
}

/**
 * Async KaTeX live preview renderer that ensures the `katex` chunk is loaded on demand
 * only when non-empty formula input is provided.
 */
export async function renderMathPreviewHtmlAsync(
  rawLatex: string,
  katexOptions?: KatexOptions,
): Promise<MathPreviewRenderResult> {
  const normalized = normalizeInlineLatexInput(rawLatex);
  if (!normalized) {
    return {
      normalized: '',
      html: '',
      isEmpty: true,
      hasError: false,
    };
  }
  await ensureCrepeKatexLoaded();
  return renderMathPreviewHtml(rawLatex, katexOptions);
}

function readInlinePopupLatex(
  popupEl: HTMLElement,
  getFallbackLatex?: () => string,
): string {
  const innerEditor = popupEl.querySelector<HTMLElement>(
    '.ProseMirror, [contenteditable="true"], textarea, input',
  );
  if (innerEditor) {
    if (innerEditor instanceof HTMLInputElement || innerEditor instanceof HTMLTextAreaElement) {
      return innerEditor.value;
    }
    return innerEditor.textContent ?? '';
  }
  return getFallbackLatex ? getFallbackLatex() : '';
}

function findInlineEditAncestor(
  target: EventTarget | null,
  boundary: HTMLElement,
): HTMLElement | null {
  if (!(target instanceof Node)) return null;
  const el = target instanceof HTMLElement ? target : target.parentElement;
  if (!el) return null;
  const popup = el.closest<HTMLElement>(INLINE_EDIT_SELECTOR);
  if (!popup || !boundary.contains(popup)) return null;
  return popup;
}

function findDirectPreviewChild(popupEl: HTMLElement): HTMLDivElement | null {
  for (let i = 0; i < popupEl.children.length; i += 1) {
    const child = popupEl.children[i];
    if (child instanceof HTMLDivElement && child.classList.contains(PREVIEW_CLASS)) {
      return child;
    }
  }
  return null;
}

function ensurePreviewElement(
  popupEl: HTMLElement,
  placement: MathLivePreviewPlacement,
): {
  root: HTMLDivElement;
  badge: HTMLSpanElement;
  output: HTMLDivElement;
} {
  const doc = popupEl.ownerDocument;
  let previewRoot = findDirectPreviewChild(popupEl);
  let badge = previewRoot?.querySelector<HTMLSpanElement>(`.${PREVIEW_BADGE_CLASS}`) ?? null;
  let output = previewRoot?.querySelector<HTMLDivElement>(`.${PREVIEW_OUTPUT_CLASS}`) ?? null;

  if (!previewRoot || !badge || !output) {
    previewRoot = doc.createElement('div');
    previewRoot.className = PREVIEW_CLASS;
    previewRoot.dataset.testid = PREVIEW_CLASS;
    previewRoot.setAttribute('role', 'status');
    previewRoot.setAttribute('aria-live', 'polite');

    badge = doc.createElement('span');
    badge.className = PREVIEW_BADGE_CLASS;

    output = doc.createElement('div');
    output.className = PREVIEW_OUTPUT_CLASS;

    previewRoot.append(badge, output);
  }

  previewRoot.dataset.placement = placement;
  popupEl.dataset.hasLivePreview = 'true';

  if (placement === 'top') {
    if (popupEl.firstElementChild !== previewRoot) {
      popupEl.insertBefore(previewRoot, popupEl.firstElementChild);
    }
  } else if (popupEl.lastElementChild !== previewRoot) {
    popupEl.appendChild(previewRoot);
  }

  return { root: previewRoot, badge, output };
}

/**
 * Attaches live KaTeX preview synchronization and capture-phase IME keydown protection
 * to a container hosting `.milkdown-latex-inline-edit`.
 */
export function attachMathLivePreviewHost(
  hostRoot: HTMLElement,
  options: MathLivePreviewHostOptions = {},
): MathLivePreviewController {
  const placement: MathLivePreviewPlacement = options.placement ?? 'bottom';
  const closeOnEscape = options.closeOnEscape ?? true;
  let composingPopup: HTMLElement | null = null;
  let justEndedComposition = false;
  let isSyncing = false;
  let disposed = false;
  let observer: MutationObserver | null = null;
  const mountedPopups = new Set<HTMLElement>();

  const withObserverMuted = (fn: () => void): void => {
    if (isSyncing) return;
    isSyncing = true;
    try {
      fn();
    } finally {
      observer?.takeRecords();
      isSyncing = false;
    }
  };

  const syncPopupUnsafe = (popupEl: HTMLElement): void => {
    const isVisible = popupEl.dataset.show !== 'false';
    const { root, badge, output } = ensurePreviewElement(popupEl, placement);
    mountedPopups.add(popupEl);

    if (!isVisible) {
      root.dataset.active = 'false';
      return;
    }

    root.dataset.active = 'true';
    const rawLatex = readInlinePopupLatex(popupEl, options.getFallbackLatex);
    const normalized = normalizeInlineLatexInput(rawLatex);
    const katexReady = Boolean(getLoadedCrepeKatex());

    if (normalized && !katexReady) {
      const nextBadgeText = getPreviewBadgeLabel(false);
      if (badge.textContent !== nextBadgeText) {
        badge.textContent = nextBadgeText;
      }
      const pendingKey = `pending:${normalized}`;
      if (root.dataset.renderKey !== pendingKey) {
        root.dataset.renderKey = pendingKey;
        root.dataset.empty = 'false';
        root.dataset.hasError = 'false';
        output.innerHTML = `<code>${escapeMathFallbackHtml(normalized)}</code>`;
      }
      void ensureCrepeKatexLoaded()
        .then(() => {
          if (!disposed && hostRoot.contains(popupEl)) {
            syncPopup(popupEl);
          }
        })
        .catch(() => null);
      return;
    }

    const rendered = renderMathPreviewHtml(rawLatex, options.katexOptions);
    const cacheKey = `${rendered.isEmpty ? '0' : '1'}:${rendered.hasError ? '1' : '0'}:${rendered.normalized}`;

    const nextBadgeText = getPreviewBadgeLabel(rendered.hasError);
    if (badge.textContent !== nextBadgeText) {
      badge.textContent = nextBadgeText;
    }

    if (root.dataset.renderKey === cacheKey) {
      return;
    }

    root.dataset.renderKey = cacheKey;
    root.dataset.empty = rendered.isEmpty ? 'true' : 'false';
    root.dataset.hasError = rendered.hasError ? 'true' : 'false';

    if (rendered.isEmpty) {
      output.textContent = getEmptyPreviewHint();
    } else {
      output.innerHTML = rendered.html;
    }
  };

  const syncPopup = (popupEl: HTMLElement): void => {
    withObserverMuted(() => {
      syncPopupUnsafe(popupEl);
    });
  };

  const syncNow = (): void => {
    withObserverMuted(() => {
      const popups = hostRoot.querySelectorAll<HTMLElement>(INLINE_EDIT_SELECTOR);
      popups.forEach((popup) => {
        syncPopupUnsafe(popup);
      });
    });
  };

  const onCompositionStartCapture = (event: CompositionEvent): void => {
    const popup = findInlineEditAncestor(event.target, hostRoot);
    if (!popup) return;
    composingPopup = popup;
    justEndedComposition = false;
  };

  const onCompositionUpdateCapture = (event: CompositionEvent): void => {
    const popup = findInlineEditAncestor(event.target, hostRoot);
    if (!popup) return;
    composingPopup = popup;
    queueMicrotask(() => {
      if (hostRoot.contains(popup)) syncPopup(popup);
    });
  };

  const onCompositionEndCapture = (event: CompositionEvent): void => {
    const popup = findInlineEditAncestor(event.target, hostRoot);
    if (!popup && !composingPopup) return;
    composingPopup = null;
    justEndedComposition = true;
    queueMicrotask(() => {
      justEndedComposition = false;
      if (popup && hostRoot.contains(popup)) {
        syncPopup(popup);
      } else {
        syncNow();
      }
    });
  };

  const onKeyDownCapture = (event: KeyboardEvent): void => {
    const popup = findInlineEditAncestor(event.target, hostRoot);
    if (!popup) return;

    const composing =
      isComposingKeyEvent(event) ||
      composingPopup === popup ||
      (justEndedComposition &&
        (event.key === 'Enter' ||
          event.key === 'NumpadEnter' ||
          event.key === 'Escape' ||
          event.key === 'Tab'));

    if (composing) {
      if (
        event.key === 'Enter' ||
        event.key === 'NumpadEnter' ||
        event.key === 'Escape' ||
        event.key === 'Tab' ||
        event.key === 'Backspace' ||
        event.key === 'Delete' ||
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'Home' ||
        event.key === 'End' ||
        event.key === 'PageUp' ||
        event.key === 'PageDown' ||
        event.key === ' ' ||
        event.keyCode === 229
      ) {
        event.stopPropagation();
        event.stopImmediatePropagation();
        queueMicrotask(() => {
          if (hostRoot.contains(popup)) syncPopup(popup);
        });
      }
      return;
    }

    if (closeOnEscape && event.key === 'Escape' && options.onRequestClose) {
      event.preventDefault();
      event.stopPropagation();
      options.onRequestClose();
    }
  };

  const onInputOrKeyUpCapture = (event: Event): void => {
    const popup = findInlineEditAncestor(event.target, hostRoot);
    if (!popup) return;
    syncPopup(popup);
  };

  observer = new MutationObserver((mutations) => {
    if (isSyncing) return;
    let shouldSync = false;
    for (const mutation of mutations) {
      const targetNode = mutation.target;
      const targetEl =
        targetNode instanceof HTMLElement ? targetNode : targetNode.parentElement;
      if (targetEl?.closest(`.${PREVIEW_CLASS}`)) {
        continue;
      }
      if (
        targetEl?.closest(INLINE_EDIT_SELECTOR) ||
        mutation.type === 'childList'
      ) {
        shouldSync = true;
        break;
      }
    }
    if (shouldSync) {
      syncNow();
    }
  });

  observer.observe(hostRoot, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-show'],
  });

  hostRoot.addEventListener('compositionstart', onCompositionStartCapture, true);
  hostRoot.addEventListener('compositionupdate', onCompositionUpdateCapture, true);
  hostRoot.addEventListener('compositionend', onCompositionEndCapture, true);
  hostRoot.addEventListener('keydown', onKeyDownCapture, true);
  hostRoot.addEventListener('input', onInputOrKeyUpCapture, true);
  hostRoot.addEventListener('keyup', onInputOrKeyUpCapture, true);

  syncNow();

  return {
    syncNow,
    destroy: () => {
      disposed = true;
      observer?.disconnect();
      hostRoot.removeEventListener('compositionstart', onCompositionStartCapture, true);
      hostRoot.removeEventListener('compositionupdate', onCompositionUpdateCapture, true);
      hostRoot.removeEventListener('compositionend', onCompositionEndCapture, true);
      hostRoot.removeEventListener('keydown', onKeyDownCapture, true);
      hostRoot.removeEventListener('input', onInputOrKeyUpCapture, true);
      hostRoot.removeEventListener('keyup', onInputOrKeyUpCapture, true);
      mountedPopups.forEach((popup) => {
        findDirectPreviewChild(popup)?.remove();
        delete popup.dataset.hasLivePreview;
      });
      mountedPopups.clear();
      composingPopup = null;
      justEndedComposition = false;
    },
  };
}

function readSelectedMathInlineValue(view: EditorView): string {
  const { selection } = view.state;
  if (selection instanceof NodeSelection && selection.node.type.name === 'math_inline') {
    return typeof selection.node.attrs?.value === 'string' ? selection.node.attrs.value : '';
  }
  return '';
}

/**
 * Raw ProseMirror `Plugin` factory (usable directly in ProseMirror unit tests).
 */
export function createMathLivePreviewProsePlugin(
  options: MathLivePreviewOptions = {},
): Plugin {
  return new Plugin({
    key: MATH_LIVE_PREVIEW_PLUGIN_KEY,
    view(editorView) {
      const hostRoot =
        options.resolveRoot?.(editorView) ??
        editorView.dom.closest<HTMLElement>('.crepe-editor-wrapper, .milkdown') ??
        editorView.dom.parentElement ??
        editorView.dom.ownerDocument.body;

      const controller = attachMathLivePreviewHost(hostRoot, {
        placement: options.placement,
        katexOptions: options.katexOptions,
        closeOnEscape: options.closeOnEscape,
        getFallbackLatex: () => readSelectedMathInlineValue(editorView),
        onRequestClose: () => {
          editorView.focus();
        },
      });

      return {
        update() {
          controller.syncNow();
        },
        destroy() {
          controller.destroy();
        },
      };
    },
  });
}

/**
 * Milkdown `$prose` plugin factory for Crepe inline math live KaTeX preview & IME Enter guard.
 */
export function createMathLivePreviewPlugin(options: MathLivePreviewOptions = {}) {
  return $prose(() => createMathLivePreviewProsePlugin(options));
}

export const mathLivePreviewPlugin = createMathLivePreviewPlugin();
