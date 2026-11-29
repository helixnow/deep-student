import { CommandError, type Context } from '../../kernel/api.ts';
import { SecureStoreError } from './errors.ts';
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
  ctx.commands.register('secure_save_cloud_credentials', (args) => serial(() => mapped('save_cloud_credentials', async () => {
    const input = args.credentials as Record<string, string | null>;
    const credentials: CloudStorageCredentials = {};
    for (const key of ['webdavPassword', 's3SecretAccessKey', 'ftpPassword', 'encryptionPassword'] as const) if (input[key] != null) credentials[key] = input[key];
    const result = await store.updateCloudCredentials(credentials, args.encryptionPasswordIsPreexisting === true);
    await purgeLegacyCloudCredentialsMirror(ctx);
    return result;
  })));
  ctx.commands.register('secure_get_cloud_credentials', () => serial(() => mapped('get_cloud_credentials', () => store.cloudCredentialStatus())));
  ctx.commands.register('secure_delete_cloud_credentials', () => serial(() => mapped('delete_cloud_credentials', async () => {
    const result = await store.deleteCloudCredentials();
    await purgeLegacyCloudCredentialsMirror(ctx);
    return result;
  })));
  ctx.commands.register('secure_clear_cloud_encryption_password', () => serial(() => mapped('clear_cloud_encryption_password', async () => {
    const result = await store.clearCloudEncryptionPassword();
    await purgeLegacyCloudCredentialsMirror(ctx);
    return result;
  })));
}
