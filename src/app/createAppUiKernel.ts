/** The main window owns feature registries and official plugins. Keep them out of the platform kernel. */
import { createHostUiKernel } from '../ui-kernel/bootstrap';
import { currentAppUiKernel, provideAppUiKernel } from '../ui-kernel/app-kernel';
import type { UiKernel, UiKernelOptions } from '../ui-kernel/kernel';

export async function createAppUiKernel(options: UiKernelOptions = {}): Promise<UiKernel> {
  const [{ commandRegistry }, { blockRegistry, eventRegistry, modeRegistry }, { appRegistry }, { default: i18n, waitForInitialMobileLocale }, { installOfficialUiPlugins }] = await Promise.all([
    import('../command-palette/registry/commandRegistry'),
    import('../features/chat/registry/blockRegistry'),
    import('../features/workbench/core/appRegistry'),
    import('../i18n'),
    import('../ui-plugins/official/install'),
  ]);
  const kernel = createHostUiKernel({
    legacyRegistries: { commandRegistry, blockRegistry, appRegistry, eventRegistry, modeRegistry },
    i18n: {
      addBundle: (lng, ns, resources) => {
        // 官方插件可以向已有命名空间追加文案；撤销时恢复原包，而不是删掉整个命名空间。
        const previous = i18n.hasResourceBundle(lng, ns) ? JSON.parse(JSON.stringify(i18n.getResourceBundle(lng, ns))) : undefined;
        i18n.addResourceBundle(lng, ns, resources, true, true);
        return () => {
          i18n.removeResourceBundle(lng, ns);
          if (previous) i18n.addResourceBundle(lng, ns, previous, true, true);
        };
      },
      languages: () => (i18n.languages?.length ? i18n.languages : [i18n.language]),
      onLanguageChanged: (listener) => {
        i18n.on('languageChanged', listener);
        return () => i18n.off('languageChanged', listener);
      },
      isReservedNamespace: (ns) => ([] as readonly string[]).concat(i18n.options.ns ?? []).includes(ns),
    },
  }, options);
  try {
    await import('./pluginWorkshop');
    await Promise.all([
      installOfficialUiPlugins(kernel),
      waitForInitialMobileLocale?.() ?? Promise.resolve(),
    ]);
    // Published Host manager contract is now available. The settings owner's lazy point supplies ctx.ui.hostStatus.
    await import('../features/plugin-manager/production');
    kernel.signal.addEventListener('abort', () => {
      if (currentAppUiKernel() === kernel) provideAppUiKernel(undefined);
    }, { once: true });
    provideAppUiKernel(kernel);
    return kernel;
  } catch (error) {
    await kernel.dispose();
    throw error;
  }
}
