import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ErrorBoundary } from '../ErrorBoundary';

vi.mock('@/logging/errorReporter', () => ({
  reportFrontendError: vi.fn(async () => undefined),
}));

function ThrowError({ payload }: { payload: unknown }): React.ReactElement {
  throw payload;
}

describe('ErrorBoundary console.error logging', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('logs clean string summary and component stack without [object Object] for Error instances', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <ErrorBoundary name="learning-hub-exam" fallback={<div>fallback</div>}>
        <ThrowError payload={new Error('Maximum update depth exceeded')} />
      </ErrorBoundary>,
    );

    const boundaryCalls = errorSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[ErrorBoundary:learning-hub-exam]'),
    );
    expect(boundaryCalls.length).toBeGreaterThanOrEqual(1);

    const renderedArgs = boundaryCalls[0]!.map(String).join(' ');
    expect(renderedArgs).toContain('[ErrorBoundary:learning-hub-exam]');
    expect(renderedArgs).toContain('Error: Maximum update depth exceeded');
    expect(renderedArgs).not.toContain('[object Object]');
  });

  it('logs clean string summary without [object Object] for non-Error plain object throws', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <ErrorBoundary name="plain-obj-test" fallback={<div>fallback</div>}>
        <ThrowError payload={{ message: 'Custom rejection payload' }} />
      </ErrorBoundary>,
    );

    const boundaryCalls = errorSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[ErrorBoundary:plain-obj-test]'),
    );
    expect(boundaryCalls.length).toBeGreaterThanOrEqual(1);

    const renderedArgs = boundaryCalls[0]!.map(String).join(' ');
    expect(renderedArgs).toContain('Custom rejection payload');
    expect(renderedArgs).not.toContain('[object Object]');
  });
});
