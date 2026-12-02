/**
 * 内置浏览器面向用户的错误文案（调用时按当前语言求值，勿缓存为模块常量）。
 * 键位于 `settings:browserRuntime.*`。
 */
import i18n from '@/i18n';

export const browserMessages = {
  needWorkbench: (): string =>
    i18n.t('settings:browserRuntime.needWorkbench', {
      defaultValue: '内置浏览器不可用：请先启用学习桌面',
    }),
  needBrowserEnabled: (): string =>
    i18n.t('settings:browserRuntime.needBrowserEnabled', {
      defaultValue: '内置浏览器不可用：请在设置中启用内置浏览器',
    }),
  flagUnreadable: (): string =>
    i18n.t('settings:browserRuntime.flagUnreadable', {
      defaultValue: '内置浏览器不可用：无法读取功能开关，请重试',
    }),
  flagDisabled: (): string =>
    i18n.t('settings:browserRuntime.flagDisabled', {
      defaultValue: '内置浏览器不可用：当前版本未开放此功能（功能开关已关闭）',
    }),
  disabled: (): string =>
    i18n.t('settings:browserRuntime.disabled', {
      defaultValue: '内置浏览器不可用：功能未启用',
    }),
  unsupported: (): string =>
    i18n.t('settings:browserRuntime.unsupported', {
      defaultValue: '内置浏览器不可用：当前运行环境不支持内置浏览器或未配置远程浏览器连接',
    }),
  webuiRuntimeUnavailable: (): string =>
    i18n.t('settings:browserRuntime.webuiRuntimeUnavailable', {
      defaultValue: '当前网页版环境暂不支持直接打开外部网页，请在桌面客户端中使用内置浏览器，或在连接受管浏览器服务后重试。',
    }),
  userTakeoverBlocked: (): string =>
    i18n.t('settings:browserRuntime.userTakeoverBlocked', {
      defaultValue: '当前浏览器处于手动接管状态，请在完成登录或验证后点击「我已完成，继续」',
    }),
  handbackNotPending: (): string =>
    i18n.t('settings:browserRuntime.handbackNotPending', {
      defaultValue: '当前没有待交回的浏览器接管请求',
    }),
  handbackOriginBlocked: (): string =>
    i18n.t('settings:browserRuntime.handbackOriginBlocked', {
      defaultValue: '无法恢复助手控制：当前页面地址不符合安全访问策略',
    }),
  commandMissing: (command: string): string =>
    i18n.t('settings:browserRuntime.commandMissing', {
      command,
      defaultValue: '浏览器后端命令尚未就绪（{{command}}）。请确认 workbench 浏览器功能已启用并完成接线。',
    }),
  commandFailed: (command: string): string =>
    i18n.t('settings:browserRuntime.commandFailed', {
      command,
      defaultValue: '浏览器命令失败：{{command}}',
    }),
  operationFailed: (): string =>
    i18n.t('settings:browserRuntime.operationFailed', { defaultValue: '浏览器操作失败' }),
  busy: (): string =>
    i18n.t('settings:browserRuntime.busy', { defaultValue: '浏览器正在处理上一项操作' }),
  navigationBlocked: (detail: string): string =>
    i18n.t('settings:browserRuntime.navigationBlocked', {
      detail,
      defaultValue: '导航被阻止：{{detail}}',
    }),
  securityPolicy: (): string =>
    i18n.t('settings:browserRuntime.securityPolicy', {
      defaultValue: '目标不符合浏览器安全策略',
    }),
};
