/**
 * Chat V2 - 工具输入展示组件
 *
 * 用于展示 MCP 工具调用的输入参数
 * 支持可折叠、JSON 格式化显示，遵循单外框原则（无嵌套描边卡片或内部滚动容器）
 */

import React, { useState, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { CaretDown, CaretRight, CodeBlock } from '@phosphor-icons/react';

// ============================================================================
// 类型定义
// ============================================================================

export interface ToolInputViewProps {
  /** 工具输入参数 */
  input: Record<string, unknown>;
  /** 是否默认折叠 */
  collapsed?: boolean;
  /** 自定义类名 */
  className?: string;
}

// ============================================================================
// 值渲染组件
// ============================================================================

interface ValueRendererProps {
  value: unknown;
  depth?: number;
}

const ValueRenderer: React.FC<ValueRendererProps> = ({ value, depth = 0 }) => {
  const maxDepth = 3;

  if (value === null) {
    return <span className="italic text-muted-foreground">null</span>;
  }

  if (value === undefined) {
    return <span className="italic text-muted-foreground">undefined</span>;
  }

  if (typeof value === 'boolean') {
    return <span className="text-info">{value.toString()}</span>;
  }

  if (typeof value === 'number') {
    return <span className="text-primary">{value}</span>;
  }

  if (typeof value === 'string') {
    const maxLength = 200;
    const displayValue =
      value.length > maxLength ? value.slice(0, maxLength) + '...' : value;
    return <span className="text-success">"{displayValue}"</span>;
  }

  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      return (
        <span className="text-muted-foreground">[Array({value.length})]</span>
      );
    }
    return (
      <span className="text-muted-foreground">
        [{value.length > 0 && '...'}]
      </span>
    );
  }

  if (typeof value === 'object') {
    if (depth >= maxDepth) {
      return <span className="text-muted-foreground">{'{Object}'}</span>;
    }
    const keys = Object.keys(value);
    return (
      <span className="text-muted-foreground">
        {'{'}
        {keys.length > 0 && '...'}
        {'}'}
      </span>
    );
  }

  return <span className="text-foreground">{String(value)}</span>;
};

// ============================================================================
// 主组件
// ============================================================================

export const ToolInputView: React.FC<ToolInputViewProps> = ({
  input,
  collapsed = true,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const [isExpanded, setIsExpanded] = useState(!collapsed);
  const [showFullJson, setShowFullJson] = useState(false);

  const toggleExpanded = useCallback(() => {
    setIsExpanded((prev) => !prev);
    setShowFullJson(false);
  }, []);

  const formattedJson = useMemo(() => {
    if (!showFullJson) return '';
    try {
      return JSON.stringify(input, null, 2) ?? String(input);
    } catch {
      return String(input);
    }
  }, [input, showFullJson]);

  const paramKeys = useMemo(() => Object.keys(input), [input]);

  if (paramKeys.length === 0) {
    return null;
  }

  return (
    <div className={cn('tool-input-view', className)}>
      <DsButton
        variant="ghost"
        size="sm"
        onClick={toggleExpanded}
        aria-expanded={isExpanded}
        className="w-full !justify-start gap-1.5 !px-1 !py-1 text-muted-foreground hover:text-foreground lg:h-7"
      >
        {isExpanded ? <CaretDown size={12} /> : <CaretRight size={12} />}
        <CodeBlock size={12} />
        <span>{t('blocks.mcpTool.input')}</span>
        <span className="text-muted-foreground/60">({paramKeys.length})</span>
      </DsButton>

      {isExpanded && (
        <div className="mt-1.5 space-y-1 border-l border-border/35 pl-3">
          {paramKeys.map((key) => (
            <div key={key} className="flex min-w-0 flex-wrap gap-x-2 text-xs [overflow-wrap:anywhere]">
              <span className="min-w-0 font-medium text-warning">
                {key}:
              </span>
              <span className="min-w-0 whitespace-pre-wrap">
                <ValueRenderer value={input[key]} />
              </span>
            </div>
          ))}

          <details className="mt-2" onToggle={(event) => setShowFullJson(event.currentTarget.open)}>
            <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
              {t('blocks.mcpTool.showFullJson')}
            </summary>
            {showFullJson && (
              <pre className="mt-1.5 whitespace-pre-wrap font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {formattedJson}
              </pre>
            )}
          </details>
        </div>
      )}
    </div>
  );
};

export default ToolInputView;
