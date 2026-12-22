import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, Image as ImagePlus, CircleNotch, X } from '@phosphor-icons/react';
import { isMobilePlatform } from '@/utils/platform';
import type { Question } from '@/api/questionBankApi';
import {
  IMAGE_ANSWER_MIME_TYPES,
  decodeUserAnswer,
  encodeImageAnswerUserAnswer,
  isSubjectiveQuestionType,
  parseImageAnswerEnvelope,
} from '@/api/questionBankApi';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { MarkdownRenderer } from '@/features/chat/components/renderers';
import { FillBlankAnswer } from '@/components/question-types/FillBlankAnswer';
import { MatchingAnswer } from '@/components/question-types/MatchingAnswer';
import { OrderingAnswer } from '@/components/question-types/OrderingAnswer';
import { NumericQuickSymbolBar } from '@/components/question-types/NumericAnswer';
import { AnswerImageStrip } from '@/components/question-types/AnswerImageStrip';
import {
  canAddImageAnswerImage,
  uploadImageAnswerImage,
} from '@/components/question-types/imageAnswerUpload';
import {
  decodeFillBlankUserAnswer,
  encodeFillBlankUserAnswer,
  encodeMatchingUserAnswer,
  encodeOrderingUserAnswer,
  parseFillBlankData,
  parseMatchingData,
  parseOrderingData,
} from '@/components/question-types/structured';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { PracticeChoices } from './PracticeChoices';

interface Props {
  question: Question;
  value: string;
  onChange: (value: string) => void;
  onUploadingChange?: (uploading: boolean) => void;
  onPrimaryAction?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
}

export function PracticeAnswerInput({ question, value, onChange, onUploadingChange, onPrimaryAction }: Props) {
  const { t } = useTranslation('practice');
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const numericInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const uploadRef = useRef(false);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const envelope = parseImageAnswerEnvelope(value);
  const text = envelope?.text ?? value;
  const images = envelope?.images ?? [];
  const updateText = (next: string) =>
    onChange(images.length ? encodeImageAnswerUserAnswer(images, next) : next);
  const multiple =
    question.questionType === 'multiple_choice' || question.questionType === 'indefinite_choice';
  const fill = parseFillBlankData(question.structured_data);
  const matching = parseMatchingData(question.structured_data);
  const ordering = parseOrderingData(question.structured_data);
  const decoded = decodeUserAnswer(question.questionType, text);
  const count =
    fill?.blanks.length ??
    Math.max(1, (question.content.match(/_{2,}|（\s*）|\(\s*\)/g) ?? []).length);
  const blanks = decodeFillBlankUserAnswer(text);

  const upload = async (files: FileList | null) => {
    if (!files?.length || uploadRef.current) return;
    uploadRef.current = true;
    setUploading(true);
    onUploadingChange?.(true);
    try {
      for (const file of Array.from(files)) {
        const current = parseImageAnswerEnvelope(latest.current.value);
        if (!canAddImageAnswerImage(current?.images.length ?? 0)) break;
        const image = await uploadImageAnswerImage(file);
        const newest = parseImageAnswerEnvelope(latest.current.value);
        latest.current.onChange(
          encodeImageAnswerUserAnswer(
            [...(newest?.images ?? []), image],
            newest?.text ?? latest.current.value,
          ),
        );
      }
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      uploadRef.current = false;
      setUploading(false);
      onUploadingChange?.(false);
      if (fileRef.current) fileRef.current.value = '';
      if (cameraRef.current) cameraRef.current.value = '';
    }
  };

  const isChoiceQuestion =
    question.questionType === 'single_choice' ||
    question.questionType === 'multiple_choice' ||
    question.questionType === 'indefinite_choice' ||
    (question.questionType === 'other' &&
      Boolean(question.options?.some((opt) => opt.content?.trim())));

  return (
    <div className="space-y-3">
      {isChoiceQuestion && question.options?.length ? (
        <PracticeChoices
          options={question.options}
          multiple={multiple}
          isSelected={key => multiple ? text.includes(key) : text === key}
          onSelect={key => {
            if (!multiple) return updateText(key);
            const selected = new Set(text.split(''));
            if (selected.has(key)) selected.delete(key);
            else selected.add(key);
            updateText([...selected].sort().join(''));
          }}
          renderContent={content => <MarkdownRenderer content={content} />}
        />
      ) : question.questionType === 'true_false' ? (
        <PracticeChoices binary isSelected={key => text === key} onSelect={updateText} />
      ) : question.questionType === 'fill_blank' ? (
        <FillBlankAnswer
          answers={Array.from({ length: count }, (_, i) => blanks[i] ?? '')}
          onChange={(next) =>
            updateText(next.some((a) => a.trim()) ? encodeFillBlankUserAnswer(next) : '')
          }
          onPrimaryAction={onPrimaryAction}
        />
      ) : question.questionType === 'matching' && matching ? (
        <MatchingAnswer
          data={{ ...matching, pairs: [] }}
          pairs={decoded?.type === 'matching' ? decoded.pairs : []}
          onChange={(pairs) => updateText(pairs.length ? encodeMatchingUserAnswer(pairs) : '')}
        />
      ) : question.questionType === 'ordering' && ordering ? (
        <div className="space-y-2"><OrderingAnswer
          data={{ ...ordering, correct_order: [] }}
          order={
            decoded?.type === 'ordering' ? decoded.order : ordering.items.map((item) => item.key)
          }
          onChange={(order) => updateText(encodeOrderingUserAnswer(order))}
        />{!text && <DsButton variant="outline" size="sm" onClick={() => updateText(encodeOrderingUserAnswer(ordering.items.map(item => item.key)))}>{t('batch.keepOrder')}</DsButton>}</div>
      ) : question.questionType === 'numeric' && !images.length ? (
        <div className="space-y-2">
          <Input
            ref={numericInputRef}
            aria-label={t('batch.yourAnswer')}
            placeholder={t('editor.numeric.placeholder')}
            value={text}
            onChange={event => updateText(event.target.value)}
            onKeyDown={onPrimaryAction}
            inputMode="text"
            autoComplete="off"
            className="h-11 w-full rounded-xl border border-border/50 bg-foreground/[0.02] px-3.5 font-mono text-base tabular-nums outline-none transition-colors motion-reduce:transition-none focus-visible:border-primary/45 focus-visible:bg-background focus-visible:ring-0"
          />
          <NumericQuickSymbolBar
            value={text}
            onChange={updateText}
            inputRef={numericInputRef}
          />
        </div>
      ) : (
        <textarea
          aria-label={t('batch.yourAnswer')}
          placeholder={t('editor.answerPlaceholder')}
          value={text}
          onChange={(event) => updateText(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          }}
          rows={question.questionType === 'numeric' ? 2 : 7}
          className="w-full resize-y rounded-xl border border-border/50 bg-foreground/[0.02] p-3.5 text-base leading-relaxed outline-none transition-colors motion-reduce:transition-none placeholder:text-muted-foreground/50 focus:border-primary/45 focus:bg-background sm:text-sm"
        />
      )}
      {!!images.length && <AnswerImageStrip images={images} readOnly />}
      {!!images.length && (
        <div className="flex flex-wrap gap-2">
          {images.map((image, index) => (
            <DsButton
              key={`${image.id}:${index}`}
              variant="ghost"
              size="sm"
              onClick={() => {
                const next = images.filter((_, i) => i !== index);
                onChange(next.length ? encodeImageAnswerUserAnswer(next, text) : text);
              }}
            >
              <X size={14} />
              {t('batch.removeImage', { n: index + 1 })}
            </DsButton>
          ))}
        </div>
      )}
      {isSubjectiveQuestionType(question.questionType) && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept={IMAGE_ANSWER_MIME_TYPES.join(',')}
            multiple
            className="hidden"
            onChange={(event) => void upload(event.target.files)}
          />
          {isMobilePlatform() && (
            <input
              ref={cameraRef}
              type="file"
              accept={IMAGE_ANSWER_MIME_TYPES.join(',')}
              capture="environment"
              className="hidden"
              onChange={(event) => void upload(event.target.files)}
            />
          )}
          <DsButton
            variant="outline"
            size="sm"
            disabled={uploading || !canAddImageAnswerImage(images.length)}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? (
              <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
            ) : (
              <ImagePlus size={16} />
            )}
            {t('batch.addImage')}
          </DsButton>
          {isMobilePlatform() && (
            <DsButton
              variant="outline"
              size="sm"
              disabled={uploading || !canAddImageAnswerImage(images.length)}
              onClick={() => cameraRef.current?.click()}
            >
              <Camera size={16} />
              {t('batch.takePhoto')}
            </DsButton>
          )}
        </div>
      )}
    </div>
  );
}
