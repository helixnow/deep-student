import { captureTransfer, cancellableSleep, isTerminalTransferError, isUnconfirmedPublication } from '../../sync-providers/api.ts';
import { SyncError } from './errors.ts';
import type { SyncLogger } from './log.ts';

/** Different bytes at a publication key belong to another revision. */
export class PublicationConflict extends SyncError {}

export function shouldStopRetry(error: unknown): boolean {
  if (error instanceof PublicationConflict) return true;
  return isTerminalTransferError(error instanceof SyncError ? error.cause ?? error : error);
}

export async function retryRemote<T>(
  name: string, attempts: number, action: () => Promise<T>, logger?: SyncLogger | null, assertLeaseHealthy?: () => void,
): Promise<T> {
  const active = captureTransfer(assertLeaseHealthy);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    active();
    let result: T;
    try { result = await action(); }
    catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      // Cancellation cannot retract a rename already sent to the server.
      if (isUnconfirmedPublication(text)) throw error;
      active();
      if (attempt + 1 >= attempts || shouldStopRetry(error)) throw error;
      const ms = 1000 * 2 ** attempt;
      logger?.warn(`[Sync] ${name} 重试 ${attempt + 1}/${attempts}: ${text}（等待 ${ms}ms）`);
      await cancellableSleep(ms, active());
      continue;
    }
    active();
    return result;
  }
  throw new SyncError(`Network error: ${name}: 未知错误`);
}
