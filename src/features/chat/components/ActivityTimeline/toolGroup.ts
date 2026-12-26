import type { Block } from '../../core/types/block';

interface ToolStep {
  block: Block;
  toolName?: string;
}

export interface ToolGroupProps<Step extends ToolStep = ToolStep> {
  node: {
    isBrowserGroup?: boolean;
    toolNodes?: readonly Step[];
  };
  isFirst: boolean;
  isLast: boolean;
  isStreaming: boolean;
}

export function isBrowserTimelineTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const short = toolName.replace(/^builtin[-:]/, '');
  return short.startsWith('browser_');
}

// 流式追加会重建整组节点。组 ID 只含首尾，必须逐项比较不可变块及其顺序。
// 未命名工具的显示名也可能随语言变化。
export function sameToolGroupProps(prev: ToolGroupProps, next: ToolGroupProps): boolean {
  const previous = prev.node.toolNodes ?? [];
  const current = next.node.toolNodes ?? [];
  return (
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast &&
    prev.isStreaming === next.isStreaming &&
    prev.node.isBrowserGroup === next.node.isBrowserGroup &&
    previous.length === current.length &&
    previous.every((step, i) =>
      step.block === current[i].block && step.toolName === current[i].toolName
    )
  );
}
