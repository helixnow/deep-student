/**
 * OPFS 数据默认是 best-effort：存储压力下浏览器可以整体回收。启动时申请持久存储（DESIGN.md §2「持久化」、S5）。
 * `StorageManager.persist()` 只在主线程（Window）上有，Worker 里的 Host 不能自己申请。
 */
export interface PersistentStorageManager {
  persisted?(): Promise<boolean>;
  persist?(): Promise<boolean>;
}

export type PersistentStorageStatus = 'granted' | 'denied' | 'unavailable';

export const PERSISTENT_STORAGE_STATUS_EVENT = 'deepstudent:persistent-storage-status';
export const PERSISTENT_STORAGE_WARNING_DISMISSED_KEY = 'dstu-persistent-storage-warning-dismissed';

const PERSISTENT_STORAGE_WARNING_BANNER_ID = 'dstu-persistent-storage-warning';

declare global {
  // eslint-disable-next-line no-var
  var __DEEP_STUDENT_PERSISTENT_STORAGE_STATUS__: PersistentStorageStatus | undefined;
}

export interface PersistentStorageStatusTarget {
  __DEEP_STUDENT_PERSISTENT_STORAGE_STATUS__?: PersistentStorageStatus;
  dispatchEvent?: (event: Event) => boolean;
}

export interface PersistentStorageBannerOptions {
  document?: Document;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  language?: string;
  nativeAndroid?: boolean;
}

/** 已持久或本次获准时为 true；被拒为 false；平台没有该 API 或调用失败时为 null。原因都经 `log` 记录。 */
export async function requestPersistentStorage(storage: PersistentStorageManager | undefined, log: (message: string) => void): Promise<boolean | null> {
  if (typeof storage?.persist !== 'function') {
    log('[storage] navigator.storage.persist() is unavailable; OPFS data may be evicted under storage pressure');
    return null;
  }
  try {
    if (typeof storage.persisted === 'function' && await storage.persisted()) return true;
    const granted = await storage.persist();
    if (!granted) log('[storage] persistent storage was not granted; OPFS data may be evicted under storage pressure');
    return granted;
  } catch (error) {
    log(`[storage] persistent storage request failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function toPersistentStorageStatus(granted: boolean | null): PersistentStorageStatus {
  if (granted === true) return 'granted';
  if (granted === false) return 'denied';
  return 'unavailable';
}

export function reportPersistentStorageStatus(
  grantedOrStatus: boolean | null | PersistentStorageStatus,
  target: PersistentStorageStatusTarget = globalThis as PersistentStorageStatusTarget,
): PersistentStorageStatus {
  const status: PersistentStorageStatus =
    typeof grantedOrStatus === 'string' ? grantedOrStatus : toPersistentStorageStatus(grantedOrStatus);
  target.__DEEP_STUDENT_PERSISTENT_STORAGE_STATUS__ = status;
  if (typeof CustomEvent === 'function') {
    try {
      const event = new CustomEvent(PERSISTENT_STORAGE_STATUS_EVENT, { detail: { status } });
      if (typeof target.dispatchEvent === 'function') {
        target.dispatchEvent(event);
      } else if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
        document.dispatchEvent(event);
      }
    } catch {
      // Ignore environments without a DOM EventTarget implementation.
    }
  }
  return status;
}

export function mountPersistentStorageWarningBanner(
  options?: PersistentStorageBannerOptions,
): HTMLElement | null {
  const doc = options?.document ?? (typeof document !== 'undefined' ? document : undefined);
  if (!doc?.body) return null;

  if (typeof doc.getElementById === 'function') {
    const existing = doc.getElementById(PERSISTENT_STORAGE_WARNING_BANNER_ID);
    if (existing) return existing;
  }

  const storage =
    options && 'storage' in options
      ? options.storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  try {
    if (storage?.getItem(PERSISTENT_STORAGE_WARNING_DISMISSED_KEY) === '1') {
      return null;
    }
  } catch {
    // Ignore storage read errors in restricted WebViews.
  }

  const banner = doc.createElement('div');
  banner.id = PERSISTENT_STORAGE_WARNING_BANNER_ID;
  banner.setAttribute('role', 'status');
  banner.setAttribute('data-testid', 'persistent-storage-warning-banner');
  banner.style.cssText = [
    'position: fixed',
    'top: 0',
    'left: 0',
    'right: 0',
    'z-index: calc(var(--z-overlay, 2000) - 1)',
    'display: flex',
    'align-items: center',
    'justify-content: space-between',
    'gap: 6px',
    'overflow-wrap: anywhere',
    'padding: calc(4px + var(--android-safe-area-top, env(safe-area-inset-top, 0px))) 12px 4px 16px',
    'padding-left: max(16px, var(--android-safe-area-left, env(safe-area-inset-left, 0px)))',
    'padding-right: max(12px, var(--android-safe-area-right, env(safe-area-inset-right, 0px)))',
    'background-color: hsl(var(--background, 0 0% 100%))',
    'background-color: color-mix(in srgb, hsl(var(--warning)) 10%, hsl(var(--background)))',
    'color: hsl(var(--foreground, 220 9% 18%))',
    'border-bottom: 1px solid hsl(var(--warning, 38 70% 45%) / 0.35)',
    'font-size: 13px',
    'line-height: 1.45',
    'box-sizing: border-box',
  ].join('; ');

  const message = doc.createElement('span');
  const closeButton = doc.createElement('button');
  closeButton.type = 'button';
  closeButton.textContent = '×';
  const updateLanguage = () => {
    const language = options?.language?.trim() || doc.documentElement?.lang?.trim() ||
      (typeof navigator !== 'undefined' ? navigator.language : '');
    const isEnglish = !!language && !language.toLowerCase().startsWith('zh');
    // Android WebView's StorageManager response is not a denied Android
    // permission. Explain what the learner can do on this device.
    message.textContent = options?.nativeAndroid
      ? (isEnglish ? 'Back up local study data before clearing app data or uninstalling.' : '清除应用数据或卸载前，请先备份学习资料。')
      : (isEnglish ? 'Low storage may clear local data. Back up regularly.' : '空间不足时本地资料可能被清理，请定期备份。');
    closeButton.setAttribute(
      'aria-label',
      isEnglish ? 'Dismiss persistent storage warning' : '关闭持久化存储提醒',
    );
  };
  updateLanguage();
  // The banner is mounted outside React before the learner chooses a language.
  const LanguageObserver = doc.defaultView?.MutationObserver;
  const languageObserver = LanguageObserver ? new LanguageObserver(updateLanguage) : undefined;
  languageObserver?.observe(doc.documentElement, { attributeFilter: ['lang'] });

  closeButton.style.cssText = [
    'min-width: 44px',
    'min-height: 44px',
    'display: inline-flex',
    'align-items: center',
    'justify-content: center',
    'flex-shrink: 0',
    'padding: 0 8px',
    'border: none',
    'border-radius: 8px',
    'background: transparent',
    'color: inherit',
    'font-size: 18px',
    'line-height: 1',
    'cursor: pointer',
  ].join('; ');

  // The fixed banner already contains the device inset. Reserve its full height once,
  // including when the message wraps after rotation or a font-size change.
  const rootStyle = doc.documentElement?.style;
  const inset = '--mobile-storage-warning-height';
  const notifyShell = () => doc.defaultView?.dispatchEvent?.(new Event('deepstudent:storage-warning-resize'));
  const reserveSpace = () => {
    const height = `${Math.ceil(banner.getBoundingClientRect().height)}px`;
    if (rootStyle?.getPropertyValue(inset) === height) return;
    rootStyle?.setProperty(inset, height);
    notifyShell();
  };
  const Observer = doc.defaultView?.ResizeObserver;
  const observer = Observer ? new Observer(reserveSpace) : undefined;

  closeButton.addEventListener('click', () => {
    try {
      storage?.setItem(PERSISTENT_STORAGE_WARNING_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage write errors.
    }
    observer?.disconnect();
    languageObserver?.disconnect();
    rootStyle?.removeProperty(inset);
    banner.remove();
    notifyShell();
  });

  banner.appendChild(message);
  banner.appendChild(closeButton);
  doc.body.appendChild(banner);
  reserveSpace();
  // Android can update only the safe-area padding after the first layout or a rotation.
  observer?.observe(banner, { box: 'border-box' });
  return banner;
}
