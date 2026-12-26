import { memo } from 'react';
import { cn } from '@/lib/utils';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';

interface ResourceNameProps {
  name: string;
  className?: string;
  title?: string;
  /** The grid already computes this, including the plain-text trash fallback. */
  parts?: ReturnType<typeof splitFilenameForMiddleEllipsis>;
}

/** Only the prefix shrinks. Both parts stay in the DOM, in reading order. */
export const ResourceName = memo(function ResourceName({
  name, className, title, parts = splitFilenameForMiddleEllipsis(name),
}: ResourceNameProps) {
  return (
    <span
      className={cn('min-w-0 truncate', parts && 'flex items-baseline', className)}
      data-middle-ellipsis={parts ? 'true' : undefined}
      title={title}
      onMouseEnter={title === name ? event => {
        // Only measure the hovered label. A composite row title also carries
        // metadata and must remain available independently of the name.
        const label = event.currentTarget;
        const prefix = label.firstElementChild ?? label;
        if (prefix.scrollWidth > prefix.clientWidth || label.scrollWidth > label.clientWidth) {
          label.title = name;
        } else {
          label.removeAttribute('title');
        }
      } : undefined}
    >
      {parts ? (
        <>
          <span className="min-w-0 truncate whitespace-pre">{parts.head}</span>
          <span className="shrink-0 whitespace-pre">{parts.tail}</span>
        </>
      ) : name}
    </span>
  );
});
