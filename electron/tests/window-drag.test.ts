/**
 * `plugin:window|start_dragging`（`plugins/window.ts`）：拖动结束时撤掉为它挂的 `blur` 监听（V09 P3-5）。
 * 之前每次拖动挂一个 `once('blur')`，页面松开鼠标正常结束时不移除，窗口一直不失焦就会越积越多。
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const cursor = { x: 0, y: 0 };
const dipToScreenPointMock = vi.fn((pt: { x: number; y: number }) => ({
  x: Math.round(pt.x * 1.5),
  y: Math.round(pt.y * 1.5),
}));

vi.mock('electron', () => ({
  app: {},
  nativeTheme: {},
  screen: {
    getCursorScreenPoint: () => ({ ...cursor }),
    dipToScreenPoint: (pt: { x: number; y: number }) => dipToScreenPointMock(pt),
    getDisplayMatching: () => ({ scaleFactor: 1.5 }),
  },
}));

const { setWin32SetWindowPosForTest, stopWindowDrag, windowPlugin } = await import('../shell/plugins/window.ts');
type CommandContext = import('../shell/runtime.ts').CommandContext;

class FakeBrowserWindow extends EventEmitter {
  destroyed = false;
  bounds = { x: 10, y: 20, width: 1200, height: 800 };
  hwnd = (() => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(0x12345678n, 0);
    return buf;
  })();
  isDestroyed(): boolean { return this.destroyed; }
  isMaximized(): boolean { return false; }
  isFullScreen(): boolean { return false; }
  getPosition(): number[] { return [this.bounds.x, this.bounds.y]; }
  getBounds(): { x: number; y: number; width: number; height: number } { return { ...this.bounds }; }
  setBounds(next: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...next };
  }
  setPosition(x: number, y: number): void {
    // 模拟 Windows Electron useContentSize 下的尺寸漂移副作用（Issue #577）
    this.bounds = { x, y, width: this.bounds.width + 2, height: this.bounds.height + 1 };
  }
  getNativeWindowHandle(): Buffer { return this.hwnd; }
}

function context(win: FakeBrowserWindow, platform: 'darwin' | 'win32' | 'linux' = 'darwin'): CommandContext {
  const shellWindow = { label: 'main', browserWindow: win };
  return {
    runtime: {
      platform,
      windows: { get: (label: string) => (label === 'main' ? shellWindow : undefined) },
      sendToWebview: () => undefined,
    },
    windowLabel: 'main',
    webviewLabel: 'main',
  } as unknown as CommandContext;
}

const startDragging = (ctx: CommandContext) => windowPlugin().start_dragging!({ command: 'start_dragging', json: {}, raw: null, headers: {} }, ctx);

afterEach(() => {
  stopWindowDrag('main');
  setWin32SetWindowPosForTest(undefined);
  cursor.x = 0;
  cursor.y = 0;
  dipToScreenPointMock.mockClear();
});

describe('start_dragging', () => {
  it('a drag that ends with the page releasing the mouse leaves no blur listener behind', () => {
    const win = new FakeBrowserWindow();
    const ctx = context(win);
    for (let drag = 0; drag < 20; drag++) {
      startDragging(ctx);
      expect(win.listenerCount('blur')).toBe(1);
      stopWindowDrag('main');
      expect(win.listenerCount('blur')).toBe(0);
    }
  });

  it('a new drag replaces the previous one, and losing focus still ends it', () => {
    vi.useFakeTimers();
    try {
      const win = new FakeBrowserWindow();
      const ctx = context(win);
      startDragging(ctx);
      startDragging(ctx);
      expect(win.listenerCount('blur')).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      win.emit('blur');
      expect(win.listenerCount('blur')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stopping a drag on a destroyed window does not touch it', () => {
    const win = new FakeBrowserWindow();
    startDragging(context(win));
    win.destroyed = true;
    const removeListener = vi.spyOn(win, 'removeListener');
    stopWindowDrag('main');
    expect(removeListener).not.toHaveBeenCalled();
  });

  it('uses Win32 SetWindowPos with SWP_NOSIZE on Windows and skips idle frames (Issue #577)', () => {
    vi.useFakeTimers();
    try {
      const win32Move = vi.fn(() => 1);
      setWin32SetWindowPosForTest(win32Move);
      const win = new FakeBrowserWindow();
      const setPosSpy = vi.spyOn(win, 'setPosition');
      const setBoundsSpy = vi.spyOn(win, 'setBounds');
      cursor.x = 100;
      cursor.y = 200;

      startDragging(context(win, 'win32'));
      // 光标未移动时 0 次调用
      vi.advanceTimersByTime(40);
      expect(win32Move).not.toHaveBeenCalled();

      // 光标移动 (+30, +40) → 新逻辑坐标 (40, 60) → 150% 缩放物理坐标 (60, 90)
      cursor.x = 130;
      cursor.y = 240;
      vi.advanceTimersByTime(16);
      expect(win32Move).toHaveBeenCalledTimes(1);
      expect(win32Move).toHaveBeenCalledWith(0x12345678n, 0n, 60, 90, 0, 0, 0x0015);
      expect(setPosSpy).not.toHaveBeenCalled();
      expect(setBoundsSpy).not.toHaveBeenCalled();
      expect(win.getBounds()).toEqual({ x: 10, y: 20, width: 1200, height: 800 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to locked-size setBounds without cumulative window growth over 270 frames (Issue #577)', () => {
    vi.useFakeTimers();
    try {
      setWin32SetWindowPosForTest(null);
      const win = new FakeBrowserWindow();
      const setPosSpy = vi.spyOn(win, 'setPosition');
      cursor.x = 50;
      cursor.y = 50;

      startDragging(context(win, 'win32'));
      for (let i = 1; i <= 270; i++) {
        cursor.x = 50 + i;
        cursor.y = 50 + Math.floor(i / 2);
        vi.advanceTimersByTime(8);
      }

      expect(setPosSpy).not.toHaveBeenCalled();
      expect(win.getBounds()).toEqual({
        x: 10 + 270,
        y: 20 + 135,
        width: 1200,
        height: 800,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('set_position on Windows also routes through SWP_NOSIZE without resizing', () => {
    const win32Move = vi.fn(() => 1);
    setWin32SetWindowPosForTest(win32Move);
    const win = new FakeBrowserWindow();
    const setPosSpy = vi.spyOn(win, 'setPosition');

    windowPlugin().set_position!(
      { command: 'set_position', json: { value: { Logical: { x: 120, y: 80 } } }, raw: null, headers: {} },
      context(win, 'win32'),
    );

    expect(win32Move).toHaveBeenCalledWith(0x12345678n, 0n, 180, 120, 0, 0, 0x0015);
    expect(setPosSpy).not.toHaveBeenCalled();
  });
});
