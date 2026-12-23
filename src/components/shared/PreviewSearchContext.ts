import { createContext } from 'react';

export const MAX_SEARCH_MATCHES = 2_000;

/** Virtualized rows cannot be searched or navigated through DOM ranges. */
export interface CellSearchResults {
  count: number;
  current: number;
  sheetName?: string;
  navigate: (delta: number) => void;
}

export const PreviewSearchContext = createContext<{
  query: string;
  setCells: (results: CellSearchResults | null) => void;
  sheetName?: string;
  page?: { index: number; count: number };
} | null>(null);
