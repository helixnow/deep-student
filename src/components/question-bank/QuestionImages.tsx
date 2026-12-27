import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  CaretDown,
  CaretUp,
  CircleNotch,
  WarningCircle,
  ImageIcon,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { loadQuestionImageUrls, QUESTION_IMAGE_LOAD_ERROR } from '@/components/questionImageLoader';
import {
  isAnswerQuestionImage,
  normalizeQuestionImageRole,
  questionImageKey,
  type QuestionImage,
} from '@/api/questionBankApi';

/** 内联放大预览图片：点击在题目区内展开/收起，不使用遮罩层灯箱 */
export const InlineZoomImage: React.FC<{
  src: string;
  alt: string;
  onError: () => void;
  collapsedClassName?: string;
}> = React.memo(({ src, alt, onError, collapsedClassName = 'max-h-64' }) => {
  const [expanded, setExpanded] = React.useState(false);
  const { t } = useTranslation('practice');
  return (
    <DsButton
      type="button"
      variant="ghost"
      onClick={() => setExpanded(v => !v)}
      className={cn(
        '!block !h-auto w-full !p-0 !rounded-none hover:bg-transparent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40',
        expanded ? 'cursor-zoom-out' : 'cursor-zoom-in'
      )}
      aria-expanded={expanded}
      aria-label={expanded ? t('editor.imageCollapse') : t('editor.imageExpand')}
      title={expanded ? t('editor.imageCollapse') : t('editor.imageExpand')}
    >
      <img
        src={src}
        alt={alt}
        onError={onError}
        loading="lazy"
        className={cn(
          'w-full object-contain transition-[max-height] duration-300 ease-out',
          expanded ? 'max-h-[70vh]' : collapsedClassName
        )}
      />
    </DsButton>
  );
});
InlineZoomImage.displayName = 'InlineZoomImage';

export const ImageLoadFailure: React.FC<{
  name?: string;
  retry: () => void;
  className?: string;
}> = ({ name, retry, className }) => {
  const { t } = useTranslation('exam_sheet');
  return (
    <div className={cn('flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground', className)}>
      <span role="status" className="inline-flex items-center gap-1">
        <WarningCircle size={16} />{t('image.load_failed')}
      </span>
      <DsButton
        type="button"
        variant="outline"
        size="sm"
        className="min-h-[44px] min-w-[44px]"
        aria-label={name ? t('common:retry') + ' ' + name : undefined}
        onClick={retry}
      >
        {t('common:retry')}
      </DsButton>
    </div>
  );
};

interface QuestionImageSlotProps {
  image: QuestionImage;
  url: string | undefined;
  collapsedClassName: string;
  placeholderClassName: string;
  iconSize: number;
}

export const QuestionImageSlot: React.FC<QuestionImageSlotProps> = props => {
  return <ImageContent key={questionImageKey(props.image)} {...props} />;
};

function ImageContent({ image, url, collapsedClassName, placeholderClassName, iconSize }: QuestionImageSlotProps) {
  const { t } = useTranslation('common');
  const [retry, setRetry] = React.useState<{ original?: string; result?: string }>();
  const src = retry && retry.original === url ? retry.result : url;
  if (src === QUESTION_IMAGE_LOAD_ERROR) {
    return (
      <ImageLoadFailure
        className={placeholderClassName}
        name={image.name}
        retry={() => {
          setRetry({ original: url });
          void loadQuestionImageUrls([image]).then(urls => setRetry({ original: url, result: urls[image.id] }));
        }}
      />
    );
  }
  if (src) {
    return (
      <InlineZoomImage
        src={src}
        alt={image.name}
        collapsedClassName={collapsedClassName}
        onError={() => setRetry({ original: url, result: QUESTION_IMAGE_LOAD_ERROR })}
      />
    );
  }
  return (
    <div className={cn('w-full flex items-center justify-center text-muted-foreground', placeholderClassName)}>
      <CircleNotch size={iconSize} aria-label={t('loading')} className="animate-spin" />
    </div>
  );
}

/** 原卷可能包含手写答案。练习时只在用户主动展开后读图，收起时释放原图。 */
export const QuestionSourceImages: React.FC<{
  images: readonly QuestionImage[];
  defaultExpanded?: boolean;
}> = ({ images, defaultExpanded = false }) => {
  const [expanded, setExpanded] = React.useState(defaultExpanded);
  const [imageUrls, setImageUrls] = React.useState<Record<string, string>>({});
  const { t } = useTranslation('exam_sheet');
  const sources = React.useMemo(
    () => images.filter(img => normalizeQuestionImageRole(img.role) === 'source'),
    [images],
  );
  React.useEffect(() => {
    if (!expanded || !sources.length) return;
    let cancelled = false;
    void loadQuestionImageUrls(sources, undefined, 'version').then(urls => {
      if (!cancelled) setImageUrls(urls);
    });
    return () => { cancelled = true; };
  }, [expanded, sources]);

  if (!sources.length) return null;
  return (
    <div className="my-2 min-w-0 rounded-lg border border-border/40 bg-muted/10 overflow-hidden">
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        className="w-full !h-auto !justify-start !rounded-none flex items-center gap-2 !px-3 !py-2 min-h-[44px] text-xs text-muted-foreground hover:bg-[var(--interactive-hover)] transition-colors"
        aria-expanded={expanded}
        onClick={() => {
          if (expanded) setImageUrls({});
          setExpanded(v => !v);
        }}
      >
        <ImageIcon size={14} className="flex-shrink-0" />
        <span className="flex-1 text-left">
          {t('image.source_images_bubble', {
            count: sources.length,
          })}
        </span>
        {expanded ? <CaretUp size={14} /> : <CaretDown size={14} />}
      </DsButton>
      {expanded && (
        <div className={cn(
          'grid gap-2 p-2 pt-0',
          sources.length === 1 ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'
        )}>
          {sources.map((img) => (
            <div key={questionImageKey(img)} className="rounded-lg overflow-hidden border border-border/30 bg-muted/20">
              <QuestionImageSlot
                url={imageUrls[questionImageKey(img)] ?? imageUrls[img.id]}
                image={img}
                collapsedClassName="max-h-64"
                placeholderClassName="h-24"
                iconSize={16}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

/** 题目图片区：区分确认图片（裁剪/上传）与自动关联来源截图（不含答案图，防止答题前剧透） */
export const QuestionImagesSection: React.FC<{
  images: QuestionImage[];
  imageUrls: Record<string, string>;
  collapsedClassName: string;
  placeholderClassName: string;
  iconSize: number;
  singleGridClassName?: string;
  expandSources?: boolean;
}> = ({
  images,
  imageUrls,
  collapsedClassName,
  placeholderClassName,
  iconSize,
  singleGridClassName = 'grid-cols-1',
  expandSources = false,
}) => {
  if (images.length === 0) return null;
  // 未标角色的历史手动上传图按题干显示，不能仅凭文件名把它折叠。
  const confirmedImages = images.filter(img =>
    normalizeQuestionImageRole(img.role) !== 'source' && !isAnswerQuestionImage(img));
  return (
    <>
      {confirmedImages.length > 0 && (
        <div className={cn(
          'grid gap-2',
          confirmedImages.length === 1 ? singleGridClassName : 'grid-cols-1 sm:grid-cols-2'
        )}>
          {confirmedImages.map((img) => (
            <div key={questionImageKey(img)} className="rounded-lg overflow-hidden border border-border/40 bg-muted/20">
              <QuestionImageSlot
                url={imageUrls[questionImageKey(img)] ?? imageUrls[img.id]}
                image={img}
                collapsedClassName={collapsedClassName}
                placeholderClassName={placeholderClassName}
                iconSize={iconSize}
              />
            </div>
          ))}
        </div>
      )}
      <QuestionSourceImages
        key={JSON.stringify(images.map(({ id, hash, mime, role }) => [id, hash, mime, role]))}
        images={images}
        defaultExpanded={expandSources}
      />
    </>
  );
};

/** 答案/解析配图区：仅在浏览模式或提交/揭示答案后渲染 */
export const QuestionAnswerImagesBlock: React.FC<{
  images: QuestionImage[];
  imageUrls: Record<string, string>;
  collapsedClassName?: string;
  placeholderClassName?: string;
  iconSize?: number;
}> = ({
  images,
  imageUrls,
  collapsedClassName = 'max-h-64',
  placeholderClassName = 'h-24',
  iconSize = 18,
}) => {
  const answerImages = images.filter((img) => isAnswerQuestionImage(img));
  if (answerImages.length === 0) return null;
  return (
    <div className="mt-2 grid grid-cols-1 gap-2" data-testid="qbank-answer-images">
      {answerImages.map((img) => (
        <div key={questionImageKey(img)} className="rounded-lg overflow-hidden border border-border/40 bg-muted/20">
          <QuestionImageSlot
            url={imageUrls[questionImageKey(img)] ?? imageUrls[img.id]}
            image={img}
            collapsedClassName={collapsedClassName}
            placeholderClassName={placeholderClassName}
            iconSize={iconSize}
          />
        </div>
      ))}
    </div>
  );
};
