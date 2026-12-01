import { app } from 'electron';
import { start } from '../../main.ts';
import { BrowserCdpSession } from '../../shell/browser-cdp.ts';

// Exercise the real DOM bridge when Chromium's debugger is unavailable.
BrowserCdpSession.prototype.ensureAttached = async () => {
  throw new Error('CDP unavailable in the DOM bridge fixture');
};

void app.whenReady().then(() => start()).catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
