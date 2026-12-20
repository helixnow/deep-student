import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStudyTimeOwner } from '../studyTimeOwner';

const owners = new Set<ReturnType<typeof createStudyTimeOwner>>();
const held = new Set<string>();
const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
function session(device: () => Promise<string>, flush = vi.fn().mockResolvedValue(0)) {
  const clock = createStudyTimeOwner(device, vi.fn(), flush);
  owners.add(clock);
  return clock;
}

beforeEach(() => {
  const locks = {
    async request(name: string, options: LockOptions, fn: LockGrantedCallback) {
      if (options.ifAvailable && held.has(name)) return fn(null);
      held.add(name);
      try { return await fn({ name, mode: 'exclusive' }); }
      finally { held.delete(name); }
    },
  };
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
});

afterEach(() => {
  for (const owner of owners) owner.dispose();
  owners.clear();
  held.clear();
  if (original) Object.defineProperty(navigator, 'locks', original);
  else Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('requests a flush only from the active writer with the same device identity', async () => {
  const flush = vi.fn().mockResolvedValue(13);
  const writer = session(async () => 'device-a', flush);
  const reader = session(async () => 'device-a');
  const unrelated = session(async () => 'device-b');
  expect(writer.claim()).toBe(false);
  await vi.waitFor(() => expect(writer.claim()).toBe(true));
  expect(await unrelated.flushPeer()).toBe(0);
  expect(await writer.flushPeer()).toBe(0);
  expect(flush).not.toHaveBeenCalled();
  expect(await reader.flushPeer()).toBe(13);
  expect(flush).toHaveBeenCalledTimes(1);
  writer.dispose();
  await vi.waitFor(() => expect(held.size).toBe(0));
  expect(await reader.flushPeer()).toBe(0);
});

it('refuses to send queued time after a backend switch, including on a peer request', async () => {
  let id = 'device-a';
  const flush = vi.fn().mockResolvedValue(0);
  const writer = session(async () => id, flush);
  const reader = session(async () => 'device-a');
  writer.claim();
  await vi.waitFor(() => expect(writer.claim()).toBe(true));
  id = 'device-b';
  await expect(writer.assertCurrent()).rejects.toThrow('previous device session');
  expect(await reader.flushPeer()).toBeNull();
  expect(flush).not.toHaveBeenCalled();
});

it('a peer that disappears cannot block a safety backup, while an uncontended lock needs no wait', async () => {
  const reader = session(async () => 'device-a');
  vi.useFakeTimers();
  expect(await reader.flushPeer()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  held.add('deepstudent:study-time:device-a');
  const result = reader.flushPeer();
  await vi.advanceTimersByTimeAsync(4001);
  expect(await result).toBeNull();
});

it('retains single-window local accounting when locks or the identity command are unavailable', async () => {
  const unsupported = session(async () => { throw new Error('unsupported'); });
  unsupported.claim();
  await vi.waitFor(() => expect(unsupported.claim()).toBe(true));
  await expect(unsupported.assertCurrent()).resolves.toBeUndefined();
  Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  const oldWebView = session(async () => 'device-a');
  expect(oldWebView.claim()).toBe(true);
  expect(await oldWebView.flushPeer()).toBe(0);
});
