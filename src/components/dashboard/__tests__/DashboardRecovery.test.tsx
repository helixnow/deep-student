import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOTADashboard } from '@/app/components/dashboard/SOTADashboardLite';
import { resetFallbackDashboardStatisticsForTest } from '../coreStats';

const api = vi.hoisted(() => ({
  read: vi.fn(),
  invoke: vi.fn(),
  save: vi.fn(),
  active: true,
}));
vi.mock('@/utils/tauriApi', () => ({ TauriAPI: { getEnhancedStatistics: api.read } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: api.invoke }));
vi.mock('@/utils/fileManager', () => ({ fileManager: { saveTextFile: api.save } }));
vi.mock('@/hooks/useViewVisibility', () => ({ useViewVisibility: () => ({ isActive: api.active }) }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/components/layout', () => ({ useMobileHeader: vi.fn() }));
vi.mock('@/app/components/dashboard/TodayCommandCenter', () => ({
  TodayCommandCenter: () => <div>今日</div>,
}));

let clock = Date.now();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(clock += 3_600_000);
  vi.stubGlobal('requestIdleCallback', undefined);
  vi.resetAllMocks();
  api.active = true;
  api.save.mockResolvedValue({ canceled: false });
  resetFallbackDashboardStatisticsForTest();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const tick = (ms = 20) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const exportButton = () => screen.getByRole('button', { name: '导出统计' });
const stats = (count: number) => ({ basic_stats: { total_mistakes: count, tag_stats: {} } });

describe('classic dashboard with the real statistics hook', () => {
  it('keeps today accessible, prevents empty exports, and allows repeated retries after failures', async () => {
    api.read.mockRejectedValueOnce(new Error('locked')).mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(stats(37));
    const view = render(<SOTADashboard />);
    expect(screen.getByText('今日')).toBeVisible();
    expect(exportButton()).toBeDisabled();
    expect(screen.getByText('加载统计数据中...')).toBeVisible();
    await tick();
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/locked/)).toBeVisible();
    expect(view.container.querySelector('.sota-stats-grid')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await tick();
    expect(screen.getByText(/busy/)).toBeVisible();
    expect(exportButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await tick();
    expect(screen.getByText('37')).toBeVisible();
    expect(exportButton()).toBeEnabled();
    expect(api.read).toHaveBeenCalledTimes(3);
  });

  it('revalidates on return to a kept-alive dashboard and keeps good data during a failed refresh', async () => {
    api.read.mockResolvedValueOnce(stats(31)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(stats(39));
    const view = render(<SOTADashboard />);
    await tick();
    expect(screen.getByText('31')).toBeVisible();
    api.active = false;
    view.rerender(<SOTADashboard />);
    await tick(120_000);
    expect(api.read).toHaveBeenCalledTimes(1);
    api.active = true;
    view.rerender(<SOTADashboard />);
    await tick();
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(screen.getByText('31')).toBeVisible();
    expect(screen.getByText(/offline/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await tick();
    expect(screen.getByText('39')).toBeVisible();
    expect(screen.queryByText(/offline/)).toBeNull();
  });

  it('joins a pending refresh when reopening instead of detaching it on a cache hit', async () => {
    let resolve!: (value: ReturnType<typeof stats>) => void;
    const pending = new Promise<ReturnType<typeof stats>>((done) => { resolve = done; });
    api.read.mockResolvedValueOnce(stats(31)).mockReturnValueOnce(pending);
    const first = render(<SOTADashboard />);
    await tick();
    await tick(60_000);
    first.unmount();
    render(<SOTADashboard />);
    await tick();
    await act(async () => { resolve(stats(52)); });
    expect(screen.getByText('52')).toBeVisible();
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  it('shows and exports aggregated learning statistics when the host only returns image metadata', async () => {
    api.read.mockImplementation(async () => ({ image_stats: { total_files: 1, file_types: { jpg: 1 } } }));
    api.invoke.mockImplementation(async (cmd: string) => cmd === 'get_learning_heatmap'
      ? [{ date: '2026-10-15', count: 36 }]
      : [{ tag: '微积分', total: 13, mastery_rate: 80 }]);
    render(<SOTADashboard />);
    await tick();
    expect(screen.getByText('36')).toBeVisible();
    expect(screen.getByText('数据趋势')).toBeVisible();
    expect(screen.getByText('标签 Top 8')).toBeVisible();
    fireEvent.click(exportButton());
    await tick();
    const { statistics } = JSON.parse(api.save.mock.calls[0][0].content);
    expect(statistics.enhanced.basic_stats).toEqual({ total_mistakes: 36, tag_stats: { 微积分: 13 } });
    expect(statistics.enhanced.image_stats.file_types).toEqual({ jpg: 1 });
    api.invoke.mockResolvedValue([]);
    await tick(60_000);
    expect(api.invoke).toHaveBeenCalledTimes(4);
    expect(screen.queryByText('数据趋势')).toBeNull();
    expect(screen.queryByText('36')).toBeNull();
  });
});
