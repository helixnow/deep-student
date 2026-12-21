import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTauriDragAndDrop } from '@/hooks/useTauriDragAndDrop';
import { captureBrowserDrop } from '../../../web/shared/browserFileDrop';

let nativeDragDropHandler: ((event: { payload: { type: string; paths?: string[] } }) => void) | null = null;

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async (handler) => {
      nativeDragDropHandler = handler;
      return () => {
        nativeDragDropHandler = null;
      };
    }),
  }),
}));

vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

// Workbench windows live in a layer with `pointer-events: none` and restore `auto` on the window.
function dropZoneInWindowLayer(zonePointerEvents: string): React.RefObject<HTMLElement> {
  const layer = document.createElement('div');
  layer.style.pointerEvents = 'none';
  const zone = document.createElement('div');
  zone.style.pointerEvents = zonePointerEvents;
  Object.defineProperties(zone, {
    offsetWidth: { configurable: true, value: 640 },
    offsetHeight: { configurable: true, value: 120 },
  });
  layer.appendChild(zone);
  document.body.appendChild(layer);
  return { current: zone } as React.RefObject<HTMLElement>;
}

describe('B11 drop zone visibility inside workbench window layers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeDragDropHandler = null;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_file_size') return 4;
      if (cmd === 'read_file_bytes') return new Uint8Array([1, 2, 3, 4]).buffer;
      return null;
    });
  });

  it('accepts drops on a zone that restores pointer events under a none layer', async () => {
    const onDropFiles = vi.fn();
    renderHook(() => useTauriDragAndDrop({ dropZoneRef: dropZoneInWindowLayer('auto'), onDropFiles }));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      nativeDragDropHandler?.({ payload: { type: 'drop', paths: ['/tmp/opencode/notes.txt'] } });
    });

    await vi.waitFor(() => expect(onDropFiles).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith('read_file_bytes', { path: '/tmp/opencode/notes.txt' });
  });

  it('does not acknowledge a staged retry for a different session reusing the composer', async () => {
    const onDropFiles = vi.fn();
    const dropZoneRef = dropZoneInWindowLayer('auto');
    const { rerender } = renderHook((sessionId: string) => useTauriDragAndDrop({
      sessionId, dropZoneRef, onDropFiles,
    }), { initialProps: 'original' });
    await act(async () => { await Promise.resolve(); });
    const deliver = captureBrowserDrop();
    rerender('other');
    await act(async () => { await Promise.resolve(); });
    const emit = () => nativeDragDropHandler?.({ payload: { type: 'drop', paths: ['/tmp/opencode/notes.txt'] } });
    expect(deliver(emit)).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(captureBrowserDrop()(emit)).toBe(true);
    await vi.waitFor(() => expect(onDropFiles).toHaveBeenCalledTimes(1));
  });

  it.each([true, false])('keeps distinct same-name, same-size files with the drop owner (reuse %s)', async reuse => {
    const size = Promise.withResolvers<number>();
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'get_file_size' ? size.promise : new Uint8Array([1]));
    const first = vi.fn();
    const second = vi.fn();
    const dropZoneRef = dropZoneInWindowLayer('auto');
    const { rerender } = renderHook(({ sessionId, owner }) => useTauriDragAndDrop({
      dropZoneRef, sessionId, onDropFiles: owner, onDropPaths: reuse ? owner : undefined, maxFileSize: 1024,
    }), { initialProps: { sessionId: 'first', owner: first } });
    await act(async () => { await Promise.resolve(); });
    const paths = ['/one/a.txt', '/one/a.txt', '/two/a.txt'];
    await act(async () => { nativeDragDropHandler?.({ payload: { type: 'drop', paths } }); });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith('get_file_size', { path: paths[0] }));
    rerender({ sessionId: 'second', owner: second });
    await act(async () => { size.resolve(1); });
    await vi.waitFor(() => expect(first.mock.calls.length + second.mock.calls.length).toBe(1));
    expect(second).not.toHaveBeenCalled();
    expect(first.mock.calls[0][0]).toHaveLength(2);
    if (reuse) expect(first.mock.calls[0][0].map((item: { path: string }) => item.path)).toEqual([paths[0], paths[2]]);
    else expect(invokeMock).toHaveBeenCalledWith('read_file_bytes', { path: paths[2] });
  });

  it('still ignores drops when the zone itself has pointer events disabled', async () => {
    const onDropFiles = vi.fn();
    renderHook(() => useTauriDragAndDrop({ dropZoneRef: dropZoneInWindowLayer('none'), onDropFiles }));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      nativeDragDropHandler?.({ payload: { type: 'drop', paths: ['/tmp/opencode/notes.txt'] } });
    });
    await act(async () => { await Promise.resolve(); });

    expect(onDropFiles).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
