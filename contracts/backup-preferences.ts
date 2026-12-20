/**
 * 需要随备份导出的 localStorage 键。新会话权限档、云账号和 Anki 连接仅由本机决定。
 *
 * ★ 键名必须与真实读写处完全一致：旧清单里的 `dstu_theme_mode` /
 * `dstu_theme_palette` 是下划线拼写，实际写入的是 `dstu-theme-mode` /
 * `dstu-theme-palette`，导致主题等偏好长期没有进入备份。
 */
export const BACKUP_LOCALSTORAGE_KEYS = [
  // 主题（useTheme.ts）
  'dstu-theme-mode',
  'dstu-theme-palette',
  'dstu-theme-custom-color',
  // 兼容遗留拼写 / 旧版本键
  'dstu_theme_mode',
  'dstu_theme_palette',
  'deep-student-theme',
  'deep-student-color-palette',
  // 语言（i18nextLanguageDetector + SQLite `language` 副本）
  'i18nextLng',
  'dstu_language',
  // 自定义快捷键（shortcutManager）
  'dstu-custom-shortcuts',
  // 命令面板收藏
  'dstu-command-favorites',
  // PDF 阅读器设置（pdfSettingsStore）
  'pdf-settings',
  // 番茄钟
  'pomodoro-storage',
  // 学习台桌面布局
  'learning-hub-desktop',
  // 翻译工作台（PromptPanel / workbench prefs）
  'translation.promptTemplates.v1',
  'translation.workbench.prefs',
  // 只迁移技能偏好。新设备上的启用与信任需在本机确认。
  'dstu-skill-favorites',
  'dstu-skill-bundles',
  'skills.bundles.v1',
  'dstu-skill-defaults',
  // 新手引导状态
  'onboarding_completed_flows',
  'onboarding_skipped',
  // 其他 UI 偏好
  'sidebar_collapsed',
  'chat_panel_width',
  'learning_hub_layout',
  // 🔧 P1-50: 模板编辑器偏好
  'template_editor_prefs',
  // 🔧 P1-50: 命令面板快捷键
  'command_palette_shortcuts',
] as const;

/** 动态生成的 localStorage 键前缀（按会话/资源 ID 拼接，必须前缀匹配） */
export const BACKUP_LOCALSTORAGE_PREFIXES = [
  // 作文批改草稿（EssayGradingWorkbench）
  'essay_draft_',
  // 每日练习目标
  'daily_practice_target_',
  // 题库上次做题位置
  'qbank_last_question_',
  // 内置技能定制（skill.builtin.<id>.customization）
  'skill.builtin.',
] as const;

export function isBackupEligibleKey(key: string): boolean {
  return (
    (BACKUP_LOCALSTORAGE_KEYS as readonly string[]).includes(key) ||
    BACKUP_LOCALSTORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}
