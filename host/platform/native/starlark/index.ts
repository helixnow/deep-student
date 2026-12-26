import type {
  NativeStarlark,
  StarlarkEvaluateOptions,
  StarlarkJson,
} from './api.ts';
import { StarlarkToolFailure } from './api.ts';
export { StarlarkToolFailure } from './api.ts';
import { removeRun, runWasm, WasmCancelledError } from '../wasm/loader.ts';

type HostKind = 'call' | 'object_read' | 'object_write';

interface ReplayEntry {
  kind: HostKind;
  reply: 'value' | 'tool_error' | 'fatal';
  value?: StarlarkJson;
  error?: string;
}

function cancellationError(): Error {
  return new Error('ptc_run script error: Evaluation cancelled');
}

async function executeHost(
  kind: HostKind,
  request: Record<string, unknown>,
  options: StarlarkEvaluateOptions,
): Promise<ReplayEntry> {
  try {
    let value: StarlarkJson;
    if (kind === 'call') {
      value = await options.call(String(request.tool), request.args as StarlarkJson);
    } else {
      const object = request.object as StarlarkJson;
      const hostOptions = request.options as StarlarkJson;
      value = kind === 'object_read'
        ? await options.objectRead(object, hostOptions)
        : await options.objectWrite(object, hostOptions);
    }
    return { kind, reply: 'value', value };
  } catch (error) {
    if (kind === 'call' && error instanceof StarlarkToolFailure) {
      return { kind, reply: 'tool_error', error: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { kind, reply: 'fatal', error: kind === 'call' ? message : `ptc_run: ${kind} failed: ${message}` };
  }
}

// The guest cannot enforce its deadline while waiting for a host callback.
async function waitForHost(kind: HostKind, request: Record<string, unknown>, options: StarlarkEvaluateOptions): Promise<ReplayEntry> {
  const { signal, deadlineMs } = options;
  const remaining = deadlineMs - Date.now();
  if (signal.aborted || remaining <= 0) throw cancellationError();

  let cancel!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(cancellationError());
  });
  // Node turns out-of-range delays into a 1 ms timer. Recheck the absolute
  // deadline after a long wait instead of shortening the caller's budget.
  const schedule = (delay: number): ReturnType<typeof setTimeout> => setTimeout(() => {
    const left = deadlineMs - Date.now();
    if (left > 0) timer = schedule(left);
    else cancel();
  }, Math.min(delay, 2_147_483_647));
  let timer = schedule(remaining);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([cancelled, executeHost(kind, request, options)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

export const starlark: NativeStarlark = {
  async evaluate(script: string, options: StarlarkEvaluateOptions): Promise<StarlarkJson> {
    const replay: ReplayEntry[] = [];
    for (;;) {
      if (options.signal.aborted || Date.now() >= options.deadlineMs) throw cancellationError();
      const run = await runWasm({
        engine: 'starlark',
        script,
        limits: options.limits,
        deadline_ms: options.deadlineMs,
        replay,
      }, { signal: options.signal }).catch((error: unknown) => {
        if (error instanceof WasmCancelledError) throw cancellationError();
        throw error;
      });
      let response: Record<string, unknown>;
      try {
        response = run.response;
      } finally {
        await removeRun(run);
      }
      if (response.type === 'result') return response.value as StarlarkJson;
      if (response.type === 'error') throw new Error(String(response.message));
      if (response.type !== 'host_call') {
        throw new Error(`f7-native-wasm returned an unknown starlark response: ${String(response.type)}`);
      }
      const index = Number(response.index);
      const kind = String(response.kind) as HostKind;
      if (index !== replay.length) {
        throw new Error(
          `ptc_run: host bridge replay mismatch at call ${index} (expected ${replay.length})`,
        );
      }
      replay.push(await waitForHost(kind, response.request as Record<string, unknown>, options));
    }
  },
};
