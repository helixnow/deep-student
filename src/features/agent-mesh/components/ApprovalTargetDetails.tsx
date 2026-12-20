import React from 'react';
import { useTranslation } from 'react-i18next';
import type { MeshPendingApproval } from '../types';

// Only describe actions with a known meaning. External tools may attach a
// path to any request, including a shell command or a multi-file patch.
function targetKey(toolName: string) {
  switch (toolName.toLowerCase()) {
    case 'read':
    case 'read_file':
      return 'approvalBar.readFile';
    case 'write':
    case 'write_file':
      return 'approvalBar.writeFile';
    case 'edit':
    case 'multiedit':
    case 'edit_file':
    case 'notebookedit':
      return 'approvalBar.editFile';
    case 'filechange':
    case 'apply_patch':
      return 'approvalBar.fileChange';
    case 'delete_file':
      return 'approvalBar.deleteFile';
    default:
      return 'approvalBar.target';
  }
}

/** Show the same action, full target and command at both decision points. */
export function ApprovalTargetDetails({ approval }: { approval: MeshPendingApproval }) {
  const { t } = useTranslation('agentMesh');
  const { targetPath, command, toolName, reason } = approval;
  if (!targetPath && !command && !reason) return null;
  return (
    <div className="min-w-0 max-w-full space-y-1 whitespace-pre-wrap text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
      {(targetPath || command) && (
        <div data-testid="external-cli-approval-target">
          {targetPath && (
            <div dir="auto">{t(targetKey(toolName), { target: targetPath, defaultValue: '目标：{{target}}' })}</div>
          )}
          {command && (
            <div dir="auto">{t('approvalBar.command', { command, defaultValue: '将执行命令 {{command}}' })}</div>
          )}
        </div>
      )}
      {reason && (
        <div data-testid="external-cli-approval-reason" className="text-muted-foreground">
          {t('approvalBar.reason', { reason, defaultValue: '原因：{{reason}}' })}
        </div>
      )}
    </div>
  );
}
