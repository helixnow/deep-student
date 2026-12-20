import type { InvokeMessage, MainToRenderer } from '../../electron/shell/bridge-messages.ts';

/** Simulate the Host reply to the bootstrap identity check before recording application traffic. */
export function answerDeviceProbe(socket: EventTarget, frame: unknown): boolean {
  if (typeof frame !== 'string') return false;
  const message = JSON.parse(frame) as InvokeMessage;
  if (message.type !== 'invoke' || message.cmd !== 'cloud_sync_get_device_id') return false;
  const reply: MainToRenderer = {
    type: 'result', callbackId: message.callback, otherId: message.error,
    body: { kind: 'json', data: JSON.stringify('device-web-test') },
  };
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }));
  return true;
}
