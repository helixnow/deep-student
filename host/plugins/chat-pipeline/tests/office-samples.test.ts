import { describe, expect, it } from 'vitest';
import { attachGeneratedOfficeSample, type ToolResultInfo } from '../../chat/api.ts';
import { DEFAULT_MAX_INLINE_BYTES } from '../src/images.ts';
import { imagePart, type LegacyChatMessage } from '../src/microcompact.ts';
import { collectOfficeSamples, insertOfficeSamples } from '../src/office-samples.ts';

function created(callId: string): ToolResultInfo {
  const report = { status: 'rendered', sample: { page: 1 } };
  attachGeneratedOfficeSample(report, { mime: 'image/png', bytes: Uint8Array.of(137, 80, 78, 71) });
  return {
    toolCallId: callId, toolName: 'builtin-docx_create', input: {}, success: true,
    output: { layout_review: report },
  };
}

describe('Office previews in a live model request', () => {
  it('ignores a copied receipt and consumes the original once, including in a text-only turn', () => {
    const receipt = created('a');
    expect(collectOfficeSamples([structuredClone(receipt)], 'a', 'model')).toBeUndefined();
    expect(collectOfficeSamples([receipt], 'a', 'model')?.images).toHaveLength(1);
    expect(collectOfficeSamples([receipt], 'a', 'model')).toBeUndefined();
    const textOnly = created('b');
    expect(collectOfficeSamples([textOnly], 'b')).toBeUndefined();
    expect(collectOfficeSamples([textOnly], 'b', 'model')).toBeUndefined();
  });

  it('requires the matching model, tool round and free image capacity after user images', () => {
    const batch = collectOfficeSamples([created('a'), created('b')], 'b', 'model')!;
    const messages: LegacyChatMessage[] = [
      { role: 'user', content: '', multimodal_content: [imagePart('image/png', 'AA==')] },
      { role: 'tool', content: '', tool_result: { call_id: 'a', ok: true } },
    ];
    insertOfficeSamples(messages, batch, 'model', 4);
    expect(messages).toHaveLength(2);
    messages.push({ role: 'tool', content: '', tool_result: { call_id: 'b', ok: true } });
    insertOfficeSamples(messages, batch, 'different', 4);
    insertOfficeSamples(messages, batch, undefined, 4);
    insertOfficeSamples(messages, batch, 'model', 1);
    expect(messages).toHaveLength(3);
    insertOfficeSamples(messages, batch, 'model', 2);
    expect(messages).toHaveLength(4);
    expect(messages[3]?.multimodal_content?.filter(part => part.type === 'image_url')).toHaveLength(1);
    expect(messages[3]?.multimodal_content).toContainEqual({ type: 'text', text: 'tool_call_id=a' });
    expect(messages[0]?.multimodal_content).toEqual([imagePart('image/png', 'AA==')]);
  });
});

it('does not append an Office sample when its encoded size would exceed the request budget', () => {
  const sample = collectOfficeSamples([created('call')], 'call', 'scope')!;
  const messages: LegacyChatMessage[] = [
    { role: 'user', content: '', image_base64: ['A'.repeat(DEFAULT_MAX_INLINE_BYTES - 4)] },
    { role: 'tool', content: '', tool_result: { call_id: 'call', ok: true } },
  ];
  expect(insertOfficeSamples(messages, sample, 'scope', 8)).toBeUndefined();
  expect(messages).toHaveLength(2);
});
