import React from 'react';
import type { StoreApi } from 'zustand';
import { BlockRendererWithStore } from '../BlockRenderer';
import { ActivityTimelineWithStore } from '../ActivityTimeline';
import type { ChatStore } from '../../core/types';
import type { AssistantRenderSegment } from './messageItemUtils';

export interface AssistantBlockSegmentsProps {
  store: StoreApi<ChatStore>;
  segments: readonly AssistantRenderSegment[];
  onContinue?: () => void;
  onOpenNote?: (noteId: string) => void;
}

/** A limit before a later answer segment has already been handled. */
export function AssistantBlockSegments({
  store, segments, onContinue, onOpenNote,
}: AssistantBlockSegmentsProps) {
  return (
    <>
      {segments.map((segment, index) => segment.type === 'timeline' ? (
        <ActivityTimelineWithStore
          key={`timeline-${segment.blockIds[0]}`}
          store={store}
          blockIds={segment.blockIds}
          onContinue={index === segments.length - 1 ? onContinue : undefined}
          onOpenNote={onOpenNote}
        />
      ) : (
        <BlockRendererWithStore key={`content-${segment.blockId}`} store={store} blockId={segment.blockId} />
      ))}
    </>
  );
}
