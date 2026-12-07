import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, Eye, EyeSlash, Function as FunctionIcon, X } from '@phosphor-icons/react';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import '../styles/note-active-recall.css';

const BASE_RECALL_SELECTORS = [
  'mark',
  '.crepe-highlight-mark',
  '.crepe-preview-mark',
  '[data-inline-card]',
  '[data-cloze]',
  '.crepe-cloze-span',
  '.ds-inline-cloze',
  '.ds-inline-qa-answer',
] as const;

const MATH_RECALL_SELECTORS = [
  '.milkdown-latex-inline',
  '.milkdown-latex-block',
  '[data-type="math_inline"]',
  '[data-type="math_display"]',
  '.katex-display',
] as const;

interface OriginalAttrSnapshot {
  tabIndex: string | null;
  role: string | null;
  ariaPressed: string | null;
  ariaLabel: string | null;
}

export interface NoteActiveRecallBarProps {
  active: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  onExit: () => void;
  noteId?: string;
  defaultMaskMath?: boolean;
  hideCloseButton?: boolean;
  className?: string;
}

function collectRecallTargets(root: HTMLElement, maskMath: boolean): HTMLElement[] {
  const selector = [
    ...BASE_RECALL_SELECTORS,
    ...(maskMath ? MATH_RECALL_SELECTORS : []),
  ].join(', ');

  const rawList = Array.from(root.querySelectorAll<HTMLElement>(selector));
  const candidateSet = new Set<HTMLElement>(rawList);
  const filtered: HTMLElement[] = [];

  for (const el of rawList) {
    if (el.closest('[data-note-active-recall-bar]')) continue;
    if (!(el.textContent ?? '').trim() && el.children.length === 0) continue;

    // Skip inner elements when an ancestor is already in the recall target set
    let parent = el.parentElement;
    let hasMaskedAncestor = false;
    while (parent && parent !== root) {
      if (candidateSet.has(parent)) {
        hasMaskedAncestor = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (!hasMaskedAncestor) {
      filtered.push(el);
    }
  }

  return filtered;
}

export const NoteActiveRecallBar: React.FC<NoteActiveRecallBarProps> = ({
  active,
  containerRef,
  onExit,
  noteId,
  defaultMaskMath = false,
  hideCloseButton = false,
  className,
}) => {
  const { t } = useTranslation('notes');
  const [maskMath, setMaskMath] = useState(defaultMaskMath);
  const [totalCount, setTotalCount] = useState(0);
  const [revealedCount, setRevealedCount] = useState(0);

  const trackedElementsRef = useRef<Set<HTMLElement>>(new Set());
  const revealedElementsRef = useRef<WeakSet<HTMLElement>>(new WeakSet());
  const originalAttrsRef = useRef<WeakMap<HTMLElement, OriginalAttrSnapshot>>(new WeakMap());
  const isMutatingDomRef = useRef(false);

  const maskAriaLabel = t('activeRecall.maskedItemAria', {
    defaultValue: '遮挡内容，点击或按空格揭开自测',
  });

  const restoreElement = useCallback((el: HTMLElement) => {
    el.classList.remove('ds-recall-masked', 'ds-recall-revealed');
    const snapshot = originalAttrsRef.current.get(el);
    if (snapshot) {
      if (snapshot.tabIndex === null) el.removeAttribute('tabindex');
      else el.setAttribute('tabindex', snapshot.tabIndex);

      if (snapshot.role === null) el.removeAttribute('role');
      else el.setAttribute('role', snapshot.role);

      if (snapshot.ariaPressed === null) el.removeAttribute('aria-pressed');
      else el.setAttribute('aria-pressed', snapshot.ariaPressed);

      if (snapshot.ariaLabel === null) el.removeAttribute('aria-label');
      else el.setAttribute('aria-label', snapshot.ariaLabel);

      originalAttrsRef.current.delete(el);
    }
  }, []);

  const clearAllMasks = useCallback(() => {
    isMutatingDomRef.current = true;
    try {
      for (const el of trackedElementsRef.current) {
        restoreElement(el);
      }
      trackedElementsRef.current.clear();
      revealedElementsRef.current = new WeakSet();
      setTotalCount(0);
      setRevealedCount(0);
    } finally {
      isMutatingDomRef.current = false;
    }
  }, [restoreElement]);

  const syncDomMasks = useCallback(() => {
    const root = containerRef.current;
    if (!active || !root) {
      clearAllMasks();
      return;
    }

    isMutatingDomRef.current = true;
    try {
      const nextTargets = collectRecallTargets(root, maskMath);
      const nextSet = new Set(nextTargets);

      for (const prevEl of trackedElementsRef.current) {
        if (!nextSet.has(prevEl)) {
          restoreElement(prevEl);
        }
      }

      let revealed = 0;
      for (const el of nextTargets) {
        if (!originalAttrsRef.current.has(el)) {
          originalAttrsRef.current.set(el, {
            tabIndex: el.getAttribute('tabindex'),
            role: el.getAttribute('role'),
            ariaPressed: el.getAttribute('aria-pressed'),
            ariaLabel: el.getAttribute('aria-label'),
          });
        }

        const isRevealed = revealedElementsRef.current.has(el);
        if (isRevealed) revealed += 1;

        el.classList.add('ds-recall-masked');
        el.classList.toggle('ds-recall-revealed', isRevealed);
        if (!el.hasAttribute('tabindex')) {
          el.setAttribute('tabindex', '0');
        }
        if (!el.hasAttribute('role')) {
          el.setAttribute('role', 'button');
        }
        el.setAttribute('aria-pressed', isRevealed ? 'true' : 'false');
        if (!originalAttrsRef.current.get(el)?.ariaLabel) {
          el.setAttribute('aria-label', maskAriaLabel);
        }
      }

      trackedElementsRef.current = nextSet;
      setTotalCount(nextTargets.length);
      setRevealedCount(revealed);
    } finally {
      isMutatingDomRef.current = false;
    }
  }, [active, clearAllMasks, containerRef, maskAriaLabel, maskMath, restoreElement]);

  // Reset revealed items cleanly when switching notes
  const lastNoteIdRef = useRef(noteId);
  useEffect(() => {
    if (lastNoteIdRef.current !== noteId) {
      lastNoteIdRef.current = noteId;
      revealedElementsRef.current = new WeakSet();
    }
  }, [noteId]);

  // Sync masks whenever active, noteId, or maskMath changes without wiping revealed state
  useEffect(() => {
    if (!active) return;
    syncDomMasks();
  }, [active, noteId, syncDomMasks]);

  // Manage container attribute, MutationObserver, and full cleanup on exit/unmount
  const syncDomMasksRef = useRef(syncDomMasks);
  syncDomMasksRef.current = syncDomMasks;

  useEffect(() => {
    const root = containerRef.current;
    if (!active || !root) {
      clearAllMasks();
      return undefined;
    }

    root.setAttribute('data-ds-recall-active', 'true');
    syncDomMasksRef.current();

    // Re-sync on the next animation frame so sibling ProseMirror `setReadonly(true)` / decoration
    // updates that settle after mount cannot leave freshly recreated highlight spans unmasked.
    const initialSettleRafId = window.requestAnimationFrame(() => {
      syncDomMasksRef.current();
    });

    let rafId: number | null = null;
    const observer = new MutationObserver(() => {
      if (isMutatingDomRef.current) return;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncDomMasksRef.current();
      });
    });

    observer.observe(root, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(initialSettleRafId);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      root.removeAttribute('data-ds-recall-active');
      clearAllMasks();
    };
  }, [active, clearAllMasks, containerRef]);

  const toggleTargetElement = useCallback((targetEl: HTMLElement) => {
    if (!trackedElementsRef.current.has(targetEl)) return;
    isMutatingDomRef.current = true;
    try {
      const nextRevealed = !revealedElementsRef.current.has(targetEl);
      if (nextRevealed) {
        revealedElementsRef.current.add(targetEl);
      } else {
        revealedElementsRef.current.delete(targetEl);
      }
      targetEl.classList.toggle('ds-recall-revealed', nextRevealed);
      targetEl.setAttribute('aria-pressed', nextRevealed ? 'true' : 'false');

      let count = 0;
      for (const el of trackedElementsRef.current) {
        if (revealedElementsRef.current.has(el)) count += 1;
      }
      setRevealedCount(count);
    } finally {
      isMutatingDomRef.current = false;
    }
  }, []);

  // Capture-phase click & keyboard delegation inside container
  useEffect(() => {
    const root = containerRef.current;
    if (!active || !root) return undefined;

    const findTrackedAncestor = (node: EventTarget | null): HTMLElement | null => {
      if (!(node instanceof Element)) return null;
      const match = node.closest('.ds-recall-masked');
      return match instanceof HTMLElement && trackedElementsRef.current.has(match)
        ? match
        : null;
    };

    const handleClick = (event: MouseEvent) => {
      const masked = findTrackedAncestor(event.target);
      if (!masked) return;
      event.preventDefault();
      event.stopPropagation();
      toggleTargetElement(masked);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingKeyEvent(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onExit();
        return;
      }
      if (event.key === ' ' || event.key === 'Enter') {
        const masked = findTrackedAncestor(event.target);
        if (!masked) return;
        event.preventDefault();
        event.stopPropagation();
        toggleTargetElement(masked);
      }
    };

    root.addEventListener('click', handleClick, true);
    root.addEventListener('keydown', handleKeyDown, true);
    return () => {
      root.removeEventListener('click', handleClick, true);
      root.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [active, containerRef, onExit, toggleTargetElement]);

  useEffect(() => {
    if (!active) return undefined;
    return registerBackHandler(() => {
      onExit();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [active, onExit]);

  const handleRevealAll = useCallback(() => {
    isMutatingDomRef.current = true;
    try {
      for (const el of trackedElementsRef.current) {
        revealedElementsRef.current.add(el);
        el.classList.add('ds-recall-revealed');
        el.setAttribute('aria-pressed', 'true');
      }
      setRevealedCount(trackedElementsRef.current.size);
    } finally {
      isMutatingDomRef.current = false;
    }
  }, []);

  const handleResetAll = useCallback(() => {
    isMutatingDomRef.current = true;
    try {
      revealedElementsRef.current = new WeakSet();
      for (const el of trackedElementsRef.current) {
        el.classList.remove('ds-recall-revealed');
        el.setAttribute('aria-pressed', 'false');
      }
      setRevealedCount(0);
    } finally {
      isMutatingDomRef.current = false;
    }
  }, []);

  if (!active) return null;

  const allRevealed = totalCount > 0 && revealedCount === totalCount;

  return (
    <div
      role="region"
      aria-label={t('activeRecall.regionLabel', { defaultValue: '主动回忆背诵状态栏' })}
      data-note-active-recall-bar
      data-testid="note-active-recall-bar"
      className={cn('note-active-recall-bar', className)}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKeyEvent(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onExit();
        }
      }}
    >
      <div className="note-active-recall-row">
        <div className="note-active-recall-status" aria-live="polite" aria-atomic="true">
          {allRevealed ? (
            <Eye size={16} className="note-active-recall-icon" aria-hidden="true" />
          ) : (
            <EyeSlash size={16} className="note-active-recall-icon" aria-hidden="true" />
          )}
          <span className="note-active-recall-count" data-testid="note-active-recall-progress">
            {t('activeRecall.progress', {
              revealed: revealedCount,
              total: totalCount,
              defaultValue: '已回忆 {{revealed}} / {{total}} 处',
            })}
          </span>
          {totalCount === 0 && (
            <span className="note-active-recall-empty">
              {t('activeRecall.emptyHint', {
                defaultValue: '当前笔记暂无高亮或挖空项，可开启公式遮挡',
              })}
            </span>
          )}
        </div>

        <div className="note-active-recall-actions">
          <DsButton
            variant="ghost"
            size="sm"
            aria-pressed={maskMath}
            className={cn(maskMath && 'note-active-recall-toggle-on')}
            onClick={() => setMaskMath((prev) => !prev)}
          >
            <FunctionIcon size={14} aria-hidden="true" />
            {t('activeRecall.maskMath', { defaultValue: '遮挡公式' })}
          </DsButton>

          <DsButton
            variant="ghost"
            size="sm"
            disabled={totalCount === 0 || allRevealed}
            onClick={() => handleRevealAll()}
          >
            <Eye size={14} aria-hidden="true" />
            {t('activeRecall.revealAll', { defaultValue: '全部揭开' })}
          </DsButton>

          <DsButton
            variant="ghost"
            size="sm"
            disabled={revealedCount === 0}
            onClick={() => handleResetAll()}
          >
            <ArrowCounterClockwise size={14} aria-hidden="true" />
            {t('activeRecall.resetAll', { defaultValue: '全部重置' })}
          </DsButton>

          {!hideCloseButton && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => onExit()}
            >
              <X size={14} aria-hidden="true" />
              {t('activeRecall.exit', { defaultValue: '退出背诵' })}
            </DsButton>
          )}
        </div>
      </div>
    </div>
  );
};

export default NoteActiveRecallBar;
