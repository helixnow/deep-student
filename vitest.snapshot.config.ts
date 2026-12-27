import { defineConfig } from 'vitest/config';
import host from './vitest.host.config.ts';

// Regenerate inline expectations with npm run test:snapshot -- -u after reviewing the change in behavior.
export default defineConfig({
  cacheDir: '.cache/vite-snapshot',
  test: {
    ...host.test,
    include: ['tests/snapshots/**/*.test.ts'],
    fileParallelism: false,
    sequence: { setupFiles: 'list' },
    setupFiles: ['./tests/snapshots/offline.ts', ...[host.test?.setupFiles ?? []].flat()],
  },
});
