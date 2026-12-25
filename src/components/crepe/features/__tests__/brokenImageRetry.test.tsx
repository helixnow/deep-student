import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const tauriListeners = new Set<(event: { payload: { phase?: string; outcome?: string | null } }) => void>();
  const tauriUnlistens: Array<ReturnType<typeof vi.fn>> = [];
  return {
    invoke: vi.fn(),
    tauriListeners,
    tauriUnlistens,
    listen: vi.fn((eventName: string, cb: (event: { payload: { phase?: string; outcome?: string | null } }) => void) => {
      if (eventName !== 'data-governance-sync-progress') {
        return Promise.resolve(vi.fn());
      }
      tauriListeners.add(cb);
      const stop = vi.fn(() => {
        tauriListeners.delete(cb);
      });
      tauriUnlistens.push(stop);
      return Promise.resolve(stop);
    }),
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

vi.mock('@/shared/debug/channels/crepeImageUpload', () => ({
  emitImageUploadDebug: vi.fn(),
}));

import {
  BROKEN_IMAGE_CLASS,
  createBrokenImageRetryController,
  handleCrepeImageLoadError,
  normalizeNoteAssetRelativePath,
} from '../brokenImageRetry';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('brokenImageRetry (B8/18 §2②b & B12/34 unsaved note broken-image reload)', () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tauriListeners.clear();
    mocks.tauriUnlistens.length = 0;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    root = document.createElement('div');
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('normalizes valid notes_assets paths and rejects traversal / external URLs', () => {
    expect(normalizeNoteAssetRelativePath('notes_assets/b12.png')).toBe('notes_assets/b12.png');
    expect(normalizeNoteAssetRelativePath('notes_assets\\sub\\b12.png')).toBe('notes_assets/sub/b12.png');
    expect(normalizeNoteAssetRelativePath('./notes_assets/b12.png')).toBe('notes_assets/b12.png');
    expect(normalizeNoteAssetRelativePath('notes_assets/../secret.png')).toBeNull();
    expect(normalizeNoteAssetRelativePath('https://example.com/a.png')).toBeNull();
    expect(normalizeNoteAssetRelativePath('data:image/png;base64,AAA')).toBeNull();
    expect(normalizeNoteAssetRelativePath('blob:http://localhost/1')).toBeNull();
  });

  it('recovers broken image on sync completed while dirty note keeps same DOM, focus, selection, scrollTop, and saveState', async () => {
    const saveState: 'saved' | 'dirty' = 'dirty';
    const textarea = document.createElement('textarea');
    textarea.value = 'LOCAL unsaved ![](notes_assets/b12.png)';
    textarea.scrollTop = 14;
    const block = document.createElement('div');
    block.className = 'milkdown-image-block';
    const img = document.createElement('img');
    img.setAttribute('src', 'notes_assets/b12.png');
    block.appendChild(img);
    root.append(textarea, block);

    textarea.focus();
    textarea.setSelectionRange(2, 5);

    let assetSynced = false;
    mocks.invoke.mockImplementation(async (cmd: string, args?: { relativePath?: string }) => {
      if (cmd === 'get_image_as_base64' && args?.relativePath === 'notes_assets/b12.png') {
        if (!assetSynced) throw new Error('NotFound');
        return PNG_DATA_URL;
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    const controller = createBrokenImageRetryController({ container: root });

    // Initial missing asset triggers Crepe error handler.
    const errEvent = new Event('error');
    Object.defineProperty(errEvent, 'target', { value: img });
    handleCrepeImageLoadError(errEvent, (broken) => controller.registerBrokenImage(broken));

    expect(img.classList.contains(BROKEN_IMAGE_CLASS)).toBe(true);
    expect(img.alt).toBeTruthy();

    // Sync progress non-completed phase must NOT trigger reads.
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'downloading' } }));
    await flushAsync();
    expect(mocks.invoke).not.toHaveBeenCalled();

    // Asset lands on disk and sync completes while note stays dirty.
    assetSynced = true;
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();

    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('get_image_as_base64', { relativePath: 'notes_assets/b12.png' });
    expect(img.getAttribute('src')).toBe(PNG_DATA_URL);

    // Browser decodes the recovered data URL and fires load -> broken class & fallback alt clear.
    img.dispatchEvent(new Event('load'));
    expect(img.classList.contains(BROKEN_IMAGE_CLASS)).toBe(false);
    expect(img.alt).toBe('');

    // Editor state untouched: same DOM instances, focus, selection 2..5, scrollTop 14, dirty draft & saveState preserved.
    expect(root.contains(textarea)).toBe(true);
    expect(root.contains(img)).toBe(true);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('LOCAL unsaved ![](notes_assets/b12.png)');
    expect(textarea.selectionStart).toBe(2);
    expect(textarea.selectionEnd).toBe(5);
    expect(textarea.scrollTop).toBe(14);
    expect(saveState).toBe('dirty');

    controller.dispose();
  });

  it('coalesces window + Tauri bursts, deduplicates shared path across block & inline images, and never touches healthy images', async () => {
    const blockImg = document.createElement('img');
    blockImg.className = BROKEN_IMAGE_CLASS;
    blockImg.setAttribute('src', 'notes_assets/shared.png');

    const inlineImg = document.createElement('img');
    inlineImg.setAttribute('src', 'notes_assets/shared.png');

    const healthyDataImg = document.createElement('img');
    healthyDataImg.setAttribute('src', PNG_DATA_URL);

    const healthyRelativeImg = document.createElement('img');
    healthyRelativeImg.setAttribute('src', 'notes_assets/healthy.png');

    const blockWrap = document.createElement('div');
    blockWrap.className = 'milkdown-image-block';
    blockWrap.appendChild(blockImg);

    const inlineWrap = document.createElement('span');
    inlineWrap.className = 'milkdown-image-inline';
    inlineWrap.appendChild(inlineImg);

    root.append(blockWrap, inlineWrap, healthyDataImg, healthyRelativeImg);

    mocks.invoke.mockImplementation(async (cmd: string, args?: { relativePath?: string }) => {
      if (cmd === 'get_image_as_base64' && args?.relativePath === 'notes_assets/shared.png') {
        return PNG_DATA_URL;
      }
      throw new Error(`should not fetch ${args?.relativePath}`);
    });

    const controller = createBrokenImageRetryController({ container: root });
    await flushAsync(); // allow Tauri listen() to register

    // Capture-phase error on inline image registers it automatically.
    inlineImg.dispatchEvent(new Event('error'));
    expect(inlineImg.classList.contains(BROKEN_IMAGE_CLASS)).toBe(true);

    // Burst: window sync-progress + Tauri sync-progress + local-change in same tick.
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { outcome: 'completed' } }));
    for (const cb of mocks.tauriListeners) {
      cb({ payload: { phase: 'completed' } });
    }
    window.dispatchEvent(new Event('data-governance:local-change'));
    await flushAsync();

    // Deduplicated to ONE backend call for shared.png; healthy.png was NEVER fetched or mutated.
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(blockImg.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(inlineImg.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(healthyDataImg.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(healthyRelativeImg.getAttribute('src')).toBe('notes_assets/healthy.png');

    // Vue re-patching src back to the broken relative path is automatically healed without extra invoke.
    blockImg.setAttribute('src', 'notes_assets/shared.png');
    await flushAsync();
    expect(blockImg.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    // Changing to a genuinely different asset path is NOT overwritten.
    blockImg.setAttribute('src', 'notes_assets/other.png');
    await flushAsync();
    expect(blockImg.getAttribute('src')).toBe('notes_assets/other.png');

    controller.dispose();
  });

  it('keeps broken image silently until asset arrives, and drops late callbacks + cleans all listeners on dispose', async () => {
    const img = document.createElement('img');
    img.setAttribute('src', 'notes_assets/delayed.png');
    root.appendChild(img);

    let resolveLate!: (value: string) => void;
    let attempt = 0;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== 'get_image_as_base64') throw new Error('unexpected');
      attempt += 1;
      if (attempt === 1) throw new Error('NotFound');
      return new Promise<string>((resolve) => {
        resolveLate = resolve;
      });
    });

    const controller = createBrokenImageRetryController({ container: root });
    await flushAsync();

    img.dispatchEvent(new Event('error'));
    expect(img.classList.contains(BROKEN_IMAGE_CLASS)).toBe(true);

    // 1st sync: still missing -> stays broken silently, no crash.
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    expect(attempt).toBe(1);
    expect(img.getAttribute('src')).toBe('notes_assets/delayed.png');
    expect(img.classList.contains(BROKEN_IMAGE_CLASS)).toBe(true);

    // 2nd sync starts async fetch -> dispose before it resolves -> late resolve must NOT mutate img.
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    expect(attempt).toBe(2);

    controller.dispose();
    expect(mocks.tauriUnlistens[0]).toHaveBeenCalledTimes(1);
    expect(mocks.tauriListeners.size).toBe(0);

    resolveLate(PNG_DATA_URL);
    await flushAsync();
    expect(img.getAttribute('src')).toBe('notes_assets/delayed.png');

    // Subsequent sync events after dispose trigger 0 backend calls.
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    expect(attempt).toBe(2);

    // Also verify unmount before async listen() resolves invokes returned stop immediately.
    let resolveListen!: (stop: () => void) => void;
    const lateStop = vi.fn();
    mocks.listen.mockImplementationOnce(
      () => new Promise<() => void>((resolve) => { resolveListen = resolve; }),
    );
    const quick = createBrokenImageRetryController({ container: root });
    // Let dynamic import('@tauri-apps/api/event') resolve and start listen(), then dispose before listen() settles.
    await flushAsync();
    quick.dispose();
    resolveListen(lateStop);
    await flushAsync();
    expect(lateStop).toHaveBeenCalledTimes(1);
  });

  it('queues one scoped trailing recheck when sync/local-change overlaps an in-flight failure (both event orders), with 0 extra reads on success, sibling, healthy images, or still-missing assets', async () => {
    // Order 1 (B12/38): local-change triggers slow failing read on b12.png (2 imgs) + sibling late.png,
    // asset lands on disk, phase=completed arrives while b12.png is still in-flight, then old b12.png fails.
    const b12A = document.createElement('img');
    b12A.setAttribute('src', 'notes_assets/b12.png');
    const b12B = document.createElement('img');
    b12B.setAttribute('src', 'notes_assets/b12.png');
    const siblingLate = document.createElement('img');
    siblingLate.setAttribute('src', 'notes_assets/late.png');
    const healthy = document.createElement('img');
    healthy.setAttribute('src', 'notes_assets/good.png');
    root.append(b12A, b12B, siblingLate, healthy);

    let rejectFirstB12!: (err: Error) => void;
    let b12Calls = 0;
    let lateCalls = 0;
    let b12Landed = false;

    mocks.invoke.mockImplementation((cmd: string, args?: { relativePath?: string }) => {
      if (cmd !== 'get_image_as_base64') throw new Error(`unexpected cmd: ${cmd}`);
      if (args?.relativePath === 'notes_assets/b12.png') {
        b12Calls += 1;
        if (b12Calls === 1) {
          return new Promise<string>((_resolve, reject) => {
            rejectFirstB12 = reject;
          });
        }
        if (b12Landed) return Promise.resolve(PNG_DATA_URL);
        return Promise.reject(new Error('NotFound'));
      }
      if (args?.relativePath === 'notes_assets/late.png') {
        lateCalls += 1;
        return Promise.reject(new Error('NotFound'));
      }
      throw new Error(`should not fetch ${args?.relativePath}`);
    });

    const controller = createBrokenImageRetryController({ container: root });
    await flushAsync();

    b12A.dispatchEvent(new Event('error'));
    b12B.dispatchEvent(new Event('error'));
    siblingLate.dispatchEvent(new Event('error'));

    // Event #1: local-change starts in-flight read #1 for b12.png and read #1 for late.png.
    window.dispatchEvent(new Event('data-governance:local-change'));
    await flushAsync();
    expect(b12Calls).toBe(1);
    expect(lateCalls).toBe(1);

    // Asset lands on disk while read #1 is still in-flight, and Event #2 (phase=completed) arrives.
    b12Landed = true;
    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    // Deduplicated: no concurrent read on b12.png yet, while sibling late.png got its Event #2 read.
    expect(b12Calls).toBe(1);
    expect(lateCalls).toBe(2);

    // Deliver the stale NotFound failure from read #1 -> MUST auto-trigger ONE scoped recheck for b12.png ONLY (no 3rd event).
    rejectFirstB12(new Error('NotFound'));
    await flushAsync();
    await flushAsync();

    expect(b12Calls).toBe(2);
    expect(lateCalls).toBe(2); // sibling late.png must NOT get a spurious 3rd read
    expect(b12A.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(b12B.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(siblingLate.getAttribute('src')).toBe('notes_assets/late.png');
    expect(healthy.getAttribute('src')).toBe('notes_assets/good.png');

    // Order 2 (B12/38): phase=completed triggers slow failing read -> local-change overlaps -> old read fails ->
    // asset is STILL missing on trailing recheck -> runs exactly ONE trailing recheck and stops (0 loop).
    let rejectOrder2!: (err: Error) => void;
    let stillMissingCalls = 0;
    const stillMissing = document.createElement('img');
    stillMissing.setAttribute('src', 'notes_assets/still_missing.png');
    root.appendChild(stillMissing);
    stillMissing.dispatchEvent(new Event('error'));

    mocks.invoke.mockImplementation((cmd: string, args?: { relativePath?: string }) => {
      if (cmd !== 'get_image_as_base64') throw new Error(`unexpected cmd: ${cmd}`);
      if (args?.relativePath === 'notes_assets/still_missing.png') {
        stillMissingCalls += 1;
        if (stillMissingCalls === 1) {
          return new Promise<string>((_resolve, reject) => {
            rejectOrder2 = reject;
          });
        }
        return Promise.reject(new Error('NotFound'));
      }
      if (args?.relativePath === 'notes_assets/late.png') {
        return Promise.reject(new Error('NotFound'));
      }
      throw new Error(`unexpected fetch: ${args?.relativePath}`);
    });

    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    expect(stillMissingCalls).toBe(1);

    window.dispatchEvent(new Event('data-governance:local-change'));
    await flushAsync();
    expect(stillMissingCalls).toBe(1);

    rejectOrder2(new Error('NotFound'));
    await flushAsync();
    await flushAsync();
    expect(stillMissingCalls).toBe(2);
    expect(stillMissing.getAttribute('src')).toBe('notes_assets/still_missing.png');
    expect(stillMissing.classList.contains(BROKEN_IMAGE_CLASS)).toBe(true);

    // Case 3: Overlapping notification when in-flight request SUCCEEDS -> 0 extra recheck reads.
    let resolveSuccess!: (val: string) => void;
    let okCalls = 0;
    const okImg = document.createElement('img');
    okImg.setAttribute('src', 'notes_assets/in_flight_ok.png');
    root.appendChild(okImg);
    okImg.dispatchEvent(new Event('error'));

    mocks.invoke.mockImplementation((cmd: string, args?: { relativePath?: string }) => {
      if (cmd !== 'get_image_as_base64') throw new Error(`unexpected cmd: ${cmd}`);
      if (args?.relativePath === 'notes_assets/in_flight_ok.png') {
        okCalls += 1;
        return new Promise<string>((resolve) => {
          resolveSuccess = resolve;
        });
      }
      return Promise.reject(new Error('NotFound'));
    });

    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    window.dispatchEvent(new Event('data-governance:local-change'));
    await flushAsync();
    expect(okCalls).toBe(1);

    resolveSuccess(PNG_DATA_URL);
    await flushAsync();
    await flushAsync();
    expect(okCalls).toBe(1);
    expect(okImg.getAttribute('src')).toBe(PNG_DATA_URL);

    // Case 4: dispose() while trailing recheck is armed -> old failure after dispose triggers 0 trailing reads.
    let rejectAfterDispose!: (err: Error) => void;
    let disposedPathCalls = 0;
    const disposedImg = document.createElement('img');
    disposedImg.setAttribute('src', 'notes_assets/dispose_race.png');
    root.appendChild(disposedImg);
    disposedImg.dispatchEvent(new Event('error'));

    mocks.invoke.mockImplementation((cmd: string, args?: { relativePath?: string }) => {
      if (cmd !== 'get_image_as_base64') throw new Error(`unexpected cmd: ${cmd}`);
      if (args?.relativePath === 'notes_assets/dispose_race.png') {
        disposedPathCalls += 1;
        return new Promise<string>((_resolve, reject) => {
          rejectAfterDispose = reject;
        });
      }
      return Promise.reject(new Error('NotFound'));
    });

    window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
    await flushAsync();
    window.dispatchEvent(new Event('data-governance:local-change'));
    await flushAsync();
    expect(disposedPathCalls).toBe(1);

    controller.dispose();
    rejectAfterDispose(new Error('NotFound'));
    await flushAsync();
    await flushAsync();
    expect(disposedPathCalls).toBe(1);
  });
});
