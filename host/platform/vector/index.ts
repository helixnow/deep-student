import { resolve } from 'node:path';
import { definePlugin } from '../../kernel/api.ts';
import type { VectorConnection, VectorService } from './api.ts';

export default definePlugin({
  meta: { id: 'dstu.vector', lane: 'F7-native', commands: [], provides: ['vector'] },
  apply(ctx) {
    const connections = new Map<string, Promise<VectorConnection>>();
    const vector: VectorService = {
      async connect(path) {
        const location = resolve(path);
        let pending = connections.get(location);
        if (!pending) {
          // Load LanceDB and Arrow only for vector users. Concurrent first opens share the entire operation.
          const forget = () => {
            // Closing an old handle again must not evict a newer connection at this path.
            if (connections.get(location) === pending) connections.delete(location);
          };
          pending = import('./service.ts')
            .then(({ openConnection }) => openConnection(location, forget))
            .catch((error: unknown) => { forget(); throw error; });
          connections.set(location, pending);
        }
        return pending;
      },
    };
    ctx.provide('vector', vector);
    ctx.effect(() => async () => {
      // Unload can arrive before the native import or the first database open has settled.
      const results = await Promise.allSettled(connections.values());
      for (const result of results) if (result.status === 'fulfilled') result.value.close();
    });
  },
});
