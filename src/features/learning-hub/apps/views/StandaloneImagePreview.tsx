import React from 'react';
import type { ImagePreviewProps } from '@/dstu/editors/imagePreviewContext';
import {
  PreviewPortal,
  PreviewToolbarSlotProvider,
  usePreviewToolbarSlots,
} from '@/components/shared/PreviewToolbarSlotContext';
import ImageContentView from './ImageContentView';

function CloseSlot({ children }: React.PropsWithChildren) {
  const host = usePreviewToolbarSlots()?.embeddedActionsHost;
  // Keep access to Close during loading, errors and the large file prompt.
  return host ? <PreviewPortal container={host}>{children}</PreviewPortal> : <>{children}</>;
}

export default function StandaloneImagePreview({ node, closeButton }: ImagePreviewProps) {
  return (
    <PreviewToolbarSlotProvider>
      <div className="min-h-0 flex-1">
        <ImageContentView node={node} standalone />
      </div>
      {closeButton && <CloseSlot>{closeButton}</CloseSlot>}
    </PreviewToolbarSlotProvider>
  );
}
