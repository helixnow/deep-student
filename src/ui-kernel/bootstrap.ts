/** Platform adapters shared by the main window and standalone anchor consumers. */
import { currentAppUiKernel } from './app-kernel';
import {
  UiKernel,
  type AnchorEdgesAdapter,
  type UiAdapters,
  type UiKernelOptions,
} from './kernel';
import type { AnchorEdgeRecord, SemanticAnchor } from './contracts/interop';
import type { UiPlatformOs } from './services/platform';
import { dispatchTypedEvent } from '@/events/registry';

const KNOWN_OS: readonly UiPlatformOs[] = ['macos', 'windows', 'linux', 'android', 'ios', 'web'];

let fallbackAppKernel: UiKernel | undefined;

function toDstuPath(resourceId: string): string {
  const cleaned = resourceId.trim().replace(/^\/+/, '');
  return `/${cleaned}`;
}

async function openAnchorViaHost(
  anchor: SemanticAnchor,
  options: { splitIfClosed: boolean; signal?: AbortSignal },
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  if (anchor.kind === 'custom' && anchor.namespace !== 'table' && anchor.namespace !== 'office') {
    if (anchor.namespace === 'browser' && /^https?:/i.test(anchor.locator.trim())) {
      const targetUrl = anchor.locator.trim();
      try {
        const wbHost = await import('../shared/workbenchHost');
        if (options.signal?.aborted) return false;
        if (wbHost.isWorkbenchHostEnabled()) {
          if (options.signal?.aborted) return false;
          wbHost.launchWorkbenchApp({
            typeId: 'browser',
            payload: { url: targetUrl, showContent: true, fromAgent: false },
            reason: 'api',
          });
          return true;
        }
      } catch {
        // Fallback to external URL opener when workbench host is unavailable.
      }
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        if (options.signal?.aborted) return false;
        window.open(targetUrl, '_blank', 'noopener,noreferrer');
        return true;
      }
    }
    return false;
  }

  const hasWindow = typeof window !== 'undefined' && typeof CustomEvent === 'function';
  const hasDocument = typeof document !== 'undefined' && typeof CustomEvent === 'function';

  let workbenchEnabled = false;
  try {
    const wbHost = await import('../shared/workbenchHost');
    if (options.signal?.aborted) return false;
    workbenchEnabled = wbHost.isWorkbenchHostEnabled();
  } catch {
    workbenchEnabled = false;
  }

  const navigateAppEvent = async (
    eventName: 'NAVIGATE_TO_VIEW' | 'navigateToExamSheet',
    detail: Record<string, unknown>,
  ): Promise<boolean> => {
    if (options.signal?.aborted) return false;
    try {
      const { APP_EVENTS, dispatchAppEvent } = await import('../events/app');
      if (options.signal?.aborted) return false;
      if (eventName === 'NAVIGATE_TO_VIEW') {
        dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, detail);
      } else {
        dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_EXAM_SHEET, detail as { sessionId: string });
      }
    } catch {
      if (hasWindow) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent(eventName, detail);
      }
    }
    return !options.signal?.aborted;
  };

  switch (anchor.kind) {
    case 'pdf': {
      // In the classic shell the global chat preview would compete with the
      // library for a cold reveal. Only the workbench needs this launch event.
      if (hasDocument && workbenchEnabled) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('pdf-ref:open', {
          sourceId: anchor.resourceId,
          pageNumber: anchor.page,
          quote: anchor.quote,
        }, 'document');
      }
      if (hasWindow) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('DSTU_FOCUS_PDF', {
          sourceId: anchor.resourceId,
          page: anchor.page,
          rect: anchor.rect,
          quote: anchor.quote,
          splitIfClosed: options.splitIfClosed,
        });
      }
      if (!workbenchEnabled) {
        return navigateAppEvent('NAVIGATE_TO_VIEW', {
          view: 'learning-hub',
          openResource: toDstuPath(anchor.resourceId),
        });
      }
      return true;
    }
    case 'media': {
      const seconds = anchor.startMs / 1000;
      if (hasDocument && workbenchEnabled) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('media-ref:open', {
          resourceId: anchor.resourceId,
          seconds,
        }, 'document');
      }
      if (hasWindow) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('DSTU_FOCUS_MEDIA', {
          resourceId: anchor.resourceId,
          seconds,
          startMs: anchor.startMs,
          endMs: anchor.endMs,
          quote: anchor.quote,
          splitIfClosed: options.splitIfClosed,
        });
      }
      if (!workbenchEnabled) {
        return navigateAppEvent('NAVIGATE_TO_VIEW', {
          view: 'learning-hub',
          openResource: toDstuPath(anchor.resourceId),
        });
      }
      return true;
    }
    case 'note': {
      if (hasWindow) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('DSTU_OPEN_NOTE', {
          noteId: anchor.resourceId,
          blockId: anchor.blockId,
          heading: anchor.heading,
        });
        return true;
      }
      return false;
    }
    case 'mindmap': {
      // The workbench bridge owns NAVIGATE_TO_VIEW. Launching here too opens a second Notes window.
      if (!await navigateAppEvent('NAVIGATE_TO_VIEW', {
        view: 'learning-hub',
        openResource: toDstuPath(anchor.resourceId),
      })) return false;
      if (hasWindow) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('DSTU_FOCUS_MINDMAP', {
          mindmapId: anchor.resourceId,
          nodeId: anchor.nodeId,
          splitIfClosed: options.splitIfClosed,
        });
      }
      return true;
    }
    case 'qbank': {
      if (!await navigateAppEvent('navigateToExamSheet', {
        sessionId: anchor.resourceId,
      })) return false;
      if (hasWindow) {
        if (options.signal?.aborted) return false;
        dispatchTypedEvent('DSTU_FOCUS_QBANK', {
          bankId: anchor.resourceId,
          questionId: anchor.questionId,
          splitIfClosed: options.splitIfClosed,
        });
      }
      return true;
    }
    // CSV/TSV selection and EPUB both use the normal file open path. The
    // mounted reader claims the pending reveal after checking its own locator.
    case 'custom':
    case 'epub': {
      return navigateAppEvent('NAVIGATE_TO_VIEW', {
        view: 'learning-hub',
        openResource: toDstuPath(anchor.resourceId),
      });
    }
  }
}

interface DstuChange {
  type: string;
  node?: { type: string };
  path?: string;
}

function affectsNotes(change: DstuChange): boolean {
  if (!['created', 'updated', 'deleted', 'restored', 'purged'].includes(change?.type)) return false;
  if (change.node) return change.node.type === 'note';
  // Delete and trash events may carry only a resource path.
  const path = change.path ?? '';
  return /(?:^|\/)(?:note_[^/]+|notes\/[^/]+)$/.test(path) ||
    (change.type === 'purged' && (path === '/_trash' || path === '/note/_trash'));
}

function createTauriAnchorEdgesAdapter(): AnchorEdgesAdapter {
  let listening: Promise<void> | undefined;
  return {
    upsert: async (edges: AnchorEdgeRecord[]) => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('vfs_anchor_edges_upsert', {
          edges: edges.map((edge) => ({
            ...edge,
            targetRectJson: edge.targetRect ? JSON.stringify(edge.targetRect) : null,
          })),
        });
      } catch {
        // Graceful no-op when Rust command is absent (pre-merge lane or frontend-only unit tests).
      }
    },
    deleteBySource: async (params) => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('vfs_anchor_edges_delete_by_source', {
          sourceKind: params.sourceKind,
          sourceResourceId: params.sourceResourceId,
          ...(params.keepEdgeIds ? { keepEdgeIds: params.keepEdgeIds } : {}),
        });
      } catch {
        // Graceful no-op when Rust command is absent.
      }
    },
    queryByTarget: async (params) => {
      const { invoke } = await import('@tauri-apps/api/core');
      // Readers start their first query and subscribe in the same turn.
      // Arm the listener before taking the snapshot so a commit cannot be lost.
      await listening;
      return invoke<AnchorEdgeRecord[]>('vfs_anchor_edges_query_by_target', params);
    },
    watchNoteChanges: (notify) => {
      let stopped = false;
      let unlisten: (() => void) | undefined;
      listening = import('@tauri-apps/api/event')
        .then(({ listen }) => listen<DstuChange>('dstu:change', ({ payload }) => {
          if (!stopped && affectsNotes(payload)) notify();
        }))
        .then((off) => {
          if (stopped) off();
          else unlisten = off;
        })
        .catch(() => { /* Queries still work without a host event transport. */ });
      return () => {
        stopped = true;
        listening = undefined;
        unlisten?.();
      };
    },
  };
}

/**
 * Returns the active `UiKernel` created by `createAppUiKernel()`, or a shared
 * standalone fallback `UiKernel` in isolated unit/component tests.
 */
export function getAppKernel(): UiKernel {
  const active = currentAppUiKernel();
  if (active) return active;
  if (!fallbackAppKernel) {
    fallbackAppKernel = new UiKernel({
      openAnchor: openAnchorViaHost,
      anchorEdges: createTauriAnchorEdgesAdapter(),
    });
  }
  return fallbackAppKernel;
}

export function createHostUiKernel(
  registries: Pick<UiAdapters, 'legacyRegistries' | 'i18n'>,
  options: UiKernelOptions,
): UiKernel {
  const adapters: UiAdapters = {
    ...registries,
    // 平台缺省即桌面实现（UiKernel 内的 createDesktopPlatform）；移动端外壳桥在 FE-A5 传入 `platform`。
    navigate: ({ view, params }) => {
      void import('../events/app')
        .then(({ APP_EVENTS, dispatchAppEvent }) => dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { ...params, view }))
        .catch((error) => console.error('[ui-kernel] navigation failed', error));
    },
    invoke: (command, args) => import('@tauri-apps/api/core').then(({ invoke }) => invoke(command, args)),
    // RUST-FIX(RF-W17-host-event-own-prefix): `ctx.ui.host.on` 的传输；订阅哪个事件由内核按插件命名空间校验
    // `ctx.ui.host.on`: Host → UI push events, the same Tauri event transport the shell exports.
    events: {
      listen: (event, handler) => import('@tauri-apps/api/event')
        .then(({ listen }) => listen(event, (received) => handler(received.payload))),
    },
    openAnchor: openAnchorViaHost,
    anchorEdges: createTauriAnchorEdgesAdapter(),
  };
  const kernel = new UiKernel(adapters, options);
  void import('../utils/platform')
    .then(({ getPlatform }) => {
      const os = getPlatform() as UiPlatformOs;
      if (!kernel.signal.aborted && KNOWN_OS.includes(os)) kernel.platform.update({ os });
    })
    .catch(() => {
      // 平台细节是补充信息；拿不到时保持 os: 'unknown'。
    });
  return kernel;
}
