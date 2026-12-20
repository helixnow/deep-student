/**
 * Two visible browser windows can both report focus. Keep a single writer
 * for each local device identity while studying. Web Locks also release the
 * owner when its page disappears without a final visibility notification.
 */
export function createStudyTimeOwner(
  getDeviceId: () => Promise<string>,
  onAcquired: () => void,
  onPeerSnapshot: () => Promise<number>,
) {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  let fallback = !locks;
  let binding: Promise<string> | undefined;
  let receiver: BroadcastChannel | undefined;
  let queued: AbortController | undefined;
  let owned = false;

  function target(): Promise<string> {
    binding ??= getDeviceId().then(id => {
      if (!id) throw new Error('No active device');
      return `deepstudent:study-time:${id}`;
    }).catch(error => {
      // A legacy host without a device command must still be able to
      // record time locally. Never clear an already established binding.
      binding = undefined;
      throw error;
    });
    return binding;
  }

  async function assertCurrent(): Promise<void> {
    if (binding && await binding !== `deepstudent:study-time:${await getDeviceId()}`) {
      throw new Error('Study time belongs to a previous device session');
    }
  }

  function listen(name: string) {
    if (receiver || typeof BroadcastChannel === 'undefined') return;
    try {
      const channel = new BroadcastChannel(name);
      receiver = channel;
      channel.onmessage = async ({ data }) => {
        if (!owned || typeof data?.request !== 'string') return;
        let pending: number | null;
        try {
          await assertCurrent();
          pending = await onPeerSnapshot();
        } catch { pending = null; }
        if (receiver === channel) channel.postMessage({ reply: data.request, pending });
      };
    } catch { receiver = undefined; }
  }

  /** A snapshot from a different window needs the active clock's writes.
   * With no other owner, the non-blocking lock probe returns immediately.
   * Only the requesting window displays warnings, never the reader. */
  async function flushPeer(): Promise<number | null> {
    if (fallback || !locks || owned) return 0;
    let foundPeer = false;
    try {
      const name = await target();
      await assertCurrent();
      return await locks.request(name, { ifAvailable: true }, async available => {
        if (available || owned) return 0;
        foundPeer = true;
        if (typeof BroadcastChannel === 'undefined') return null;
        const channel = new BroadcastChannel(name);
        const request = crypto.randomUUID();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          return await new Promise<number | null>(resolve => {
            // A peer suspended between the lock probe and the response must
            // not prevent a safety backup or recovery from starting.
            timeout = setTimeout(() => resolve(null), 4000);
            channel.onmessage = ({ data }) => {
              if (data?.reply !== request) return;
              resolve(Number.isSafeInteger(data.pending) && data.pending >= 0 ? data.pending : null);
            };
            channel.postMessage({ request });
          });
        } finally {
          clearTimeout(timeout);
          channel.close();
        }
      });
    } catch { return foundPeer ? null : 0; }
  }

  function release() {
    queued?.abort();
    queued = undefined;
    owned = false;
  }

  function claim(): boolean {
    if (fallback || !locks) return true;
    if (queued) return owned;
    const request = new AbortController();
    queued = request;
    const { signal } = request;
    void target().then(async name => {
      if (signal.aborted) return;
      await locks.request(name, { signal }, () => {
        if (signal.aborted) return;
        owned = true;
        listen(name);
        // A waiting window must never charge the preceding owner's interval.
        onAcquired();
        return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      });
    }).catch(() => {
      if (signal.aborted) return;
      // Some WebViews expose navigator.locks but disallow requests.
      fallback = true;
      console.warn('[StudyTime] shared clock unavailable, using the local clock');
    });
    return false;
  }

  function dispose() {
    release();
    receiver?.close();
    receiver = undefined;
  }

  return { claim, release, dispose, assertCurrent, flushPeer };
}
