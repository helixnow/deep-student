import { afterEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, saveMock, revealItemInDirMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  saveMock: vi.fn(),
  revealItemInDirMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: saveMock,
}));
vi.mock('@tauri-apps/plugin-opener', () => ({
  revealItemInDir: revealItemInDirMock,
}));

import {
  captureFrontendDiagnosticsContextJson,
  clearSlowFrontendSpansForTest,
  recordSlowFrontendSpanForTest,
} from '../frontendDiagnosticsSnapshot';
import { runExportDiagnosticsWithFeedback } from '../exportDiagnostics';

afterEach(() => {
  clearSlowFrontendSpansForTest();
  invokeMock.mockReset();
  saveMock.mockReset();
  revealItemInDirMock.mockReset();
});

describe('exportDiagnostics & frontendDiagnosticsSnapshot', () => {
  it('captures slow interaction spans without user text and passes frontendContextJson to export_diagnostics_bundle', async () => {
    recordSlowFrontendSpanForTest({
      kind: 'frame',
      name: 'keydown->raf',
      targetTag: 'textarea[data-testid="chat-input"]',
      durationMs: 112.5,
      atIso: '2026-12-05T10:00:00.000Z',
    });

    const rawSnapshot = captureFrontendDiagnosticsContextJson();
    const parsed = JSON.parse(rawSnapshot);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.ui_responsiveness.recorded_count).toBe(1);
    expect(parsed.ui_responsiveness.max_duration_ms).toBe(112.5);
    expect(parsed.ui_responsiveness.recent_spans[0].targetTag).toBe('textarea[data-testid="chat-input"]');

    saveMock.mockResolvedValue('/tmp/Deep-Student-Diagnostics-test.zip');
    invokeMock.mockResolvedValue({
      path: '/tmp/Deep-Student-Diagnostics-test.zip',
      fileCount: 4,
      skippedCount: 0,
      sizeBytes: 2048,
    });
    revealItemInDirMock.mockResolvedValue(undefined);

    const notifications: Array<[string, string]> = [];
    const result = await runExportDiagnosticsWithFeedback((type, msg) => {
      notifications.push([type, msg]);
    }, false);

    expect(result).toMatchObject({ fileCount: 4, skippedCount: 0 });
    expect(invokeMock).toHaveBeenCalledWith('export_diagnostics_bundle', {
      options: expect.objectContaining({
        destination: '/tmp/Deep-Student-Diagnostics-test.zip',
        includeDebugLogs: false,
        frontendContextJson: expect.stringContaining('"ui_responsiveness"'),
      }),
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0][0]).toBe('success');
  });
});
