import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { WorkshopComposer } from '@/features/plugin-workshop';
import { usePluginManagerWorkshop } from '@/features/plugin-manager';
import type { AppWindowProps } from '../../core/types';
import { setWindowDirty } from '../../core/windowCloseGuard';
import { useHostSafeMode } from './hostGatedApp';

export default function PluginWorkshopAppWindow({ windowId, onTitleChange }: AppWindowProps) {
  const { t, i18n } = useTranslation('plugin_manager');
  const workshop = usePluginManagerWorkshop();
  const safeMode = useHostSafeMode();
  const onDirtyChange = useCallback((dirty: boolean) => setWindowDirty(windowId, dirty), [windowId]);
  const resolvedLanguage = i18n?.resolvedLanguage ?? i18n?.language;
  useEffect(() => {
    const isZh = (resolvedLanguage ?? 'zh-CN').toLowerCase().startsWith('zh');
    const fallback = isZh ? '插件工坊' : 'Plugin Workshop';
    const raw = t('workshop.label', { defaultValue: fallback }).trim();
    const resolved = raw && raw !== 'workshop.label' && raw !== 'plugin_manager:workshop.label' ? raw : fallback;
    onTitleChange(resolved);
  }, [onTitleChange, t, resolvedLanguage]);
  return (
    <div className="h-full min-h-0 overflow-auto bg-background p-5" data-testid="workshop-app">
      <div className="mx-auto max-w-3xl space-y-6">
        <WorkshopComposer workshop={workshop} disabled={safeMode} safeMode={safeMode} onDirtyChange={onDirtyChange} />
        {workshop?.allCreations ?? workshop?.creations ?? (
          !safeMode ? (
            <p
              role="status"
              data-testid="workshop-app-unavailable"
              className="rounded-xl border border-border bg-muted/40 px-4 py-3 text-xs leading-relaxed text-muted-foreground"
            >
              {t('workshop.loading')}
            </p>
          ) : null
        )}
      </div>
    </div>
  );
}
