import { addTypedEventListener, dispatchTypedEvent } from './registry';

const MEMORY_CONFIG_CHANGED = 'memory-config-changed';

export function notifyMemoryConfigChanged(): void {
  dispatchTypedEvent(MEMORY_CONFIG_CHANGED);
}

/** Each mounted consumer owns its initial read and one refresh per notification. */
export function observeMemoryConfig(refresh: () => Promise<void>): () => void {
  void refresh();
  return addTypedEventListener(MEMORY_CONFIG_CHANGED, refresh);
}
