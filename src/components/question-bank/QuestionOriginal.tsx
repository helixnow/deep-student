import React from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { CaretDown, CaretLeft, CaretRight, CaretUp, FileText } from '@phosphor-icons/react';
import { isAnswerQuestionImage, type Question } from '@/api/questionBankApi';
import { DsButton } from '@/components/ui/DsButton';
import { ImageLoadFailure, InlineZoomImage } from './QuestionImages';
import { getQuestionSourceRefs } from './questionSourceRefs';

const QuestionSourceViewer = React.lazy(async () => ({
  default: (await import('../QuestionSourceViewer')).QuestionSourceViewer,
}));

interface PaperPage {
  pageIndex: number;
  dataUrl: string;
}

/** The command returns every available page. Mount only while open and decode one page at a time. */
function PaperPages({ examId }: { examId: string }) {
  const { t } = useTranslation('exam_sheet');
  const [pages, setPages] = React.useState<PaperPage[] | null>();
  const [index, setIndex] = React.useState(0);
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    let cancelled = false;
    void invoke<PaperPage[]>('qbank_get_source_images', { examId }).then(
      result => { if (!cancelled) setPages(result); },
      () => { if (!cancelled) setPages(null); },
    );
    return () => { cancelled = true; };
  }, [examId, attempt]);

  if (pages === undefined) return <p role="status">{t('questionBank.sourceViewer.loading')}</p>;
  if (!pages) {
    return <ImageLoadFailure retry={() => {
      setPages(undefined);
      setIndex(0);
      setAttempt(n => n + 1);
    }} />;
  }
  if (!pages.length) return <p role="status">{t('common:question_bank.no_source_images')}</p>;
  const page = pages[index];
  const label = t('common:question_bank.source_image_page_alt', { page: page.pageIndex + 1 });
  return (
    <>
      {pages.length > 1 && (
        <div className="flex items-center justify-center gap-2">
          <DsButton
            type="button" variant="ghost" iconOnly className="min-h-[44px] min-w-[44px]"
            aria-label={t('questionBank.sourceViewer.previousPage')}
            disabled={index === 0} onClick={() => setIndex(index - 1)}
          >
            <CaretLeft size={16} />
          </DsButton>
          <span role="status" className="tabular-nums">{label}</span>
          <DsButton
            type="button" variant="ghost" iconOnly className="min-h-[44px] min-w-[44px]"
            aria-label={t('questionBank.sourceViewer.nextPage')}
            disabled={index === pages.length - 1} onClick={() => setIndex(index + 1)}
          >
            <CaretRight size={16} />
          </DsButton>
        </div>
      )}
      <InlineZoomImage key={index} src={page.dataUrl} alt={label} onError={() => setPages(null)} />
    </>
  );
}

interface OriginalProps {
  examId: string;
  question: Question;
  liveRefs?: Question['sourceRefs'];
  allowPaper?: boolean;
  canRevealAnswer?: boolean;
}

export function QuestionOriginal({
  examId, question, liveRefs, allowPaper = true, canRevealAnswer = false,
}: OriginalProps) {
  const { t } = useTranslation('exam_sheet');
  const [open, setOpen] = React.useState(false);
  const { sourceRefs } = React.useMemo(() => getQuestionSourceRefs(question), [question]);
  const refs = sourceRefs.length ? sourceRefs : liveRefs;
  const located = refs?.some(ref => typeof ref?.source_id === 'string' && ref.source_id.trim());
  // A whole paper is not an attachment of this question. Offer it as an explicit fallback only.
  if (!examId || (!located && (!allowPaper || question.images?.some(image => !isAnswerQuestionImage(image))))) {
    return null;
  }
  return (
    <div className="min-w-0 text-xs text-muted-foreground">
      <DsButton
        type="button" variant="ghost" size="sm"
        aria-expanded={open}
        aria-haspopup={located ? 'dialog' : undefined}
        className="min-h-[44px] !h-auto max-w-full !justify-start !gap-2 !whitespace-normal !px-2 py-1 text-left text-xs"
        onClick={() => setOpen(value => !value)}
      >
        <FileText size={16} className="shrink-0" />
        <span>{located ? t('questionBank.sourceViewer.open') : t('image.open_paper')}</span>
        {!located && (
          <>
            <span className="font-normal text-muted-foreground">{t('image.paper_hint')}</span>
            {open ? <CaretUp size={14} /> : <CaretDown size={14} />}
          </>
        )}
      </DsButton>
      {open && (located ? (
        <React.Suspense fallback={<span role="status">{t('questionBank.sourceViewer.loading')}</span>}>
          <QuestionSourceViewer
            isOpen
            onClose={() => setOpen(false)}
            examId={examId}
            sourceRefs={refs}
            questionPagesOnly={!canRevealAnswer}
          />
        </React.Suspense>
      ) : (
        <div className="rounded-lg border border-border/40 bg-muted/10 p-2 text-center">
          <PaperPages key={examId} examId={examId} />
        </div>
      ))}
    </div>
  );
}
