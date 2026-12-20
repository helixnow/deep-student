import { CommandError, type Context } from '../../kernel/api.ts';
import { SecureStoreError } from './errors.ts';
import type { CloudConfigExpectation } from '../../../contracts/ipc/generated/F4-security.ts';
import type { CloudStorageCredentials } from './api.ts';


export const cloudCredentialCommands = ['secure_save_cloud_credentials', 'secure_get_cloud_credentials', 'secure_delete_cloud_credentials', 'secure_clear_cloud_encryption_password'] as const;

async function purgeLegacyCloudCredentialsMirror(ctx: Context): Promise<void> {
  try {
    const settings = ctx.reflect?.get?.('settings', false) as
      | { deleteSecret?: (key: string) => Promise<boolean>; delete?: (key: string) => boolean }
      | undefined;
    await settings?.deleteSecret?.('cloud_storage_credentials');
    settings?.delete?.('cloud_storage_credentials');
  } catch (error) {
    ctx.logger?.('secrets')?.debug?.(`best-effort cleanup of legacy cloud_storage_credentials skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function cloudCommandAccess(ctx: Context) {
  const store = ctx.secrets.openStore(ctx.app.dataDir);
  const mapped = async <T>(operation: string, run: () => Promise<T>) => {
    try { return await run(); } catch (error) {
      if (error instanceof SecureStoreError) throw new CommandError(error.toCommandError(operation));
      throw error;
    }
  };
  // Rust synchronous secure commands execute serially. Preserve that across asynchronous filesystem calls.
  let pending: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const result = pending.then(run, run);
    pending = result;
    return result;
  };
  return { store, mapped, serial };
}

export function registerCloudCredentialCommands(ctx: Context, { store, mapped, serial } = cloudCommandAccess(ctx)) {
  // The desktop secrets plugin loads before cloudConfig, and may run on its own.
  // Resolve at execution time, inside serial, so a queued write sees a new restore.
  const mutate = <T>(operation: string, run: () => Promise<T>, expected?: CloudConfigExpectation) => serial(() => {
    const cloudConfig = ctx.reflect.get('cloudConfig', false) as Context['cloudConfig'] | undefined;
    const write = () => mapped(operation, run);
    return cloudConfig ? cloudConfig.mutateCredentials(write, expected) : write();
  });
  ctx.commands.register('secure_save_cloud_credentials', (args) => mutate('save_cloud_credentials', async () => {
    const input = args.credentials as Record<string, string | null>;
    const credentials: CloudStorageCredentials = {};
    for (const key of ['webdavPassword', 's3SecretAccessKey', 'ftpPassword', 'encryptionPassword'] as const) if (input[key] != null) credentials[key] = input[key];
    const result = await store.updateCloudCredentials(credentials, args.encryptionPasswordIsPreexisting === true);
    await purgeLegacyCloudCredentialsMirror(ctx);
    return result;
  }));
  ctx.commands.register<{ includeGeneration?: boolean }>('secure_get_cloud_credentials', ({ includeGeneration }) => serial(() => {
    const cloudConfig = ctx.reflect.get('cloudConfig', false) as Context['cloudConfig'] | undefined;
    const read = () => mapped('get_cloud_credentials', async () => {
      const status = await store.cloudCredentialStatus();
      return includeGeneration ? { ...status, generation: Number(await store.cloudCredentialsActiveGeneration()) } : status;
    });
    return cloudConfig ? cloudConfig.readPublished(read) : read();
  }));
  ctx.commands.register('secure_delete_cloud_credentials', () => mutate('delete_cloud_credentials', async () => {
    const result = await store.deleteCloudCredentials();
    await purgeLegacyCloudCredentialsMirror(ctx);
    return result;
  }));
  ctx.commands.register<{ expected?: CloudConfigExpectation }>('secure_clear_cloud_encryption_password', ({ expected }) =>
    mutate('clear_cloud_encryption_password', async () => {
      const result = await store.clearCloudEncryptionPassword();
      await purgeLegacyCloudCredentialsMirror(ctx);
      return expected ? { ...result, generation: Number(await store.cloudCredentialsActiveGeneration()) } : result;
    }, expected));
}
