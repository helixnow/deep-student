import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceHost } from './host-support.ts';
import { tempRoot } from '../src/runtime-roots.ts';
import { LocalShellExecuteExecutor } from '../src/tools/shell-execute.ts';
import type { NativeSandbox } from '../../../platform/native/sandbox/api.ts';
import { failureErrorForLlm } from '../src/tools/shell-output.ts';
import { LinuxSandboxBackend, sandboxAfterExit, type SandboxEffectReport } from '../src/tools/shell-sandbox.ts';

function report(backend: string): SandboxEffectReport {
  return {
    backend, shell_kind: 'posix_sh', output_encoding: 'utf-8', enforced: true,
    network_enforced: true, process_group_isolated: true,
    cpu_time_limit_seconds: 130, file_size_limit_bytes: backend === 'windows_appcontainer_job' ? null : 1024, active_process_limit: 16,
    readable_roots: 1, writable_roots: 0, protected_read_roots: 0, protected_write_roots: 0,
  };
}

describe('sandbox exit diagnostics', () => {
  it.each([
    ['linux_bwrap', 1, 'bwrap: setting up uid map: Permission denied'],
    ['linux_bwrap', 1, 'bwrap: Creating new namespace failed: Operation not permitted'],
    ['linux_bwrap', 1, 'bwrap: No permissions to create new namespace, see AppArmor restrictions'],
    ['macos_seatbelt', 71, 'sandbox-exec: sandbox_apply: Operation not permitted'],
    ['windows_appcontainer_job', 126, 'Windows local shell sandbox failed: access denied'],
  ] as const)('recognizes a %s launcher diagnostic for exit %d', (backend, exit, stderr) => {
    const origin = report(backend);
    const sandbox = sandboxAfterExit(origin, exit, stderr, 0);
    expect(sandbox).toMatchObject({ enforced: true, enforcement: backend === 'windows_appcontainer_job' ? 'partial' : 'full', failure_hint: 'runner_failure' });
    expect(origin).toEqual(report(backend));
    const detail = failureErrorForLlm({ sandbox: { ...sandbox }, stderr, exit_code: exit });
    expect(detail).toContain('Possible sandbox launcher');
    expect(detail).toContain(stderr);
    expect(detail).not.toContain('adjust the command');
  });

  it.each([
    ['linux_bwrap', 'touch: cannot touch file: Read-only file system', 'EROFS'],
    ['linux_bwrap', 'Error: EACCES: permission denied, open', 'EACCES'],
    ['macos_seatbelt', 'sh: file: Operation not permitted', 'EPERM'],
    ['windows_appcontainer_job', 'Access is denied.', 'EACCES'],
    ['windows_appcontainer_job', 'Error: EPERM: operation not permitted', 'EPERM'],
  ] as const)('keeps %s permission reports advisory', (backend, stderr, code) => {
    const sandbox = sandboxAfterExit(report(backend), 1, stderr, 0);
    expect(sandbox).toMatchObject({ failure_hint: code, enforcement: backend === 'windows_appcontainer_job' ? 'partial' : 'full' });
    const detail = failureErrorForLlm({ sandbox: { ...sandbox }, stderr, exit_code: 1 });
    expect(detail).toContain('permission');
    expect(detail).not.toContain('sandbox launcher');
  });

  it('avoids suggesting syntax edits when the launcher may have failed', () => {
    const stderr = 'Windows local shell sandbox failed: access denied';
    const sandbox = sandboxAfterExit(report('windows_appcontainer_job'), 126, stderr, 0);
    const detail = failureErrorForLlm({
      sandbox: { ...sandbox, shell_kind: 'windows_powershell' }, stderr, exit_code: 126, command: 'export A=1 && echo hi',
    });
    expect(detail).toContain('Possible sandbox launcher failure');
    expect(detail).not.toContain('PowerShell syntax hints');
  });

  it('does not turn an ordinary failure, timeout, successful exit or echoed diagnostic into a launcher failure', () => {
    const linux = report('linux_bwrap');
    const stderr = 'bwrap: setting up uid map: Permission denied';
    for (const exit of [null, 0]) expect(sandboxAfterExit(linux, exit, stderr, 0).failure_hint).toBeNull();
    expect(sandboxAfterExit(linux, 1, 'compiler: missing file', 0).failure_hint).toBeNull();
    expect(sandboxAfterExit(linux, 1, 'Access is denied.', 0).failure_hint).toBeNull();
    expect(sandboxAfterExit(linux, 1, 'log\n' + stderr, 0).failure_hint).not.toBe('runner_failure');
    expect(sandboxAfterExit(linux, 9, stderr, 0).failure_hint).not.toBe('runner_failure');
    expect(sandboxAfterExit(linux, 1, stderr, 1).failure_hint).not.toBe('runner_failure');
    expect(sandboxAfterExit({ ...linux, enforced: false }, 1, stderr, 0)).toMatchObject({ enforcement: 'none', failure_hint: null });
    expect(sandboxAfterExit({ ...linux, network_enforced: false }, 0, '', 0).enforcement).toBe('partial');
  });
});

it.skipIf(process.platform !== 'linux' || !new LinuxSandboxBackend().capability().available).each([false, true])(
  'preserves enforcement, exit and output even when stderr resembles a launch error (ready=%s)', async (ready) => {
    const { host, storage } = await createWorkspaceHost({ native: false });
    const stderr = 'bwrap: creating new namespace failed: Operation not permitted\n';
    const cleanup = vi.fn(async () => undefined);
    const native: NativeSandbox = {
      probe: async () => ({ available: false, reason: stderr }),
      spawn: async () => ({
        pid: 123, stdout: Readable.from([]), stderr: Readable.from([Buffer.from(stderr)]),
        ready: Promise.resolve(ready), wait: async () => 1,
        terminateProcessGroup: vi.fn(), cleanupFinishedProcessGroup: cleanup, cleanupResources: vi.fn(),
      }),
      dispose: async () => undefined,
    };
    try {
      tempRoot(host.app.dataDir, 'launch', true);
      const executor = new LocalShellExecuteExecutor(undefined, () => native);
      const result = await executor.execute({
        id: 'call', name: 'builtin-local_shell_execute',
        arguments: { command: 'echo hi', root_id: 'temp', track_file_changes: false },
      }, {
        sessionId: 'launch', dataDir: host.app.dataDir, settings: host.ctx.settings,
        authority: ['craft', 'relaxed'], shellAuthorityAdmission: ['craft', 'relaxed'], shellGuardApproved: true,
      });
      expect(result).toMatchObject({
        success: false, error: expect.stringContaining('sandbox launcher'),
        output: { exit_code: 1, stderr, sandbox: { backend: 'linux_bwrap', enforced: true, enforcement: 'full', failure_hint: 'runner_failure' } },
      });
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally { storage.dispose(); await host.dispose(); }
  },
);
