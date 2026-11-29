import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  emitDebug: vi.fn(),
  debugLogError: vi.fn(),
  debugLogWarn: vi.fn(),
}));

vi.mock('@/utils/emitDebug', () => ({
  emitDebug: (...args: unknown[]) => mocks.emitDebug(...args),
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    log: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    warn: (...args: unknown[]) => mocks.debugLogWarn(...args),
    error: (...args: unknown[]) => mocks.debugLogError(...args),
  },
}));

import { useFrontendErrorCapture } from '../useFrontendErrorCapture';
import { formatConsoleErrorArgs } from '@/debug-panel/plugins/DstuDebugPlugin';

function Harness() {
  useFrontendErrorCapture();
  return null;
}

describe('P17: frontend error capture and DstuDebugPlugin never log [object Object]', () => {
  beforeEach(() => {
    mocks.emitDebug.mockReset();
    mocks.debugLogError.mockReset();
    mocks.debugLogWarn.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('logs readable string and JSON payload on window error events (never [object Object])', () => {
    render(<Harness />);

    const err = new RangeError('Position 42 out of range');
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'Position 42 out of range',
        error: err,
        filename: 'editor.ts',
        lineno: 42,
        colno: 7,
      }),
    );

    expect(mocks.debugLogError).toHaveBeenCalledTimes(1);
    const [summary, serialized] = mocks.debugLogError.mock.calls[0] as [string, string];
    expect(summary).toContain('[DSTU][FRONTEND_ERROR] Error: Position 42 out of range');
    expect(summary).not.toContain('[object Object]');
    expect(typeof serialized).toBe('string');
    expect(serialized).not.toContain('[object Object]');
    expect(JSON.parse(serialized)).toMatchObject({
      type: 'Error',
      message: 'Position 42 out of range',
      filename: 'editor.ts',
      lineno: 42,
    });
  });

  it('extracts structured object errors without message via getErrorMessage', () => {
    render(<Harness />);

    window.dispatchEvent(
      new ErrorEvent('error', {
        error: { code: 'E_BROKEN', detail: 'serialization failed' },
      }),
    );

    expect(mocks.debugLogError).toHaveBeenCalledTimes(1);
    const [summary, serialized] = mocks.debugLogError.mock.calls[0] as [string, string];
    expect(summary).toContain('serialization failed');
    expect(summary).not.toContain('[object Object]');
    expect(serialized).not.toContain('[object Object]');
  });

  it('formatConsoleErrorArgs safely serializes Error, plain objects, and circular structures', () => {
    const circular: Record<string, unknown> = { tag: 'loop' };
    circular.self = circular;

    const formatted = formatConsoleErrorArgs([
      '[DSTU][FRONTEND_ERROR]',
      { type: 'Error', message: 'boom' },
      new TypeError('bad input'),
      circular,
    ]);

    expect(formatted).not.toContain('[object Object]');
    expect(formatted).toContain('{"type":"Error","message":"boom"}');
    expect(formatted).toContain('bad input');
    expect(formatted).toContain('"[Circular]"');
  });
});
