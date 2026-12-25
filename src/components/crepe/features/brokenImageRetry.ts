/**
 * 未保存笔记破图纯图片重载控制器（实例级，纯前端 DOM/资源层）
 *
 * 背景：当笔记处于未保存脏态（saveState !== 'saved'）时，NotesWorkspaceApp 刻意阻止
 * 整窗重挂以保护用户输入、焦点、选区与撤销栈；但 Milkdown createSrcBinder 对相同相对路径
 * 短路且 Vue 持有 src.value，导致同步补齐 notes_assets/* 后破图不会自动恢复。
 *
 * 本模块仅针对容器内处于破图状态（crepe-image--broken）且指向 notes_assets/... 的图片：
 * - 不触发任何 ProseMirror 文档事务、不修改 Markdown、不触碰选区/焦点/撤销栈/saveState；
 * - 监听同步完成事件（窗口与 Tauri 事件合并去重）后，按路径共享单次 get_image_as_base64 请求；
 * - 成功后直接更新破损 <img> 的 src 为 data URL，并防备 Milkdown/Vue 同路径回写覆盖；
 * - 健康图片零触碰，卸载时彻底清理全部监听与在途回调，杜绝内存与晚到回调污染。
 */

import { invoke } from '@tauri-apps/api/core';
import i18next from 'i18next';
import { emitImageUploadDebug } from '@/shared/debug/channels/crepeImageUpload';

export const BROKEN_IMAGE_CLASS = 'crepe-image--broken';

const isTauriEnv = (): boolean => {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
};

/**
 * 归一化并校验笔记相对图片路径（仅接受 notes_assets/...，拒绝路径穿越与非本地协议）。
 */
export const normalizeNoteAssetRelativePath = (rawUrl: string): string | null => {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(?:https?:|blob:|data:|vfs:|asset:|tauri:)/i.test(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized.startsWith('notes_assets/')) return null;
  const segments = normalized.split('/');
  if (segments.length < 2 || segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return normalized;
};

/**
 * 将已落盘的 notes_assets/... 相对路径通过宿主命令读取为可渲染的 data URL。
 * 非 Tauri 环境或文件仍不存在时返回 null（不抛异常）。
 */
export const resolveNoteAssetDataUrl = async (relativePath: string): Promise<string | null> => {
  const normalized = normalizeNoteAssetRelativePath(relativePath);
  if (!normalized || !isTauriEnv()) return null;
  try {
    const base64Data = await invoke<string>('get_image_as_base64', { relativePath: normalized });
    if (!base64Data) return null;
    return base64Data.startsWith('data:') ? base64Data : `data:image/jpeg;base64,${base64Data}`;
  } catch {
    return null;
  }
};

export interface BrokenImageRetryOptions {
  container: HTMLElement;
  isDestroyed?: () => boolean;
  /** 可选注入，默认调用宿主 get_image_as_base64（resolveNoteAssetDataUrl） */
  resolveDataUrl?: (relativePath: string) => Promise<string | null>;
}

export interface BrokenImageRetryController {
  registerBrokenImage: (img: HTMLImageElement) => void;
  retryNow: () => Promise<void>;
  dispose: () => void;
}

/**
 * 统一的 Crepe 图片加载失败处理：标记破图样式、补齐回退 alt、绑定一次性 load 恢复回调，
 * 并可选通知实例级破图重载控制器登记该元素。
 */
export function handleCrepeImageLoadError(
  event: Event,
  onBrokenImage?: (img: HTMLImageElement) => void,
): void {
  const img = event.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (!img.classList.contains(BROKEN_IMAGE_CLASS)) {
    // 本地相对路径可能在异步代理返回图片之前触发 error。
    // 代理加载成功后恢复预览与灯箱，保留原始说明。
    const rawFallback = i18next.t('notes:crepe.image.load_failed', { defaultValue: 'Image load failed' });
    const fallback = typeof rawFallback === 'string' && rawFallback ? rawFallback : 'Image load failed';
    const hadAlt = Boolean(img.alt);
    img.classList.add(BROKEN_IMAGE_CLASS);
    if (!hadAlt) img.alt = fallback;
    img.addEventListener(
      'load',
      () => {
        img.classList.remove(BROKEN_IMAGE_CLASS);
        if (!hadAlt && img.alt === fallback) img.alt = '';
      },
      { once: true },
    );
  }
  onBrokenImage?.(img);
}

function isSyncCompletedPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const detail = payload as { phase?: unknown; outcome?: unknown };
  return detail.phase === 'completed' || detail.outcome === 'completed';
}

export function createBrokenImageRetryController(
  options: BrokenImageRetryOptions,
): BrokenImageRetryController {
  const { container, isDestroyed } = options;
  const resolveDataUrl = options.resolveDataUrl ?? resolveNoteAssetDataUrl;

  let disposed = false;
  let flushScheduled = false;
  let fullRetryQueued = false;
  let reapplyingSrc = false;

  const brokenEntries = new Map<HTMLImageElement, string>();
  const inFlightByPath = new Map<string, Promise<string | null>>();
  const recheckAfterInFlight = new Set<string>();
  const scopedRetryPaths = new Set<string>();
  const appliedDataUrlByImg = new WeakMap<
    HTMLImageElement,
    { relativePath: string; dataUrl: string }
  >();

  const isActive = () => !disposed && !isDestroyed?.();

  const pruneDetached = () => {
    for (const img of brokenEntries.keys()) {
      if (!img.isConnected || !container.contains(img)) {
        brokenEntries.delete(img);
      }
    }
  };

  const registerBrokenImage = (img: HTMLImageElement) => {
    if (!isActive()) return;
    if (!img.isConnected || !container.contains(img)) return;
    const rawSrc = img.getAttribute('src') || '';
    const relativePath = normalizeNoteAssetRelativePath(rawSrc);
    if (!relativePath) {
      brokenEntries.delete(img);
      return;
    }
    if (!img.classList.contains(BROKEN_IMAGE_CLASS)) return;
    brokenEntries.set(img, relativePath);
  };

  const collectBrokenTargets = (
    onlyPaths?: ReadonlySet<string>,
  ): Map<string, HTMLImageElement[]> => {
    pruneDetached();
    // 补扫容器内已挂破图标记的块图与内联图（涵盖挂载前或非 ImageBlock 回调触发的破图）
    container
      .querySelectorAll<HTMLImageElement>(`img.${BROKEN_IMAGE_CLASS}`)
      .forEach((img) => {
        registerBrokenImage(img);
      });

    const grouped = new Map<string, HTMLImageElement[]>();
    for (const [img, recordedPath] of brokenEntries.entries()) {
      if (!img.isConnected || !container.contains(img)) {
        brokenEntries.delete(img);
        continue;
      }
      if (!img.classList.contains(BROKEN_IMAGE_CLASS)) {
        brokenEntries.delete(img);
        continue;
      }
      const currentPath = normalizeNoteAssetRelativePath(img.getAttribute('src') || '');
      if (!currentPath) {
        brokenEntries.delete(img);
        continue;
      }
      const targetPath = currentPath !== recordedPath ? currentPath : recordedPath;
      if (targetPath !== recordedPath) {
        brokenEntries.set(img, targetPath);
      }
      if (onlyPaths && !onlyPaths.has(targetPath)) {
        continue;
      }
      const list = grouped.get(targetPath);
      if (list) list.push(img);
      else grouped.set(targetPath, [img]);
    }
    return grouped;
  };

  const scheduleFlush = () => {
    if (!isActive() || flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      if (!isActive()) return;
      const runFull = fullRetryQueued;
      fullRetryQueued = false;
      const paths = runFull ? undefined : new Set(scopedRetryPaths);
      scopedRetryPaths.clear();
      if (runFull) {
        void runRetry();
      } else if (paths && paths.size > 0) {
        void runRetry(paths);
      }
    });
  };

  const scheduleRetry = () => {
    if (!isActive()) return;
    fullRetryQueued = true;
    scheduleFlush();
  };

  const scheduleScopedRecheck = (relativePath: string) => {
    if (!isActive()) return;
    scopedRetryPaths.add(relativePath);
    scheduleFlush();
  };

  const fetchDedupedDataUrl = (relativePath: string): Promise<string | null> => {
    const existing = inFlightByPath.get(relativePath);
    if (existing) {
      // 在途读图期间又收到补齐通知：记录尾随复查，仅当旧请求失败且仍破损时补读一次；
      // 若旧请求已成功返回 data URL，则清除标记，绝不额外读图或循环。
      recheckAfterInFlight.add(relativePath);
      return existing;
    }
    const pending = (async () => {
      try {
        return await resolveDataUrl(relativePath);
      } catch {
        return null;
      }
    })();
    inFlightByPath.set(relativePath, pending);
    void pending.then((dataUrl) => {
      if (inFlightByPath.get(relativePath) === pending) {
        inFlightByPath.delete(relativePath);
      }
      const needsRecheck = recheckAfterInFlight.delete(relativePath);
      if (needsRecheck && !dataUrl && isActive()) {
        scheduleScopedRecheck(relativePath);
      }
    });
    return pending;
  };

  const runRetry = async (onlyPaths?: ReadonlySet<string>): Promise<void> => {
    if (!isActive()) return;
    const grouped = collectBrokenTargets(onlyPaths);
    if (grouped.size === 0) return;

    const tasks: Array<Promise<void>> = [];

    for (const [relativePath, images] of grouped.entries()) {
      tasks.push(
        fetchDedupedDataUrl(relativePath).then((dataUrl) => {
          if (!isActive() || !dataUrl) return;
          for (const img of images) {
            if (!isActive() || !img.isConnected || !container.contains(img)) continue;
            if (!img.classList.contains(BROKEN_IMAGE_CLASS)) {
              brokenEntries.delete(img);
              continue;
            }
            const livePath = normalizeNoteAssetRelativePath(img.getAttribute('src') || '');
            if (livePath !== relativePath) {
              // 用户已切换为其它路径或已由他处恢复，绝不回写覆写
              continue;
            }
            appliedDataUrlByImg.set(img, { relativePath, dataUrl });
            brokenEntries.delete(img);
            reapplyingSrc = true;
            try {
              img.setAttribute('src', dataUrl);
            } finally {
              reapplyingSrc = false;
            }
            emitImageUploadDebug('image_render', 'info', '破图经同步完成纯图片重载恢复', {
              relativePath,
              dataUrlLength: dataUrl.length,
            });
          }
        }),
      );
    }

    await Promise.all(tasks);
  };

  const retryNow = (): Promise<void> => runRetry();

  // 捕获阶段监听容器内全部 <img> error（含内联图），防止漏登记
  const onContainerImageError = (event: Event) => {
    if (!isActive()) return;
    const target = event.target;
    if (!(target instanceof HTMLImageElement)) return;
    if (!normalizeNoteAssetRelativePath(target.getAttribute('src') || '')) return;
    handleCrepeImageLoadError(event, registerBrokenImage);
  };
  container.addEventListener('error', onContainerImageError, true);

  // 监听 DOM 移除与 Vue 同路径回写覆盖（绝不改文档事务）
  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          if (!isActive() || reapplyingSrc) return;
          let shouldPrune = false;
          for (const mutation of mutations) {
            if (mutation.type === 'childList' && mutation.removedNodes.length > 0) {
              shouldPrune = true;
              continue;
            }
            if (
              mutation.type === 'attributes'
              && mutation.attributeName === 'src'
              && mutation.target instanceof HTMLImageElement
            ) {
              const img = mutation.target;
              const applied = appliedDataUrlByImg.get(img);
              if (!applied) continue;
              const currentRaw = img.getAttribute('src') || '';
              if (currentRaw === applied.dataUrl) continue;
              const currentNormalized = normalizeNoteAssetRelativePath(currentRaw);
              if (currentNormalized === applied.relativePath) {
                // Vue 响应式重绘将 src 写回原破图相对路径：仅针对该节点重应用已恢复的 data URL
                reapplyingSrc = true;
                try {
                  img.setAttribute('src', applied.dataUrl);
                } finally {
                  reapplyingSrc = false;
                }
              } else {
                // 图片已切换为其他资源，解除旧绑定
                appliedDataUrlByImg.delete(img);
              }
            }
          }
          if (shouldPrune) pruneDetached();
        })
      : null;
  observer?.observe(container, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src'],
  });

  const onSyncProgressWindowEvent = (event: Event) => {
    if (!isActive()) return;
    if (isSyncCompletedPayload((event as CustomEvent).detail)) {
      scheduleRetry();
    }
  };
  const onLocalChangeWindowEvent = () => {
    if (!isActive()) return;
    scheduleRetry();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('data-governance-sync-progress', onSyncProgressWindowEvent);
    window.addEventListener('data-governance:local-change', onLocalChangeWindowEvent);
  }

  let unlistenTauriSync: (() => void) | null = null;
  void import('@tauri-apps/api/event')
    .then(({ listen }) => {
      if (disposed || typeof listen !== 'function') return undefined;
      return listen<{ phase?: string; outcome?: string | null }>(
        'data-governance-sync-progress',
        (event) => {
          if (!isActive()) return;
          if (isSyncCompletedPayload(event.payload)) {
            scheduleRetry();
          }
        },
      );
    })
    .then((stop) => {
      if (typeof stop !== 'function') return;
      if (disposed) stop();
      else unlistenTauriSync = stop;
    })
    .catch(() => {
      // 非 Tauri 环境静默降级，仅依赖 window 事件
    });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    flushScheduled = false;
    fullRetryQueued = false;
    scopedRetryPaths.clear();
    container.removeEventListener('error', onContainerImageError, true);
    observer?.disconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('data-governance-sync-progress', onSyncProgressWindowEvent);
      window.removeEventListener('data-governance:local-change', onLocalChangeWindowEvent);
    }
    unlistenTauriSync?.();
    unlistenTauriSync = null;
    brokenEntries.clear();
    inFlightByPath.clear();
    recheckAfterInFlight.clear();
  };

  return {
    registerBrokenImage,
    retryNow,
    dispose,
  };
}
