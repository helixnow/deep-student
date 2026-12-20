import React from 'react';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';

/** Keep the distinguishing version visible even on narrow attachment chips. */
export function ComposerResourceName({ name, className = '' }: { name: string; className?: string }) {
  const parts = splitFilenameForMiddleEllipsis(name);
  if (!parts) return <span className={`block truncate ${className}`}>{name}</span>;
  return (
    <>
      <span className="sr-only">{name}</span>
      <span className={`flex min-w-0 ${className}`} aria-hidden="true">
        <span className="min-w-0 truncate">{parts.head}</span>
        <span className="shrink-0 whitespace-pre">{parts.tail}</span>
      </span>
    </>
  );
}
