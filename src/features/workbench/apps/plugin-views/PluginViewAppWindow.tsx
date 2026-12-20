/**
 * 插件视图应用窗口：在学习桌面窗口里渲染社区插件的 `views` 条目。
 *
 * 渲染走 `<SlotOutlet>`，与插件其它贡献同一套隔离：插件作用域（`useT` / `usePluginStorage`…）、
 * 单条错误边界并计入插件错误预算、`data-ds-plugin` 样式作用域。条目随插件卸载撤销时显示占位。
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import type { UiKernel } from '@/ui-kernel/kernel';
import type { LazyShellView, ShellViewContribution } from '@/ui-kernel/contracts/shell';
import type { SlotEntry } from '@/ui-kernel/slots';
import { SlotOutlet } from '@/ui-kernel/outlet';
import { UiKernelProvider, useOptionalUiKernel, useSlotEntry } from '@/ui-kernel/react';
import { isLazyShellView, resolveShellViewComponent } from '@/ui-kernel/shell-view';
import { usePluginManagerWorkshop } from '@/features/plugin-manager';
import type { AppWindowProps } from '../../core/types';
import { viewRegistrationId } from './viewRegistration';

export interface PluginViewAppWindowProps extends AppWindowProps {
  viewKey: string;
  /** 镜像该视图的内核；窗口树里已有 `<UiKernelProvider>` 时以上下文为准。 */
  kernel: UiKernel;
}

const Notice: React.FC<{ testId: string; children: React.ReactNode }> = ({ testId, children }) => (
  <div
    className="flex h-full w-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
    data-testid={testId}
    role="status"
  >
    {children}
  </div>
);

// 将 React.lazy 的缓存限定到单次注册。关闭窗口后才失败的请求没有错误边界，
// 因此在加载器里也要丢弃失败项，成功的加载则可在关窗重开时沿用。
type ViewEntry = SlotEntry<ShellViewContribution>;
const lazyViews = new WeakMap<ViewEntry, LazyShellView>();

function registeredView(entry: ViewEntry): ShellViewContribution {
  if (!isLazyShellView(entry.value)) return entry.value;
  const cached = lazyViews.get(entry);
  if (cached) return cached;
  const { load } = entry.value;
  const view: LazyShellView = {
    id: entry.value.id,
    titleKey: entry.value.titleKey,
    async load() {
      try {
        return await load();
      } catch (error) {
        if (lazyViews.get(entry) === view) lazyViews.delete(entry);
        throw error;
      }
    },
  };
  lazyViews.set(entry, view);
  return view;
}

// Key by registration and retry so the loader stays stable during Suspense.
function PluginViewAttempt({ entry, onRetry }: { entry: ViewEntry; onRetry: () => void }) {
  const { t } = useTranslation(['workbench', 'common']);
  // 在 SlotOutlet 的错误边界内解析插件提供的属性。同一次 Suspense 重渲染
  // 必须使用原加载器，让错误按正常路径上报，不能自动重试。
  const [renderView] = React.useState(() => {
    let view: ShellViewContribution | undefined;
    return (candidate: ViewEntry) => {
      view ??= registeredView(candidate);
      const Component = resolveShellViewComponent(view);
      return <Component />;
    };
  });
  return (
    <SlotOutlet<'views'>
      name="views"
      filter={(candidate) => candidate === entry}
      suspense={<Notice testId="wb-plugin-view-loading">{t('workbench:pluginViewApp.loading')}</Notice>}
      onError={({ entry: failed }) => lazyViews.delete(failed)}
      fallback={
        <Notice testId="wb-plugin-view-failed">
          <div>
            <p>{t('workbench:pluginViewApp.failed')}</p>
            <DsButton
              type="button"
              variant="outline"
              size="sm"
              className="mt-3"
              onClick={onRetry}
            >
              {t('common:retry')}
            </DsButton>
          </div>
        </Notice>
      }
      render={renderView}
    />
  );
}

const PluginViewBody: React.FC<{ viewKey: string }> = ({ viewKey }) => {
  const { t, i18n } = useTranslation(['workbench', 'plugin_manager', 'common']);
  const entry = useSlotEntry('views', viewKey);
  const workshop = usePluginManagerWorkshop();
  const [attempt, setAttempt] = React.useState(0);
  if (!entry || entry.origin === 'builtin') {
    return <Notice testId="wb-plugin-view-missing">{t('workbench:pluginViewApp.unavailable')}</Notice>;
  }
  const canRefine = Boolean(entry.owner?.startsWith('workshop.plugin-') && workshop?.onModify);
  const registrationId = viewRegistrationId(entry);
  const isEn = (i18n?.resolvedLanguage ?? i18n?.language ?? '').toLowerCase().startsWith('en');
  return (
    <div
      className="relative h-full w-full min-h-0 overflow-auto"
      data-testid="wb-plugin-view-window"
      data-plugin-view={viewKey}
      data-plugin-owner={entry.owner}
      data-plugin-version={entry.version ?? ''}
      data-plugin-registration={registrationId}
    >
      {canRefine ? (
        <div
          aria-label={t('plugin_manager:workshop.quickBarAriaLabel', {
            defaultValue: isEn ? 'Plugin Workshop quick bar' : '插件工坊快捷栏',
          })}
          className="pointer-events-none sticky top-2 z-10 flex justify-end px-3"
        >
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            data-testid="workshop-refine-with-ai"
            onClick={() => workshop?.onModify(entry.owner!)}
            className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/90 px-3 py-1.5 text-xs font-medium text-foreground shadow-sm backdrop-blur-sm transition-colors hover:bg-muted"
          >
            {t('plugin_manager:workshop.actions.refineWithAi', {
              defaultValue: isEn ? 'Refine with AI' : '让 AI 优化',
            })}
          </DsButton>
        </div>
      ) : null}
      <PluginViewAttempt
        key={`${registrationId}:${attempt}`}
        entry={entry}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    </div>
  );
};

export const PluginViewAppWindow: React.FC<PluginViewAppWindowProps> = ({ viewKey, kernel }) => {
  const contextKernel = useOptionalUiKernel();
  const body = <PluginViewBody viewKey={viewKey} />;
  return contextKernel ? body : <UiKernelProvider kernel={kernel}>{body}</UiKernelProvider>;
};

export default PluginViewAppWindow;
