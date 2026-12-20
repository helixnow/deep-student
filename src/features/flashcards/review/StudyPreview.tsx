import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog, DsDialogBody, DsDialogFooter, DsDialogHeader, DsDialogTitle } from '@/components/ui/DsDialog';
import { useAnkiTemplateLoader } from '@/hooks/useAnkiTemplateLoader';
import type { ReviewCard } from '../store/fsrsReviewStore';
import { ReviewCardSurface } from './ReviewCardSurface';

// Read-only by construction: no session, queue, swipe ratings or grading shortcuts.
export function StudyPreview({ cards, onClose }: { cards: ReviewCard[]; onClose: () => void }) {
  const { t } = useTranslation('flashcards');
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const card = cards[index];
  const { template, loading } = useAnkiTemplateLoader(card?.templateId);
  if (!card) return null;
  const move = (step: number) => {
    setFlipped(false);
    setIndex(Math.min(cards.length - 1, Math.max(0, index + step)));
  };
  return (
    <DsDialog open onOpenChange={open => { if (!open) onClose(); }} aria-label={t('today.preview')}>
      <DsDialogHeader>
        <DsDialogTitle>{t('today.preview')} · {index + 1} / {cards.length}</DsDialogTitle>
      </DsDialogHeader>
      <DsDialogBody>
        <div className="flex h-[min(48dvh,26rem)] min-h-0" data-testid="fc-preview-surface">
          <ReviewCardSurface
            key={card.id}
            card={card}
            template={template}
            templateLoading={loading}
            flipped={flipped}
            disabled={false}
            onFlip={() => setFlipped(value => !value)}
            frontLabel={t('session.front')}
            backLabel={t('session.back')}
            flipAriaLabel={t('session.tapToFlip')}
            flipHint={t('session.tapToFlip')}
            noFrontText={t('card.untitled')}
            noBackText={t('card.noBack')}
          />
        </div>
      </DsDialogBody>
      <DsDialogFooter>
        <DsButton variant="ghost" onClick={() => move(-1)} disabled={index === 0}>{t('today.previewPrev')}</DsButton>
        <DsButton variant="primary" onClick={index + 1 < cards.length ? () => move(1) : onClose}>
          {index + 1 < cards.length ? t('today.previewNext') : t('today.previewExit')}
        </DsButton>
      </DsDialogFooter>
    </DsDialog>
  );
}
