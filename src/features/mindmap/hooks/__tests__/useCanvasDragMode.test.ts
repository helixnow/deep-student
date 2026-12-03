/**
 * useCanvasDragMode — 画布交互偏好（localStorage + 跨实例同步）
 *
 * 注意：偏好为模块级单例，测试间通过 set 复位而非 reset 模块。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  getCanvasDragMode,
  setCanvasDragMode,
  useCanvasDragMode,
} from '../useCanvasDragMode';
import {
  REACTFLOW_CONFIG,
  WHEEL_MODE_ZOOM_PROPS,
} from '../../constants/layout';

afterEach(() => {
  // 复位到默认，避免测试间串扰
  setCanvasDragMode('pan');
  window.localStorage.removeItem('mindmap:canvas-drag-mode');
});

describe('useCanvasDragMode', () => {
  it('默认 pan（拖空白平移）', () => {
    expect(getCanvasDragMode()).toBe('pan');
  });

  it('set 后持久化到 localStorage 并同步到所有实例', () => {
    const a = renderHook(() => useCanvasDragMode());
    const b = renderHook(() => useCanvasDragMode());

    act(() => {
      a.result.current[1]('select');
    });

    expect(a.result.current[0]).toBe('select');
    expect(b.result.current[0]).toBe('select');
    expect(window.localStorage.getItem('mindmap:canvas-drag-mode')).toBe('select');
  });

  it('滚轮语义锁死为直接缩放且不可切换（panOnScroll=false, zoomOnScroll=true）', () => {
    expect(REACTFLOW_CONFIG.panOnScroll).toBe(false);
    expect(REACTFLOW_CONFIG.zoomOnScroll).toBe(true);
    expect(WHEEL_MODE_ZOOM_PROPS).toMatchObject({
      panOnScroll: false,
      zoomOnScroll: true,
    });
  });
});
