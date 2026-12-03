// Use native Node imports for newly installed on-disk plugins, as in recovery-probe.mjs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('delegated lifecycle uses the real package manager, activated service, recovery and persisted state', async () => {
  let result: { stdout: string; stderr: string };
  try {
    result = await promisify(execFile)(
      process.execPath,
      ['--test-reporter=tap', fileURLToPath(new URL('./delegated-lifecycle-probe.ts', import.meta.url))],
      { timeout: 35_000 },
    );
  } catch (error) {
    const err = error as Error & { code?: unknown; signal?: unknown; stdout?: string; stderr?: string };
    throw new Error(
      `delegated-lifecycle-probe failed (code=${String(err.code)}, signal=${String(err.signal)}):\n`
      + `--- stdout ---\n${err.stdout ?? ''}\n--- stderr ---\n${err.stderr ?? ''}`,
    );
  }
  expect(result.stdout).toContain('# pass 12');
}, 40_000);
