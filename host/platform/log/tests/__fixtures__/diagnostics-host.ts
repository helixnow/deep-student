import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseContractSource, REPO_CONTRACTS_DIR } from '../../../../kernel/contracts.ts';
import { createTestHost, type TestHost } from '../../../../kernel/testing.ts';
import { createPaths } from '../../../paths/index.ts';
import log from '../../index.ts';

export async function withDiagnosticsHost(run: (host: TestHost) => Promise<void>) {
  // Validate the log plugin's real lane and its shared references in each isolated fork.
  const only = await Promise.all(['_shared.json', `${log.meta.lane}.json`].map(async file => {
    const path = join(REPO_CONTRACTS_DIR, file);
    return parseContractSource(file, await readFile(path, 'utf8'), path);
  }));
  const host = await createTestHost({ contracts: { only } });
  try {
    const { dataDir, platform } = host.app;
    host.ctx.reflect.provide('paths', createPaths({ dataDir, platform,
      env: { HOME: dataDir, USERPROFILE: dataDir, APPDATA: dataDir, LOCALAPPDATA: dataDir } }));
    await host.install(log);
    await run(host);
  } finally { await host.dispose(); }
}
