import React, { useState, useRef, useEffect, useCallback, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, MagnifyingGlass, X, CaretUp, CaretDown, CaretRight, SlidersHorizontal } from '@phosphor-icons/react';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { Input } from '@/components/ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import type { CrepeEditorApi } from '@/components/crepe/types';
import { editorViewCtx } from '@milkdown/kit/core';
import { undo as pmUndo } from '@milkdown/prose/history';
import type { EditorView } from '@milkdown/prose/view';
import type { Node as ProseNode } from '@milkdown/prose/model';
import type { FullDocumentSearchApi, FullDocumentSnapshot } from '../fullDocument';
import { noteSearchContext } from '@/shared/notes/noteSearchText';
import type { NotesFindMatch } from '@/events/notesFindQuery';
import { revealToggleAtPosition } from '@/components/crepe/plugins/toggle/view';
import { revealCalloutsAtPosition } from '@/components/crepe/plugins/callout/view';
import {
  setSearchHighlight,
  collectSearchMatches,
  collectSearchMatchesAsync,
  replaceAllSearchMatches,
  isCompleteSearchMatch,
  compileSearchRegex,
  type SearchMatch,
  type SearchOptions,
} from '@/components/crepe/plugins/searchHighlight';
import './FindReplacePanel.css';

export interface FindReplacePanelProps {
  editorApi: CrepeEditorApi | null;
  onRevealMatch?: (target: HTMLElement) => boolean;
  onClose: () => void;
  className?: string;
  /** 只读 / 阅读模式：保留查找，禁用替换 */
  readOnly?: boolean;
  initialQuery?: string;
  initialMatch?: NotesFindMatch;
  readFirst?: boolean;
  /**
   * 外部重新聚焦信号：值变化（如自增计数）时把焦点拉回查找输入框并全选。
   * 宿主在面板已打开时再次收到 Cmd/Ctrl+F 可用此 prop 恢复 VS Code 式聚焦行为。
   */
  focusSignal?: number;
  hideCloseButton?: boolean;
}

/** 退场过渡时长，与 --dropdown-close-dur（150ms）对齐；含少量缓冲防止过早卸载 */
const EXIT_FALLBACK_MS = 180;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Markdown 序号可能因链接地址、标记和未保存编辑偏移。优先定位相同的段内上下文。 */
function resolvePreviewMatch(doc: ProseNode, matches: SearchMatch[], preview: NotesFindMatch, query: string): number {
  if (!matches.length) return -1;
  const visible = preview.rendered ? preview : noteSearchContext(preview.before, preview.after);
  if (!visible) return -1;
  // Compare inside the current paragraph, tolerating whitespace changes but
  // never treating an old ordinal as proof when multiple contexts agree.
  const fold = (text: string) => text.replace(/\s+/gu, ' ');
  const left = fold(visible.before);
  const right = fold(visible.after);
  let found = -1;
  for (const [index, { from, to }] of matches.entries()) {
    const $from = doc.resolve(from);
    // A standalone heading or link must cover the whole visible block. Even a
    // partial match inside [[Title#Heading]] spans the entire ProseMirror atom.
    if (!left.trim() && !right.trim()) {
      if (from !== $from.start() || to !== $from.end() || !isCompleteSearchMatch(doc, matches[index], query)) continue;
      if (found !== -1) return -1;
      found = index;
      continue;
    }
    const before = doc.textBetween(Math.max($from.start(), from - left.length * 2), from);
    const after = doc.textBetween(to, Math.min($from.end(), to + right.length * 2));
    if (!fold(before).endsWith(left) || !fold(after).startsWith(right)) continue;
    if (found !== -1) return -1;
    found = index;
  }
  return found;
}

export const FindReplacePanel: React.FC<FindReplacePanelProps> = ({
  editorApi,
  onClose,
  className,
  readOnly = false,
  initialQuery = '',
  initialMatch,
  readFirst = false,
  onRevealMatch,
  focusSignal,
  hideCloseButton = false,
}) => {
  const { t } = useTranslation(['notes', 'common']);
  const [findText, setFindText] = useState(initialQuery);
  const [replaceText, setReplaceText] = useState('');
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [isReplaceMode, setIsReplaceMode] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [matchCount, setMatchCount] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isClosing, setIsClosing] = useState(false);
  const replacedDocRef = useRef<ProseNode | null>(null);
  const [replaceFeedback, setReplaceFeedback] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const busy = searching || replacing;
  const [previewChanged, setPreviewChanged] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [documentTick, setDocumentTick] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const resultsRef = useRef<{ doc: ProseNode; matches: SearchMatch[]; baseline?: FullDocumentSnapshot } | null>(null);
  const restoreFoldsRef = useRef<() => void>(() => {});
  const replacingRef = useRef<symbol | null>(null);
  const composingRef = useRef(false);
  const afterReplacementRef = useRef<number | null>(null);

  const findInputRef = useRef<HTMLInputElement>(null);
  const scopeHintId = useId();
  const replaceRowId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  /**
   * 上一次活跃匹配的文档位置锚点。查询词 / 选项变化导致 effect 重跑时，
   * 用它把活跃匹配保持在原位置附近，而不是每次都跳回第一条。
   */
  const lastActiveFromRef = useRef<number | null>(null);
  const pendingMatch = useRef(initialMatch);

  /**
   * C5：本面板是否拥有全局输入所有权。隐藏/保活的标签实例、非活动分屏
   * 不应消费 F3 / Cmd-Ctrl+F / Android 返回键；仅当前可见且激活的 pane 响应。
   */
  const ownsGlobalInput = useCallback((): boolean => {
    const el = rootRef.current;
    if (!el?.isConnected) return false;
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    if (window.getComputedStyle(el).visibility === 'hidden') {
      return false;
    }
    const pane = el.closest('[data-notes-pane]');
    if (pane && pane.getAttribute('data-focused') === 'false') return false;
    return true;
  }, []);

  // Focus input on mount
  useEffect(() => {
    if (readFirst || !ownsGlobalInput()) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [readFirst, ownsGlobalInput]);

  // 外部触发重新聚焦（面板已开时宿主再次 Cmd/Ctrl+F）
  useEffect(() => {
    if (focusSignal === undefined || !ownsGlobalInput()) return;
    const input = findInputRef.current;
    input?.focus();
    input?.select();
  }, [focusSignal, ownsGlobalInput]);

  useEffect(() => {
    pendingMatch.current = initialMatch;
    setPreviewChanged(false);
    setFindText(initialQuery);
    if (initialMatch) {
      setCaseSensitive(false);
      setWholeWord(false);
      setUseRegex(false);
    }
  }, [initialQuery, initialMatch]);

  // A pending persistence result belongs to the editor that applied it.
  useEffect(() => {
    setReplacing(false);
    setReplaceFeedback(null);
    setSearchError(null);
    lastActiveFromRef.current = null;
    afterReplacementRef.current = null;
    return () => {
      replacingRef.current = null;
      replacedDocRef.current = null;
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    };
  }, [editorApi]);

  // 进入只读时收起替换区
  useEffect(() => {
    if (readOnly) setIsReplaceMode(false);
  }, [readOnly]);

  const requestClose = useCallback(() => {
    abortRef.current?.abort();
    if (closeTimerRef.current !== null) return;
    if (prefersReducedMotion()) {
      onClose();
      return;
    }
    // An inert field can keep keyboard focus until the next frame, swallowing
    // a shortcut pressed immediately after Escape.
    const active = document.activeElement;
    if (active instanceof HTMLElement && rootRef.current?.contains(active)) active.blur();
    setIsClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, EXIT_FALLBACK_MS);
  }, [onClose]);

  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // Android 物理返回键：优先收起查找替换面板，防止穿透退出当前笔记
  useEffect(() => {
    if (isClosing) return;
    return registerBackHandler(() => {
      if (!ownsGlobalInput()) return false;
      requestCloseRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isClosing, ownsGlobalInput]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

  const showReplaceFeedback = useCallback((count: number) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    setReplaceFeedback(
      t('notes:findReplace.replaceMany', { count, defaultValue: 'Replaced {{count}} occurrences' }),
    );
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      replacedDocRef.current = null;
      setReplaceFeedback(null);
    }, 6000);
  }, [t]);

  /** 获取底层 ProseMirror EditorView */
  const getView = useCallback((): EditorView | null => {
    const crepe = editorApi?.getCrepe();
    if (!crepe) return null;
    let view: EditorView | null = null;
    try {
      crepe.editor.action((ctx) => {
        const current = ctx.get(editorViewCtx);
        if (!current.isDestroyed) view = current;
      });
    } catch {
      return null;
    }
    return view;
  }, [editorApi]);

  /** Navigation only reuses matches from the exact document searched. */
  const syncHighlight = useCallback((
    query: string,
    activeIndex: number,
    options: SearchOptions = {},
  ): SearchMatch[] => {
    const view = getView();
    if (!view) return [];
    const result = resultsRef.current;
    const matches = result?.doc === view.state.doc ? result.matches : [];
    const clamped = matches.length === 0 ? 0 : ((activeIndex % matches.length) + matches.length) % matches.length;
    setSearchHighlight(view, {
      query,
      activeIndex: clamped,
      caseSensitive: options.caseSensitive ?? false,
      wholeWord: options.wholeWord ?? false,
      useRegex: options.useRegex ?? false,
      matches,
    });
    setMatchCount(matches.length);
    setCurrentIndex(clamped);
    lastActiveFromRef.current = matches[clamped]?.from ?? lastActiveFromRef.current;
    return matches;
  }, [getView]);

  /** 滚动当前匹配到视口中央（不抢输入框焦点） */
  const scrollToMatch = useCallback((match: SearchMatch | undefined) => {
    restoreFoldsRef.current();
    restoreFoldsRef.current = () => {};
    if (!match) return;
    const view = getView();
    if (!view) return;
    try {
      const domInfo = view.domAtPos(match.from);
      const el = domInfo.node instanceof HTMLElement
        ? domInfo.node
        : domInfo.node.parentElement;
      const releaseToggle = revealToggleAtPosition(view, match.from);
      const releaseCallouts = revealCalloutsAtPosition(view, match.from);
      restoreFoldsRef.current = () => { releaseCallouts(); releaseToggle(); };
      const target = view.dom?.querySelector<HTMLElement>('.notes-search-match--active') ?? el;
      if (target && onRevealMatch?.(target)) return;
      target?.scrollIntoView({
        block: 'center',
        behavior: prefersReducedMotion() ? 'instant' : 'smooth',
      });
    } catch {
      // 位置失效时忽略（文档可能正被编辑）
    }
  }, [getView, onRevealMatch]);

  // 正则模式下查询是否为非法表达式（面板显示"无效正则"而非"无匹配"）
  const regexInvalid =
    useRegex && findText.length > 0 && compileSearchRegex(findText, caseSensitive) === null;
  useEffect(() => { setSearchError(null); }, [findText, caseSensitive, wholeWord, useRegex]);

  // Search the live draft, including the tail. Cancel terminates regex workers.
  useEffect(() => {
    const options: SearchOptions = { caseSensitive, wholeWord, useRegex };
    const controller = new AbortController();
    abortRef.current = controller;
    resultsRef.current = null;
    setMatchCount(0);
    syncHighlight('', 0);
    scrollToMatch(undefined);
    const run = async () => {
      const api = editorApi as FullDocumentSearchApi | null;
      if (!api || !findText || regexInvalid || isClosing) { setSearching(false); return; }
      setSearching(true);
      if (api.isDocumentWindowed?.()) {
        if (!api.materializeFullDocument) throw new Error('full_document_unavailable');
        await api.materializeFullDocument(controller.signal);
      }
      if (controller.signal.aborted) return;
      const view = getView();
      if (!view) { setSearching(false); return; }
      const doc = view.state.doc;
      const baseline = api.getFullDocument?.();
      const matches = useRegex
        ? await collectSearchMatchesAsync(doc, findText, options, controller.signal)
        : collectSearchMatches(doc, findText, options);
      if (controller.signal.aborted || view.state.doc !== doc) return;
      resultsRef.current = { doc, matches, baseline };
      const afterReplacement = afterReplacementRef.current;
      afterReplacementRef.current = null;
      const anchor = afterReplacement ?? lastActiveFromRef.current;
      const nearest = anchor === null ? 0 : matches.findIndex((m) => m.from >= anchor);
      const preview = pendingMatch.current;
      const usePreview = preview && findText === initialQuery && !useRegex && !wholeWord && !caseSensitive;
      const resolved = usePreview ? resolvePreviewMatch(doc, matches, preview, findText) : undefined;
      if (resolved !== undefined) setPreviewChanged(resolved < 0);
      else if (findText !== initialQuery) setPreviewChanged(false);
      const index = resolved !== undefined ? Math.max(0, resolved)
        : nearest >= 0 ? nearest : afterReplacement !== null ? 0 : Math.max(0, matches.length - 1);
      if (usePreview && matches.length > 0) pendingMatch.current = undefined;
      syncHighlight(findText, index, options);
      scrollToMatch(matches[index]);
      setSearching(false);
    };
    void run().catch((error) => {
      if (controller.signal.aborted) return;
      setSearching(false);
      setSearchError(getErrorMessage(error));
    });
    return () => controller.abort();
  }, [findText, caseSensitive, wholeWord, useRegex, getView, syncHighlight, scrollToMatch,
    documentTick, editorApi, regexInvalid, initialMatch, initialQuery, isClosing]);

  useEffect(() => {
    const view = getView();
    if (!view) return;
    const clearStaleReplacement = () => {
      if (!replacedDocRef.current || view.state.doc === replacedDocRef.current) return;
      replacedDocRef.current = null;
      setReplaceFeedback(null);
    };
    const onChange = () => {
      clearStaleReplacement();
      resultsRef.current = null;
      if (!replacingRef.current) setDocumentTick((tick) => tick + 1);
    };
    view.dom?.addEventListener('input', clearStaleReplacement);
    view.dom?.addEventListener('notes-search-document-changed', onChange);
    const scrollParents: Array<{ el: HTMLElement; top: number; left: number }> = [];
    let parent = view.dom?.parentElement;
    while (parent) {
      if (parent.scrollHeight > parent.clientHeight) scrollParents.push({ el: parent, top: parent.scrollTop, left: parent.scrollLeft });
      parent = parent.parentElement;
    }
    return () => {
      view.dom?.removeEventListener('input', clearStaleReplacement);
      view.dom?.removeEventListener('notes-search-document-changed', onChange);
      restoreFoldsRef.current();
      // Search never changes PM selection; replacement mappings preserve it.
      if (!readFirst) {
        for (const { el, top, left } of scrollParents) {
          el.scrollTop = top;
          el.scrollLeft = left;
        }
      }
    };
  }, [getView, readFirst]);

  // 卸载时清除高亮
  useEffect(() => {
    return () => {
      const view = getView();
      if (view) {
        setSearchHighlight(view, { query: '' });
      }
    };
  }, [getView]);

  const navigate = useCallback((direction: 1 | -1) => {
    if (!findText || busy) return;
    const view = getView();
    if (!view) return;
    const options: SearchOptions = { caseSensitive, wholeWord, useRegex };
    const result = resultsRef.current;
    const matches = result?.doc === view.state.doc ? result.matches : [];
    if (matches.length === 0) return;
    setSearchError(error => error === 'partial_inline_match' ? null : error);
    const next = ((currentIndex + direction) % matches.length + matches.length) % matches.length;
    syncHighlight(findText, next, options);
    scrollToMatch(matches[next]);
  }, [findText, caseSensitive, wholeWord, useRegex, currentIndex, getView, syncHighlight, scrollToMatch, busy]);

  // F3 / Shift+F3 全局导航；面板已开时 Cmd/Ctrl+F 重新聚焦查找框（VS Code 行为）
  // The search and replacement inputs own their native undo history.
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isClosing || composingRef.current || isComposingKeyEvent(e)) return;
      if (!ownsGlobalInput()) return;
      if (e.key === 'F3') {
        e.preventDefault();
        navigate(e.shiftKey ? -1 : 1);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        const input = findInputRef.current;
        input?.focus();
        input?.select();
        return;
      }
    };
    return registerEventEntries([
      { target: 'document', type: 'keydown', listener: handleGlobalKeyDown as EventListener, options: true },
    ]);
  }, [navigate, ownsGlobalInput, isClosing]);

  const replaceDisabled = readOnly || isClosing || busy || !findText || regexInvalid || matchCount === 0;

  /** Apply only published results. A cancelled worker must never restart on Enter. */
  const replaceMatches = useCallback(async (all: boolean) => {
    if (replaceDisabled || replacingRef.current || composingRef.current) return;
    const view = getView();
    const api = editorApi as FullDocumentSearchApi | null;
    if (!view || !api?.applyFullDocumentTransaction) return;
    const operation = Symbol();
    const search = abortRef.current;
    replacingRef.current = operation;
    setReplacing(true);
    setSearchError(null);
    try {
      let result = resultsRef.current;
      if (!result || result.doc !== view.state.doc) {
        // A document Undo may precede the debounced search refresh. Replace All
        // can safely re-scan the complete draft synchronously for a literal.
        // A single hit needs a fresh, visible selection before it may be edited.
        if (!result || !all || useRegex || api.isDocumentWindowed?.() || search?.signal.aborted) {
          return;
        }
        const doc = view.state.doc;
        result = { doc, matches: collectSearchMatches(doc, findText, { caseSensitive, wholeWord }), baseline: api.getFullDocument?.() };
      }
      const matches = all ? result.matches : result.matches.slice(currentIndex, currentIndex + 1);
      if (!matches.length) return;
      const { doc, baseline } = result;
      if (!baseline) throw new Error('full_document_unavailable');
      if (matches.some(match => !isCompleteSearchMatch(doc, match, findText))) {
        throw new Error('partial_inline_match');
      }
      const transaction = replaceAllSearchMatches(view.state.tr, matches, replaceText);
      const pending = api.applyFullDocumentTransaction(transaction, baseline);
      // Dispatch is synchronous, including appendTransaction (e.g. a trailing paragraph).
      // Later edits during the save must invalidate this particular Undo action.
      const applied = view.state.doc;
      await pending;
      if (replacingRef.current !== operation || view.isDestroyed) return;
      if (view.state.doc === applied && applied !== result.doc && transaction.docChanged) {
        replacedDocRef.current = applied;
        if (!all && search && !search.signal.aborted) {
          afterReplacementRef.current = transaction.mapping.map(matches[0].to);
        }
        showReplaceFeedback(matches.length);
      }
    } catch (error) {
      if (replacingRef.current === operation) setSearchError(getErrorMessage(error));
    } finally {
      if (replacingRef.current === operation) {
        replacingRef.current = null;
        setReplacing(false);
        setDocumentTick(tick => tick + 1);
      }
    }
  }, [replaceDisabled, getView, editorApi, findText, currentIndex, replaceText, showReplaceFeedback, caseSensitive, wholeWord, useRegex]);
  const handleReplaceCurrent = useCallback(() => { void replaceMatches(false); }, [replaceMatches]);
  const handleReplaceAll = useCallback(() => { void replaceMatches(true); }, [replaceMatches]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented || composingRef.current || isComposingKeyEvent(e)) return;
    if (e.key === 'Enter') {
      // Enter / Shift+Enter 在匹配间正反向循环
      e.preventDefault();
      navigate(e.shiftKey ? -1 : 1);
    }
  };

  /** 替换输入框：Enter 替换当前，Cmd/Ctrl+Enter 全部替换 */
  const handleReplaceKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented || composingRef.current || isComposingKeyEvent(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) {
        handleReplaceAll();
      } else {
        handleReplaceCurrent();
      }
    }
  };

  // Searches are published only after the complete draft has been materialized.
  const scopeHint = t('notes:findReplace.scopeFullDraft', {
    defaultValue: '范围：当前笔记完整草稿；不跨段落或内嵌对象匹配。',
  });
  const panelLabel = t('notes:findReplace.panelLabel');
  const findLabel = t('notes:findReplace.findLabel');
  const replaceLabel = t('notes:findReplace.replaceLabel');
  const noMatchText = regexInvalid
    ? t('notes:editorV2.find_invalid_regex', { defaultValue: '无效正则表达式' })
    : t('notes:findReplace.noMatch', { defaultValue: '无匹配结果' });

  return (
    <div
      role="search"
      ref={rootRef}
      aria-label={panelLabel}
      aria-busy={busy}
      {...(isClosing ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => { composingRef.current = false; }}
      onBlur={() => { composingRef.current = false; }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || composingRef.current || isComposingKeyEvent(event) || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        requestClose();
      }}
      data-options={optionsOpen || undefined}
      data-state={isClosing ? 'closing' : 'open'}
      className={cn(
        'notes-find-replace relative z-40 flex w-full flex-shrink-0 flex-col overflow-hidden',
        'border-b border-border/60 bg-background',
        'shadow-[0_2px_8px_hsl(var(--shadow-base)/0.06)]',
        !isClosing && 'ui-drop-in',
        'transition-[opacity,transform] duration-150 ease-[var(--dropdown-ease,cubic-bezier(0.22,1,0.36,1))] motion-reduce:transition-none',
        isClosing && 'pointer-events-none -translate-y-1 opacity-0',
        className,
      )}
    >
      <div className="notes-find-replace__find-row flex items-center gap-1 px-2 py-1">
        <DsButton
          variant="ghost" size="sm" iconOnly
          className="notes-find-replace__settings"
          aria-label={t('notes:findReplace.options', '查找选项')}
          aria-expanded={optionsOpen}
          data-active={caseSensitive || wholeWord || useRegex || undefined}
          onClick={() => {
            if (optionsOpen) setIsReplaceMode(false);
            setOptionsOpen(!optionsOpen);
          }}
        >
          <SlidersHorizontal size={17} />
        </DsButton>
        {!readOnly ? (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className="notes-find-replace__toggle"
            onClick={() => setIsReplaceMode(!isReplaceMode)}
            title={isReplaceMode
              ? t('notes:findReplace.hideReplace')
              : t('notes:findReplace.showReplace')}
            aria-label={isReplaceMode
              ? t('notes:findReplace.hideReplace')
              : t('notes:findReplace.showReplace')}
            aria-expanded={isReplaceMode}
            aria-controls={isReplaceMode ? replaceRowId : undefined}
          >
            <CaretRight
              className={cn(
                'h-4 w-4 transition-transform duration-150 ease-[var(--dropdown-ease,cubic-bezier(0.22,1,0.36,1))] motion-reduce:transition-none',
                isReplaceMode && 'rotate-90',
              )}
            />
          </DsButton>
        ) : (
          <div className="notes-find-replace__toggle w-6 flex-shrink-0" aria-hidden="true" />
        )}

        <div className="notes-find-replace__input relative flex w-full min-w-0 max-w-[320px] items-center">
          <MagnifyingGlass className="absolute left-2 w-3.5 h-3.5 text-muted-foreground" />
          <Input
            ref={findInputRef}
            className={cn(
              'h-7 text-xs pl-7 bg-transparent border-none focus-visible:ring-1',
              '[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-base',
              !busy && !searchError && findText && (matchCount === 0 || regexInvalid) &&
                'focus-visible:ring-[hsl(var(--destructive)/0.45)]',
            )}
            placeholder={useRegex
              ? t('notes:editorV2.find_regex_placeholder', { defaultValue: '查找（正则）…' })
              : t('notes:findReplace.findPlaceholder')}
            aria-label={findLabel}
            aria-invalid={regexInvalid}
            aria-describedby={scopeHintId}
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </div>

        {(findText || replaceFeedback) && (!searchError || matchCount > 0) && (
          <span
            className={cn(
              'notes-find-replace__status px-1 text-xs tabular-nums',
              busy
                ? 'text-muted-foreground'
                : regexInvalid
                  ? 'text-[hsl(var(--destructive)/0.85)]'
                  : replaceFeedback
                    ? 'text-[hsl(var(--success))]'
                    : matchCount > 0
                      ? 'text-muted-foreground'
                      : 'text-[hsl(var(--destructive)/0.85)]',
            )}
            aria-live="polite"
            aria-atomic="true"
          >
            {busy ? (
              <span>{t('notes:findReplace.searchingFullDraft', { defaultValue: '正在处理全文…' })}</span>
            ) : regexInvalid ? (
              <span key="invalid-regex" className="inline-block ui-rise-in">{noMatchText}</span>
            ) : matchCount > 0 ? (
              <span key={`${currentIndex}-${matchCount}`} className="inline-block ui-rise-in">
                {`${currentIndex + 1}/${matchCount}`}
              </span>
            ) : (
              <span key="no-match" className="inline-block ui-rise-in" title={noMatchText} aria-label={noMatchText}>
                0/0
              </span>
            )}
          </span>
        )}

        {replaceFeedback && !readOnly && !optionsOpen && (
          <span role="status" className="notes-find-replace__summary px-2 text-xs text-success">{replaceFeedback}</span>
        )}
        {replaceFeedback && !readOnly && (
          <DsButton variant="ghost" size="sm" disabled={busy}
            aria-label={t('notes:findReplace.undoReplace')}
            className="notes-find-replace__undo" onClick={() => {
            const view = getView();
            if (view && view.state.doc === replacedDocRef.current) {
              pmUndo(view.state, view.dispatch);
              setDocumentTick((tick) => tick + 1);
            }
            replacedDocRef.current = null;
            setReplaceFeedback(null);
          }}>
            <ArrowCounterClockwise size={16} aria-hidden="true" />
            <span>{t('notes:findReplace.undoReplace')}</span>
          </DsButton>
        )}
        <div className="notes-find-replace__actions ml-auto flex flex-shrink-0 flex-wrap items-center gap-0.5">
          <div className="notes-find-replace__options flex items-center gap-0.5">
          {searching && !replacing && <DsButton variant="ghost" size="sm" onClick={() => {
            abortRef.current?.abort();
            setSearching(false);
            setSearchError('search_cancelled');
          }}>{t('common:cancel', { defaultValue: '取消' })}</DsButton>}
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className={cn('text-xs font-semibold', caseSensitive && 'bg-[var(--interactive-selected)] text-foreground')}
            onClick={() => setCaseSensitive((v) => !v)}
            title={t('notes:editor.case_sensitive')}
            aria-label={t('notes:editor.case_sensitive')}
            aria-pressed={caseSensitive}
          >
            Aa
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className={cn('text-xs font-semibold', wholeWord && 'bg-[var(--interactive-selected)] text-foreground')}
            onClick={() => setWholeWord((v) => !v)}
            title={t('notes:editor.whole_word')}
            aria-label={t('notes:editor.whole_word')}
            aria-pressed={wholeWord}
          >
            W
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className={cn(
              'font-mono text-xs font-semibold tracking-tight',
              useRegex && 'bg-[var(--interactive-selected)] text-foreground',
            )}
            onClick={() => setUseRegex((v) => !v)}
            title={t('notes:editorV2.use_regex', { defaultValue: '使用正则表达式' })}
            aria-label={t('notes:editorV2.use_regex', { defaultValue: '使用正则表达式' })}
            aria-pressed={useRegex}
          >
            .*
          </DsButton>
          </div>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => navigate(-1)}
            disabled={busy || regexInvalid || matchCount === 0}
            title={t('notes:findReplace.prev')}
            aria-label={t('notes:findReplace.prev')}
          >
            <CaretUp className="h-4 w-4" />
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => navigate(1)}
            disabled={busy || regexInvalid || matchCount === 0}
            title={t('notes:findReplace.next')}
            aria-label={t('notes:findReplace.next')}
          >
            <CaretDown className="h-4 w-4" />
          </DsButton>
        </div>
        {!hideCloseButton && (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className="notes-find-replace__close text-muted-foreground hover:text-foreground"
            onClick={requestClose}
            aria-label={t('common:close')}
          >
            <X className="h-4 w-4" />
          </DsButton>
        )}
      </div>

      {isReplaceMode && !readOnly && (
        <div id={replaceRowId} className="notes-find-replace__replace-row ui-rise-in flex items-center gap-1 px-2 pb-1">
          <div className="notes-find-replace__spacer w-6 flex-shrink-0" aria-hidden="true" />
          <div className="notes-find-replace__input relative flex w-full min-w-0 max-w-[320px] items-center">
            <Input
              className="h-7 text-xs pl-2 bg-transparent border-none focus-visible:ring-1 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-base"
              placeholder={t('notes:findReplace.replacePlaceholder')}
              aria-label={replaceLabel}
              aria-describedby={scopeHintId}
              value={replaceText}
              onChange={(e) => setReplaceText(e.target.value)}
              onKeyDown={handleReplaceKeyDown}
            />
          </div>
          <div className="notes-find-replace__replace-actions flex flex-shrink-0 flex-wrap items-center gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              className="px-2 text-xs ui-press"
              disabled={replaceDisabled}
              onClick={handleReplaceCurrent}
            >
              {t('notes:findReplace.replace')}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              className="px-2 text-xs ui-press"
              disabled={replaceDisabled}
              onClick={handleReplaceAll}
            >
              {t('notes:findReplace.replaceAll')}
            </DsButton>
          </div>
        </div>
      )}
      <p id={scopeHintId} className="notes-find-replace__scope px-3 pb-1 text-xs text-muted-foreground" aria-live="polite">
        {replaceFeedback ? <><span className="text-success">{replaceFeedback}</span><span className="sr-only">{scopeHint}</span></> : scopeHint}
      </p>
      {previewChanged && !searchError && matchCount > 0 && (
        <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">
          {t('notes:findReplace.previewChanged')}
        </p>
      )}
      {searchError && <p role="alert" className="px-3 pb-1 text-xs text-destructive [overflow-wrap:anywhere]">{t(`notes:findReplace.errors.${searchError}`, {
        defaultValue: searchError === 'search_timeout' ? '正则搜索超时，已终止。请简化表达式。'
          : searchError === 'search_cancelled' ? '已取消搜索。修改查询可重新搜索。'
          : searchError === 'search_worker_failed' ? '无法启动正则搜索，请重试。'
          : searchError === 'partial_inline_match' ? '匹配只包含链接名称的一部分。请查找完整名称，或逐项替换其他匹配。'
          : searchError === 'full_document_unavailable' ? '全文尚未就绪，请重试。' : searchError,
      })}</p>}
    </div>
  );
};
