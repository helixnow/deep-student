import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BookOpenText,
  Cards,
  CaretDown,
  Columns,
  Notebook,
  SidebarSimple,
  SquaresFour,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useRovingFocus } from '@/shared/hooks/useRovingFocus';
import { cn } from '@/utils/cn';
import { useActiveSpaceContextStore } from '../core/spaceSnapshots';
import {
  applyStudyFlowStagePreset,
  useStagePresetStore,
  type StudyFlowSidecarKind,
  type StudyFlowStagePresetId,
} from '../core/stagePresets';
import './StudyFlowStageSwitcher.css';

// ============================================================================
// Props 定义
// ============================================================================

export interface StudyFlowStageSwitcherProps {
  onOpenChange?: (open: boolean) => void;
}

interface StageItemMeta {
  id: StudyFlowStagePresetId;
  labelKey:
    | 'stagePresets.deepReadingMap'
    | 'stagePresets.noteCocreation'
    | 'stagePresets.practiceCorrection'
    | 'stagePresets.freeformDesktop';
  hintKey:
    | 'stagePresets.deepReadingMapHint'
    | 'stagePresets.noteCocreationHint'
    | 'stagePresets.practiceCorrectionHint'
    | 'stagePresets.freeformDesktopHint';
  Icon: typeof BookOpenText;
}

const COMPACT_VIEWPORT_WIDTH = 1120;

const STAGE_ITEMS: readonly StageItemMeta[] = [
  {
    id: 'deep-reading-map',
    labelKey: 'stagePresets.deepReadingMap',
    hintKey: 'stagePresets.deepReadingMapHint',
    Icon: BookOpenText,
  },
  {
    id: 'note-cocreation',
    labelKey: 'stagePresets.noteCocreation',
    hintKey: 'stagePresets.noteCocreationHint',
    Icon: Notebook,
  },
  {
    id: 'practice-correction',
    labelKey: 'stagePresets.practiceCorrection',
    hintKey: 'stagePresets.practiceCorrectionHint',
    Icon: Cards,
  },
  {
    id: 'freeform-desktop',
    labelKey: 'stagePresets.freeformDesktop',
    hintKey: 'stagePresets.freeformDesktopHint',
    Icon: SquaresFour,
  },
] as const;

function readIsCompactViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth > 0 && window.innerWidth < COMPACT_VIEWPORT_WIDTH;
}

// ============================================================================
// 组件实现
// ============================================================================

export const StudyFlowStageSwitcher: React.FC<StudyFlowStageSwitcherProps> = ({
  onOpenChange,
}) => {
  const { t } = useTranslation('workbench');
  const activeStagePreset = useStagePresetStore((s) => s.activeStagePreset);
  const sidecarMode = useStagePresetStore((s) => s.sidecarMode);
  const spaceContext = useActiveSpaceContextStore((s) => s.context);

  const [isCompact, setIsCompact] = useState<boolean>(readIsCompactViewport);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const restoreOnResize = useRef(false);

  useRovingFocus({
    container: menuRef,
    disabled: !menuOpen,
    orientation: 'vertical',
    itemSelector: '[role="menuitemradio"], [role="menuitemcheckbox"]',
  });
  useEffect(() => {
    if (menuOpen) menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
  }, [menuOpen]);

  useLayoutEffect(() => {
    if (!restoreOnResize.current) return;
    restoreOnResize.current = false;
    const target = triggerRef.current ?? wrapRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    target?.focus({ preventScroll: true });
  }, [isCompact]);

  const updateMenuOpen = useCallback(
    (next: boolean, returnFocus = true) => {
      setMenuOpen(next);
      onOpenChange?.(next);
      if (!next && returnFocus) triggerRef.current?.focus({ preventScroll: true });
    },
    [onOpenChange],
  );

  useEventRegistry(
    [
      {
        target: 'window',
        type: 'resize',
        listener: () => {
          const compact = readIsCompactViewport();
          if (compact === isCompact) return;
          restoreOnResize.current = Boolean(wrapRef.current?.contains(document.activeElement));
          setIsCompact(compact);
          if (!compact) {
            setMenuOpen(false);
            onOpenChange?.(false);
          }
        },
      },
    ],
    [isCompact, onOpenChange],
  );

  useEventRegistry(
    menuOpen
      ? [
          {
            target: 'document',
            type: 'pointerdown',
            options: true,
            listener: (event) => {
              const target = event.target as Node | null;
              if (target && wrapRef.current?.contains(target)) return;
              updateMenuOpen(false, false);
            },
          },
          {
            target: 'window',
            type: 'keydown',
            options: true,
            listener: (event) => {
              if ((event as KeyboardEvent).key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                updateMenuOpen(false);
              }
            },
          },
        ]
      : [],
    [menuOpen, updateMenuOpen],
  );

  const supportsSidecar =
    activeStagePreset === 'deep-reading-map' || activeStagePreset === 'note-cocreation';
  const supportsDualReader = activeStagePreset === 'deep-reading-map';
  const dualReaderActive =
    activeStagePreset === 'deep-reading-map' && sidecarMode === 'dual_reader';
  const sidecarActive =
    (activeStagePreset === 'deep-reading-map' &&
      (sidecarMode === 'chat' || sidecarMode === 'flashcards')) ||
    (activeStagePreset === 'note-cocreation' && sidecarMode === 'flashcards');

  const handleSelectStage = useCallback(
    (presetId: StudyFlowStagePresetId, sidecar?: StudyFlowSidecarKind) => {
      updateMenuOpen(false);
      void applyStudyFlowStagePreset(presetId, {
        spaceId: spaceContext.spaceId,
        rootFolderId: spaceContext.rootFolderId,
        defaultDeckId: spaceContext.defaultDeckId,
        sidecar,
        // The active space changes before its window snapshot finishes loading.
        isSpaceCurrent: () => useActiveSpaceContextStore.getState().context === spaceContext,
      });
    },
    [spaceContext, updateMenuOpen],
  );

  const handleToggleDualReader = useCallback(() => {
    if (!supportsDualReader) return;
    handleSelectStage('deep-reading-map', dualReaderActive ? null : 'dual_reader');
  }, [dualReaderActive, supportsDualReader, handleSelectStage]);

  const handleToggleSidecar = useCallback(() => {
    if (!supportsSidecar) return;
    const sidecar = activeStagePreset === 'deep-reading-map' ? 'chat' : 'flashcards';
    handleSelectStage(activeStagePreset, sidecarActive ? null : sidecar);
  }, [activeStagePreset, sidecarActive, supportsSidecar, handleSelectStage]);

  if (isCompact) {
    const currentItem =
      STAGE_ITEMS.find((item) => item.id === activeStagePreset) ?? STAGE_ITEMS[3];
    const CurrentIcon = currentItem.Icon;
    return (
      <div
        ref={wrapRef}
        className="wb-stage-compact-wrap"
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (menuOpen && next instanceof Node && !event.currentTarget.contains(next)) updateMenuOpen(false, false);
        }}
        onKeyDown={(event) => {
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
          } else if (event.key === 'Tab' && menuOpen) {
            // Let native Tab continue from the trigger, outside the collapsing list.
            updateMenuOpen(false);
          }
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          data-testid="wb-stage-compact-trigger"
          aria-label={`${t('stagePresets.groupLabel')} ${t(currentItem.labelKey)}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={t(currentItem.hintKey)}
          onClick={() => updateMenuOpen(!menuOpen)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            event.stopPropagation();
            updateMenuOpen(true);
          }}
          className={cn(
            'wb-stage-compact-trigger inline-flex items-center gap-1.5 px-2.5 text-xs leading-none font-medium text-foreground hover:bg-foreground/8',
          )}
        >
          <CurrentIcon size={13} weight="duotone" className="shrink-0 opacity-85" aria-hidden="true" />
          <span>{t(currentItem.labelKey)}</span>
          <CaretDown size={11} className="shrink-0 opacity-70" aria-hidden="true" />
        </button>

        {menuOpen ? (
          <div
            ref={menuRef}
            role="menu"
            aria-label={t('stagePresets.groupLabel')}
            data-testid="wb-stage-compact-menu"
            className="wb-stage-compact-menu rounded-xl border border-border/45 bg-popover p-1 text-popover-foreground"
          >
            {STAGE_ITEMS.map((stage) => {
              const isActive = stage.id === activeStagePreset;
              const Icon = stage.Icon;
              return (
                <button
                  key={stage.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  data-testid={`wb-stage-compact-item-${stage.id}`}
                  title={t(stage.hintKey)}
                  onClick={() => handleSelectStage(stage.id)}
                  className={cn(
                    'wb-stage-compact-item flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-medium',
                    isActive
                      ? 'bg-primary/12 text-foreground'
                      : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
                  )}
                >
                  <Icon
                    size={14}
                    weight={isActive ? 'fill' : 'regular'}
                    className={cn('shrink-0', isActive ? 'text-[var(--accent-foreground-text)]' : 'opacity-80')}
                    aria-hidden="true"
                  />
                  <span>{t(stage.labelKey)}</span>
                </button>
              );
            })}
            {supportsSidecar ? (
              <div className="mt-1 border-t border-border/35 pt-1">
                {supportsDualReader ? (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={dualReaderActive}
                    data-testid="wb-stage-compact-dual-reader"
                    onClick={handleToggleDualReader}
                    className={cn(
                      'wb-stage-compact-item flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-medium',
                      dualReaderActive
                        ? 'bg-primary/12 text-foreground'
                        : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
                    )}
                  >
                    <Columns
                      size={14}
                      weight={dualReaderActive ? 'fill' : 'regular'}
                      className={cn('shrink-0', dualReaderActive && 'text-[var(--accent-foreground-text)]')}
                      aria-hidden="true"
                    />
                    <span>{t('stagePresets.toggleDualReader')}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={sidecarActive}
                  data-testid="wb-stage-compact-sidecar"
                  onClick={handleToggleSidecar}
                  className={cn(
                    'wb-stage-compact-item flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-medium',
                    sidecarActive
                      ? 'bg-primary/12 text-foreground'
                      : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
                  )}
                >
                  <SidebarSimple
                    size={14}
                    weight={sidecarActive ? 'fill' : 'regular'}
                    className={cn('shrink-0', sidecarActive && 'text-[var(--accent-foreground-text)]')}
                    aria-hidden="true"
                  />
                  <span>{t('stagePresets.toggleSidecar')}</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      role="group"
      aria-label={t('stagePresets.groupLabel')}
      data-testid="wb-stage-switcher"
      className="wb-stage-switcher inline-flex items-center gap-0.5 px-0.5 py-0.5"
    >
      {STAGE_ITEMS.map((stage) => {
        const isActive = stage.id === activeStagePreset;
        const Icon = stage.Icon;
        return (
          <button
            key={stage.id}
            type="button"
            data-testid={`wb-stage-preset-${stage.id}`}
            aria-pressed={isActive}
            title={t(stage.hintKey)}
            onClick={() => handleSelectStage(stage.id)}
            className={cn(
              'wb-stage-pill inline-flex items-center gap-1 px-2 text-xs leading-none font-medium whitespace-nowrap',
              isActive
                ? 'bg-foreground/10 text-foreground'
                : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5',
            )}
          >
            <Icon
              size={12}
              weight={isActive ? 'fill' : 'regular'}
              className={cn('shrink-0', isActive ? 'text-[var(--accent-foreground-text)]' : 'opacity-80')}
              aria-hidden="true"
            />
            <span>{t(stage.labelKey)}</span>
          </button>
        );
      })}

      {supportsSidecar ? (
        <>
          <span
            className="mx-0.5 h-3 w-0 shrink-0 border-l border-border/35"
            aria-hidden="true"
          />
          {supportsDualReader ? (
            <DsButton
              type="button"
              variant="ghost"
              size="icon"
              iconOnly
              data-testid="wb-stage-dual-reader-toggle"
              aria-label={t('stagePresets.toggleDualReader')}
              aria-pressed={dualReaderActive}
              title={t('stagePresets.toggleDualReader')}
              onClick={handleToggleDualReader}
              className={cn(
                'wb-stage-sidecar-btn !h-5 !w-5 !p-0 !border-0',
                dualReaderActive
                  ? 'bg-primary/14 text-[var(--accent-foreground-text)]'
                  : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5',
              )}
            >
              <Columns
                size={13}
                weight={dualReaderActive ? 'fill' : 'regular'}
                aria-hidden="true"
              />
            </DsButton>
          ) : null}
          <DsButton
            type="button"
            variant="ghost"
            size="icon"
            iconOnly
            data-testid="wb-stage-sidecar-toggle"
            aria-label={t('stagePresets.toggleSidecar')}
            aria-pressed={sidecarActive}
            title={t('stagePresets.toggleSidecar')}
            onClick={handleToggleSidecar}
            className={cn(
              'wb-stage-sidecar-btn !h-5 !w-5 !p-0 !border-0',
              sidecarActive
                ? 'bg-primary/14 text-[var(--accent-foreground-text)]'
                : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5',
            )}
          >
            <SidebarSimple
              size={13}
              weight={sidecarActive ? 'fill' : 'regular'}
              aria-hidden="true"
            />
          </DsButton>
        </>
      ) : null}
    </div>
  );
};

export default StudyFlowStageSwitcher;
