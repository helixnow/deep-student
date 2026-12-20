/**
 * Chat V2 - Anki 卡片块多选批量操作条子组件
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { DownloadSimple, FloppyDisk, Trash, X, SelectionInverse } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { PulseDot } from '@/components/ui/PulseDot';

export interface AnkiBatchSelectionBarProps {
  selectedCount: number;
  batchAction: 'save' | 'export' | null;
  isGenerating: boolean;
  onClearSelection: () => void;
  onInvertSelection: () => void;
  onDeleteSelected: () => void;
  onSaveSelected: () => void;
  onExportSelected: () => void;
}

export const AnkiBatchSelectionBar: React.FC<AnkiBatchSelectionBarProps> = ({
  selectedCount,
  batchAction,
  isGenerating,
  onClearSelection,
  onInvertSelection,
  onDeleteSelected,
  onSaveSelected,
  onExportSelected,
}) => {
  const { t } = useTranslation('chatV2');

  if (selectedCount <= 0) return null;

  return (
    <div
      className="canki-batch ml-auto flex flex-wrap items-center justify-end gap-1"
      data-testid="chatanki-batch-bar"
    >
      <DsButton
        type="button"
        size="sm"
        variant="ghost"
        aria-label={t('blocks.ankiCards.invertSelection')}
        title={t('blocks.ankiCards.invertSelection')}
        onClick={onInvertSelection}
        disabled={batchAction !== null}
        className="min-h-10 px-2 text-xs sm:min-h-8"
      >
        <SelectionInverse size={16} />
        <span className="canki-batch-label">{t('blocks.ankiCards.invertSelection')}</span>
      </DsButton>
      <DsButton
        type="button"
        size="sm"
        variant="ghost"
        aria-label={t('blocks.ankiCards.deleteSelected')}
        title={t('blocks.ankiCards.deleteSelected')}
        onClick={onDeleteSelected}
        disabled={batchAction !== null}
        className="min-h-10 px-2 text-xs sm:min-h-8 text-destructive hover:text-destructive"
      >
        <Trash size={16} />
        <span className="canki-batch-label">{t('blocks.ankiCards.deleteSelected')}</span>
      </DsButton>
      <DsButton
        type="button"
        size="sm"
        variant="ghost"
        aria-label={t('blocks.ankiCards.saveSelected')}
        title={t('blocks.ankiCards.saveSelected')}
        onClick={onSaveSelected}
        disabled={batchAction !== null || isGenerating}
        aria-busy={batchAction === 'save'}
        className="min-h-10 px-2 text-xs sm:min-h-8"
      >
        {batchAction === 'save' ? (
          <PulseDot className="h-1.5 w-1.5 text-current" />
        ) : (
          <FloppyDisk size={16} />
        )}
        <span className="canki-batch-label">{t('blocks.ankiCards.saveSelected')}</span>
      </DsButton>
      <DsButton
        type="button"
        size="sm"
        variant="ghost"
        aria-label={t('blocks.ankiCards.exportSelected')}
        title={t('blocks.ankiCards.exportSelected')}
        onClick={onExportSelected}
        disabled={batchAction !== null || isGenerating}
        aria-busy={batchAction === 'export'}
        className="min-h-10 px-2 text-xs sm:min-h-8"
      >
        {batchAction === 'export' ? (
          <PulseDot className="h-1.5 w-1.5 text-current" />
        ) : (
          <DownloadSimple size={16} />
        )}
        <span className="canki-batch-label">{t('blocks.ankiCards.exportSelected')}</span>
      </DsButton>
      <DsButton
        type="button"
        size="icon"
        iconOnly
        variant="ghost"
        disabled={batchAction !== null}
        aria-label={t('blocks.ankiCards.clearSelection')}
        title={t('blocks.ankiCards.clearSelection')}
        onClick={onClearSelection}
      >
        <X size={15} />
      </DsButton>
    </div>
  );
};
