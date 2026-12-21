import { createContext } from 'react';
import type { MindMapViewType } from '@/features/mindmap';

/** An optional editor supplied by the page rendering an embedded mind map. */
export interface MindmapEmbedHost {
  id: string;
  open: (target: { id: string; title?: string; nodeHint?: string; view?: MindMapViewType }) => void;
}

export const MindmapEmbedHostContext = createContext<MindmapEmbedHost | null>(null);
