import { createContext, type ComponentType, type ReactNode } from 'react';
import type { DstuNode } from '../types';

export interface ImagePreviewProps {
  node: DstuNode;
  closeButton: ReactNode;
}

// The application supplies its viewer without pulling the learning hub into DSTU.
export const ImagePreviewContext = createContext<ComponentType<ImagePreviewProps> | null>(null);
