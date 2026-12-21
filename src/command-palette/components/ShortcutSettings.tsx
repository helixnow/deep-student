import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MagnifyingGlass,
  ArrowCounterClockwise,
  Warning,
  Keyboard,
  Download,
  Upload,
  Trash,
} from '@phosphor-icons/react';
import { unifiedConfirm } from '@/utils/unifiedDialogs';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/shad/Select';
import { commandRegistry } from '../registry/commandRegistry';
import { isGlobalCommandEnabled } from '../registry/capabilityRegistry';
import { shortcutManager } from '../registry/shortcutManager';
import { formatShortcut, buildShortcutString } from '../registry/shortcutUtils';
import { CATEGORY_CONFIG, type Command, type CommandCategory } from '../registry/types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { SettingSection, settingsQuietInteractiveRowClassName } from '@/features/settings';
import { GroupTitle as BaseGroupTitle } from '@/components/settings/settingsTabPrimitives';
import {
  SettingsVirtualList,
  type SettingsVirtualItem,
} from '@/features/settings/components/SettingsVirtualList';

interface ShortcutSettingsProps {
  className?: string;
  /** Settings 外层滚动视口；提供时长列表走虚拟化（AX 每帧税 ∝ 挂载节点数） */
  scrollElement?: HTMLElement | null;
}

interface EditingState {
  command: Command;
  listening: boolean;
  newShortcut: string | null;
}

const GroupTitle = ({ title, rightSlot }: { title: string; rightSlot?: React.ReactNode }) => (
  <BaseGroupTitle title={title} actions={rightSlot} />
);

export function ShortcutSettings({ className, scrollElement = null }: ShortcutSettingsProps) {
  const { t } = useTranslation(['command_palette', 'common', 'settings']);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<CommandCategory | 'all'>('all');
  const [editing, setEditing] = useState<EditingState | null>(null);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const recorderRef = React.useRef<HTMLDivElement>(null);
  const returnToCommand = React.useRef<string | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const update = () => setVersion((v) => v + 1);
    const stopShortcuts = shortcutManager.subscribe(update);
    const stopCommands = commandRegistry.subscribe(update);
    return () => { stopShortcuts(); stopCommands(); };
  }, []);

  const allCommands = useMemo(() => {
    void version;
    return commandRegistry
      .getAll()
      .filter((cmd) => !cmd.id.startsWith('global.') || isGlobalCommandEnabled(cmd.id));
  }, [version]);

  const commandById = useMemo(
    () => new Map(allCommands.map((cmd) => [cmd.id, cmd])),
    [allCommands],
  );

  const getCommandLabel = useCallback(
    (commandId: string) => {
      const cmd = commandById.get(commandId) ?? commandRegistry.getById(commandId);
      return t(`command_palette:commands.${commandId}`, cmd?.name ?? commandId);
    },
    [commandById, t],
  );

  const filteredCommands = useMemo(() => {
    let result = allCommands;

    if (selectedCategory !== 'all') {
      result = result.filter((cmd) => cmd.category === selectedCategory);
    }

    if (searchQuery.trim()) {
      const rawQuery = searchQuery.trim().toLowerCase();
      // 兼容「侧栏 / 侧边栏」同义简称检索
      const queryVariants = new Set<string>([rawQuery]);
      if (rawQuery.includes('侧栏') && !rawQuery.includes('侧边栏')) {
        queryVariants.add(rawQuery.replace(/侧栏/g, '侧边栏'));
      } else if (rawQuery.includes('侧边栏')) {
        queryVariants.add(rawQuery.replace(/侧边栏/g, '侧栏'));
      }
      result = result.filter((cmd) => {
        const localizedName = getCommandLabel(cmd.id).toLowerCase();
        const rawName = cmd.name.toLowerCase();
        const idLower = cmd.id.toLowerCase();
        const descLower = cmd.description?.toLowerCase() ?? '';
        const keywordsLower = (cmd.keywords ?? []).map((k) => k.toLowerCase());
        for (const q of queryVariants) {
          if (
            localizedName.includes(q) ||
            rawName.includes(q) ||
            idLower.includes(q) ||
            descLower.includes(q) ||
            keywordsLower.some((k) => k.includes(q))
          ) {
            return true;
          }
        }
        return false;
      });
    }

    return result;
  }, [allCommands, getCommandLabel, selectedCategory, searchQuery]);

  const groupedCommands = useMemo(() => {
    const groups = new Map<CommandCategory, Command[]>();

    for (const cmd of filteredCommands) {
      if (!groups.has(cmd.category)) {
        groups.set(cmd.category, []);
      }
      groups.get(cmd.category)!.push(cmd);
    }

    const sortedGroups = new Map<CommandCategory, Command[]>();
    const sortedCategories = Array.from(groups.keys()).sort(
      (a, b) => (CATEGORY_CONFIG[a]?.order ?? 99) - (CATEGORY_CONFIG[b]?.order ?? 99)
    );

    for (const category of sortedCategories) {
      sortedGroups.set(category, groups.get(category)!);
    }

    return sortedGroups;
  }, [filteredCommands]);

  const startEditing = useCallback((command: Command) => {
    setEditing({
      command,
      listening: true,
      newShortcut: null,
    });
  }, []);

  // 注册表会随窗口和语言变化。旧录制不能落到后来同 ID 的命令上。
  React.useLayoutEffect(() => {
    if (editing && commandById.get(editing.command.id) !== editing.command) {
      setEditing(null);
      if (document.activeElement === document.body) searchRef.current?.focus({ preventScroll: true });
    }
  }, [editing, commandById]);

  const conflict = editing?.newShortcut
    ? shortcutManager.checkConflict(editing.newShortcut, editing.command.id)
    : null;

  const finishEditing = useCallback(() => {
    returnToCommand.current = editing?.command.id ?? null;
    setEditing(null);
  }, [editing?.command.id]);

  const restoreTrigger = useCallback((button: HTMLButtonElement | null) => {
    if (!button || returnToCommand.current !== button.dataset.shortcutId) return;
    returnToCommand.current = null;
    button.focus({ preventScroll: true });
  }, []);

  // Reset and Disable can remove their own buttons. Keep keyboard focus in the
  // same command row, just as after saving or cancelling a recording.
  const focusRowEditor = (button: HTMLButtonElement) => {
    button.closest('[data-shortcut-actions]')?.querySelector<HTMLButtonElement>('[data-shortcut-id]')
      ?.focus({ preventScroll: true });
  };

  const saveShortcut = useCallback(() => {
    if (!editing?.newShortcut || commandRegistry.getById(editing.command.id) !== editing.command) return;
    if (shortcutManager.setShortcut(editing.command.id, editing.newShortcut)) return;

    showGlobalNotification('success', t('command_palette:shortcut_saved'));
    finishEditing();
  }, [editing, finishEditing, t]);

  const resetShortcut = useCallback((commandId: string) => {
    shortcutManager.resetShortcut(commandId);
    showGlobalNotification('info', t('command_palette:shortcut_reset'));
  }, [t]);

  const disableShortcut = useCallback((commandId: string) => {
    shortcutManager.disableShortcut(commandId);
    showGlobalNotification('info', t('command_palette:shortcut_disabled'));
  }, [t]);

  const resetAllShortcuts = useCallback(() => {
    if (unifiedConfirm(t('command_palette:confirm_reset_all'))) {
      shortcutManager.resetAll();
      showGlobalNotification('success', t('command_palette:all_shortcuts_reset'));
    }
  }, [t]);

  const exportConfig = useCallback(() => {
    const config = shortcutManager.exportConfig();
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'dstu-shortcuts.json';
    a.click();
    URL.revokeObjectURL(url);
    showGlobalNotification('success', t('command_palette:config_exported'));
  }, [t]);

  const importConfig = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    // MIME 在前：wry Android 对纯扩展名 accept 可能得到空类型列表而崩溃
    input.accept = 'application/json,.json';
    input.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;

      try {
        const text = await file.text();
        const config = JSON.parse(text);
        if (typeof config !== 'object' || config === null || Array.isArray(config)) {
          showGlobalNotification('error', t('command_palette:import_failed'));
          return;
        }
        const result = shortcutManager.importConfig(config as Record<string, unknown>);
        if (result.imported === 0 && result.skipped.length > 0) {
          showGlobalNotification(
            'warning',
            t('command_palette:config_imported_partial', {
              imported: result.imported,
              skipped: result.skipped.length,
            }),
          );
          return;
        }
        const msg = result.skipped.length > 0
          ? t('command_palette:config_imported_partial', { imported: result.imported, skipped: result.skipped.length })
          : t('command_palette:config_imported');
        showGlobalNotification('success', msg);
      } catch (error: unknown) {
        showGlobalNotification('error', t('command_palette:import_failed'));
      }
    };
    input.click();
  }, [t]);

  React.useLayoutEffect(() => {
    if (!editing?.listening) return;
    recorderRef.current?.focus({ preventScroll: true });
    shortcutManager.setRecording(true);
    return () => {
      shortcutManager.setRecording(false);
    };
  }, [editing?.listening]);

  const recordShortcut = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!editing?.listening || event.key === 'Escape' || isComposingKeyEvent(event) || event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    const shortcut = buildShortcutString(event.nativeEvent);
    if (!shortcut) return;
    setEditing({
      ...editing,
      listening: false,
      newShortcut: shortcut,
    });
  };

  const categories: Array<{ value: CommandCategory | 'all'; label: string }> = [
    { value: 'all', label: t('command_palette:all_categories') },
    ...Object.entries(CATEGORY_CONFIG).map(([key, config]) => ({
      value: key as CommandCategory,
      label: t(config.labelKey, key),
    })),
  ];

  return (
    <div className={cn('space-y-1 pb-10 text-left ui-fade-in-slow', className)}>
      <SettingSection
        title=""
        hideHeader
        className="overflow-visible"
      >
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-6">
            <div className="relative min-w-[200px] flex-1">
              <MagnifyingGlass size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/50" />
              <Input
                ref={searchRef}
                type="search"
                aria-label={t('command_palette:search_shortcuts')}
                placeholder={t('command_palette:search_shortcuts')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8"
              />
            </div>

            <Select
              value={selectedCategory}
              onValueChange={(value) => setSelectedCategory(value as CommandCategory | 'all')}
            >
              <SelectTrigger className="!w-auto min-w-[7rem] shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {categories.map((cat) => (
                  <SelectItem key={cat.value} value={cat.value}>
                    {cat.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="flex flex-wrap items-center gap-1 ml-auto">
              <DsButton variant="ghost" size="sm" onClick={exportConfig} className="gap-1.5">
                <Download size={12} />
                {t('common:actions.export')}
              </DsButton>
              <DsButton variant="ghost" size="sm" onClick={importConfig} className="gap-1.5">
                <Upload size={12} />
                {t('common:actions.import')}
              </DsButton>
              <DsButton variant="ghost" size="sm" onClick={resetAllShortcuts} className="gap-1.5">
                <ArrowCounterClockwise size={12} />
                {t('command_palette:reset_all')}
              </DsButton>
            </div>
          </div>

          {(() => {
            const renderCommandRow = (command: Command) => {
                  const effectiveShortcut = shortcutManager.getShortcut(command.id);
                  const hasCustom = shortcutManager.hasCustomShortcut(command.id);
                  const isEditing = editing?.command === command;

                  return (
                    <div
                      key={command.id}
                      className={cn(
                        'group flex items-center justify-between py-2.5 px-2 rounded-lg',
                        isEditing
                          ? 'bg-primary/5'
                          : settingsQuietInteractiveRowClassName
                      )}
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span className="text-sm text-foreground/90 truncate">
                          {t(`command_palette:commands.${command.id}`, command.name)}
                        </span>
                        {hasCustom && (
                          <span className="px-1.5 py-0.5 rounded text-2xs bg-primary/10 text-primary font-medium flex-shrink-0">
                            {t('command_palette:custom')}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 flex-shrink-0">
                        {isEditing ? (
                          <div
                            data-shortcut-editor
                            className="flex items-center gap-2 ui-slide-fade-in [--ui-enter-x:8px]"
                            onKeyDown={(event) => {
                              if (event.key !== 'Escape' || isComposingKeyEvent(event)) return;
                              event.preventDefault();
                              event.stopPropagation();
                              finishEditing();
                            }}
                          >
                            {editing.listening ? (
                              <div
                                ref={recorderRef}
                                tabIndex={-1}
                                onKeyDown={recordShortcut}
                                onBlur={() => setEditing(null)}
                                className="flex items-center gap-2 px-2.5 py-1 bg-primary/10 rounded-md text-primary text-xs font-medium"
                              >
                                <Keyboard size={13} className="animate-pulse motion-reduce:animate-none" />
                                {t('command_palette:press_shortcut')}
                              </div>
                            ) : (
                              <div className="flex items-center gap-2">
                                <kbd className="inline-flex min-w-[3.25rem] items-center justify-center rounded-md border border-border/65 bg-background/90 px-2 py-1 text-center font-mono text-xs text-foreground shadow-2xs">
                                  {editing.newShortcut ? formatShortcut(editing.newShortcut) : '—'}
                                </kbd>
                                {conflict && (
                                  <div className="flex items-center gap-1 text-xs text-warning bg-warning/10 px-2 py-1 rounded">
                                    <Warning size={11} className="shrink-0" />
                                    <span>
                                      {t('command_palette:conflict_with')}{' '}
                                      {conflict.commands.map(getCommandLabel).join(', ')}
                                    </span>
                                  </div>
                                )}
                                <DsButton size="sm" onClick={saveShortcut} disabled={!editing.newShortcut || !!conflict}>
                                  {t('common:save')}
                                </DsButton>
                                <DsButton autoFocus size="sm" variant="ghost" onClick={() => startEditing(command)}>
                                  {t('command_palette:re_record')}
                                </DsButton>
                                <DsButton size="sm" variant="ghost" onClick={finishEditing}>
                                  {t('common:cancel')}
                                </DsButton>
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5" data-shortcut-actions>
                            <DsButton
                              size="sm"
                              variant="ghost"
                              ref={restoreTrigger}
                              data-shortcut-id={command.id}
                              onClick={() => startEditing(command)}
                              title={t('command_palette:edit_shortcut')}
                              aria-label={`${getCommandLabel(command.id)} - ${t('command_palette:edit_shortcut')}`}
                              className={cn(
                                'lg:h-7 min-w-[3.25rem] justify-center rounded-md px-2 font-mono text-xs',
                                effectiveShortcut
                                  ? 'border border-border/65 bg-background/85 text-foreground/90 shadow-2xs hover:border-border hover:bg-background'
                                  : 'border border-dashed border-border/45 bg-transparent text-muted-foreground/55 italic hover:border-border/75 hover:text-muted-foreground'
                              )}
                            >
                              {effectiveShortcut ? formatShortcut(effectiveShortcut) : t('command_palette:no_shortcut')}
                            </DsButton>

                            {(hasCustom || effectiveShortcut) ? (
                              <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity">
                                {hasCustom && (
                                  <DsButton
                                    size="sm"
                                    variant="ghost"
                                    iconOnly
                                    onClick={(event) => {
                                      focusRowEditor(event.currentTarget);
                                      resetShortcut(command.id);
                                    }}
                                    title={t('command_palette:reset_shortcut')}
                                    aria-label={t('command_palette:reset_shortcut')}
                                  >
                                    <ArrowCounterClockwise size={12} />
                                  </DsButton>
                                )}
                                {effectiveShortcut && (
                                  <DsButton
                                    size="sm"
                                    variant="ghost"
                                    iconOnly
                                    onClick={(event) => {
                                      focusRowEditor(event.currentTarget);
                                      disableShortcut(command.id);
                                    }}
                                    className="hover:text-destructive"
                                    title={t('command_palette:disable_shortcut')}
                                    aria-label={t('command_palette:disable_shortcut')}
                                  >
                                     <Trash size={12} />
                                  </DsButton>
                                )}
                              </div>
                            ) : null}
                          </div>
                        )}
                      </div>
                    </div>
                  );
            };

            // 按分类聚合为虚拟项：每分类 = 外置标题 + 一张灰卡内含全部命令行
            const virtualItems: SettingsVirtualItem[] = [];
            let groupIdx = 0;
            for (const [category, commands] of groupedCommands) {
              const idx = groupIdx++;
              virtualItems.push({
                key: `cat:${category}`,
                estimateSize: (idx > 0 ? 68 : 44) + commands.length * 42 + 16,
                render: () => (
                  <div className={idx > 0 ? 'pt-6' : ''}>
                    <GroupTitle title={t(CATEGORY_CONFIG[category]?.labelKey ?? category, category)} />
                    <div className="rounded-2xl bg-muted px-3 py-1.5 sm:px-4">
                      <div className="divide-y divide-border/45">
                        {commands.map((command) => (
                          <div key={command.id}>{renderCommandRow(command)}</div>
                        ))}
                      </div>
                    </div>
                  </div>
                ),
              });
            }

            return (
              <SettingsVirtualList
                items={virtualItems}
                scrollElement={scrollElement}
                threshold={30}
                overscan={2}
              />
            );
          })()}

          {filteredCommands.length === 0 && (
            <div className="py-12 text-center text-muted-foreground/60 text-sm">
              {t('command_palette:no_commands_found')}
            </div>
          )}
        </div>
      </SettingSection>
    </div>
  );
}

export default ShortcutSettings;
