export interface NoticeRecord {
  ecosystem: string;
  id: string;
  license: string;
  repository: string;
  legalFiles: Array<{ source: string; text: string }>;
}

export function collectNpmRecords(): NoticeRecord[];
export function packageLegalFiles(directory: string, name: string, sourceBase?: string): NoticeRecord['legalFiles'];
