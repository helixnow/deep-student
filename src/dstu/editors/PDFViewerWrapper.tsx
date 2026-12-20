/**
 * PDF 查看器包装组件
 *
 * 将 TextbookContentView 包装为符合 DSTU EditorProps 接口的组件。
 * 渲染完整的教材 PDF 查看器，通过 DSTU 获取元数据。
 *
 * @see 21-VFS虚拟文件系统架构设计.md 第四章 4.8
 */

import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleNotch, WarningCircle, ArrowClockwise } from '@phosphor-icons/react';
import type { EditorProps, CreateEditorProps } from '../editorTypes';
import { getErrorMessage } from '@/utils/errorUtils';
import { dstu } from '../api';
import type { DstuNode } from '../types';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';

// 懒加载 TextbookContentView（DSTU 原生实现）
const TextbookContentView = lazy(() => import('@/features/learning-hub/apps/views/TextbookContentView'));

/**
 * PDF 查看器包装组件
 *
 * 渲染完整的 TextbookAppPanel（教材查看器）
 */
export const PDFViewerWrapper: React.FC<EditorProps | CreateEditorProps> = (props) => {
  const { t } = useTranslation(['dstu', 'textbook', 'common']);
  const path = 'path' in props && props.path?.trim() ? props.path : null;
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    path: string; attempt: number; node?: DstuNode; error?: string;
  } | null>(null);

  // 同一编辑器切换教材时，旧请求的成功、错误和通知都只属于原文档。
  useEffect(() => {
    setLoaded(null);
    if (!path) return;
    let cancelled = false;
    const fail = (message: string) => {
      if (cancelled) return;
      setLoaded({ path, attempt, error: message });
      showGlobalNotification('error', message);
    };
    void dstu.get(path).then(result => {
      if (cancelled) return;
      if (!result.ok) fail(result.error.toUserMessage());
      else if (!result.value) fail(t('textbook:errors.noFile'));
      else setLoaded({ path, attempt, node: result.value });
    }).catch(err => fail(getErrorMessage(err)));
    return () => { cancelled = true; };
  }, [path, attempt, t]);

  const current = loaded && loaded.path === path && loaded.attempt === attempt ? loaded : null;
  const dstuNode = current?.node;
  const error = path ? current?.error :
    t(props.mode === 'create' ? 'dstu:errors.internal' : 'textbook:errors.noFile');

  // 加载状态
  if (path && !current) {
    return (
      <div className={cn('flex items-center justify-center h-full py-8', props.className)}>
        <CircleNotch size={24} className="animate-spin text-muted-foreground" />
        <span className="ml-2 text-muted-foreground">{t('dstu:preview.loading')}</span>
      </div>
    );
  }

  // 错误状态或没有节点
  if (error || !dstuNode) {
    const onClose = 'onClose' in props ? props.onClose : undefined;
    return (
      <div className={cn('flex flex-col items-center justify-center h-full py-8 gap-4', props.className)}>
        <WarningCircle size={32} className="text-destructive" />
        <span className="text-destructive text-center max-w-md">
          {error || t('textbook:errors.noFile')}
        </span>
        <div className="flex gap-2">
          {path && (
            <DsButton variant="primary" onClick={() => setAttempt(previous => previous + 1)}>
              <ArrowClockwise size={16} />
              {t('common:actions.retry')}
            </DsButton>
          )}
          {onClose && (
            <DsButton variant="outline" onClick={onClose}>
              {t('common:actions.close')}
            </DsButton>
          )}
        </div>
      </div>
    );
  }

  // 获取 onClose 回调
  const onClose = 'onClose' in props ? props.onClose : undefined;

  return (
    <Suspense
      fallback={
        <div className={cn('flex items-center justify-center h-full py-8', props.className)}>
          <CircleNotch size={24} className="animate-spin text-muted-foreground" />
          <span className="ml-2 text-muted-foreground">{t('dstu:preview.loading')}</span>
        </div>
      }
    >
      <TextbookContentView
        node={dstuNode}
        onClose={onClose}
      />
    </Suspense>
  );
};

export default PDFViewerWrapper;
