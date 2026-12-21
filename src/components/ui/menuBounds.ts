import { getStorageWarningHeight, subscribeStorageWarningHeight } from './visualViewport';
import { getAndroidSafeAreaInsets, subscribeAndroidSafeArea } from '@/utils/platform';

// Portals are outside the app shell. The warning already includes the top inset.
export function menuBounds(height: number, padding: number) {
  const insets = getAndroidSafeAreaInsets();
  // Triggers and fixed portals use layout coordinates. The keyboard can pan
  // the visual viewport without changing its height or moving the warning.
  const viewport = typeof window === 'undefined' ? null : window.visualViewport;
  const offsetTop = Math.max(0, viewport?.offsetTop || 0);
  const top = Math.max(getStorageWarningHeight(), offsetTop + (insets?.top ?? 0)) + padding;
  const end = offsetTop + height;
  // Only reserve the part of the navigation bar not already behind the keyboard.
  const covered = viewport ? Math.max(0, document.documentElement.clientHeight - end) : 0;
  const bottom = end - Math.max(0, (insets?.bottom ?? 0) - covered) - padding;
  return { top, bottom };
}

export function subscribeMenuBounds(update: () => void) {
  const removeWarningListener = subscribeStorageWarningHeight(update);
  const removeInsetListener = subscribeAndroidSafeArea(update);
  return () => {
    removeWarningListener();
    removeInsetListener();
  };
}
