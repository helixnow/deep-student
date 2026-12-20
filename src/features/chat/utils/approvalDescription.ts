import type { TFunction } from 'i18next';

type ApprovalArguments = Record<string, unknown>;

function stringArg(
  args: ApprovalArguments,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function numberArg(
  args: ApprovalArguments,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function stringArrayArg(
  args: ApprovalArguments,
  ...keys: string[]
): string[] {
  for (const key of keys) {
    const value = args[key];
    if (Array.isArray(value)) {
      return value
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
    }
  }
  return [];
}

function formatCoord(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(1)));
}

function shortToolName(toolName: string): string {
  return toolName.replace(/^builtin[-:]/, '');
}

/** The label describes the one-shot action. Authorization still belongs to the host. */
export function destructiveApprovalLabel(toolName: string): string | undefined {
  switch (shortToolName(toolName)) {
    case 'workspace_file_delete':
    case 'file_delete':
      return 'approval.deleteFile';
    case 'dstu_purge':
      return 'approval.permanentlyDelete';
    case 'dstu_delete':
    case 'note_delete':
    case 'user_todo_delete_item':
    case 'user_todo_delete_list':
      return 'approval.moveToTrash';
    case 'skill_remove':
    case 'mcp_server_remove':
    case 'custom_agent_remove':
    case 'qbank_delete_questions':
    case 'automation_delete':
    case 'review_delete':
    case 'mindmap_delete':
      return 'approval.confirmDelete';
  }
}

function translated(
  t: TFunction,
  key: string,
  params: Record<string, unknown>,
  fallback: string,
): string {
  return t(`approval.descriptions.${key}`, {
    ...params,
    defaultValue: fallback,
  });
}

/**
 * Resolve approval copy in the renderer, where the active i18next locale is
 * authoritative. Rust intentionally does not receive or guess a global locale.
 * The backend description remains the fallback for old/partial payloads.
 */
export function getLocalizedApprovalDescription(
  toolName: string,
  args: ApprovalArguments,
  fallback: string,
  t: TFunction,
  desktopLabels?: { window: string; control: string },
  displayToolName?: string,
): string {
  const tool = shortToolName(toolName);
  const value = (key: string, params: Record<string, unknown> = {}) =>
    translated(t, key, params, fallback);
  const generic = () => translated(
    t,
    Object.keys(args).length ? 'generic' : 'genericNoArgs',
    { tool: displayToolName || tool },
    displayToolName || tool,
  );
  const path = stringArg(args, 'path', 'file_path', 'filepath');
  const noteId = stringArg(args, 'note_id', 'noteId');
  const command = stringArg(args, 'command');
  // The host also scopes external MCP aliases with a command argument as shell tools.
  if ((toolName.startsWith('mcp_') || toolName.startsWith('mcp.tools.')) && command) {
    return value('externalCommand', { tool: displayToolName || toolName, command });
  }

  switch (tool) {
    case 'execute_command':
    case 'bash':
    case 'shell':
    case 'shell_execute':
    case 'local_shell_execute':
      return command ? value('shell', { command }) : generic();
    case 'local_shell_preflight':
      return command ? value('shellPreflight', { command }) : generic();
    case 'desktop_act': {
      const kind = stringArg(args, 'kind');
      if (!kind || !['activate', 'press', 'setValue', 'click', 'doubleClick', 'rightClick', 'drag', 'scroll', 'type', 'key'].includes(kind)) return generic();
      return value('desktop.' + kind, {
        target: desktopLabels?.window || stringArg(args, 'target'),
        control: desktopLabels?.control || numberArg(args, 'control'), text: args.text,
        keys: stringArrayArg(args, 'keys').join(' + '), delta: numberArg(args, 'delta'),
        x: numberArg(args, 'x'), y: numberArg(args, 'y'), toX: numberArg(args, 'toX'), toY: numberArg(args, 'toY'),
      });
    }
    case 'model_profile_add': {
      const baseUrl = stringArg(args, 'base_url', 'baseUrl');
      const params = {
        model: stringArg(args, 'model') ?? '?',
        baseUrl: baseUrl ?? '',
      };
      return value(baseUrl ? 'modelProfileAddWithBaseUrl' : 'modelProfileAdd', params);
    }
    case 'note_create':
      return stringArg(args, 'title') ? value('noteCreate', { title: args.title }) : generic();
    case 'note_read':
      return noteId ? value('noteRead', { noteId }) : value('noteReadCurrent');
    case 'note_append':
      return noteId ? value('noteAppend', { noteId }) : value('noteAppendCurrent');
    case 'note_set':
      return noteId ? value('noteSet', { noteId }) : generic();
    case 'note_replace':
      return noteId ? value(args.replace_all ? 'noteReplaceAll' : 'noteReplace', { noteId }) : generic();
    case 'note_delete':
      return noteId ? value('noteDelete', { noteId }) : generic();
    case 'workspace_file_read':
    case 'file_read':
      return path ? value('fileRead', { path }) : generic();
    case 'workspace_file_create':
    case 'file_create':
      return path ? value('fileCreate', { path }) : generic();
    case 'workspace_file_write':
      return path ? value(stringArg(args, 'expected_current_hash') ? 'fileOverwrite' : 'fileCreate', { path }) : generic();
    case 'file_write':
      return path ? value('fileWrite', { path }) : generic();
    case 'workspace_file_patch':
    case 'workspace_file_edit':
    case 'file_patch':
    case 'file_edit':
      return path ? value('fileEdit', { path }) : generic();
    case 'workspace_file_append':
    case 'file_append':
      return path ? value('fileAppend', { path }) : generic();
    case 'workspace_file_move':
    case 'file_move': {
      const source = stringArg(args, 'source_path', 'sourcePath');
      const destination = stringArg(args, 'destination_path', 'destinationPath');
      return source && destination ? value('fileMove', { source, destination }) : generic();
    }
    case 'workspace_file_delete':
    case 'file_delete':
      return path ? value('fileDelete', { path }) : generic();
    case 'workspace_change_revert': {
      const receipt = args.receipt as ApprovalArguments | undefined;
      const changeSet = args.change_set as ApprovalArguments | undefined;
      const relativePath = receipt && stringArg(receipt, 'relative_path');
      if (relativePath) return value('fileRevert', { path: relativePath });
      const changes = changeSet?.changes;
      return Array.isArray(changes) ? value('filesRevert', { count: changes.length }) : generic();
    }
    case 'workspace_artifact_write':
      return path ? value('artifactWrite', { path }) : generic();
    case 'file_manager_commit':
      return value('fileManagerCommit', {
        root: stringArg(args, 'root_id', 'rootId') ?? 'workspace',
        plan: stringArg(args, 'plan_id', 'planId') ?? '?',
      });
    case 'file_manager_restore': {
      const receipt = args.receipt;
      const receiptArgs = receipt && typeof receipt === 'object'
        ? receipt as ApprovalArguments
        : {};
      return value('fileManagerRestore', {
        path: stringArg(receiptArgs, 'originalPath', 'original_path') ?? '?',
      });
    }
    case 'dstu_move': {
      const source = stringArg(args, 'src');
      const destination = stringArg(args, 'dst');
      return source && destination ? value('resourceMove', { source, destination }) : generic();
    }
    case 'dstu_rename':
      return path && stringArg(args, 'new_name') ? value('resourceRename', { path, name: args.new_name }) : generic();
    case 'dstu_delete':
      return path ? value('resourceTrash', { path }) : generic();
    case 'dstu_restore':
      return path ? value('resourceRestore', { path }) : generic();
    case 'dstu_purge':
      return path ? value('resourcePurge', { path }) : generic();
    case 'mindmap_edit_nodes':
      return stringArg(args, 'mindmap_id') ? value('mindmapEdit', { id: args.mindmap_id }) : generic();
    case 'mindmap_delete':
      return stringArg(args, 'mindmap_id') ? value('mindmapDelete', { id: args.mindmap_id }) : generic();
    case 'user_todo_delete_list':
      return stringArg(args, 'list_id') ? value('deleteTodoList', { id: args.list_id }) : generic();
    case 'user_todo_delete_item':
      return stringArg(args, 'item_id') ? value('deleteTodoItem', { id: args.item_id }) : generic();
    case 'review_delete':
      return stringArg(args, 'plan_id') ? value('deleteReview', { id: args.plan_id }) : generic();
    case 'qbank_delete_questions':
      return Array.isArray(args.question_ids) ? value('deleteQuestions', { count: args.question_ids.length }) : generic();
    case 'automation_delete':
      return stringArg(args, 'id') ? value('deleteAutomation', { id: args.id }) : generic();
    case 'chatanki_update_library_card':
      return stringArg(args, 'cardId') ? value('updateCard', { id: args.cardId }) : generic();
    case 'backup_create':
      return value('backupCreate');
    case 'sync_run':
      if (args.direction === 'upload') return value('syncUpload');
      if (args.direction === 'download') return value('syncDownload');
      return args.direction === 'bidirectional' ? value('syncBoth') : generic();
    case 'workbench_close_window':
      return stringArg(args, 'windowId') ? value('closeWindow', { id: args.windowId }) : generic();
    case 'workbench_undo':
      return value('workbenchUndo');
    case 'browser_batch': {
      const steps = Array.isArray(args.actions) ? args.actions : args.steps;
      return Array.isArray(steps) ? value('browserBatch', { count: steps.length }) : generic();
    }
    case 'browser_save_page':
      return value('browserSavePage');
    case 'browser_import_download':
      return value('browserImportDownload');
    case 'browser_open':
      return value('browserOpen', { url: stringArg(args, 'url') ?? '?' });
    case 'browser_navigate':
      return value('browserNavigate', { url: stringArg(args, 'url') ?? '?' });
    case 'browser_click': {
      const ref = stringArg(args, 'ref');
      const x = numberArg(args, 'x');
      const y = numberArg(args, 'y');
      const element = stringArg(args, 'element');
      if (!ref && x !== undefined && y !== undefined) {
        return value(element ? 'browserClickCoordWithElement' : 'browserClickCoord', {
          x: formatCoord(x),
          y: formatCoord(y),
          element: element ?? '',
        });
      }
      return value('browserClick', {
        element: element ?? '?',
        ref: ref ?? '?',
      });
    }
    case 'browser_hover': {
      const ref = stringArg(args, 'ref');
      const x = numberArg(args, 'x');
      const y = numberArg(args, 'y');
      const element = stringArg(args, 'element');
      if (!ref && x !== undefined && y !== undefined) {
        return value(element ? 'browserHoverCoordWithElement' : 'browserHoverCoord', {
          x: formatCoord(x),
          y: formatCoord(y),
          element: element ?? '',
        });
      }
      return value('browserHover', {
        element: element ?? '?',
        ref: ref ?? '?',
      });
    }
    case 'browser_press_key': {
      const key = stringArg(args, 'key') ?? '?';
      const modifiers = stringArrayArg(args, 'modifiers');
      if (modifiers.length > 0) {
        return value('browserPressKeyWithModifiers', {
          key,
          modifiers: modifiers.join('+'),
        });
      }
      return value('browserPressKey', { key });
    }
    case 'browser_select_option': {
      const values = stringArrayArg(args, 'values');
      return value('browserSelectOption', {
        element: stringArg(args, 'element') ?? '?',
        ref: stringArg(args, 'ref') ?? '?',
        values: values.length > 0 ? values.join(', ') : '?',
      });
    }
    case 'browser_wait_for': {
      const text = stringArg(args, 'text');
      if (text) return value('browserWaitForText', { text });
      const selector = stringArg(args, 'selector');
      if (selector) return value('browserWaitForSelector', { selector });
      const loadState = stringArg(args, 'load_state', 'loadState');
      if (loadState) return value('browserWaitForLoadState', { loadState });
      return value('browserWaitFor');
    }
    case 'browser_extract_content':
      return value('browserExtractContent');
    case 'browser_tabs': {
      const action = stringArg(args, 'action')?.toLowerCase();
      if (action === 'new') {
        const url = stringArg(args, 'url');
        return url
          ? value('browserTabsNew', { url })
          : value('browserTabsNewBlank');
      }
      if (action === 'switch') {
        return value('browserTabsSwitch', {
          tabId: stringArg(args, 'tab_id', 'tabId') ?? '?',
        });
      }
      if (action === 'close') {
        return value('browserTabsClose', {
          tabId: stringArg(args, 'tab_id', 'tabId') ?? '?',
        });
      }
      if (action === 'list') {
        return value('browserTabsList');
      }
      return value('browserOperation', { tool: toolName });
    }
    case 'browser_observe': {
      const kind = stringArg(args, 'kind')?.toLowerCase();
      if (kind === 'console') return value('browserObserveConsole');
      if (kind === 'network') return value('browserObserveNetwork');
      if (kind === 'both') return value('browserObserveBoth');
      return value('browserObserve', { kind: kind ?? '?' });
    }
    case 'browser_screenshot':
      return value('browserScreenshot');
    case 'browser_downloads':
      return value('browserDownloads');
    case 'browser_file_upload':
      return value('browserFileUpload', {
        count: Array.isArray(args.files) ? args.files.length : 0,
        element: stringArg(args, 'element') ?? '?',
      });
    case 'browser_type':
      return value('browserType', {
        element: stringArg(args, 'element') ?? '?',
        ref: stringArg(args, 'ref') ?? '?',
      });
    case 'browser_snapshot':
    case 'browser_scroll':
    case 'browser_back':
    case 'browser_close':
      return value('browserOperation', { tool: toolName });
    case 'media_transcribe': {
      const source = args.source && typeof args.source === 'object'
        ? args.source as ApprovalArguments
        : args;
      const handle = (
        source.object_handle && typeof source.object_handle === 'object'
          ? source.object_handle
          : source.objectHandle && typeof source.objectHandle === 'object'
            ? source.objectHandle
            : source
      ) as ApprovalArguments;
      return value('mediaTranscribe', {
        file: stringArg(handle, 'displayName', 'display_name', 'relativePath', 'relative_path') ?? '?',
      });
    }
    case 'skill_install':
      return stringArg(args, 'skill_id') ? value('skillInstall', { skillId: args.skill_id }) : generic();
    case 'skill_workshop_apply':
      return stringArg(args, 'skill_id') ? value('skillWorkshopApply', { skillId: args.skill_id }) : generic();
    case 'skill_set_enabled': {
      const enabled = args.enabled === true;
      return value(enabled ? 'skillEnable' : 'skillDisable', {
        skillId: stringArg(args, 'skill_id', 'skillId') ?? '?',
      });
    }
    case 'skill_remove':
      return value('skillRemove', {
        skillId: stringArg(args, 'skill_id', 'skillId') ?? '?',
      });
    case 'skill_trust_request': {
      const reason = stringArg(args, 'reason');
      return value(reason ? 'skillTrustWithReason' : 'skillTrust', {
        skillId: stringArg(args, 'skill_id', 'skillId') ?? '?',
        reason,
      });
    }
    case 'mcp_server_update': {
      const fields = Object.keys(args)
        .filter((key) => !['server_id', 'serverId', 'reason'].includes(key))
        .join(', ');
      return value(fields ? 'mcpUpdateWithFields' : 'mcpUpdate', {
        serverId: stringArg(args, 'server_id', 'serverId') ?? '?',
        fields,
      });
    }
    case 'mcp_server_set_enabled':
      return value(args.enabled === true ? 'mcpEnable' : 'mcpDisable', {
        serverId: stringArg(args, 'server_id', 'serverId') ?? '?',
      });
    case 'mcp_server_remove':
      return value('mcpRemove', {
        serverId: stringArg(args, 'server_id', 'serverId') ?? '?',
        transport: stringArg(args, 'expected_transport', 'expectedTransport') ?? '?',
      });
    case 'custom_agent_propose': {
      const action = stringArg(args, 'action') ?? 'propose';
      if (action === 'list') return value('customAgentList');
      if (action === 'reject') {
        return value('customAgentReject', {
          proposalId: stringArg(args, 'proposal_id', 'proposalId') ?? '?',
        });
      }
      return value('customAgentPropose', {
        fileName: stringArg(args, 'file_name', 'fileName') ?? '?',
      });
    }
    case 'custom_agent_apply': {
      const summary = stringArg(args, 'change_summary', 'changeSummary');
      return value(summary ? 'customAgentApplyWithSummary' : 'customAgentApply', {
        fileName: stringArg(args, 'file_name', 'fileName') ?? '?',
        summary,
      });
    }
    case 'runtime_root_request': {
      const path = stringArg(args, 'path', 'root_path', 'rootPath', 'folder_path', 'folderPath');
      const access = stringArg(args, 'access', 'mode', 'permission')?.toLowerCase();
      const isWrite = access === 'read_write' || access === 'write' || access === 'rw';
      if (path) {
        return value(isWrite ? 'runtimeRootRequestWriteWithPath' : 'runtimeRootRequestWithPath', { path });
      }
      return value(isWrite ? 'runtimeRootRequestWrite' : 'runtimeRootRequest');
    }
    case 'custom_agent_remove': {
      const title = stringArg(args, 'title');
      return value(title ? 'customAgentRemoveWithTitle' : 'customAgentRemove', {
        fileName: stringArg(args, 'file_name', 'fileName') ?? '?',
        title,
      });
    }
    default:
      return generic();
  }
}
