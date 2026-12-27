/** Plugin manager IPC results shared with the renderer. Keep Host context extensions out of this graph. */
import type { ConfigSchemaProjection } from './config-schema.ts';
import type { PluginPlatform } from './platforms.ts';

/**
 * 插件来源：模块位于应用内（`host/`、`electron/`，或进程内直接安装）为 `builtin`，否则为 `community`。
 * @stable
 */
export type HostPluginOrigin = 'builtin' | 'community';

export interface PluginUpdateImpact {
  /** Enabled plugins whose manifest rejects the target app version. */
  incompatible: string[];
  /** Enabled plugins whose manifest could not be inspected without loading code. */
  unchecked: string[];
}

export interface PluginManagerInstallResult {
  id: string;
  version: string;
  enabled: false;
  revision: string;
  consentRequired: { code: 'CONSENT_REQUIRED'; id: string; version: string; permissions: readonly string[] };
  rollback: 'not-needed';
}

/** 由 profile 推算的启用状态（`enabled` 仅表示 profile 允许装载，不表示正在运行）。 */
export type PluginManagerState = 'running' | 'degraded' | 'disabled' | 'not-installed';

/** `plugin:manager|list` 的一条记录。 */
export interface PluginManagerEntry {
  trust: 'full' | 'restricted';
  source: 'builtin' | 'workshop' | 'package';
  displayName?: string;
  displayNameKey?: string;
  descriptionKey?: string;
  icon?: string;
  author?: string;
  description?: string;
  category?: string;
  homepage?: string;
  id: string;
  origin: HostPluginOrigin;
  platforms: readonly PluginPlatform[];
  version?: string;
  /** profile 层允许装载（`false` 即用户层有 `disabled: true`）。 */
  enabled: boolean;
  state: PluginManagerState;
  /** 降级原因（`parseDegradedReason` 可解析错误码），仅 `degraded` 时给出。 */
  reason?: string;
  /** 社区清单声明的权限（`service:<name>`）；官方插件为空数组。 */
  permissions: readonly string[];
  /** 插件声明的服务（`meta.provides`）。 */
  services: readonly string[];
  /**
   * 正在使用本插件服务的其他已安装插件 id（`runtime.dependents()`）。非空时停用/卸载会被
   * `PLUGIN_UNLOAD_BLOCKED` 拒绝，管理页据此把它显示为锁定的基础服务；未运行的插件为空数组。
   */
  requiredBy?: readonly string[];
  /**
   * 从清单静态可知的贡献点名称（目前只有 `agent.tools`）。UI 半在渲染进程里登记的槽位 Host 不知道，
   * 由管理页按 UI 内核的槽位归属补全。
   */
  contributes?: readonly string[];
  /** 清单声明的智能体工具（名称与给用户看的标题）；没有声明时为空数组。 */
  agentTools?: readonly { name: string; title: string }[];
  /** 清单是否带 UI 半（`deepStudent.ui`）；官方插件不走清单，恒为 `false`。 */
  hasUi?: boolean;
  /** 有 `Config`（Schemastery）可配置。 */
  hasConfig: boolean;
  /** 社区插件的同意状态（K3）；官方插件没有此字段。 */
  consent?: {
    matched: boolean;
    code: 'CONSENT_REQUIRED' | null;
    reason: 'missing' | 'version' | 'permissions' | 'content' | null;
    grantedPermissions: readonly string[];
  };
}

/** `plugin:manager|list` 的返回值。 */
export interface PluginManagerInventory {
  safeMode: boolean;
  /** 用户 profile 修订号（写操作的 CAS 期望值）；`null` 表示本会话不允许写 profile。 */
  revision: string | null;
  plugins: PluginManagerEntry[];
}

/** `plugin:manager|config` 的返回值。 */
export interface PluginManagerConfigView {
  id: string;
  /** 用户 profile 修订号（保存时回传）。 */
  revision: string | null;
  /** 当前生效配置（已补默认值、纯 JSON）。 */
  values: unknown;
  /** Schemastery 投影；插件没有 `Config` 时为 `null`。 */
  schema: ConfigSchemaProjection | null;
}

/** `plugin:manager|consent` 的返回值（写入后的账本记录摘要）。 */
export interface PluginManagerConsentView {
  trust?: 'full' | 'restricted';
  source?: 'workshop' | 'package';
  id: string;
  version: string;
  permissions: readonly string[];
  permissionsDigest: string;
}
