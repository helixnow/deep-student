import { expect, it } from 'vitest';
import type { LocalShellApprovalDeps } from '../../agent-workspace/portable.ts';
import { chatPipelineApprovalRuntime, setChatPipelineApprovalRuntime } from '../src/approval-runtime.ts';

it('without a filesystem, study tools need no shell binding and local shell stays blocked', () => {
  const previous = chatPipelineApprovalRuntime();
  setChatPipelineApprovalRuntime(null);
  try {
    const resolve = (name: string) => chatPipelineApprovalRuntime().resolveLocalShellApprovalArguments(
      { name, arguments: name === 'builtin-load_skills' ? { skills: ['chatanki'] } : {} },
      { tryWindow: () => null }, 'study', null, {} as LocalShellApprovalDeps,
    );
    expect(resolve('builtin-load_skills')).toEqual({ ok: true, value: null });
    expect(resolve('builtin-note_create')).toEqual({ ok: true, value: null });
    expect(resolve('builtin-local_shell_execute').ok).toBe(false);
  } finally {
    setChatPipelineApprovalRuntime(previous);
  }
});
