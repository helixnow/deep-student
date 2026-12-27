import { Socket } from 'node:net';
import { afterAll, expect, vi } from 'vitest';

// Install before Host imports. A swallowed network error must still fail the run.
const attempts: string[] = [];
function deny(transport: string): never {
  attempts.push(transport);
  throw new Error(`Unexpected ${transport} outside the in-process replay provider`);
}
vi.stubGlobal('fetch', async () => deny('fetch'));
const connection = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => deny('socket'));

afterAll(() => {
  connection.mockRestore();
  vi.unstubAllGlobals();
  expect(attempts).toEqual([]);
});
