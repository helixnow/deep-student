import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { TFunction } from 'i18next';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import type { MaintenanceStatus } from '@/api/dataGovernance';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { openDataGovernanceSettings } from '@/utils/pendingSettingsTab';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import { debugLog } from '@/debug-panel/debugMasterSwitch';

// ★ debugLog 别名：与 App.tsx 相同，console 调用路由到调试面板，受 debugMasterSwitch 控制
const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/**
 * App 壳层：启动时把后端维护模式 / 组件健康状态同步进 systemStatusStore，
 * 并在网络上下线时弹全局通知。从 App.tsx 原样搬出。
 */
export function useSystemStatusSync(t: TFunction) {
  // Only release a temporary session this hook acquired on startup. A
  // dashboard job can take ownership while a status request is in flight.
  const observedGeneration = useRef<number | null>(null);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastNotice = '';
    const ownsSession = () => observedGeneration.current === useSystemStatusStore.getState().maintenanceGeneration;
    const recheck = () => {
      timer = setTimeout(() => {
        if (!disposed && ownsSession()) void syncMaintenanceStatus();
      }, 5000);
    };
    const syncMaintenanceStatus = async () => {
      const generation = useSystemStatusStore.getState().maintenanceGeneration;
      try {
        const status = await invoke<MaintenanceStatus>('data_governance_get_maintenance_status');
        if (disposed) return;
        const isWorkspace = (entry: { component: string }) =>
          entry.component === 'workspace_conflicts' || entry.component === 'workspace_recovery';
        const workspace = status.component_issues?.filter(isWorkspace) ?? [];
        const componentHealth = (status.component_health?.components ?? status.component_issues ?? [])
          .filter(entry => !isWorkspace(entry));
        const store = useSystemStatusStore.getState();
        store.setComponentHealth([...componentHealth, ...workspace]);
        if (generation !== store.maintenanceGeneration || store.maintenanceRequiresRestart) return;
        if (status.is_in_maintenance_mode) {
          // A running backup/restore also blocks writes. It may still fail
          // and release its lease, so it does not yet require a restart.
          if (status.current_operation && !status.component_issues?.length) {
            if (!store.maintenanceMode) {
              store.enterMaintenanceMode(t('common:maintenance.banner_description'));
              observedGeneration.current = useSystemStatusStore.getState().maintenanceGeneration;
            }
            if (ownsSession()) recheck();
            return;
          }
          store.requireMaintenanceRestart(
            status.blocked_components?.length
              ? t('common:maintenance.recovery_required')
              : t('common:maintenance.banner_description')
          );
          return;
        }
        if (ownsSession()) {
          observedGeneration.current = null;
          store.exitMaintenanceMode();
        }
        const signature = JSON.stringify(workspace);
        if (workspace.length && lastNotice !== signature) {
          showGlobalNotification('warning', t('common:maintenance.workspace_notice'), undefined, {
            replaceKey: 'workspace-recovery',
            action: {
              label: t('common:maintenance.workspace_review'),
              onClick: () => openDataGovernanceSettings('recovery'),
            },
          });
        }
        lastNotice = signature;
        if (componentHealth.some((entry) => entry.status !== 'healthy')) {
          const affected = componentHealth
            .filter((entry) => entry.status !== 'healthy')
            .map((entry) => entry.component)
            .join(', ');
          useSystemStatusStore.getState().showMigrationStatus({
            level: componentHealth.some((entry) => entry.status === 'blocked') ? 'error' : 'warning',
            message: t('common:maintenance.partial_degradation_title'),
            details: t('common:maintenance.partial_degradation_description', { components: affected }),
          });
        }
      } catch (err) {
        if (disposed) return;
        if (ownsSession()) recheck();
        // 命令可能不存在（旧版后端），静默忽略
        console.warn('[App] 查询后端维护模式状态失败:', err);
      }
    };
    void syncMaintenanceStatus();
    const unsubscribe = useGlobalSyncStore.subscribe((next, previous) => {
      if (previous.isSyncing && !next.isSyncing) void syncMaintenanceStatus();
    });
    return () => {
      unsubscribe();
      disposed = true;
      clearTimeout(timer);
    };
  }, [t]);

  // 🌐 全局网络状态监测
  const { isOnline } = useNetworkStatus();
  const prevOnlineRef = useRef(isOnline);
  useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = isOnline;
    // 跳过首次渲染
    if (wasOnline === isOnline) return;
    if (!isOnline) {
      showGlobalNotification('warning', t('common:network.offline_message'), t('common:network.offline_title'));
    } else {
      showGlobalNotification('info', t('common:network.online_message'), t('common:network.online_title'));
    }
  }, [isOnline, t]);
}
