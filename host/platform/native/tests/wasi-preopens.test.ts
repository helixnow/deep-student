import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';

const workerUrl = new URL('../wasm/worker.mjs', import.meta.url);
const wasmPath = fileURLToPath(new URL('../wasm/f7-native-wasm.wasm', import.meta.url));
const execArgv = ['--disable-warning=ExperimentalWarning', '--import', new URL('./fixtures/wasi-preopens.mjs', import.meta.url).href];
const request = { engine: 'xml', op: 'parse', text: '<root/>' };
const BADF = 8; // WASI preview1 errno, independent of the host OS.

describe('WASI preopened directories', () => {
  it.each(['return', 'trap'])('releases /out and /media on guest %s', async outcome => {
    const root = await mkdtemp(join(tmpdir(), 'f7-preopens-'));
    try {
      const media = join(root, 'media');
      await mkdir(media);
      await writeFile(join(root, 'request.json'), JSON.stringify(request));
      // (module (memory (export "memory") 1) (func (export "_start") unreachable))
      const module = outcome === 'trap'
        ? new WebAssembly.Module(Buffer.from('0061736d01000000010401600000030201000503010001071302066d656d6f72790200065f737461727400000a05010300000b', 'hex'))
        : await WebAssembly.compile(await readFile(wasmPath));
      const worker = new Worker(workerUrl, {
        execArgv, workerData: { module, preopens: { '/out': root, '/media': media }, stderrPath: join(root, 'stderr.log') },
      });
      const messages: unknown[] = [];
      worker.on('message', message => messages.push(message));
      worker.once('message', () => worker.postMessage('inspect'));
      expect(await once(worker, 'exit')).toEqual([0]);
      if (outcome === 'trap') {
        expect(messages[0]).toMatchObject({ ok: false, error: { name: 'RuntimeError', message: expect.stringContaining('unreachable') } });
      } else {
        expect(messages[0]).toEqual({ ok: true });
        expect(JSON.parse(await readFile(join(root, 'response.json'), 'utf8'))).toMatchObject({ ok: true, nodes: [{ localName: 'root' }] });
      }
      expect(messages[1]).toEqual({ before: [0, 0], after: [BADF, BADF] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('releases /out between requests in the reusable synchronous worker', async () => {
    const { port1, port2 } = new MessageChannel();
    const flag = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(workerUrl, {
      execArgv, workerData: { sync: { port: port2, flag, wasmPath } }, transferList: [port2],
    });
    try {
      for (const name of ['one', 'two']) {
        const result = Promise.all([once(port1, 'message'), once(worker, 'message')]);
        port1.once('message', () => worker.postMessage('inspect'));
        port1.postMessage({ ...request, text: `<${name}/>` });
        const [[reply], [descriptors]] = await result;
        expect(JSON.parse(reply.response)).toMatchObject({ ok: true, nodes: [{ localName: name }] });
        expect(descriptors).toEqual({ before: [0], after: [BADF] });
      }
    } finally {
      port1.close();
      await worker.terminate();
    }
  });
});
