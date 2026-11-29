import {
  attachmentCommands,
  fileCommands,
  listCommands,
  mediaCommands,
  pathCommands,
  pdfCommands,
  registerFilesAndMediaHandlers,
  resourceCommands,
} from './files-and-media.ts';
import {
  mindmapCommands,
  noteCommands,
  registerNotesAndMindmapsHandlers,
} from './notes-and-mindmaps.ts';
import {
  pomodoroCommands,
  registerTodoAndPomodoroHandlers,
  todoCommands,
} from './todo-and-pomodoro.ts';
import {
  embeddingCommands,
  indexCommands,
  refCommands,
  registerBatchAndSearchHandlers,
  searchCommands,
} from './batch-and-search.ts';

export const ALL_VFS_HANDLER_COMMANDS = [
  ...todoCommands,
  ...pomodoroCommands,
  ...resourceCommands,
  ...noteCommands,
  ...listCommands,
  ...pathCommands,
  ...fileCommands,
  ...pdfCommands,
  ...embeddingCommands,
  ...searchCommands,
  ...refCommands,
  ...indexCommands,
  ...mediaCommands,
  ...mindmapCommands,
  ...attachmentCommands,
  'filestream_check_access',
] as const;

export {
  registerBatchAndSearchHandlers,
  registerFilesAndMediaHandlers,
  registerNotesAndMindmapsHandlers,
  registerTodoAndPomodoroHandlers,
};
