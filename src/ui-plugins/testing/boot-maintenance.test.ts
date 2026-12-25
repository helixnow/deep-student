// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UiKernel } from '../../ui-kernel/kernel';
import { observeBoot, type BootCase } from './boot-entry-harness';

type Reply = number | 'pending' | { at: number; error: string };

function reply(value: Reply) {
  return new Promise<void>((resolve, reject) => {
    if (value === 'pending') return;
    if (typeof value === 'number') setTimeout(resolve, value);
    else setTimeout(() => reject(new Error(value.error)), value.at);
  });
}

async function boot(maintenance: Reply, preflight: Reply, options: Partial<BootCase> = {}) {
  const kernels: UiKernel[] = [];
  try {
    // Retried preflights wait on the same Host readiness event as the first request.
    const { trace }: { trace: [string, unknown?, number?][] } = await observeBoot({
      entry: 'main', production: true, tauri: true, ...options,
      timing: {
        maintenance: reply(maintenance),
        preflight: reply(preflight),
        advance: () => vi.advanceTimersByTimeAsync(135_001),
      },
    }, (kernel) => kernels.push(kernel));
    const calls = (name: string) => trace.filter(([kind]) => kind === name);
    expect(calls('maintenance')).toHaveLength(1);
    expect(calls('preflight').length).toBeGreaterThan(0);
    const renders = calls('render').map(([, tree]) => tree);
    expect(renders[0]).toMatchObject({ type: 'BootShell' });
    expect(renders).toHaveLength(2);
    const health = calls('health')[0];
    if (Array.isArray(health?.[1]) && health[1].length > 0) {
      // The boundary label describes the failure site. Its child receives the user-facing issues.
      expect(renders[1]).toMatchObject({
        type: 'ErrorBoundary',
        children: [{ type: 'ComponentRecoveryShell', components: health[1] }],
      });
      expect(calls('kernel.start')).toHaveLength(0);
      expect(calls('study')).toHaveLength(0);
    }
    return {
      screen: renders[1], issues: health?.[1], checkedAt: health?.[2],
      kernels: kernels.length, runtime: calls('runtime.mcp').length, attempts: calls('preflight').length,
    };
  } finally {
    for (const kernel of kernels) await kernel.dispose();
  }
}

describe('startup maintenance and recovery gates', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    [100, 200],
    [29_999, 37_112],
    [30_001, 200],
    [55_913, 55_914],
    [55_914, 55_913],
    [134_999, 200],
  ])('starts only after healthy desktop replies at %i ms and %i ms', async (maintenance, preflight) => {
    expect(await boot(maintenance, preflight)).toMatchObject({
      issues: [], checkedAt: Math.max(maintenance, preflight), kernels: 1, runtime: 1,
    });
  });

  it('keeps a late maintenance rejection instead of replacing it with a timeout', async () => {
    expect(await boot({ at: 37_112, error: 'maintenance unavailable' }, 50)).toMatchObject({
      kernels: 0, runtime: 0, checkedAt: 37_112,
      issues: [{ component: 'maintenance_status', status: 'blocked', reason: 'maintenance unavailable' }],
    });
  });

  it('shows an explicit preflight rejection immediately without retrying or waiting for maintenance', async () => {
    expect(await boot('pending', { at: 50, error: 'preflight unavailable' })).toMatchObject({
      kernels: 0, runtime: 0, checkedAt: 50, attempts: 1,
      issues: [{ component: 'startup_preflight', status: 'blocked', reason: 'preflight unavailable' }],
    });
  });

  it('does not open the app when all desktop preflight requests go unanswered', async () => {
    expect(await boot(50, 'pending')).toMatchObject({
      kernels: 0, runtime: 0, attempts: 13, checkedAt: 130_000,
      issues: [{
        component: 'startup_preflight', status: 'blocked',
        reason: 'Startup recovery preflight timed out after 130 seconds (13 attempts)',
      }],
    });
  });

  it('respects preflight recovery even when maintenance never replies', async () => {
    expect(await boot('pending', 50, { scenario: 'recovery' })).toMatchObject({
      screen: { name: 'RecoveryShell' }, kernels: 0, runtime: 0, issues: undefined,
    });
  });

  it('keeps a real blocked component reported after 30 seconds', async () => {
    expect(await boot(55_913, 50, { scenario: 'blocked' })).toMatchObject({
      kernels: 0, runtime: 0, checkedAt: 55_913,
      issues: [{ component: 'vfs', status: 'blocked' }],
    });
  });

  it.each([
    ['desktop', {}, 135_000],
    ['mobile', { nativeMobile: true }, 135_000],
    ['WebUI with an IPC bridge', { webUi: true }, 30_000],
    ['browser preview', { tauri: false }, 30_000],
  ] as const)('reports a missing maintenance reply on %s', async (_, options, limit) => {
    expect(await boot('pending', 50, options)).toMatchObject({
      kernels: 0, runtime: 0, checkedAt: limit,
      issues: [{
        component: 'maintenance_status', status: 'blocked',
        reason: `Maintenance status timed out after ${limit / 1000} seconds`,
      }],
    });
  });
});
