import { DEFAULT_TOOL_RESULT_CHAR_BUDGET } from '../../../../../kernel/agent-api.ts';
import type { SessionJobs } from '../../../../chat/api.ts';
import { ioMessage } from '../../runtime-paths.ts';
import type { JsonValue } from '../shared.ts';
import { admittedShellAuthority, asStr, asU64, field, type ShellExecuteContext } from './context.ts';
import type { ShellOutputStream } from './process.ts';

export interface BackgroundShell {
  started(): void;
  observe(pipe: ShellOutputStream): ShellOutputStream;
}

function sessionJobs(ctx: ShellExecuteContext): SessionJobs {
  if (!ctx.jobs || ctx.jobs.sessionId !== ctx.sessionId) throw new Error('Session jobs unavailable for local shell');
  return ctx.jobs;
}

/** Return only after admission, spawn and pipe setup. The executor tracks the full run through reaping and audit. */
export function backgroundShell(args: JsonValue, ctx: ShellExecuteContext,
  run: (scoped: ShellExecuteContext, background: BackgroundShell) => Promise<Record<string, JsonValue>>): Promise<JsonValue> {
  const requested = asU64(field(args, 'max_output_bytes', 'maxOutputBytes'));
  const job = sessionJobs(ctx).start('shell', { capacity: requested === null ? undefined : Math.max(1024, requested) });
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, job.signal]) : job.signal;
  return new Promise((resolve, reject) => {
    const background: BackgroundShell = {
      started: () => {
        // An abort during spawn still belongs to the foreground caller until the process has been reaped.
        if (!signal.aborted) resolve({ success: true, status: 'running', job_id: job.id, backgrounded: true });
      },
      observe: pipe => ({
        destroy: () => pipe.destroy?.(),
        async *[Symbol.asyncIterator]() {
          // Each pipe can split a character independently. Merge only decoded text into the shared ring.
          const decoder = new TextDecoder();
          for await (const chunk of pipe) {
            job.append(chunk instanceof Uint8Array ? decoder.decode(chunk, { stream: true }) : String(chunk));
            yield chunk;
          }
          job.append(decoder.decode());
        },
      }),
    };
    run({ ...ctx, signal }, background).then(result => {
      const { stdout, stderr, ...audit } = result;
      job.settle(audit.cancelled ? 'cancelled' : audit.success ? 'completed' : 'failed', undefined, audit);
      if (signal.aborted) resolve(result);
    }, error => {
      job.append(ioMessage(error));
      job.settle(signal.aborted ? 'cancelled' : 'failed');
      reject(error);
    });
  });
}

export async function controlShellJob(args: JsonValue, ctx: ShellExecuteContext): Promise<JsonValue> {
  const id = asStr(field(args, 'job_id'));
  const action = field(args, 'job_action') ?? 'read';
  if (!id || (action !== 'read' && action !== 'cancel') || field(args, 'command') !== undefined || field(args, 'background') === true) {
    throw new Error('Supply job_id and job_action (read or cancel) without a shell command');
  }
  if (ctx.signal?.aborted) throw new Error('Local shell job operation cancelled');
  admittedShellAuthority(ctx);
  const job = sessionJobs(ctx).get(id);
  if (!job || job.kind !== 'shell') throw new Error('Shell job not found in this session');
  if (action === 'cancel' && !job.finished.aborted) {
    job.cancel();
    if (!job.finished.aborted) await new Promise<void>(resolve =>
      job.finished.addEventListener('abort', () => resolve(), { once: true }));
  }
  // A successful read must reach the model even if the process failed. Reserve room for
  // the cursor, dropped count and pagination flags before advancing the model cursor.
  const audit = job.result;
  const result = { ...audit, job_id: id, success: true, job_success: job.status === 'running' ? null : job.status === 'completed' };
  const header = JSON.stringify(result).length <= DEFAULT_TOOL_RESULT_CHAR_BUDGET / 2 ? result : {
    job_id: id, success: true, job_success: result.job_success, audit_truncated: true,
    exit_code: audit?.exit_code ?? null, timed_out: audit?.timed_out ?? false, cancelled: job.status === 'cancelled',
    stdout_bytes: audit?.stdout_bytes ?? null, stderr_bytes: audit?.stderr_bytes ?? null,
  };
  const page = job.read(DEFAULT_TOOL_RESULT_CHAR_BUDGET - JSON.stringify(header).length - 160);
  return { ...header, ...page, has_more: 'has_more' in page };
}
