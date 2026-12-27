/** Shared message on the Host port. The main thread must not import the Worker transport. */
export interface WorkerExitReport {
  kind: 'dstu-worker-exit';
  code: number;
}

export function isWorkerExitReport(data: unknown): data is WorkerExitReport {
  return typeof data === 'object' && data !== null
    && (data as { kind?: unknown }).kind === 'dstu-worker-exit'
    && typeof (data as { code?: unknown }).code === 'number';
}
