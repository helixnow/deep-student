/**
 * The main window's kernel, for official UI halves that load after boot (e.g. the chat feature chunk)
 * and install their plugin once both sides are ready. Tests and secondary kernels never publish here.
 */
import type { UiKernel } from './kernel';

let appKernel: UiKernel | undefined;
const waiting = new Set<(kernel: UiKernel) => void>();

/** The live main-window kernel, shared by immediate lookups and lazy plugin callbacks. */
export function currentAppUiKernel(): UiKernel | undefined {
  return appKernel;
}

/** Called by bootstrap once the official plugins are installed. */
export function provideAppUiKernel(kernel: UiKernel | undefined): void {
  appKernel = kernel;
  if (!kernel) return;
  for (const listener of [...waiting]) {
    if (appKernel !== kernel) break;
    if (!waiting.delete(listener)) continue;
    try {
      listener(kernel);
    } catch (error) {
      console.error('[ui-kernel] late plugin initialization failed', error);
    }
  }
}

/** Runs `listener` with the app kernel now or once it is published; returns a cancel function. */
export function whenAppUiKernel(listener: (kernel: UiKernel) => void): () => void {
  if (appKernel) {
    listener(appKernel);
    return () => {};
  }
  waiting.add(listener);
  return () => void waiting.delete(listener);
}
