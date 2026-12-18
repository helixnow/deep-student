// Launch the production shell and Host from the isolated local acceptance harness.
import { app } from 'electron';
import { start } from '../../main.ts';

if (!process.env.DS_APP_DATA_DIR || !process.env.DS_ELECTRON_USER_DATA) throw Error('Isolated profile required');
app.whenReady().then(() => start({ openExternal: async () => {} })).catch(error => {
  process.stderr.write(String(error));
  app.exit(1);
});
