import { useCallback, useEffect, useMemo, useState } from 'react';
import { normalizeQuestionImageRole, type QuestionImage } from '@/api/questionBankApi';
import { loadQuestionImageUrls, QUESTION_IMAGE_LOAD_ERROR } from './questionImageLoader';

const CACHE_LIMIT = 50;

interface ImageRequest {
  questionId: string | undefined;
  images: QuestionImage[];
}

interface ImageCache {
  request?: ImageRequest;
  urls: ReadonlyMap<string, string>;
}

// 同步或补齐指纹后，相同的附件 ID 可能指向不同版本。
function imageKey(image: QuestionImage): string {
  return JSON.stringify([image.id, image.hash, image.mime]);
}

function mergeImages(cache: ImageCache, request: ImageRequest, loaded: Record<string, string>): ImageCache {
  const urls = new Map(cache.urls);
  // 当前题复用的图片也移到末尾，避免加入新图时把正在展示的旧图淘汰。
  for (const image of request.images) {
    const key = imageKey(image);
    const url = loaded[image.id] ?? urls.get(key) ?? QUESTION_IMAGE_LOAD_ERROR;
    urls.delete(key);
    urls.set(key, url);
  }
  const limit = Math.max(CACHE_LIMIT, request.images.length);
  for (const key of urls.keys()) {
    if (urls.size <= limit) break;
    urls.delete(key);
  }
  return { request, urls };
}

export function useQuestionBankImages(
  questionId: string | undefined, images: QuestionImage[] | undefined, revealAnswers: boolean,
) {
  const [cache, setCache] = useState<ImageCache>(() => ({ urls: new Map() }));
  const refresh = useCallback(() => setCache({ urls: new Map() }), []);
  const request = useMemo(() => ({
    questionId,
    images: (images ?? []).filter(image => {
      const role = normalizeQuestionImageRole(image.role);
      return role !== 'source' && (revealAnswers || role !== 'answer');
    }),
  }), [questionId, images, revealAnswers]);

  const { urls, missing } = useMemo(() => {
    const urls: Record<string, string> = {};
    const missing: QuestionImage[] = [];
    for (const image of request.images) {
      const url = cache.urls.get(imageKey(image));
      // 失败占位只对本次请求有效。切题返回或更换图片后允许重新加载。
      if (!url || (url === QUESTION_IMAGE_LOAD_ERROR && cache.request !== request)) missing.push(image);
      else urls[image.id] = url;
    }
    return { urls, missing };
  }, [cache, request]);

  useEffect(() => {
    if (!missing.length) return;
    let cancelled = false;
    void loadQuestionImageUrls(missing).then(loaded => {
      if (!cancelled) setCache(previous => mergeImages(previous, request, loaded));
    });
    return () => { cancelled = true; };
  }, [request, missing]);

  return { urls, refresh };
}
