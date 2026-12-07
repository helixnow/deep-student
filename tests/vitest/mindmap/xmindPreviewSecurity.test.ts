import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { parseXmindBase64 } from '@/features/learning-hub/apps/views/XmindPreview';

describe('XmindPreview XML entity bomb & zip decompression bomb defense', () => {
  it('parses valid XMind 8 content.xml and blocks <!ENTITY> billion-laughs payloads before DOMParser', async () => {
    const safeZip = new JSZip();
    safeZip.file(
      'content.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0">
  <sheet id="s1">
    <title>画布 1</title>
    <topic id="r1"><title>安全中心主题</title></topic>
  </sheet>
</xmap-content>`,
    );
    const safeBase64 = await safeZip.generateAsync({ type: 'base64' });
    const sheets = await parseXmindBase64(safeBase64, '未命名主题', '画布');
    expect(sheets).toHaveLength(1);
    expect(sheets[0]!.root.title).toBe('安全中心主题');

    const entityBombZip = new JSZip();
    entityBombZip.file(
      'content.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmap-content [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<xmap-content>
  <sheet id="s1"><topic id="r1"><title>&lol2;</title></topic></sheet>
</xmap-content>`,
    );
    const bombBase64 = await entityBombZip.generateAsync({ type: 'base64' });
    await expect(parseXmindBase64(bombBase64, '未命名主题', '画布')).rejects.toThrow('INVALID_XML');
  });

  it('aborts high-ratio DEFLATE zip bombs exceeding 32 MiB uncompressed content before full decode', async () => {
    const zipBomb = new JSZip();
    const oversizedJson = `[{"id":"s1","title":"Bomb","rootTopic":{"id":"r1","title":"${'A'.repeat(33 * 1024 * 1024)}"}}]`;
    zipBomb.file('content.json', oversizedJson, {
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    });
    const compressedBytes = await zipBomb.generateAsync({ type: 'uint8array' });
    expect(compressedBytes.byteLength).toBeLessThan(256 * 1024);
    const base64 = Buffer.from(compressedBytes).toString('base64');
    await expect(parseXmindBase64(base64, '未命名主题', '画布')).rejects.toThrow('XMIND_TOO_LARGE');
  });
});
