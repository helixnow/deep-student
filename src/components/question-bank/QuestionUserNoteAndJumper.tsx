import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowSquareOut,
  CaretDown,
  Check,
  CircleNotch,
  LinkSimple,
  MagnifyingGlass,
  Note,
  WarningCircle,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import type { Question } from '@/api/questionBankApi';

export type NoteSaveState = 'idle' | 'saving' | 'saved' | 'error';

export interface QuestionUserNoteSectionProps {
  isEditingNote: boolean;
  noteText: string;
  noteSaveState: NoteSaveState;
  savedUserNote?: string;
  canUpdateNote: boolean;
  onStartEdit: () => void;
  onChangeNoteText: (value: string) => void;
  onBlurNote: () => void;
  onSaveNote: () => void;
  /** 已绑定的正式学习笔记 ID（来自 note_learning_relations） */
  linkedNoteId?: string | null;
  /** 将当前错题心得一键沉淀为正式 Markdown 学习笔记并建立双向关联 */
  onSaveAsLinkedNote?: () => void;
  /** 打开已关联的正式学习笔记 */
  onOpenLinkedNote?: (noteId: string) => void;
}

export const QuestionUserNoteSection: React.FC<QuestionUserNoteSectionProps> = ({
  isEditingNote,
  noteText,
  noteSaveState,
  savedUserNote,
  canUpdateNote,
  onStartEdit,
  onChangeNoteText,
  onBlurNote,
  onSaveNote,
  linkedNoteId,
  onSaveAsLinkedNote,
  onOpenLinkedNote,
}) => {
  const { t } = useTranslation('practice');

  return (
    <div className="space-y-1.5">
      {isEditingNote ? (
        <div className="ui-rise-in space-y-2 rounded-xl border border-border/45 bg-foreground/[0.015] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Note size={14} className="text-warning" />
              {t('editor.myNotes')}
              {noteSaveState === 'saving' && (
                <span className="flex items-center gap-1 text-xs font-normal text-muted-foreground">
                  <CircleNotch size={12} className="animate-spin" />
                  {t('editor.noteSaving')}
                </span>
              )}
              {noteSaveState === 'saved' && (
                <span className="ui-rise-in flex items-center gap-1 text-xs font-normal text-success">
                  <Check size={12} />
                  {t('editor.noteSaved')}
                </span>
              )}
              {noteSaveState === 'error' && (
                <span className="flex items-center gap-1 text-xs font-normal text-destructive">
                  <WarningCircle size={12} />
                  {t('editor.noteSaveFailed')}
                </span>
              )}
            </span>
            <div className="flex items-center gap-1.5">
              {linkedNoteId && onOpenLinkedNote ? (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenLinkedNote(linkedNoteId)}
                  className="gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ArrowSquareOut size={13} />
                  <span>{t('notes:editor.openLinkedNote', '打开关联笔记')}</span>
                </DsButton>
              ) : onSaveAsLinkedNote && noteText.trim().length > 0 ? (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={onSaveAsLinkedNote}
                  className="gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <LinkSimple size={13} />
                  <span>{t('notes:editor.promoteToStudyNote', '沉淀为学习笔记')}</span>
                </DsButton>
              ) : null}
              <DsButton
                variant="ghost"
                size="sm"
                onClick={onSaveNote}
                disabled={!canUpdateNote || noteSaveState === 'saving'}
                className="border border-border/60 bg-primary px-2.5 text-xs text-primary-foreground hover:bg-primary/90"
              >
                {t('editor.noteDone')}
              </DsButton>
            </div>
          </div>
          <Textarea
            value={noteText}
            onChange={(e) => onChangeNoteText(e.target.value)}
            onBlur={onBlurNote}
            placeholder={t('editor.notePlaceholder')}
            rows={3}
            autoFocus
            className="resize-none rounded-lg border border-border/50 bg-background p-2.5 text-lg md:text-sm transition-colors focus-visible:border-primary/45 focus-visible:ring-0 [@media(pointer:coarse)]:text-lg"
          />
          <p className="text-xs text-muted-foreground/60">
            {t('editor.noteAutoSaveHint')}
          </p>
        </div>
      ) : savedUserNote ? (
        <div className="space-y-1">
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onStartEdit}
            disabled={!canUpdateNote}
            className="!h-auto min-h-[var(--touch-target-size)] w-full !justify-start !rounded-lg bg-foreground/[0.025] !px-3 !py-2 text-left hover:bg-foreground/[0.045]"
          >
            <div className="w-full space-y-1">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Note size={14} className="text-warning" />
                <span className="font-medium text-foreground/85">{t('editor.myNotes')}</span>
              </div>
              <p className="line-clamp-2 w-full whitespace-normal text-left text-sm text-muted-foreground">
                {savedUserNote}
              </p>
            </div>
          </DsButton>
          {(linkedNoteId && onOpenLinkedNote) || onSaveAsLinkedNote ? (
            <div className="flex justify-end">
              {linkedNoteId && onOpenLinkedNote ? (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenLinkedNote(linkedNoteId)}
                  className="gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ArrowSquareOut size={13} />
                  <span>{t('notes:editor.openLinkedNote', '打开关联笔记')}</span>
                </DsButton>
              ) : onSaveAsLinkedNote ? (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={onSaveAsLinkedNote}
                  className="gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <LinkSimple size={13} />
                  <span>{t('notes:editor.promoteToStudyNote', '沉淀为学习笔记')}</span>
                </DsButton>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={onStartEdit}
          disabled={!canUpdateNote}
          className="gap-1.5 px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <Note size={14} />
          <span>+ {t('editor.myNotes')}</span>
        </DsButton>
      )}
    </div>
  );
};

export interface QuestionJumperPopoverProps {
  questions: Question[];
  currentIndex: number;
  totalQuestions: number;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  filteredQuestionIndices: number[] | null;
  onJumpToIndex: (idx: number) => void;
  triggerClassName?: string;
}

export const QuestionJumperPopover: React.FC<QuestionJumperPopoverProps> = ({
  questions,
  currentIndex,
  totalQuestions,
  searchQuery,
  onSearchQueryChange,
  filteredQuestionIndices,
  onJumpToIndex,
  triggerClassName,
}) => {
  const { t } = useTranslation('practice');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <DsButton
          variant="ghost"
          size="sm"
          aria-label={t('editor.jumpToQuestion')}
          data-testid="qbank-editor-question-jumper"
          className={cn(
            '!px-3 !py-1.5 font-mono text-xs tabular-nums hover:bg-foreground/[0.04]',
            triggerClassName,
          )}
        >
          <span className="font-medium text-foreground">{currentIndex + 1}</span>
          <span className="text-muted-foreground">/ {totalQuestions}</span>
          <CaretDown size={14} className="text-muted-foreground" />
        </DsButton>
      </PopoverTrigger>
      <PopoverContent className="flex w-[min(20rem,calc(100vw-2rem))] flex-col p-3.5" align="center" side="top" sideOffset={8}>
        <div className="relative mb-3">
          <MagnifyingGlass size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder={t('editor.searchPlaceholder')}
            className="pl-8 text-lg md:text-sm [@media(pointer:coarse)]:text-lg"
          />
        </div>
        <div className="mb-2 text-xs text-muted-foreground">
          {filteredQuestionIndices
            ? t('editor.foundCount', { count: filteredQuestionIndices.length })
            : t('editor.jumpToQuestion')}
        </div>
        <div
          className={cn(
            'grid max-h-48 min-h-[var(--touch-target-size)] gap-1.5 overflow-y-auto overscroll-contain pr-0.5 empty:min-h-0',
            'grid-cols-[repeat(auto-fill,minmax(var(--touch-target-size),1fr))]',
            // Match DsButton's compact desktop size. Android WebViews can report a fine pointer.
            'lg:gap-x-1 lg:[@media(pointer:fine)]:[html:not(.is-android)_&]:grid-cols-[repeat(auto-fill,minmax(var(--button-icon-size),1fr))]',
          )}
          onWheel={(event) => event.stopPropagation()}
        >
          {(filteredQuestionIndices || questions.map((_, idx) => idx)).map((idx) => {
            const q = questions[idx];
            const status = q.status || 'new';
            return (
              <DsButton
                key={q.id}
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={`${t('editor.jumpToQuestion')} ${idx + 1}`}
                onClick={() => {
                  onJumpToIndex(idx);
                  onSearchQueryChange('');
                }}
                className={cn(
                  'native-touch-target !w-full !rounded-lg border font-mono text-xs tabular-nums [contain-intrinsic-size:auto_28px] [content-visibility:auto]',
                  idx === currentIndex && 'border-primary bg-primary font-semibold text-primary-foreground',
                  idx !== currentIndex && status === 'mastered' && 'border-success/35 bg-success/[0.08] text-success hover:bg-success/15',
                  idx !== currentIndex && status === 'review' && 'border-warning/35 bg-warning/[0.08] text-warning hover:bg-warning/15',
                  idx !== currentIndex && status === 'new' && 'border-border/45 bg-foreground/[0.02] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
                  idx !== currentIndex && status === 'in_progress' && 'border-primary/35 bg-primary/[0.08] text-primary hover:bg-primary/15',
                )}
              >
                {idx + 1}
              </DsButton>
            );
          })}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/35 pt-2 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 text-success">
            <span className="h-3 w-3 rounded-[3px] border border-success/35 bg-success/[0.08]" aria-hidden="true" />
            {t('editor.legendMastered')}
          </span>
          <span className="inline-flex items-center gap-1.5 text-warning">
            <span className="h-3 w-3 rounded-[3px] border border-warning/35 bg-warning/[0.08]" aria-hidden="true" />
            {t('editor.legendReview')}
          </span>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span className="h-3 w-3 rounded-[3px] border border-border/45 bg-foreground/[0.02]" aria-hidden="true" />
            {t('editor.legendNew')}
          </span>
        </div>
      </PopoverContent>
    </Popover>
  );
};
