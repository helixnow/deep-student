// Loaded only in the worker under test. Observe Node's real preview1 descriptor
// table on return from _start (including a trap), before the worker gets control.
import { WASI } from 'node:wasi';
import { parentPort, workerData } from 'node:worker_threads';

const start = WASI.prototype.start;
WASI.prototype.start = function (instance) {
  try {
    return start.call(this, instance);
  } finally {
    const { fd_prestat_get, fd_close } = this.wasiImport;
    const paths = workerData.sync ? ['/out'] : Object.keys(workerData.preopens);
    const fds = paths.map((_, index) => 3 + index);
    const before = fds.map(fd => fd_prestat_get(fd, 0));
    // The test asks only after the production reply. A second close must
    // report BADF and also cleans up any leaks when the regression is present.
    parentPort.once('message', () => parentPort.postMessage({ before, after: fds.map(fd => fd_close(fd)) }));
  }
};
