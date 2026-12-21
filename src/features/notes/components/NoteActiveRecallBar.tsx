import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, CaretDown, CaretUp, Eye, EyeSlash, Function as FunctionIcon, X } from '@phosphor-icons/react';
import { BACK_PRIORITY, registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { collectRecallTargets, RecallMasks, type RecallTarget } from './noteActiveRecallTargets';
import '../styles/note-active-recall.css';

export interface NoteActiveRecallBarProps {
  active: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  onExit: () => void;
  noteId?: string;
  defaultMaskMath?: boolean;
  hideCloseButton?: boolean;
  className?: string;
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

  const barRef = useRef<HTMLDivElement>(null);
  const targetsRef = useRef<RecallTarget[]>([]);
  const byElementRef = useRef(new Map<HTMLElement, RecallTarget>());
  const masks = useRef(new RecallMasks());
  const currentRef = useRef<HTMLElement | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [currentRevealed, setCurrentRevealed] = useState(false);

  const maskAriaLabel = t('activeRecall.maskedItemAria', {
    defaultValue: '遮挡内容，点击或按空格揭开自测',
  });

  const rememberCurrent = useCallback((target?: RecallTarget) => {
    currentRef.current = target?.parts[0] ?? null;
    setCurrentIndex(target ? targetsRef.current.indexOf(target) : 0);
    setCurrentRevealed((target ?? targetsRef.current[0])?.revealed ?? false);
  }, []);

  const syncDomMasks = useCallback(() => {
    const root = containerRef.current;
    if (!active || !root) return;
    masks.current.syncEditors(root);
    const targets = collectRecallTargets(root, maskMath);
    const next = new Map<HTMLElement, RecallTarget>();
    let revealed = 0;
    for (const target of targets) {
      const previous = byElementRef.current.get(target.parts[0]);
      // PM can reuse the same span while replacing its text in place.
      const retain = previous?.revealed === true && previous.group === target.group && previous.answer === target.answer;
      if (retain) revealed++;
      masks.current.apply(target, retain, maskAriaLabel);
      for (const el of target.parts) next.set(el, target);
    }
    masks.current.restoreExcept(next);
    targetsRef.current = targets;
    byElementRef.current = next;
    rememberCurrent(currentRef.current ? next.get(currentRef.current) : undefined);
    setTotalCount(targets.length);
    setRevealedCount(revealed);
  }, [active, containerRef, maskAriaLabel, maskMath, rememberCurrent]);

  // Restore before a reused editor surface receives another note. The sibling
  // containing the editor can attach its ref after this bar's layout effects.
  useLayoutEffect(() => {
    if (!active) return;
    const session = masks.current;
    return () => {
      session.restoreExcept();
      byElementRef.current.clear();
      targetsRef.current = [];
      currentRef.current = null;
    };
  }, [active, containerRef, noteId]);

  useLayoutEffect(() => {
    if (active) syncDomMasks();
  }, [active, noteId, syncDomMasks]);

  const syncDomMasksRef = useRef(syncDomMasks);
  syncDomMasksRef.current = syncDomMasks;

  useEffect(() => {
    const root = containerRef.current;
    if (!active || !root) return;

    root.setAttribute('data-ds-recall-active', 'true');
    syncDomMasksRef.current();
    // Handle late editor mounts, undo/redo and text-only changes before paint.
    // The attributes we write ourselves are deliberately outside this filter.
    const observer = new MutationObserver(() => syncDomMasksRef.current());
    observer.observe(root, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['data-recall-group', 'data-value', 'hidden', 'inert'],
    });

    return () => {
      observer.disconnect();
      root.removeAttribute('data-ds-recall-active');
    };
  }, [active, containerRef, noteId]);

  const toggleTarget = useCallback((target: RecallTarget) => {
    const reveal = !target.revealed;
    masks.current.apply(target, reveal, maskAriaLabel);
    rememberCurrent(target);
    target.parts[0].focus({ preventScroll: true });
    setRevealedCount(count => count + (reveal ? 1 : -1));
  }, [maskAriaLabel, rememberCurrent]);

  // A one-character blank can be too small for a reliable finger tap.
  const toggleCurrent = () => {
    const target = targetsRef.current[currentIndex];
    if (!target) return;
    toggleTarget(target);
    target.parts[0].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };

  const navigate = useCallback((step: number) => {
    const targets = targetsRef.current;
    if (!targets.length) return;
    const current = currentRef.current;
    const index = targets.findIndex(target => target.parts[0] === current);
    const from = index < 0 && step < 0 ? 0 : index;
    const next = targets[(from + step + targets.length) % targets.length].parts[0];
    currentRef.current = next;
    next.focus({ preventScroll: true });
    next.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, []);

  useEffect(() => {
    const root = containerRef.current;
    if (!active || !root) return;

    const findTarget = (node: EventTarget | null) => {
      if (!(node instanceof Element)) return;
      const match = node.closest<HTMLElement>('.ds-recall-masked');
      if (match) return byElementRef.current.get(match);
    };

    const handleFocus = (event: FocusEvent) => {
      const target = findTarget(event.target);
      if (target) rememberCurrent(target);
    };
    const handleClick = (event: MouseEvent) => {
      const target = findTarget(event.target);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      toggleTarget(target);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingKeyEvent(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onExit();
        return;
      }
      if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
      const target = findTarget(event.target);
      if (!target) return;
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) toggleTarget(target);
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        navigate(event.key === 'ArrowUp' ? -1 : 1);
      }
    };

    root.addEventListener('focusin', handleFocus, true);
    root.addEventListener('click', handleClick, true);
    root.addEventListener('keydown', handleKeyDown, true);
    return () => {
      root.removeEventListener('focusin', handleFocus, true);
      root.removeEventListener('click', handleClick, true);
      root.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [active, containerRef, noteId, onExit, navigate, rememberCurrent, toggleTarget]);

  useEffect(() => {
    if (!active) return;
    return registerVisibilityGuardedBackHandler(barRef, () => {
      // Two visible panes can both be practicing. Registration order must not
      // let an unfocused sibling consume Back on behalf of the focused one.
      const focused = barRef.current?.ownerDocument.activeElement?.closest(
        '[data-note-active-recall-bar], [data-ds-recall-active]',
      );
      if (focused && focused !== barRef.current && focused !== containerRef.current) return false;
      onExit();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [active, containerRef, onExit]);

  const setAllRevealed = (revealed: boolean) => {
    for (const target of targetsRef.current) masks.current.apply(target, revealed, maskAriaLabel);
    setCurrentRevealed(revealed);
    setRevealedCount(revealed ? targetsRef.current.length : 0);
  };

  if (!active) return null;

  const allRevealed = totalCount > 0 && revealedCount === totalCount;
  const exitLabel = t('activeRecall.exit', { defaultValue: '退出背诵' });
  const currentLabel = `${currentRevealed ? t('common:hide', '隐藏') : t('common:show', '显示')} ${currentIndex + 1}/${totalCount}`;

  return (
    <div
      ref={barRef}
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
        <div className="note-active-recall-summary">
          {totalCount > 0 && (
            <>
              <DsButton variant="ghost" size="sm" iconOnly aria-label={t('editor.previous', '上一个')} onClick={() => navigate(-1)}>
                <CaretUp size={16} aria-hidden="true" />
              </DsButton>
              <DsButton variant="ghost" size="sm" iconOnly aria-label={t('editor.next', '下一个')} onClick={() => navigate(1)}>
                <CaretDown size={16} aria-hidden="true" />
              </DsButton>
              <DsButton variant="ghost" size="sm" iconOnly aria-label={currentLabel} title={currentLabel} onClick={toggleCurrent}>
                {currentRevealed ? <EyeSlash size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </DsButton>
            </>
          )}
          <div className="note-active-recall-status" aria-live="polite" aria-atomic="true">
            <span className="note-active-recall-count" data-testid="note-active-recall-progress">
              {t('activeRecall.progress', {
                revealed: revealedCount,
                total: totalCount,
                defaultValue: '已回忆 {{revealed}} / {{total}} 处',
              })}
            </span>
            {totalCount === 0 && (
              <span className="note-active-recall-empty">
                {maskMath ? t('editor.no_matches', '无匹配项') : t('activeRecall.emptyHint', {
                  defaultValue: '当前笔记暂无高亮或挖空项，可开启公式遮挡',
                })}
              </span>
            )}
          </div>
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
            onClick={() => setAllRevealed(true)}
          >
            <Eye size={14} aria-hidden="true" />
            {t('activeRecall.revealAll', { defaultValue: '全部揭开' })}
          </DsButton>

          <DsButton
            variant="ghost"
            size="sm"
            disabled={revealedCount === 0}
            onClick={() => setAllRevealed(false)}
          >
            <ArrowCounterClockwise size={14} aria-hidden="true" />
            {t('activeRecall.resetAll', { defaultValue: '全部重置' })}
          </DsButton>

          {!hideCloseButton && (
            <DsButton
              variant="ghost"
              size="sm"
              className="note-active-recall-exit"
              aria-label={exitLabel}
              title={exitLabel}
              onClick={() => onExit()}
            >
              <X size={14} aria-hidden="true" />
              <span>{exitLabel}</span>
            </DsButton>
          )}
        </div>
      </div>
    </div>
  );
};

export default NoteActiveRecallBar;
