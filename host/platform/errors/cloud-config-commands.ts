/**
 * `cloud_config_ssot_*` / `cloud_config_publish` 命令（`src-tauri/src/cloud_config_commands.rs:10–53`）。
 *
 * 具体 SSOT 持久化与事务化凭据发布由 `ctx.cloudConfig` 提供（L21/L23）；
 * 这里的命令层只做参数转发并保持 Rust 的 `CommandError` 错误通道。
 */
import type { CloudConfigExpectation } from '../../../contracts/ipc/generated/F4-security.ts';
import type { SafeCloudStorageConfig__De, CloudStorageCredentials } from '../../../contracts/ipc/generated/_shared.ts';
import { definePlugin, type Context } from '../../kernel/api.ts';

export function registerCloudConfigCommands(ctx: Context) {
  ctx.commands.register<{ config: SafeCloudStorageConfig__De; expected?: CloudConfigExpectation }>(
    'cloud_config_ssot_save', ({ config, expected }) =>
      expected ? ctx.cloudConfig.save(config, expected) : ctx.cloudConfig.save(config));
  ctx.commands.register('cloud_config_ssot_get', () => ctx.cloudConfig.get());
  ctx.commands.register<{ expected?: CloudConfigExpectation }>('cloud_config_ssot_clear', ({ expected }) => ctx.cloudConfig.clear(expected));
  ctx.commands.register<{
    config: SafeCloudStorageConfig__De;
    credentials: CloudStorageCredentials;
    encryptionPasswordIsPreexisting?: boolean | null;
    expected?: CloudConfigExpectation;
  }>('cloud_config_publish', ({ config, credentials, encryptionPasswordIsPreexisting, expected }) =>
    ctx.cloudConfig.publish({ config, credentials, encryptionPasswordIsPreexisting,
      ...(expected ? { expected } : {}) }));
}

export default definePlugin({
  meta: {
    id: 'dstu.platform.cloud-config',
    lane: 'F4-security',
    commands: [
      'cloud_config_ssot_save',
      'cloud_config_ssot_get',
      'cloud_config_ssot_clear',
      'cloud_config_publish',
    ],
  },
  inject: ['cloudConfig'],
  apply(ctx) {
    registerCloudConfigCommands(ctx);
  },
});
