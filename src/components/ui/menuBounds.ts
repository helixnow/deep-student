import { getStorageWarningHeight, subscribeStorageWarningHeight } from '@/app/shell/mobileShell';
import { getAndroidSafeAreaInsets, subscribeAndroidSafeArea } from '@/utils/platform';

// Portals are outside the app shell. The warning already includes the top inset.
export function menuBounds(height: number, padding: number) {
  const insets = getAndroidSafeAreaInsets();
  const top = Math.max(getStorageWarningHeight(), insets?.top ?? 0) + padding;
  return { top, bottom: height - (insets?.bottom ?? 0) - padding };
}

export function subscribeMenuBounds(update: () => void) {
  const removeWarningListener = subscribeStorageWarningHeight(update);
  const removeInsetListener = subscribeAndroidSafeArea(update);
  return () => {
    removeWarningListener();
    removeInsetListener();
  };
}
