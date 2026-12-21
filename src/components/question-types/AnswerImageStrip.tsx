/**
 * 图片作答展示组件：信封解码 → 缩略图条 + 文字补充。
 *
 * 供三处共用：作答区回显（未提交预览 / 已提交只读）、提交结果卡、
 * 历史回看。缩略图经 vfs_get_attachment_content 取 base64（与题目图片
 * 同款路径），带 LRU 式缓存避免切题重取。
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Image as ImageIcon, X } from '@phosphor-icons/react';

import type { QuestionImage } from '@/api/questionBankApi';
import { DsButton } from '@/components/ui/DsButton';
import { fetchImageAnswerDataUrl } from './imageAnswerUpload';

/** data URL 缓存：会话级模块缓存（附件 ID、内容哈希与 MIME），容量 50 与题目图片回显一致 */
const dataUrlCache = new Map<string, string>();
const DATA_URL_CACHE_MAX = 50;

function cachePut(id: string, url: string): void {
  dataUrlCache.set(id, url);
  if (dataUrlCache.size > DATA_URL_CACHE_MAX) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest !== undefined) dataUrlCache.delete(oldest);
  }
}

export interface AnswerImageStripProps {
  images: QuestionImage[];
  /** 已提交/只读模式下隐藏删除按钮 */
  readOnly?: boolean;
  onRemove?: (id: string) => void;
}

function imageKey(image: QuestionImage): string {
  return JSON.stringify([image.id, image.hash, image.mime]);
}

export const AnswerImageStrip: React.FC<AnswerImageStripProps> = (props) => (
  <ImageStripContent key={JSON.stringify(props.images.map(imageKey))} {...props} />
);

function ImageThumbnail({ image, name, expanded, onToggle }: {
  image: QuestionImage;
  name: string;
  expanded: boolean;
  onToggle: (url: string) => void;
}) {
  const { t } = useTranslation('common');
  // The parent is keyed by the image list. Keep this URL even if other strips evict it.
  const [initialImage] = useState(image);
  const [url, setUrl] = useState<string | null | undefined>(() => dataUrlCache.get(imageKey(image)));
  useEffect(() => {
    if (url !== undefined) return;
    let cancelled = false;
    void fetchImageAnswerDataUrl(initialImage).catch(() => null).then(next => {
      if (cancelled) return;
      if (next) cachePut(imageKey(initialImage), next);
      setUrl(next);
    });
    return () => { cancelled = true; };
  }, [initialImage, url]);

  return (
    <DsButton
      variant="ghost"
      size="sm"
      aria-label={url === null ? t('common:retry') + ' ' + name : name}
      aria-expanded={url ? expanded : undefined}
      aria-disabled={url === undefined}
      aria-busy={url === undefined}
      className="!h-20 w-20 flex-col !gap-1 overflow-hidden !whitespace-normal rounded-md border-border/60 bg-muted/40 !px-0 !text-xs !leading-tight focus-visible:ring-inset"
      onClick={event => {
        event.stopPropagation();
        if (url === null) setUrl(undefined);
        else if (url) onToggle(url);
      }}
      onKeyDown={event => event.stopPropagation()}
    >
      {url ? (
        <img src={url} alt={name} className="h-full w-full object-cover" />
      ) : url === null ? (
        <>
          <span>{t('common:messages.error.load_failed')}</span>
          <span className="text-primary">{t('common:retry')}</span>
        </>
      ) : (
        <ImageIcon size={20} aria-label={t('common:loading')} />
      )}
    </DsButton>
  );
}

function ImageStripContent({ images, readOnly = false, onRemove }: AnswerImageStripProps) {
  const { t } = useTranslation('common');
  const [preview, setPreview] = useState<{ index: number; url: string } | null>(null);
  const imageName = (index: number) => images[index].name || t('common:imageViewer.image_alt', { index: index + 1 });

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {images.map((image, index) => (
          <div key={index} className="flex shrink-0 flex-col items-center gap-1">
            <ImageThumbnail
              image={image}
              name={imageName(index)}
              expanded={preview?.index === index}
              onToggle={url => setPreview(current => current?.index === index ? null : { index, url })}
            />
            {!readOnly && onRemove && (
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('common:ui.buttons.remove_image') + ' ' + imageName(index)}
                className="rounded-full"
                onClick={event => {
                  event.stopPropagation();
                  onRemove(image.id);
                }}
                onKeyDown={event => event.stopPropagation()}
              >
                <X size={16} weight="bold" />
              </DsButton>
            )}
          </div>
        ))}
      </div>
      {preview && (
        <img
          src={preview.url}
          alt={imageName(preview.index)}
          className="max-h-[70vh] max-w-full rounded-md border border-border/60 object-contain"
        />
      )}
    </div>
  );
}

export interface ImageAnswerDisplayProps {
  images: QuestionImage[];
  text: string;
}

/** 已提交信封的只读展示（结果卡 / 历史回看） */
export const ImageAnswerDisplay: React.FC<ImageAnswerDisplayProps> = ({ images, text }) => {
  const { t } = useTranslation(['practice']);
  return (
    <div className="space-y-2">
      <div className="text-xs text-muted-foreground">
        {t('editor.imageAnswerCount', { count: images.length, defaultValue: `手写图片作答（${images.length} 张）` })}
      </div>
      <AnswerImageStrip images={images} readOnly />
      {text.trim() && (
        <div className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere] border-l-2 border-border pl-2">{text}</div>
      )}
    </div>
  );
};
