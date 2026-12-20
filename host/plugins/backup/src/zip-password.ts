import { CommandError } from '../../../kernel/api.ts';
import type { CloudConfigService } from '../../../platform/errors/cloud-config-api.ts';
import type { SecureStore } from '../../../platform/secrets/api.ts';
import { CloudTargetChangedError } from '../../sync-providers/api.ts';

/** ZIP commands return string errors. Keep the publication warning and its code
 * when crossing from the cloud service's structured error contract. */
export async function readCloudZipAccess(
  cloud: CloudConfigService,
  store: SecureStore,
  useStoredPassword: boolean,
  expectedGeneration?: number | null,
): Promise<{ generation: bigint; password: string | null }> {
  try {
    // Seal and upload are separate jobs. Capture the version with the secret
    // under the publication lock. Only this number travels with the temp file.
    return await cloud.readPublished(async () => {
      const generation = await store.cloudCredentialsActiveGeneration();
      if (expectedGeneration != null && Number(generation) !== expectedGeneration) {
        throw new CloudTargetChangedError();
      }
      const password = useStoredPassword ? (await store.getCloudCredentials())?.encryptionPassword ?? null : null;
      return { generation, password };
    });
  } catch (error) {
    if (error instanceof CommandError) throw new CommandError(error.message);
    throw error;
  }
}

export async function readStoredZipPassword(cloud: CloudConfigService, store: SecureStore): Promise<string | null> {
  return (await readCloudZipAccess(cloud, store, true)).password;
}
