/** The producer owns the file until it has been published. The next command
 * claims it synchronously, before it awaits credentials or a job lock. A UI
 * cancellation may release only an unclaimed handoff, never an arbitrary path. */
type TransferKind = 'upload' | 'import';
type Cleanup = () => Promise<void>;
interface Transfer {
  root: string;
  kind: TransferKind;
  cleanup: Cleanup;
  claimed: boolean;
  /** The generation that sealed the inner ZIP. Never store a password here. */
  generation?: bigint;
}

const pending = new Map<string, Transfer>();

export function offerCloudTransfer(root: string, path: string, kind: TransferKind, cleanup: Cleanup, generation?: bigint): void {
  if (pending.has(path)) throw new Error('临时传输文件已登记');
  pending.set(path, { root, kind, cleanup, claimed: false, generation });
}

export function claimCloudTransfer(root: string, path: string, kind: TransferKind): { release: Cleanup; generation?: bigint } | undefined {
  const transfer = pending.get(path);
  if (!transfer || transfer.root !== root) return undefined;
  if (transfer.kind !== kind || transfer.claimed) throw new Error('临时传输文件已占用或用途不符');
  transfer.claimed = true;
  return {
    generation: transfer.generation,
    async release() {
      if (pending.get(path) !== transfer) return;
      pending.delete(path);
      await transfer.cleanup();
    },
  };
}

/** The desktop job now owns the source, including across application restarts. */
export function handCloudTransferToCheckpoint(root: string, path: string): void {
  const transfer = pending.get(path);
  if (transfer?.root === root && transfer.claimed) pending.delete(path);
}

export async function releaseCloudTransfer(root: string, path: string): Promise<boolean> {
  const transfer = pending.get(path);
  if (!transfer || transfer.root !== root || transfer.claimed) return false;
  pending.delete(path);
  await transfer.cleanup();
  return true;
}

export async function releaseUnclaimedCloudTransfers(root: string): Promise<void> {
  await Promise.all([...pending.keys()].map(path => releaseCloudTransfer(root, path)));
}
