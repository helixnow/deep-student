/**
 * Chat V2 - 媒体时间戳引用徽章 `[媒体@file_xxx:12:34]` →「▶ 12:34 · 文件名」
 *
 * 点击派发 media-ref:open（经典壳 useChatPageEvents / 工作台 WorkbenchEventBridge
 * 打开资源后以 media-ref:focus 带回执重发，媒体视图 seek + 播放）。
 * 文件名经 dstu_get 解析并做模块级缓存（同一回答里多处引用同一资源只查一次）。
 */

import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Play } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { dispatchOpenMediaRef } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { formatMediaRefTimestamp } from '@/features/learning-hub/apps/views/media/mediaRefTime';

interface NameRequest {
  result: Promise<string | null>;
  readers: number;
}

const nameCache = new Map<string, NameRequest>();

// 同一回答多处时间戳合用请求，最后一个徽章卸载就释放。重新打开时应重新检查名称和访问权限。
function getNameRequest(resourceId: string): NameRequest {
  const cached = nameCache.get(resourceId);
  if (cached) return cached;
  const result = invoke<{ name?: string; title?: string } | null>('dstu_get', {
    path: `/${resourceId}`,
  })
    .then((node) => node?.name?.trim() || node?.title?.trim() || null)
    .catch(() => null);
  const request = { result, readers: 0 };
  nameCache.set(resourceId, request);
  void result.then((name) => {
    if ((!name || !request.readers) && nameCache.get(resourceId) === request) {
      nameCache.delete(resourceId);
    }
  });
  return request;
}

/** 预览打开时复用徽章的读取结果；无徽章时只合并并发读取。 */
export function resolveMediaResourceName(resourceId: string): Promise<string | null> {
  return getNameRequest(resourceId).result;
}

/** 测试用 */
export function clearMediaResourceNameCache(): void {
  nameCache.clear();
}

export interface MediaCitationBadgeProps {
  resourceId: string;
  seconds: number;
  className?: string;
}

export const MediaCitationBadge: React.FC<MediaCitationBadgeProps> = ({
  resourceId,
  seconds,
  className,
}) => {
  const { t } = useTranslation(['learningHub']);
  const [resolved, setResolved] = useState<{ id: string; name: string | null } | null>(null);
  const name = resolved?.id === resourceId ? resolved.name : null;

  useEffect(() => {
    let alive = true;
    const request = getNameRequest(resourceId);
    request.readers++;
    void request.result.then((value) => {
      if (alive) setResolved({ id: resourceId, name: value });
    });
    return () => {
      alive = false;
      request.readers--;
      if (!request.readers && nameCache.get(resourceId) === request) nameCache.delete(resourceId);
    };
  }, [resourceId]);

  const time = formatMediaRefTimestamp(seconds);
  const displayName = name || t('learningHub:mediaRef.unknownMedia');
  const label = t('learningHub:mediaRef.badgeLabel', { name: displayName, time });

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dispatchOpenMediaRef(resourceId, seconds, undefined, resolveChatPreviewSource(e.currentTarget));
    },
    [resourceId, seconds],
  );

  return (
    <DsButton
      variant="ghost"
      size="sm"
      onClick={handleClick}
      title={label}
      aria-label={label}
      data-media-ref-badge="true"
      className={cn(
        'mx-0.5 !inline-flex !h-auto min-h-6 max-w-[min(260px,calc(100%-0.25rem))] items-center !gap-1 rounded-md !px-1.5 py-px align-middle',
        'border border-primary/20 bg-primary/[0.08] text-xs font-medium leading-5 text-primary',
        'transition-colors duration-150 hover:border-primary/40 hover:bg-primary/15 motion-reduce:transition-none',
        'outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
        'dark:bg-primary/15 dark:hover:bg-primary/25',
        className,
      )}
    >
      <Play size={10} weight="fill" aria-hidden="true" className="shrink-0" />
      <span className="shrink-0 tabular-nums">{time}</span>
      {name && (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
          <span className="min-w-0 truncate">{name}</span>
        </>
      )}
    </DsButton>
  );
};

export default MediaCitationBadge;
