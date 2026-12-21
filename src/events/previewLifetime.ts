import { listen } from '@tauri-apps/api/event';
import type { DstuWatchEvent } from '@/dstu/types';
import type { ISessionManager } from '@/features/chat/core/session/types';
import type { FinderStoreApi } from '@/features/learning-hub/stores/finderStore';
import { normalizeResourceInstanceKey } from '@/shared/content/resourceIdentity';
import { subscribeWorkbenchHost } from '@/shared/workbenchHost';
import { useStudySpaceStore } from '@/stores/studySpaceStore';

type Subscribe = (name: string, handler: (event: DstuWatchEvent) => void) => () => void;

/** 切走再返回也应撤销原查询。独立会话窗只跟随自身实例，不跟随主窗的会话。 */
export function createPreviewController(
  host: { isEnabled(): boolean },
  mainSession?: Pick<ISessionManager, 'getCurrentSessionId' | 'subscribe'>,
  subscribe?: Subscribe,
) {
  const controller = new AbortController();
  const sessionId = mainSession?.getCurrentSessionId();
  const workbench = host.isEnabled();
  const offSpace = useStudySpaceStore.subscribe((next, prev) => {
    if (next.activeSpaceId !== prev.activeSpaceId) controller.abort();
  });
  const offSession = mainSession?.subscribe(event => {
    if (event.type === 'current-session-changed' && mainSession.getCurrentSessionId() !== sessionId) {
      controller.abort();
    }
  });
  const offHost = subscribeWorkbenchHost(() => {
    if (host.isEnabled() !== workbench) controller.abort();
  });
  controller.signal.addEventListener('abort', () => {
    offSpace();
    offSession?.();
    offHost();
  }, { once: true });
  return {
    controller,
    isStale: () => controller.signal.aborted,
    watchSource(id: string) {
      if (controller.signal.aborted) return;
      const off = subscribePreviewRemoval(id, () => controller.abort(), subscribe);
      controller.signal.addEventListener('abort', off, { once: true });
    },
  };
}

/** 删除事件可能早于正在读取的 VFS 记录返回。用路径或节点 ID 匹配，不能用文件名。 */
export function subscribePreviewRemoval(id: string, onRemove: () => void, subscribe?: Subscribe): () => void {
  const onChange = (event: DstuWatchEvent) => {
    if (event?.type !== 'deleted' && event?.type !== 'purged') return;
    if ((event.node?.id || normalizeResourceInstanceKey(event.path)) === id) onRemove();
  };
  if (subscribe) return subscribe('dstu:change', onChange);

  // 经典壳在原生监听就绪前就可能离开预览。
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listen<DstuWatchEvent>('dstu:change', event => {
    if (!disposed) onChange(event.payload);
  }).then(off => {
    if (disposed) off();
    else unlisten = off;
  }).catch(() => {
    // 无原生事件的环境仍在打开前查询 VFS 元数据。
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** 逐次观察，进入目录再后退也算用户已导航。忽略面包屑回填和列表刷新。 */
export function watchPreviewFinderNavigation(
  finder: FinderStoreApi,
  onNavigate: () => void,
  openingFolderId?: string,
) {
  return finder.subscribe((next, prev) => {
    // Files 确认了本次 openFolder 自身的导航。
    if (openingFolderId && next.currentPath.folderId === openingFolderId &&
        prev.currentPath.folderId !== openingFolderId) return;
    if (next.historyIndex !== prev.historyIndex || next.searchQuery !== prev.searchQuery ||
        next.currentPath.folderId !== prev.currentPath.folderId ||
        next.currentPath.viewKind !== prev.currentPath.viewKind ||
        next.currentPath.typeFilter !== prev.currentPath.typeFilter) onNavigate();
  });
}
