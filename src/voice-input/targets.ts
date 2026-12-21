import { TextSelection } from '@milkdown/prose/state';
import * as eventRegistryModule from '@/hooks/useEventRegistry';
import type { VoiceInputInsertMode, VoiceInputTarget } from './types';

export interface TranscriptInsertionInput {
  value: string;
  transcript: string;
  selectionStart: number;
  selectionEnd: number;
  mode: VoiceInputInsertMode;
}

export interface TranscriptInsertionResult {
  nextValue: string;
  nextSelectionStart: number;
  nextSelectionEnd: number;
  changed: boolean;
}

export interface ProseMirrorTransactionLike {
  scrollIntoView?: () => ProseMirrorTransactionLike;
}

export interface ProseMirrorViewLike {
  state: {
    doc?: {
      content: { size: number };
      resolve: (pos: number) => unknown;
    };
    schema?: {
      nodes?: Record<string, { create: (attrs?: unknown, content?: unknown) => unknown } | undefined>;
      text?: (text: string) => unknown;
    };
    selection: {
      from: number;
      to: number;
      $from?: {
        depth: number;
        parent?: {
          inlineContent?: boolean;
          canReplaceWith?: (from: number, to: number, type: unknown) => boolean;
        };
        node?: (depth: number) => {
          canReplaceWith?: (from: number, to: number, type: unknown) => boolean;
        };
        indexAfter?: (depth?: number) => number;
        after?: (depth?: number) => number;
      };
    };
    tr: {
      insertText: (text: string, from?: number, to?: number) => ProseMirrorTransactionLike;
      insert?: (pos: number, content: unknown) => ProseMirrorTransactionLike;
      scrollIntoView?: () => ProseMirrorTransactionLike;
    };
  };
  dispatch: (tr: ProseMirrorTransactionLike) => void;
  dom?: HTMLElement;
  editable?: boolean;
  composing?: boolean;
  isDestroyed?: boolean;
  focus?: () => void;
}

export function applyTranscriptInsertion(input: TranscriptInsertionInput): TranscriptInsertionResult {
  if (!input.transcript.trim()) {
    return {
      nextValue: input.value,
      nextSelectionStart: input.selectionStart,
      nextSelectionEnd: input.selectionEnd,
      changed: false,
    };
  }

  const safeStart = Math.max(0, Math.min(input.selectionStart, input.value.length));
  const safeEnd = Math.max(safeStart, Math.min(input.selectionEnd, input.value.length));
  const nextValue = `${input.value.slice(0, safeStart)}${input.transcript}${input.value.slice(safeEnd)}`;
  const nextSelection = safeStart + input.transcript.length;

  return {
    nextValue,
    nextSelectionStart: nextSelection,
    nextSelectionEnd: nextSelection,
    changed: nextValue !== input.value,
  };
}

const PM_VIEW_PROP_KEYS = [
  '__pmEditorView',
  'pmEditorView',
  'editorView',
  '_pmView',
] as const;

const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email']);

const savedRanges = new WeakMap<HTMLElement, Range>();
const composingEditableHosts = new WeakSet<HTMLElement>();

function captureDomDraftGuard(element: HTMLElement | null, view?: ProseMirrorViewLike | null) {
  if (!element) return () => false;
  const noteId = element.closest('[data-note-id]')?.getAttribute('data-note-id');
  const isNative = element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement;
  // Prefer the immutable document when the editor exposes its view. Otherwise
  // compare the DOM, including markup, so replacing an image also counts as an edit.
  const readDraft = () => isNative ? element.value : view?.state.doc ?? element.innerHTML;
  const draft = readDraft();
  return () => (
    element.isConnected &&
    !element.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], [aria-readonly="true"]') &&
    !composingEditableHosts.has(element) &&
    (isNative ? isEditableTextControl(element) : isEditableHostElement(element)) &&
    element.closest('[data-note-id]')?.getAttribute('data-note-id') === noteId &&
    !view?.isDestroyed && readDraft() === draft
  );
}

function focusElement(element: HTMLElement): void {
  try {
    element.focus({ preventScroll: true });
  } catch {
    element.focus();
  }
}

export function isProseMirrorViewLike(value: unknown): value is ProseMirrorViewLike {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ProseMirrorViewLike>;
  return (
    typeof candidate.dispatch === 'function' &&
    Boolean(candidate.state?.selection) &&
    typeof candidate.state?.tr?.insertText === 'function'
  );
}

/**
 * Inspects a DOM node or its `.ProseMirror` ancestor for an attached ProseMirror `EditorView`.
 */
export function resolveProseMirrorView(node: Node | null): ProseMirrorViewLike | null {
  if (!node || typeof Element === 'undefined') return null;
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement) {
      const record = current as unknown as Record<string, unknown>;
      for (const key of PM_VIEW_PROP_KEYS) {
        if (isProseMirrorViewLike(record[key])) {
          return record[key] as ProseMirrorViewLike;
        }
      }
      const pmViewDesc = record.pmViewDesc as { view?: unknown } | undefined;
      if (pmViewDesc && isProseMirrorViewLike(pmViewDesc.view)) {
        return pmViewDesc.view;
      }
    }
    current = current.parentNode;
  }
  return null;
}

export function isEditableHostElement(element: HTMLElement | null): boolean {
  if (!element) return false;
  if (element.getAttribute('aria-readonly') === 'true') return false;
  const attr = element.getAttribute('contenteditable');
  if (attr === 'false') return false;
  if (attr === 'true' || attr === '' || attr === 'plaintext-only') return true;
  return Boolean(element.isContentEditable);
}

function isEditableTextControl(
  node: Node | null,
): node is HTMLTextAreaElement | HTMLInputElement {
  if (!node || typeof HTMLElement === 'undefined') return false;
  if (node instanceof HTMLTextAreaElement) {
    return !node.disabled && !node.readOnly;
  }
  if (node instanceof HTMLInputElement) {
    return !node.disabled && !node.readOnly && TEXT_INPUT_TYPES.has((node.type || 'text').toLowerCase());
  }
  return false;
}

/**
 * Resolves the owning `.ProseMirror[contenteditable="true"]` or generic `contenteditable` root
 * for a DOM node, returning `null` for read-only (`contenteditable="false"`) surfaces.
 */
export function findEditableHost(node: Node | null): HTMLElement | null {
  if (!node || typeof HTMLElement === 'undefined') return null;
  const startEl = node instanceof HTMLElement ? node : node.parentElement;
  if (!startEl) return null;

  const pmRoot = startEl.closest<HTMLElement>('.ProseMirror');
  if (pmRoot) {
    return isEditableHostElement(pmRoot) ? pmRoot : null;
  }

  let current: HTMLElement | null = startEl;
  let candidate: HTMLElement | null = null;
  while (current) {
    const attr = current.getAttribute('contenteditable');
    if (attr === 'false') {
      return null;
    }
    if (attr === 'true' || attr === '' || attr === 'plaintext-only') {
      candidate = current;
      break;
    }
    if (current.isContentEditable) {
      candidate = current;
    }
    current = current.parentElement;
  }

  return candidate && isEditableHostElement(candidate) ? candidate : null;
}

function captureSelectionRangeWithin(host: HTMLElement): void {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  if (host.contains(range.commonAncestorContainer)) {
    savedRanges.set(host, range.cloneRange());
  }
}

function restoreSelectionRangeWithin(host: HTMLElement): Range | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
  const sel = window.getSelection();
  if (!sel) return null;
  if (sel.rangeCount > 0) {
    const live = sel.getRangeAt(0);
    if (host.contains(live.commonAncestorContainer)) {
      return live;
    }
  }
  const saved = savedRanges.get(host);
  if (saved && host.contains(saved.commonAncestorContainer)) {
    try {
      sel.removeAllRanges();
      const restored = saved.cloneRange();
      sel.addRange(restored);
      return restored;
    } catch {
      // Fall through to end-of-host range below.
    }
  }
  if (typeof document !== 'undefined' && typeof document.createRange === 'function') {
    const endRange = document.createRange();
    endRange.selectNodeContents(host);
    endRange.collapse(false);
    try {
      sel.removeAllRanges();
      sel.addRange(endRange);
    } catch {
      // Ignore selection API limitations in minimal DOM shims.
    }
    return endRange;
  }
  return null;
}

function dispatchBeforeInputInsertText(element: HTMLElement, text: string): boolean {
  if (typeof Event === 'undefined') return true;
  let event: Event;
  if (typeof InputEvent === 'function') {
    event = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: text,
    });
  } else {
    event = new Event('beforeinput', { bubbles: true, cancelable: true });
    Object.assign(event, { inputType: 'insertText', data: text });
  }
  return element.dispatchEvent(event);
}

function dispatchProseMirrorPlainTextPaste(element: HTMLElement, text: string): boolean {
  if (typeof Event === 'undefined') return false;
  const beforeText = element.textContent;
  const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
  const clipboardData = {
    getData: (format: string) =>
      format === 'text/plain' || format === 'text' ? text : '',
    setData: () => false,
    clearData: () => {},
    types: ['text/plain'],
    files: [],
    items: [],
  };
  Object.defineProperty(pasteEvent, 'clipboardData', {
    configurable: true,
    enumerable: true,
    value: clipboardData,
  });

  // Headless DOM shims (such as jsdom) omit Range.prototype.getClientRects, which
  // ProseMirror's paste -> scrollToSelection calls synchronously inside its event listener.
  const patchedClientRects =
    typeof Range !== 'undefined' && typeof Range.prototype.getClientRects !== 'function';
  const patchedBoundingRect =
    typeof Range !== 'undefined' && typeof Range.prototype.getBoundingClientRect !== 'function';
  if (patchedClientRects) {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  }
  if (patchedBoundingRect) {
    Range.prototype.getBoundingClientRect = () =>
      ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) }) as DOMRect;
  }
  try {
    element.dispatchEvent(pasteEvent);
  } finally {
    if (patchedClientRects) {
      Reflect.deleteProperty(Range.prototype, 'getClientRects');
    }
    if (patchedBoundingRect) {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
  }
  return pasteEvent.defaultPrevented || element.textContent !== beforeText;
}

function insertTranscriptIntoProseMirrorView(
  directView: ProseMirrorViewLike,
  transcript: string,
): boolean {
  const { state } = directView;
  const { selection } = state;
  const { from, to } = selection;
  const $from = selection.$from;

  // Block-level NodeSelection (e.g. image-block, table, hr, columns): `$from.parent.inlineContent` is false,
  // so `tr.insertText(transcript, from, to)` would throw `RangeError: Invalid content for node ...`
  // or destructively overwrite the selected block. Insert a sibling paragraph right after the selected block.
  if ($from?.parent && $from.parent.inlineContent === false) {
    const paragraphType = state.schema?.nodes?.paragraph;
    if (
      paragraphType
      && typeof state.tr.insert === 'function'
      && typeof state.schema?.text === 'function'
      && state.doc
    ) {
      try {
        const textNode = state.schema.text(transcript);
        const paragraphNode = paragraphType.create(null, textNode);
        let insertPos = to;
        if (
          typeof $from.indexAfter === 'function'
          && typeof $from.node === 'function'
          && typeof $from.after === 'function'
        ) {
          let depth = $from.depth;
          while (
            depth > 0
            && $from.node(depth).canReplaceWith
            && !$from.node(depth).canReplaceWith!($from.indexAfter(depth), $from.indexAfter(depth), paragraphType)
          ) {
            depth -= 1;
          }
          if (depth < $from.depth) {
            insertPos = $from.after(depth + 1);
          }
        }

        let nextTr = state.tr.insert(insertPos, paragraphNode) as ProseMirrorTransactionLike & {
          doc?: { content: { size: number }; resolve: (pos: number) => any };
          setSelection?: (sel: unknown) => ProseMirrorTransactionLike;
        };
        if (nextTr?.doc && typeof nextTr.setSelection === 'function') {
          const caretPos = Math.min(insertPos + 1 + transcript.length, nextTr.doc.content.size);
          nextTr = nextTr.setSelection(
            TextSelection.near(nextTr.doc.resolve(caretPos), -1),
          ) as typeof nextTr;
        }
        directView.dispatch(nextTr);
        return true;
      } catch {
        // Fall through to nearest inline textblock fallback below.
      }
    }

    if (state.doc) {
      try {
        const safePos = Math.max(0, Math.min(to, state.doc.content.size));
        const nearSel = TextSelection.near(state.doc.resolve(safePos) as any, 1);
        if (nearSel.$from.parent.inlineContent) {
          const tr = state.tr.insertText(transcript, nearSel.from, nearSel.to);
          directView.dispatch(tr);
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }

  const tr = state.tr.insertText(transcript, from, to);
  directView.dispatch(tr);
  return true;
}

/**
 * Inserts a voice transcript at the current selection/caret of a ProseMirror `EditorView`
 * or a `.ProseMirror[contenteditable="true"]` / generic `contenteditable` element.
 */
export function insertTranscriptIntoEditable(
  target: HTMLElement | ProseMirrorViewLike,
  transcript: string,
  _mode: VoiceInputInsertMode = 'replace-selection',
  explicitView?: ProseMirrorViewLike | null,
): boolean {
  if (!transcript.trim()) {
    return false;
  }

  const directView =
    explicitView ??
    (isProseMirrorViewLike(target) ? target : resolveProseMirrorView(target));

  if (directView) {
    if (
      directView.isDestroyed
      || directView.editable === false
      || Boolean(directView.composing)
      || Boolean(directView.dom && composingEditableHosts.has(directView.dom))
    ) {
      return false;
    }
    if (directView.dom && !isEditableHostElement(directView.dom)) {
      return false;
    }
    if (directView.dom) {
      focusElement(directView.dom);
    }
    directView.focus?.();
    if (!insertTranscriptIntoProseMirrorView(directView, transcript)) {
      return false;
    }
    try {
      const scrollTr = directView.state.tr.scrollIntoView?.();
      if (scrollTr) {
        const metaTr = (scrollTr as { setMeta?: (k: string, v: unknown) => ProseMirrorTransactionLike }).setMeta?.('addToHistory', false) ?? scrollTr;
        directView.dispatch(metaTr);
      }
    } catch {
      // Ignore missing Range.getClientRects in headless DOM environments; text is already inserted.
    }
    return true;
  }

  if (isProseMirrorViewLike(target)) {
    return false;
  }

  const element = findEditableHost(target) ?? (isEditableHostElement(target) ? target : null);
  if (!element || composingEditableHosts.has(element)) {
    return false;
  }

  const isProseMirrorDom =
    element.classList.contains('ProseMirror') ||
    Boolean((element as unknown as { pmViewDesc?: unknown }).pmViewDesc);

  // Capture any live DOM selection inside `element` BEFORE `focus()` resets it to offset 0.
  captureSelectionRangeWithin(element);
  const preFocusSavedRange = savedRanges.get(element)?.cloneRange() ?? null;
  focusElement(element);
  if (!isProseMirrorDom && preFocusSavedRange && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const sel = window.getSelection();
    if (sel) {
      try {
        sel.removeAllRanges();
        sel.addRange(preFocusSavedRange);
      } catch {
        // Ignore selection restore error.
      }
    }
  }
  const activeRange = isProseMirrorDom ? null : (preFocusSavedRange ?? restoreSelectionRangeWithin(element));
  const beforeSnapshot = element.innerHTML;

  // 1. Standard cancelable `beforeinput` (`insertText`) notification
  const allowed = dispatchBeforeInputInsertText(element, transcript);
  if (!allowed) {
    return element.innerHTML !== beforeSnapshot;
  }
  if (element.innerHTML !== beforeSnapshot) {
    captureSelectionRangeWithin(element);
    return true;
  }

  // 2. ProseMirror DOM without exposed JS EditorView handle: dispatch plain-text paste
  //    which ProseMirror's editHandlers.paste translates directly into `tr.replaceSelection`
  //    at `view.state.selection` (works identically in Chromium, WebKit, and jsdom).
  if (isProseMirrorDom && dispatchProseMirrorPlainTextPaste(element, transcript)) {
    captureSelectionRangeWithin(element);
    return true;
  }

  // 3. Native browser `document.execCommand('insertText')` path when supported
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    try {
      const execSnapshot = element.innerHTML;
      const applied = document.execCommand('insertText', false, transcript);
      if (applied && element.innerHTML !== execSnapshot) {
        captureSelectionRangeWithin(element);
        return true;
      }
    } catch {
      // Fall back to DOM Range insertion below.
    }
  }

  // 4. Generic `contenteditable` DOM Range fallback
  const range = activeRange ?? restoreSelectionRangeWithin(element);
  if (!range || typeof document === 'undefined') {
    return false;
  }
  range.deleteContents();
  const textNode = document.createTextNode(transcript);
  range.insertNode(textNode);
  range.setStartAfter(textNode);
  range.collapse(true);
  if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const sel = window.getSelection();
    if (sel) {
      try {
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {
        // Ignore selection API failure.
      }
    }
  }
  savedRanges.set(element, range.cloneRange());
  element.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

function insertIntoNativeTextControl(
  control: HTMLTextAreaElement | HTMLInputElement,
  transcript: string,
  mode: VoiceInputInsertMode,
): boolean {
  const value = control.value;
  const selectionStart = control.selectionStart ?? value.length;
  const selectionEnd = control.selectionEnd ?? value.length;
  const result = applyTranscriptInsertion({
    value,
    transcript,
    selectionStart,
    selectionEnd,
    mode,
  });
  if (!result.changed) return false;

  const proto =
    control instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (nativeSetter) {
    nativeSetter.call(control, result.nextValue);
  } else {
    control.value = result.nextValue;
  }
  focusElement(control);
  try {
    control.setSelectionRange(result.nextSelectionStart, result.nextSelectionEnd);
  } catch {
    // Some input types do not support setSelectionRange.
  }
  control.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

class VoiceInputTargetRegistry {
  private readonly targets = new Map<string, VoiceInputTarget>();
  // 同一编辑器在录音前后须返回同一目标，不同编辑器可能共享通用 id。
  private readonly domTargets = new WeakMap<HTMLElement, VoiceInputTarget>();
  private activeTargetId: string | null = null;
  private focusAtActivation: Element | null = null;
  private lastFocusedDomTarget: HTMLElement | null = null;
  private lastFocusKind: 'registered' | 'dom' = 'registered';
  private domTrackingInstalled = false;

  constructor() {
    this.ensureDomTracking();
  }

  private ensureDomTracking(): void {
    if (this.domTrackingInstalled || typeof document === 'undefined') return;
    this.domTrackingInstalled = true;

    const handleFocusOrPointer = (event: Event) => {
      const node = event.target instanceof Node ? event.target : null;
      if (!node) return;
      const registeredOwner = this.findRegisteredOwner(node);
      if (registeredOwner) {
        this.focusAtActivation = null;
        this.activeTargetId = registeredOwner.id;
        this.lastFocusKind = 'registered';
        return;
      }
      const editableHost = findEditableHost(node);
      if (editableHost) {
        this.focusAtActivation = null;
        this.lastFocusedDomTarget = editableHost;
        this.lastFocusKind = 'dom';
        captureSelectionRangeWithin(editableHost);
        return;
      }
      if (isEditableTextControl(node)) {
        this.focusAtActivation = null;
        this.lastFocusedDomTarget = node;
        this.lastFocusKind = 'dom';
      }
    };

    const handleSelectionChange = () => {
      if (this.lastFocusKind !== 'dom' || !this.lastFocusedDomTarget) return;
      if (!this.lastFocusedDomTarget.isConnected) return;
      if (
        !(this.lastFocusedDomTarget instanceof HTMLTextAreaElement) &&
        !(this.lastFocusedDomTarget instanceof HTMLInputElement)
      ) {
        captureSelectionRangeWithin(this.lastFocusedDomTarget);
      }
    };

    const handleCompositionStart = (event: Event) => {
      const node = event.target instanceof Node ? event.target : null;
      const editableHost = isEditableTextControl(node) ? node : findEditableHost(node);
      if (editableHost) {
        composingEditableHosts.add(editableHost);
      }
    };

    const handleCompositionEnd = (event: Event) => {
      const node = event.target instanceof Node ? event.target : null;
      const editableHost = node instanceof HTMLElement && composingEditableHosts.has(node)
        ? node : findEditableHost(node);
      if (editableHost) {
        composingEditableHosts.delete(editableHost);
      }
    };

    if (
      Reflect.ownKeys(eventRegistryModule).includes('registerEventEntries') &&
      typeof eventRegistryModule.registerEventEntries === 'function'
    ) {
      eventRegistryModule.registerEventEntries([
        { target: 'document', type: 'focusin', listener: handleFocusOrPointer, options: true },
        { target: 'document', type: 'pointerdown', listener: handleFocusOrPointer, options: true },
        { target: 'document', type: 'selectionchange', listener: handleSelectionChange, options: true },
        { target: 'document', type: 'compositionstart', listener: handleCompositionStart, options: true },
        { target: 'document', type: 'compositionend', listener: handleCompositionEnd, options: true },
      ]);
    }
  }

  private findRegisteredOwner(node: Node | null): VoiceInputTarget | null {
    if (!node) return null;
    for (const target of this.targets.values()) {
      if (target.ownsNode?.(node)) {
        return target;
      }
    }
    return null;
  }

  private buildDynamicDomTarget(element: HTMLElement): VoiceInputTarget {
    const existing = this.domTargets.get(element);
    if (existing) return existing;
    const target: VoiceInputTarget = {
      id: element.classList.contains('ProseMirror')
        ? 'prosemirror-active-editor'
        : 'dom-active-editable',
      ownsNode: (node) => Boolean(node && (node === element || element.contains(node))),
      captureDraftGuard: () => {
        const view = resolveProseMirrorView(element);
        const unchanged = captureDomDraftGuard(element, view);
        return () => resolveProseMirrorView(element) === view && unchanged();
      },
      insertTranscript: (text, mode) => {
        if (isEditableTextControl(element)) {
          return insertIntoNativeTextControl(element, text, mode);
        }
        return insertTranscriptIntoEditable(element, text, mode);
      },
    };
    this.domTargets.set(element, target);
    return target;
  }

  registerTarget(target: VoiceInputTarget): void {
    this.ensureDomTracking();
    this.targets.set(target.id, target);
    if (!this.activeTargetId) {
      this.activeTargetId = target.id;
    }
  }

  unregisterTarget(targetId: string): void {
    this.targets.delete(targetId);
    if (this.activeTargetId === targetId) {
      this.activeTargetId = this.targets.keys().next().value ?? null;
    }
  }

  setActiveTarget(targetId: string): void {
    if (this.targets.has(targetId)) {
      this.activeTargetId = targetId;
      this.lastFocusKind = 'registered';
      // Tapping a microphone in another pane may leave the old editor focused
      // on WebKit. The explicit control owns this press until focus changes.
      this.focusAtActivation = typeof document !== 'undefined' ? document.activeElement : null;
    }
  }

  getActiveTarget(): VoiceInputTarget | null {
    this.ensureDomTracking();

    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement &&
      document.activeElement !== this.focusAtActivation) {
      const activeEl = document.activeElement;
      const registeredOwner = this.findRegisteredOwner(activeEl);
      if (registeredOwner) {
        return registeredOwner;
      }
      const editableHost = findEditableHost(activeEl);
      if (editableHost) {
        this.lastFocusedDomTarget = editableHost;
        this.lastFocusKind = 'dom';
        captureSelectionRangeWithin(editableHost);
        return this.buildDynamicDomTarget(editableHost);
      }
      if (isEditableTextControl(activeEl)) {
        this.lastFocusedDomTarget = activeEl;
        this.lastFocusKind = 'dom';
        return this.buildDynamicDomTarget(activeEl);
      }
    }

    if (
      this.lastFocusKind === 'dom' &&
      this.lastFocusedDomTarget &&
      this.lastFocusedDomTarget.isConnected &&
      (isEditableHostElement(this.lastFocusedDomTarget) || isEditableTextControl(this.lastFocusedDomTarget))
    ) {
      return this.buildDynamicDomTarget(this.lastFocusedDomTarget);
    }

    if (!this.activeTargetId) {
      return null;
    }
    return this.targets.get(this.activeTargetId) ?? null;
  }
}

export const voiceInputTargetRegistry = new VoiceInputTargetRegistry();

export function createTextareaVoiceInputTarget(options: {
  id: string;
  getTextarea: () => HTMLTextAreaElement | null;
  getValue: () => string;
  isDisabled?: () => boolean;
  setValue: (value: string) => void;
  afterInsert?: () => void;
}): VoiceInputTarget {
  return {
    id: options.id,
    isAvailable: () => {
      const textarea = options.getTextarea();
      return Boolean(textarea?.isConnected && isEditableTextControl(textarea) && !options.isDisabled?.() &&
        !textarea.closest('[hidden], [inert], [aria-hidden="true"]'));
    },
    captureDraftGuard: () => {
      const textarea = options.getTextarea();
      const value = options.getValue();
      const unchanged = captureDomDraftGuard(textarea);
      return () => options.getTextarea() === textarea && options.getValue() === value && unchanged();
    },
    ownsNode: (node) => {
      const textarea = options.getTextarea();
      if (!textarea || !node || typeof Node === 'undefined') {
        return false;
      }

      return node === textarea || textarea.contains(node);
    },
    insertTranscript: async (text, mode) => {
      const textarea = options.getTextarea();
      const value = options.getValue();
      const selectionStart = textarea?.selectionStart ?? value.length;
      const selectionEnd = textarea?.selectionEnd ?? value.length;
      const result = applyTranscriptInsertion({
        value,
        transcript: text,
        selectionStart,
        selectionEnd,
        mode,
      });

      if (!result.changed) {
        return false;
      }

      options.setValue(result.nextValue);

      requestAnimationFrame(() => {
        const liveTextarea = options.getTextarea();
        if (!liveTextarea?.isConnected || liveTextarea !== textarea || liveTextarea.value !== result.nextValue) {
          return;
        }
        focusElement(liveTextarea);
        liveTextarea.setSelectionRange(result.nextSelectionStart, result.nextSelectionEnd);
        options.afterInsert?.();
      });

      return true;
    },
  };
}

export function createProseMirrorVoiceInputTarget(options: {
  id: string;
  getElement?: () => HTMLElement | null;
  getView?: () => ProseMirrorViewLike | null;
  afterInsert?: () => void;
}): VoiceInputTarget {
  const resolveDom = (): HTMLElement | null => {
    const explicitEl = options.getElement?.() ?? null;
    if (explicitEl) return explicitEl;
    const view = options.getView?.() ?? null;
    return view?.dom ?? null;
  };

  return {
    id: options.id,
    captureDraftGuard: () => {
      const dom = resolveDom();
      const view = options.getView?.() ?? resolveProseMirrorView(dom);
      const unchanged = captureDomDraftGuard(dom, view);
      return () => resolveDom() === dom &&
        (options.getView?.() ?? resolveProseMirrorView(dom)) === view && unchanged();
    },
    ownsNode: (node) => {
      const dom = resolveDom();
      if (!dom || !node || typeof Node === 'undefined') {
        return false;
      }
      return node === dom || dom.contains(node);
    },
    insertTranscript: async (text, mode) => {
      const view = options.getView?.() ?? null;
      const dom = resolveDom();
      const target = view ?? dom;
      if (!target) {
        return false;
      }
      const inserted = insertTranscriptIntoEditable(target, text, mode, view);
      if (inserted) {
        options.afterInsert?.();
      }
      return inserted;
    },
  };
}
