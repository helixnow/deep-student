/**
 * The primary window owns the presence clock. Backup, recovery and sprint
 * clients may also run in windows where no tracker was installed.
 */
type StudyCheckpointReason = 'snapshot' | 'report' | 'sprint' | 'sprint-open';
type StudyCheckpoint = (reason: StudyCheckpointReason) => Promise<boolean>;
let checkpoint: StudyCheckpoint | undefined;

export function registerStudyTimeCheckpoint(handler: StudyCheckpoint): () => void {
  checkpoint = handler;
  return () => {
    if (checkpoint === handler) checkpoint = undefined;
  };
}

/** True means the tracker owns accounting, including any unacknowledged
 * seconds it must retry. A second elapsed-time writer would duplicate them. */
export async function checkpointStudyTime(reason: StudyCheckpointReason): Promise<boolean> {
  return checkpoint ? checkpoint(reason) : false;
}
