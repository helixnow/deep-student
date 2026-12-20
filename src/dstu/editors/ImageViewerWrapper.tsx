/**
 * 图片查看器包装组件
 *
 * 将图片显示包装为符合 DSTU EditorProps 接口的组件。
 *
 * @see 21-VFS虚拟文件系统架构设计.md 第四章 4.8
 */

import React, { Suspense, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise, CircleNotch, WarningCircle } from '@phosphor-icons/react';
import type { EditorProps, CreateEditorProps } from '../editorTypes';
import type { DstuNode } from '../types';
import { dstu } from '../api';
import { cn } from '@/lib/utils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsButton } from '@/components/ui/DsButton';
import { ImagePreviewContext } from './imagePreviewContext';

export const ImageViewerWrapper: React.FC<EditorProps | CreateEditorProps> = (props) => {
  const path = 'path' in props ? props.path.trim() : '';
  return <ImageEditor key={path} {...props} path={path} />;
};

function ImageEditor(props: (EditorProps | CreateEditorProps) & { path: string }) {
  const { t } = useTranslation(['dstu', 'common']);
  const { path } = props;
  const Preview = useContext(ImagePreviewContext);
  const [attempt, setAttempt] = useState(0);
  const [node, setNode] = useState<DstuNode | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!path || !Preview) return;
    let cancelled = false;
    // dstu.getContent 可能返回 OCR 文本或裸 base64。按路径解析节点后交给图片预览读取原始字节。
    const load = async () => {
      try {
        const result = await dstu.get(path);
        if (cancelled) return;
        if (!result.ok) throw new Error(result.error.toUserMessage());
        if (!result.value) throw new Error(t('dstu:preview.noImage'));
        setNode(result.value);
      } catch (err) {
        if (cancelled) return;
        const message = getErrorMessage(err);
        setError(message);
        showGlobalNotification('error', message);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [path, attempt, Preview, t]);

  const loading = (
    <div role="status" className="flex h-full items-center justify-center py-8">
      <CircleNotch size={24} className="animate-spin text-muted-foreground" />
      <span className="ml-2 text-muted-foreground">{t('dstu:preview.loading')}</span>
    </div>
  );

  const closeButton = props.onClose && (
    <DsButton className="self-end" variant="ghost" size="sm" onClick={props.onClose}>
      {t('common:actions.close')}
    </DsButton>
  );
  const fallback = <><div className="min-h-0 flex-1">{loading}</div>{closeButton}</>;
  return (
    <div className={cn('flex h-full min-h-0 flex-col', props.className)}>
      {!path || !Preview || error ? (
        <>
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-4 py-8">
            <WarningCircle size={32} className="text-destructive" />
            <span className="max-w-md text-center text-destructive">
              {error || t(!Preview || props.mode === 'create' ? 'dstu:errors.internal' : 'dstu:preview.noImage')}
            </span>
            {path && Preview && (
              <DsButton variant="primary" onClick={() => {
                setError(null);
                setAttempt(previous => previous + 1);
              }}>
                <ArrowClockwise size={16} />
                {t('common:actions.retry')}
              </DsButton>
            )}
          </div>
          {closeButton}
        </>
      ) : node ? (
        <Suspense fallback={fallback}>
          <Preview node={node} closeButton={closeButton} />
        </Suspense>
      ) : fallback}
    </div>
  );
}

export default ImageViewerWrapper;
