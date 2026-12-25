import { describe, expect, it } from 'vitest';
import {
  ALLOWED_CDP_DOMAINS,
  assertActiveElementNotPasswordOrOtp,
  assertAllowedCdpMethod,
  assertCoordinateNotPasswordOrOtp,
  assertNodeNotPasswordOrOtp,
  assertRefNotOccluded,
  buildAxSnapshotTree,
  buildCdpKeyEventParams,
  buildCompactAxSnapshot,
  buildCanonicalVideoTimestampUrl,
  buildSomOverlayScript,
  captureHtml5VideoMoment,
  CDP_MODIFIER_ALT,
  CDP_MODIFIER_CONTROL,
  CDP_MODIFIER_META,
  CDP_MODIFIER_SHIFT,
  clampDialogText,
  computeScreenshotClip,
  computeScrollMetrics,
  computeVideoContentRect,
  controlHtml5Video,
  CORE_ALLOWED_CDP_DOMAINS,
  diffCompactSnapshotLines,
  diffSnapshotTrees,
  dispatchCdpKeyPress,
  extractCdpDomain,
  extractDomSnapshotDetails,
  formatConsoleArg,
  formatPageScrollHeader,
  handleJavaScriptDialogWithRetry,
  isAllowedCdpMethod,
  isPasswordOrOtpAttributes,
  isPasswordOrOtpNode,
  isSensitiveEvaluatedHit,
  matchesPasswordOrOtpFieldHint,
  matchesSplitOtpHint,
  MAX_JS_DIALOG_TEXT_CHARS,
  modifierBitOf,
  modifiersToBitmask,
  mouseButtonsBitmask,
  normalizeIdentifierBoundaries,
  parseFlatAttributes,
  performScroll,
  performTypeTextOnRef,
  quadBoundingBox,
  quadCenter,
  readImageDimensionsBytes,
  REMOTE_ALLOWED_CDP_DOMAINS,
  resolveCdpKeySpec,
  RingBuffer,
  stripRefPrefix,
  stripSnapshotRefTokens,
  verifyRefSemantics,
  waitForPageStability,
  type CdpAXNode,
  type CdpDOMSnapshotResult,
  type CdpErrorFactory,
  type CdpOperationContext,
  type CdpSessionTransport,
} from '../index.ts';

interface TestBridgeError {
  kind: 'Bridge';
  code: string;
  message: string;
  details: Record<string, unknown> | null;
}

const TEST_ERRORS: CdpErrorFactory = {
  createBridgeError(code, message, details) {
    const err = new Error(message) as Error & TestBridgeError;
    err.kind = 'Bridge';
    err.code = code;
    err.details = details ?? null;
    return err;
  },
  isBridgeError(error) {
    return error !== null && typeof error === 'object' && (error as { kind?: unknown }).kind === 'Bridge';
  },
};

function createTestContext(
  sendHandler: (method: string, params?: Record<string, unknown>, sessionId?: string) => unknown,
  evalHandler?: (expression: string, options?: { sessionId?: string; awaitPromise?: boolean }) => unknown,
): {
  ctx: CdpOperationContext;
  sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }>;
  evals: Array<{ expression: string; sessionId?: string }>;
} {
  const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  const evals: Array<{ expression: string; sessionId?: string }> = [];
  const transport: CdpSessionTransport = {
    async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
      sent.push({ method, params, sessionId });
      return (await sendHandler(method, params, sessionId)) as T;
    },
    async evaluate<T = unknown>(
      expression: string,
      options?: { sessionId?: string; awaitPromise?: boolean; contextId?: number },
    ): Promise<T | undefined> {
      evals.push({ expression, sessionId: options?.sessionId });
      if (evalHandler) return (await evalHandler(expression, options)) as T | undefined;
      return undefined;
    },
  };
  return {
    ctx: { transport, errors: TEST_ERRORS, platform: 'darwin' },
    sent,
    evals,
  };
}

describe('cdp-core::transport & domain allowlist', () => {
  it('enforces CORE_ALLOWED_CDP_DOMAINS and REMOTE_ALLOWED_CDP_DOMAINS strictly', () => {
    expect(ALLOWED_CDP_DOMAINS).toBe(CORE_ALLOWED_CDP_DOMAINS);
    for (const domain of CORE_ALLOWED_CDP_DOMAINS) {
      expect(REMOTE_ALLOWED_CDP_DOMAINS.has(domain)).toBe(true);
      expect(extractCdpDomain(`${domain}.enable`)).toBe(domain);
      expect(isAllowedCdpMethod(`${domain}.enable`)).toBe(true);
      expect(() => assertAllowedCdpMethod(`${domain}.enable`)).not.toThrow();
    }

    for (const remoteOnly of ['Browser', 'Emulation', 'Fetch', 'Log', 'ServiceWorker']) {
      expect(isAllowedCdpMethod(`${remoteOnly}.enable`, CORE_ALLOWED_CDP_DOMAINS)).toBe(false);
      expect(() => assertAllowedCdpMethod(`${remoteOnly}.enable`, CORE_ALLOWED_CDP_DOMAINS)).toThrow(/not whitelisted/);
      expect(isAllowedCdpMethod(`${remoteOnly}.enable`, REMOTE_ALLOWED_CDP_DOMAINS)).toBe(true);
      expect(() => assertAllowedCdpMethod(`${remoteOnly}.enable`, REMOTE_ALLOWED_CDP_DOMAINS)).not.toThrow();
    }

    const forbidden = [
      'Storage.getCookies',
      'SystemInfo.getInfo',
      'FileSystem.getDirectory',
      'Debugger.enable',
      'Profiler.start',
      'Memory.getDOMCounters',
      'IO.read',
      'Inspector.enable',
      'Security.setIgnoreCertificateErrors',
      'IndexedDB.requestDatabaseNames',
      'CacheStorage.requestCacheNames',
      'HeapProfiler.takeHeapSnapshot',
      'NoDotMethod',
      '.leadingDot',
      '',
    ];
    for (const method of forbidden) {
      expect(isAllowedCdpMethod(method, CORE_ALLOWED_CDP_DOMAINS), method).toBe(false);
      expect(isAllowedCdpMethod(method, REMOTE_ALLOWED_CDP_DOMAINS), method).toBe(false);
      expect(() => assertAllowedCdpMethod(method, CORE_ALLOWED_CDP_DOMAINS), method).toThrow(/not whitelisted/);
      expect(() => assertAllowedCdpMethod(method, REMOTE_ALLOWED_CDP_DOMAINS), method).toThrow(/not whitelisted/);
    }
  });

  it('provides bounded RingBuffer, geometry, clip, dialog clamping, console formatting, and PNG/JPEG header dimensions', () => {
    const ring = new RingBuffer<number>(3);
    ring.push(1);
    ring.push(2);
    ring.push(3);
    ring.push(4);
    expect(ring.size).toBe(3);
    expect(ring.toArray()).toEqual([2, 3, 4]);
    expect(ring.toArray(2)).toEqual([3, 4]);
    expect(ring.toArray(0)).toEqual([]);
    expect(ring.find((x) => x === 3)).toBe(3);
    ring.clear();
    expect(ring.size).toBe(0);

    expect(quadCenter([10, 20, 110, 20, 110, 60, 10, 60])).toEqual({ x: 60, y: 40 });
    expect(quadCenter([10, 20, 10.1, 20, 10.1, 60, 10, 60])).toBeNull();
    expect(quadBoundingBox([10.4, 20.6, 110.4, 20.6, 110.4, 60.6, 10.4, 60.6])).toEqual({
      x: 10,
      y: 21,
      w: 100,
      h: 40,
    });

    expect(mouseButtonsBitmask('left')).toBe(1);
    expect(mouseButtonsBitmask('right')).toBe(2);
    expect(mouseButtonsBitmask('middle')).toBe(4);
    expect(clampDialogText('x'.repeat(MAX_JS_DIALOG_TEXT_CHARS + 50))).toHaveLength(MAX_JS_DIALOG_TEXT_CHARS);
    expect(formatConsoleArg({ value: 'hello' })).toBe('hello');
    expect(formatConsoleArg({ value: { a: 1 } })).toBe('{"a":1}');
    expect(formatConsoleArg({ description: 'Error: boom' })).toBe('Error: boom');
    expect(formatConsoleArg({ type: 'symbol' })).toBe('[symbol]');

    const pngHeader = new Uint8Array(24);
    pngHeader[0] = 0x89;
    pngHeader[1] = 0x50;
    // width = 640 (0x00000280), height = 480 (0x000001e0)
    pngHeader[18] = 0x02;
    pngHeader[19] = 0x80;
    pngHeader[22] = 0x01;
    pngHeader[23] = 0xe0;
    expect(readImageDimensionsBytes(pngHeader, 'image/png')).toEqual({ width: 640, height: 480 });

    // Minimal JPEG SOI + SOF0 marker with height=360 (0x0168), width=720 (0x02d0)
    const jpegHeader = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x68, 0x02, 0xd0, 0x00]);
    expect(readImageDimensionsBytes(jpegHeader, 'image/jpeg')).toEqual({ width: 720, height: 360 });
    expect(readImageDimensionsBytes(new Uint8Array([1, 2, 3]), 'image/png')).toEqual({ width: 0, height: 0 });

    const scaledClip = computeScreenshotClip({
      region: [10, 20, 810, 420],
      viewportWidth: 1280,
      viewportHeight: 720,
      maxWidth: 400,
      applyScaleToClip: true,
    });
    expect(scaledClip).toEqual({
      clip: { x: 10, y: 20, width: 800, height: 400, scale: 0.5 },
      baseWidth: 800,
      baseHeight: 400,
      hasRegion: true,
    });
  });
});

describe('cdp-core::security password/OTP/contenteditable/Shadow-DOM guards', () => {
  it('detects password, OTP, split-OTP, contenteditable, ARIA, and Chinese-hinted inputs without false positives', () => {
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'password']), 'INPUT')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['autocomplete', 'section-auth one-time-code']), 'INPUT')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['autocomplete', 'new-password']), 'INPUT')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['data-input-otp', '']), 'DIV')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['data-pin-input', '1']), 'DIV')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['contenteditable', 'true', 'aria-label', '短信验证码']), 'DIV')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['role', 'textbox', 'data-testid', 'totp-code']), 'DIV')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['role', 'spinbutton', 'aria-label', '2FA PIN code']), 'DIV')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'maxlength', '1', 'inputmode', 'numeric']), 'INPUT')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'tel', 'maxlength', '1']), 'INPUT')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'maxlength', '1', 'pattern', '[0-9]*']), 'INPUT')).toBe(true);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'maxlength', '1', 'aria-label', '第 2 位']), 'INPUT')).toBe(true);

    // Non-sensitive fields should NOT be falsely blocked
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'name', 'search', 'placeholder', 'Search notes']), 'INPUT')).toBe(false);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['contenteditable', 'false', 'aria-label', 'password help']), 'DIV')).toBe(false);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['aria-label', 'Reset password']), 'BUTTON')).toBe(false);
    expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'maxlength', '1', 'aria-label', 'Middle initial']), 'INPUT')).toBe(false);

    // CamelCase, compound, and digit-suffixed password/OTP fields MUST be detected
    const sensitiveIdentifiers = [
      'userPassword',
      'loginPassword',
      'confirmPassword',
      'password1',
      'otpCode',
      'OTPCode',
      'otp1',
      'smsOtp',
      'mfaCode',
      '2faCode',
      '2FACode',
      'login2fa',
      'totpCode',
      'passcode1',
      'passwd1',
      'oneTimeCode',
      'pinCode',
      'verificationCode',
      'securityCode',
    ];
    for (const ident of sensitiveIdentifiers) {
      expect(matchesPasswordOrOtpFieldHint(ident), ident).toBe(true);
      expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'name', ident]), 'INPUT'), `name=${ident}`).toBe(true);
      expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'id', ident]), 'INPUT'), `id=${ident}`).toBe(true);
    }

    // False-positive avoidance for short tokens embedded inside benign words
    expect(normalizeIdentifierBoundaries('smsOtp1')).toBe('sms Otp 1');
    expect(normalizeIdentifierBoundaries('2FACode')).toBe('2FA Code');
    for (const benign of ['footpath', 'hotspot', 'hotSpot', '2fast', '2fast4u', 'potpie', 'middleInitial', 'authorInitial']) {
      expect(matchesPasswordOrOtpFieldHint(benign), benign).toBe(false);
      expect(isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'name', benign]), 'INPUT'), benign).toBe(false);
    }

    // Split-OTP camelCase & digit-suffixed hints (maxlength="1")
    for (const splitHint of ['otpDigit1', 'codeDigit1', 'pinBox1', 'verifyChar2', 'smsCell3', 'authInput4']) {
      expect(matchesSplitOtpHint(splitHint), splitHint).toBe(true);
      expect(
        isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'maxlength', '1', 'name', splitHint]), 'INPUT'),
        `split:${splitHint}`,
      ).toBe(true);
    }
    for (const benignSplit of ['middleInitial', 'authorInitial', 'firstLetter']) {
      expect(matchesSplitOtpHint(benignSplit), benignSplit).toBe(false);
      expect(
        isPasswordOrOtpAttributes(parseFlatAttributes(['type', 'text', 'maxlength', '1', 'name', benignSplit]), 'INPUT'),
        `benignSplit:${benignSplit}`,
      ).toBe(false);
    }
  });

  it('pierces Shadow DOM hosts and small field wrappers while avoiding false positives on large containers', () => {
    expect(
      isPasswordOrOtpNode({
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            children: [
              {
                nodeName: 'DIV',
                shadowRoots: [
                  {
                    nodeName: '#document-fragment',
                    children: [{ nodeName: 'INPUT', attributes: ['data-otp-input', 'true'] }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe(true);

    // Wrapper DIV around a password input (previously missed in Remote CDP)
    expect(
      isPasswordOrOtpNode({
        nodeName: 'DIV',
        attributes: ['class', 'field-box'],
        children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }],
      }),
    ).toBe(true);

    // LABEL wrapping an OTP field
    expect(
      isPasswordOrOtpNode({
        nodeName: 'LABEL',
        children: [{ nodeName: 'INPUT', attributes: ['autocomplete', 'one-time-code'] }],
      }),
    ).toBe(true);

    // Large page containers or FORM should not trigger merely because a descendant is a password field
    expect(
      isPasswordOrOtpNode({
        nodeName: 'FORM',
        children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }],
      }),
    ).toBe(false);
    expect(
      isPasswordOrOtpNode({
        nodeName: 'MAIN',
        children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }],
      }),
    ).toBe(false);

    // Same-origin iframe contentDocument traversal (direct and nested inside shadowRoots)
    expect(
      isPasswordOrOtpNode({
        nodeName: 'IFRAME',
        contentDocument: {
          nodeName: '#document',
          children: [
            {
              nodeName: 'HTML',
              children: [
                {
                  nodeName: 'BODY',
                  children: [{ nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'userPassword'] }],
                },
              ],
            },
          ],
        },
      }),
    ).toBe(true);
    expect(
      isPasswordOrOtpNode({
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            children: [
              {
                nodeName: 'IFRAME',
                contentDocument: {
                  nodeName: '#document',
                  children: [{ nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'otpCode'] }],
                },
              },
            ],
          },
        ],
      }),
    ).toBe(true);
    expect(
      isPasswordOrOtpNode({
        nodeName: 'IFRAME',
        contentDocument: {
          nodeName: '#document',
          children: [{ nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'footpath'] }],
        },
      }),
    ).toBe(false);

    expect(isSensitiveEvaluatedHit({ splitOtpGroup: true })).toBe(true);
    expect(isSensitiveEvaluatedHit({ nodes: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }] })).toBe(true);
    expect(isSensitiveEvaluatedHit([{ nodeName: 'DIV', attributes: ['id', 'ok'] }])).toBe(false);
  });

  it('blocks closed Shadow DOM activeElement, split-OTP coordinate hits, and fails closed on CDP errors', async () => {
    // 1. Closed Shadow DOM activeElement caught via Runtime.evaluate(objectId) + DOM.describeNode(depth:-1, pierce:true)
    const activeHarness = createTestContext(
      (method, params) => {
        if (method === 'Runtime.evaluate' && params?.returnByValue === false) {
          return { result: { objectId: 'obj-closed-host' } };
        }
        if (method === 'DOM.describeNode' && params?.objectId === 'obj-closed-host') {
          expect(params.depth).toBe(-1);
          expect(params.pierce).toBe(true);
          return {
            node: {
              nodeName: 'LOGIN-BOX',
              shadowRoots: [
                {
                  nodeName: '#document-fragment',
                  children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }],
                },
              ],
            },
          };
        }
        return {};
      },
      () => ({ nodeName: 'LOGIN-BOX', attributes: ['id', 'login-host'], splitOtpGroup: false }),
    );
    await expect(
      assertActiveElementNotPasswordOrOtp(activeHarness.ctx, {
        blockedMessage: 'blocked password',
        checkFailedMessage: 'check failed',
        contextDetails: { key: '1' },
      }),
    ).rejects.toThrow('blocked password');
    expect(
      activeHarness.sent.some((c) => c.method === 'Runtime.releaseObject' && c.params?.objectId === 'obj-closed-host'),
    ).toBe(true);

    // 1b. Runtime.evaluate(returnByValue:false) returning exceptionDetails fails closed
    const objExceptionHarness = createTestContext(
      (method, params) => {
        if (method === 'Runtime.evaluate' && params?.returnByValue === false) {
          return {
            result: { type: 'object', subtype: 'error' },
            exceptionDetails: { text: 'Uncaught', exception: { description: 'ReferenceError: poisoned' } },
          };
        }
        return {};
      },
      () => ({ nodeName: 'DIV', attributes: ['id', 'host'], splitOtpGroup: false }),
    );
    await expect(
      assertActiveElementNotPasswordOrOtp(objExceptionHarness.ctx, {
        blockedMessage: 'blocked password',
        checkFailedMessage: 'object eval failed closed',
        contextDetails: { key: 'x' },
      }),
    ).rejects.toThrow('object eval failed closed');

    // 2. Active element check fails closed if evaluation throws
    const failClosedHarness = createTestContext(
      () => ({}),
      () => {
        throw new Error('Execution context destroyed');
      },
    );
    await expect(
      assertActiveElementNotPasswordOrOtp(failClosedHarness.ctx, {
        blockedMessage: 'blocked password',
        checkFailedMessage: 'fail-closed triggered',
        contextDetails: { key: 'a' },
      }),
    ).rejects.toThrow('fail-closed triggered');

    // 3. Coordinate check catches label[for] pointing to an OTP input
    const labelHarness = createTestContext(
      (method) => {
        if (method === 'DOM.getNodeForLocation') return { backendNodeId: 50 };
        if (method === 'DOM.describeNode') return { node: { nodeName: 'LABEL', attributes: ['for', 'otp-1'] } };
        return {};
      },
      (expr) => {
        if (expr.includes('getElementById')) {
          return { nodeName: 'INPUT', attributes: ['id', 'otp-1', 'autocomplete', 'one-time-code'] };
        }
        return [];
      },
    );
    await expect(
      assertCoordinateNotPasswordOrOtp(labelHarness.ctx, 100, 120, {
        blockedMessage: 'coord blocked',
        checkFailedMessage: 'coord check failed',
        makeDetails: (reason) => ({ reason }),
      }),
    ).rejects.toThrow('coord blocked');

    // 4. Node check returns contenteditable metadata for benign rich editor
    const richHarness = createTestContext((method) => {
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'DIV', attributes: ['contenteditable', 'true', 'class', 'editor'] } };
      }
      return {};
    });
    const inspected = await assertNodeNotPasswordOrOtp(richHarness.ctx, {
      backendNodeId: 77,
      blockedMessage: 'blocked',
      blockedDetails: {},
    });
    expect(inspected.isContentEditable).toBe(true);
    expect(inspected.tagName).toBe('DIV');
  });
});

describe('cdp-core::keys & modifier resolution', () => {
  it('resolves named keys, function keys, combos, and dispatches keyDown/keyUp sequences', async () => {
    expect(modifierBitOf('Alt')).toBe(CDP_MODIFIER_ALT);
    expect(modifierBitOf('Ctrl')).toBe(CDP_MODIFIER_CONTROL);
    expect(modifierBitOf('Cmd')).toBe(CDP_MODIFIER_META);
    expect(modifierBitOf('Shift')).toBe(CDP_MODIFIER_SHIFT);
    expect(modifiersToBitmask(['Control', 'Shift', 'Alt'])).toBe(
      CDP_MODIFIER_CONTROL | CDP_MODIFIER_SHIFT | CDP_MODIFIER_ALT,
    );

    expect(resolveCdpKeySpec('Enter')).toEqual({
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      text: '\r',
      modifiers: 0,
    });
    expect(resolveCdpKeySpec('Control+Shift+A')).toEqual({
      key: 'A',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: CDP_MODIFIER_CONTROL | CDP_MODIFIER_SHIFT,
    });
    expect(resolveCdpKeySpec('Control+A')).toEqual({
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: CDP_MODIFIER_CONTROL,
    });
    expect(resolveCdpKeySpec('A')).toEqual({
      key: 'A',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      text: 'A',
      modifiers: CDP_MODIFIER_SHIFT,
    });
    expect(resolveCdpKeySpec('F12')).toEqual({
      key: 'F12',
      code: 'F12',
      windowsVirtualKeyCode: 123,
      modifiers: 0,
    });
    expect(resolveCdpKeySpec('7')).toEqual({
      key: '7',
      code: 'Digit7',
      windowsVirtualKeyCode: 55,
      text: '7',
      modifiers: 0,
    });

    const rawDown = buildCdpKeyEventParams('keyDown', 'Escape', {
      rawKeyDownWhenNoText: true,
      includeNativeVirtualKeyCode: true,
    });
    expect(rawDown).toMatchObject({
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });

    const { ctx, sent } = createTestContext(() => ({}));
    await dispatchCdpKeyPress(ctx.transport, 'Control+k', { sessionId: 'sess-1' });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      method: 'Input.dispatchKeyEvent',
      sessionId: 'sess-1',
      params: { type: 'rawKeyDown', key: 'k', code: 'KeyK', modifiers: CDP_MODIFIER_CONTROL },
    });
    expect(sent[1]).toMatchObject({
      method: 'Input.dispatchKeyEvent',
      sessionId: 'sess-1',
      params: { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: CDP_MODIFIER_CONTROL },
    });
  });

  it('applies numeric modifierMask before resolving key casing, text, and Shift bit', async () => {
    // 1. Control + 'A' via numeric modifierMask must NOT inject Shift bit (must be modifiers=2, key='a', no text)
    const ctrlADown = buildCdpKeyEventParams('keyDown', 'A', { modifierMask: CDP_MODIFIER_CONTROL });
    expect(ctrlADown).toMatchObject({
      type: 'keyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: CDP_MODIFIER_CONTROL,
    });
    expect(ctrlADown.text).toBeUndefined();
    expect(ctrlADown.unmodifiedText).toBeUndefined();

    // 2. Shift + 'a' via numeric modifierMask must produce uppercase 'A' with text='A'
    const shiftLowerA = buildCdpKeyEventParams('keyDown', 'a', { modifierMask: CDP_MODIFIER_SHIFT });
    expect(shiftLowerA).toMatchObject({
      type: 'keyDown',
      key: 'A',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: CDP_MODIFIER_SHIFT,
      text: 'A',
      unmodifiedText: 'A',
    });

    // 3. Shift + 'Enter' via numeric modifierMask preserves Enter text and Shift bit
    const shiftEnter = buildCdpKeyEventParams('keyDown', 'Enter', { modifierMask: CDP_MODIFIER_SHIFT });
    expect(shiftEnter).toMatchObject({
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers: CDP_MODIFIER_SHIFT,
      text: '\r',
      unmodifiedText: '\r',
    });

    // 4. dispatchCdpKeyPress returns accurate spec and dispatches clean keyDown/keyUp with modifierMask
    const { ctx, sent } = createTestContext(() => ({}));
    const ctrlASpec = await dispatchCdpKeyPress(ctx.transport, 'A', {
      modifierMask: CDP_MODIFIER_CONTROL,
      sessionId: 'sess-mod',
    });
    expect(ctrlASpec).toEqual({
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: CDP_MODIFIER_CONTROL,
    });
    expect(sent[0]).toMatchObject({
      method: 'Input.dispatchKeyEvent',
      sessionId: 'sess-mod',
      params: { type: 'rawKeyDown', key: 'a', code: 'KeyA', modifiers: CDP_MODIFIER_CONTROL },
    });
    expect(sent[0]?.params?.text).toBeUndefined();
    expect(sent[1]).toMatchObject({
      method: 'Input.dispatchKeyEvent',
      sessionId: 'sess-mod',
      params: { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: CDP_MODIFIER_CONTROL },
    });

    const shiftASpec = await dispatchCdpKeyPress(ctx.transport, 'a', { modifierMask: CDP_MODIFIER_SHIFT });
    expect(shiftASpec).toEqual({
      key: 'A',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      text: 'A',
      modifiers: CDP_MODIFIER_SHIFT,
    });
  });
});

describe('cdp-core::scripts SoM overlay coordinate spaces', () => {
  function runSomScriptInDom(script: string, scrollX: number, scrollY: number) {
    interface MiniEl {
      tag: string;
      id: string;
      attrs: Record<string, string>;
      style: Record<string, string>;
      textContent: string;
      children: MiniEl[];
      parentNode: MiniEl | null;
      setAttribute(name: string, val: string): void;
      appendChild(child: MiniEl): MiniEl;
      removeChild(child: MiniEl): MiniEl;
    }
    const makeEl = (tag: string): MiniEl => ({
      tag,
      id: '',
      attrs: {},
      style: {},
      textContent: '',
      children: [],
      parentNode: null,
      setAttribute(name, val) {
        this.attrs[name] = val;
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
    });
    const docEl = makeEl('html');
    const doc = {
      documentElement: docEl,
      body: makeEl('body'),
      querySelector: () => null,
      createElement: (tag: string) => makeEl(tag),
    };
    const win = { scrollX, scrollY };
    const fn = new Function('window', 'document', `return ${script};`) as (w: unknown, d: unknown) => number;
    const count = fn(win, doc);
    const root = docEl.children[0]!;
    return { count, root, boxes: root.children };
  }

  it('positions page-space and viewport-space marks accurately on scrolled pages for viewport and fullPage modes', () => {
    const marks = [{ ref: 'e1', box: { x: 120, y: 500, w: 80, h: 30 } }];

    // 1. Default coordSpace='page', fullPage=false: subtracts scroll offset once for position:fixed
    const pageViewport = runSomScriptInDom(buildSomOverlayScript(marks, false), 40, 300);
    expect(pageViewport.count).toBe(1);
    expect(pageViewport.boxes[0]?.style.cssText).toContain('position:fixed;');
    expect(pageViewport.boxes[0]?.style.left).toBe('80px');
    expect(pageViewport.boxes[0]?.style.top).toBe('200px');

    // 2. coordSpace='page', fullPage=true: uses document coords directly for position:absolute
    const pageFull = runSomScriptInDom(buildSomOverlayScript(marks, true), 40, 300);
    expect(pageFull.boxes[0]?.style.cssText).toContain('position:absolute;');
    expect(pageFull.boxes[0]?.style.left).toBe('120px');
    expect(pageFull.boxes[0]?.style.top).toBe('500px');

    // 3. coordSpace='viewport' (e.g. DOM.getBoxModel), fullPage=false: uses viewport coords directly (no double subtraction)
    const vpMarks = [{ ref: 'e1', box: { x: 80, y: 200, w: 80, h: 30 } }];
    const viewportMode = runSomScriptInDom(
      buildSomOverlayScript(vpMarks, { fullPage: false, coordSpace: 'viewport' }),
      40,
      300,
    );
    expect(viewportMode.boxes[0]?.style.cssText).toContain('position:fixed;');
    expect(viewportMode.boxes[0]?.style.left).toBe('80px');
    expect(viewportMode.boxes[0]?.style.top).toBe('200px');

    // 4. coordSpace='viewport', fullPage=true: adds scroll offset to map viewport boxes to document coords
    const viewportFull = runSomScriptInDom(
      buildSomOverlayScript(vpMarks, { fullPage: true, coordSpace: 'viewport' }),
      40,
      300,
    );
    expect(viewportFull.boxes[0]?.style.cssText).toContain('position:absolute;');
    expect(viewportFull.boxes[0]?.style.left).toBe('120px');
    expect(viewportFull.boxes[0]?.style.top).toBe('500px');
  });
});

describe('cdp-core::snapshot AXTree & line-level diff', () => {
  it('builds desktop & compact AX snapshots, masks passwords/OTPs, and diffs ref-independently', () => {
    const telemetry = computeScrollMetrics(500, 2000, 1000);
    expect(telemetry).toEqual({
      scrollTop: 500,
      scrollHeight: 2000,
      clientHeight: 1000,
      scrollPercent: 50,
      atTop: false,
      atBottom: false,
    });
    expect(formatPageScrollHeader({ vw: 1280, vh: 800, scrollY: 400, scrollHeight: 2400 })).toBe(
      '[page: viewport=1280x800 scrollY=400/2400 (25%, 0.5p above, 1.5p below)]',
    );

    const domSnapshot: CdpDOMSnapshotResult = {
      strings: ['', 'input', 'div', 'type', 'password', 'contenteditable', 'true', 'block', 'visible', '1', 'pointer', 'auto', 'scroll', 'Open Card', ''],
      documents: [
        {
          nodes: {
            backendNodeId: [10, 11, 12],
            nodeName: [1, 2, 2],
            attributes: [[3, 4], [5, 6], []],
          },
          layout: {
            nodeIndex: [0, 1, 2],
            bounds: [[10, 10, 180, 32], [10, 60, 300, 120], [10, 200, 140, 40]],
            styles: [
              [7, 8, 9, 11, 11, 14],
              [7, 8, 9, 11, 11, 12],
              [7, 8, 9, 10, 11, 14],
            ],
            text: [14, 14, 13],
          },
        },
        { nodes: { backendNodeId: [], attributes: [] } },
      ],
    };

    const { metrics, extraDocuments } = extractDomSnapshotDetails(domSnapshot);
    expect(extraDocuments).toBe(1);
    expect(metrics.get(10)?.isPassword).toBe(true);
    expect(metrics.get(11)?.isContentEditable).toBe(true);
    expect(metrics.get(11)?.scrollable).toBe(true);
    expect(metrics.get(12)?.cursorPointer).toBe(true);

    const axNodes: CdpAXNode[] = [
      { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['pwd', 'btn1', 'btn2'] },
      { nodeId: 'pwd', parentId: 'root', role: { value: 'textbox' }, name: { value: 'Secret' }, value: { value: 'top-secret' }, backendDOMNodeId: 10 },
      { nodeId: 'btn1', parentId: 'root', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 20 },
      { nodeId: 'btn2', parentId: 'root', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 21 },
    ];

    const built = buildAxSnapshotTree({
      axFrames: [{ nodes: axNodes }],
      domSnapshot,
      interactiveOnly: true,
      pageScroll: { vw: 1280, vh: 800, scrollY: 0, scrollHeight: 1600 },
    });
    expect(built.tree).toContain('(password)');
    expect(built.tree).not.toContain('top-secret');
    expect(built.tree).toContain('(#1)');
    expect(built.tree).toContain('(#2)');
    expect(built.tree).toContain('clickable "Open Card"');

    const compact = buildCompactAxSnapshot({
      nodes: axNodes,
      domSnapshot,
      interactiveOnly: false,
      viewportWidth: 1280,
      telemetry,
    });
    expect(compact.text).toContain('value="[REDACTED]"');
    expect(compact.text).not.toContain('top-secret');
    expect(compact.text).toContain('[frames/shadow_documents=1]');
    expect(compact.refs.get('e1')?.isPassword).toBe(true);

    expect(stripRefPrefix('  [e12] button "Go"')).toBe('  button "Go"');
    expect(stripSnapshotRefTokens('  button "Go" [ref=e12]')).toBe('  button "Go"');

    // Renumbered refs with identical semantic content produce no diff changes
    const prevTree = '[e1] button "A"\n[e2] link "B"';
    const currTree = '[e5] button "A"\n[e6] link "B"';
    const noChangeDiff = diffSnapshotTrees(prevTree, currTree);
    expect(noChangeDiff.added).toBe(0);
    expect(noChangeDiff.removed).toBe(0);
    expect(noChangeDiff.tree).toContain('(no changes)');

    const compactDiff = diffCompactSnapshotLines(
      'button "A" [ref=e1]\nlink "Old" [ref=e2]',
      'button "A" [ref=e9]\nlink "New" [ref=e10]',
    );
    expect(compactDiff).toContain('1 unchanged lines');
    expect(compactDiff).toContain('- link "Old" [ref=e2]');
    expect(compactDiff).toContain('+ link "New" [ref=e10]');
  });

  it('treats nodes in layout-less DOMSnapshot documents as visible so contenteditable nodes become textbox refs', () => {
    const layoutLessSnapshot: CdpDOMSnapshotResult = {
      strings: ['', 'div', 'contenteditable', 'true', 'p'],
      documents: [
        {
          nodes: {
            backendNodeId: [301, 302, 303],
            nodeName: [1, 1, 4],
            attributes: [[2, 3], [2, 3], []],
          },
          layout: { nodeIndex: [], bounds: [], styles: [], text: [] },
        },
      ],
    };

    const { metrics } = extractDomSnapshotDetails(layoutLessSnapshot);
    expect(metrics.get(301)).toMatchObject({
      visible: true,
      hasLayout: false,
      isContentEditable: true,
      cursorPointer: false,
      scrollable: false,
    });
    expect(metrics.get(302)).toMatchObject({ visible: true, hasLayout: false, isContentEditable: true });
    expect(metrics.get(303)).toMatchObject({ visible: true, hasLayout: false, isContentEditable: false });

    const axNodes: CdpAXNode[] = [
      { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['rich1', 'para'] },
      { nodeId: 'rich1', parentId: 'root', role: { value: 'generic' }, name: { value: 'Notes Editor' }, backendDOMNodeId: 301 },
      { nodeId: 'para', parentId: 'root', role: { value: 'paragraph' }, name: { value: 'Intro' }, backendDOMNodeId: 303 },
    ];

    const compact = buildCompactAxSnapshot({
      nodes: axNodes,
      domSnapshot: layoutLessSnapshot,
      interactiveOnly: true,
      viewportWidth: 1280,
      telemetry: computeScrollMetrics(0, 800, 800),
    });
    // Both 301 (present in AXTree as generic) and 302 (supplemented from DOMSnapshot) become textbox refs
    const refsList = Array.from(compact.refs.values());
    expect(refsList).toContainEqual({ backendDOMNodeId: 301, role: 'textbox', name: 'Notes Editor', isPassword: false });
    expect(refsList).toContainEqual({ backendDOMNodeId: 302, role: 'textbox', name: '', isPassword: false });
    expect(compact.text).toContain('textbox "Notes Editor" [ref=e1]');
    expect(compact.text).toContain('textbox [ref=e2]');

    // buildAxSnapshotTree also does not erroneously hide nodes in a layout-less document
    const desktop = buildAxSnapshotTree({
      axFrames: [{ nodes: [{ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['btn'] }, { nodeId: 'btn', parentId: 'root', role: { value: 'button' }, name: { value: 'Publish' }, backendDOMNodeId: 303 }] }],
      domSnapshot: layoutLessSnapshot,
      interactiveOnly: true,
    });
    expect(desktop.tree).toContain('button "Publish"');
  });

  it('redacts camelCase and digit-suffixed password/OTP snapshot values while leaving benign words unredacted', () => {
    const domSnapshot: CdpDOMSnapshotResult = {
      strings: [
        '', 'input', 'type', 'text', 'name', 'id',
        'userPassword', 'otpCode', 'otp1', '2faCode', 'mfaCode', 'footpath', '2fast',
      ],
      documents: [
        {
          nodes: {
            backendNodeId: [401, 402, 403, 404, 405, 406, 407],
            nodeName: [1, 1, 1, 1, 1, 1, 1],
            attributes: [
              [2, 3, 4, 6],   // name="userPassword"
              [2, 3, 4, 7],   // name="otpCode"
              [2, 3, 5, 8],   // id="otp1"
              [2, 3, 4, 9],   // name="2faCode"
              [2, 3, 4, 10],  // name="mfaCode"
              [2, 3, 4, 11],  // name="footpath"
              [2, 3, 4, 12],  // name="2fast"
            ],
          },
          layout: { nodeIndex: [], bounds: [], styles: [], text: [] },
        },
      ],
    };

    const axNodes: CdpAXNode[] = [
      {
        nodeId: 'root',
        role: { value: 'RootWebArea' },
        childIds: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'],
      },
      { nodeId: 'n1', parentId: 'root', role: { value: 'textbox' }, name: { value: 'userPassword' }, value: { value: 'Hunter2!' }, backendDOMNodeId: 401 },
      { nodeId: 'n2', parentId: 'root', role: { value: 'textbox' }, name: { value: 'otpCode' }, value: { value: '987654' }, backendDOMNodeId: 402 },
      { nodeId: 'n3', parentId: 'root', role: { value: 'textbox' }, name: { value: 'otp1' }, value: { value: '112233' }, backendDOMNodeId: 403 },
      { nodeId: 'n4', parentId: 'root', role: { value: 'textbox' }, name: { value: '2faCode' }, value: { value: '445566' }, backendDOMNodeId: 404 },
      { nodeId: 'n5', parentId: 'root', role: { value: 'textbox' }, name: { value: 'mfaCode' }, value: { value: '778899' }, backendDOMNodeId: 405 },
      { nodeId: 'n6', parentId: 'root', role: { value: 'textbox' }, name: { value: 'footpath' }, value: { value: 'North Trail' }, backendDOMNodeId: 406 },
      { nodeId: 'n7', parentId: 'root', role: { value: 'textbox' }, name: { value: '2fast' }, value: { value: 'Car Club' }, backendDOMNodeId: 407 },
      // AX-only textbox (not present in DOMSnapshot) whose accessible name uses camelCase OTP token
      { nodeId: 'n8', parentId: 'root', role: { value: 'textbox' }, name: { value: 'smsOtp' }, value: { value: '654321' }, backendDOMNodeId: 408 },
    ];

    const compact = buildCompactAxSnapshot({
      nodes: axNodes,
      domSnapshot,
      interactiveOnly: true,
      viewportWidth: 1280,
      telemetry: computeScrollMetrics(0, 800, 800),
    });

    for (const secret of ['Hunter2!', '987654', '112233', '445566', '778899', '654321']) {
      expect(compact.text).not.toContain(secret);
    }
    expect(compact.text).toContain('textbox "footpath" value="North Trail"');
    expect(compact.text).toContain('textbox "2fast" value="Car Club"');

    const byName = new Map(Array.from(compact.refs.values()).map((r) => [r.name, r]));
    for (const sensitiveName of ['userPassword', 'otpCode', 'otp1', '2faCode', 'mfaCode', 'smsOtp']) {
      expect(byName.get(sensitiveName)?.isPassword, sensitiveName).toBe(true);
    }
    expect(byName.get('footpath')?.isPassword).toBe(false);
    expect(byName.get('2fast')?.isPassword).toBe(false);

    const desktop = buildAxSnapshotTree({
      axFrames: [{ nodes: axNodes }],
      domSnapshot,
      interactiveOnly: true,
    });
    for (const secret of ['Hunter2!', '987654', '112233', '445566', '778899', '654321']) {
      expect(desktop.tree).not.toContain(secret);
    }
    expect(desktop.tree).toContain('textbox "footpath" value="North Trail"');
    expect(desktop.tree).toContain('textbox "2fast" value="Car Club"');
  });
});

describe('cdp-core::video canonical URL, geometry & clean-shot workflow', () => {
  it('normalizes YouTube, Bilibili, Coursera, direct media, and preserves SPA hash routers', () => {
    expect(buildCanonicalVideoTimestampUrl('https://www.youtube.com/watch?v=abc123', 125.9)).toBe(
      'https://www.youtube.com/watch?v=abc123&t=125s',
    );
    expect(buildCanonicalVideoTimestampUrl('https://youtu.be/abc123', 60)).toBe('https://youtu.be/abc123?t=60s');
    expect(buildCanonicalVideoTimestampUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2', 90.4)).toBe(
      'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=90',
    );
    expect(buildCanonicalVideoTimestampUrl('https://cdn.example.com/lecture.mp4', 42)).toBe(
      'https://cdn.example.com/lecture.mp4#t=42',
    );
    expect(buildCanonicalVideoTimestampUrl('https://www.coursera.org/learn/ml/lecture/x', 33)).toBe(
      'https://www.coursera.org/learn/ml/lecture/x#t=33',
    );
    expect(buildCanonicalVideoTimestampUrl('https://www.coursera.org/learn/ml/lecture/x#syllabus', 33)).toBe(
      'https://www.coursera.org/learn/ml/lecture/x#syllabus',
    );

    // SPA hash routers must remain untouched
    const mooc = 'https://www.icourse163.org/learn/PKU-1001#/learn/content?type=detail&id=42';
    expect(buildCanonicalVideoTimestampUrl(mooc, 120)).toBe(mooc);
    const canvas = 'https://school.edu/courses/101/modules#item-5';
    expect(buildCanonicalVideoTimestampUrl(canvas, 120)).toBe(canvas);

    // Zero/invalid times and blank/invalid URLs returned unchanged
    expect(buildCanonicalVideoTimestampUrl('https://www.youtube.com/watch?v=abc', 0)).toBe(
      'https://www.youtube.com/watch?v=abc',
    );
    expect(buildCanonicalVideoTimestampUrl('about:blank', 45)).toBe('about:blank');
    expect(buildCanonicalVideoTimestampUrl('not a url', 45)).toBe('not a url');

    expect(computeVideoContentRect({ x: 0, y: 0, width: 800, height: 600 }, 1920, 1080)).toEqual({
      x: 0,
      y: 75,
      width: 800,
      height: 450,
    });
    expect(computeVideoContentRect({ x: 10, y: 20, width: 1000, height: 500 }, 500, 500)).toEqual({
      x: 260,
      y: 20,
      width: 500,
      height: 500,
    });
  });

  it('controls HTML5 video across iframes and restores chrome in finally on captureHtml5VideoMoment', async () => {
    const released = { count: 0 };
    const { ctx, evals } = createTestContext(
      () => ({}),
      (expr, opts) => {
        if (expr.includes("querySelectorAll('video')")) {
          if (opts?.sessionId === 'iframe-1') {
            return {
              hasVideo: true,
              score: 500000,
              currentTime: 75,
              duration: 300,
              paused: false,
              playbackRate: 1.5,
              videoWidth: 1920,
              videoHeight: 1080,
              rect: { x: 0, y: 0, width: 800, height: 600 },
              activeCaptionText: 'Key lemma',
            };
          }
          return { hasVideo: false };
        }
        return true;
      },
    );

    const controlled = await controlHtml5Video(ctx.transport, {
      action: 'inspect',
      childIframeSessions: [{ sessionId: 'iframe-1', frameId: 'f-1' }],
      resolveFrameOffset: async () => ({ offsetX: 20, offsetY: 30 }),
      fallbackUrl: 'https://www.youtube.com/watch?v=demo',
      fallbackTitle: 'Demo Lecture',
      preferFallbackUrl: true,
    });
    expect(controlled.found).toBe(true);
    expect(controlled.contentRect).toEqual({ x: 20, y: 105, width: 800, height: 450 });
    expect(controlled.canonicalTimestampUrl).toBe('https://www.youtube.com/watch?v=demo&t=75s');

    const failedShot = await captureHtml5VideoMoment<string>(ctx.transport, {
      inspect: async () => controlled,
      captureClip: async () => ({ available: false, reasonCode: 'PLATFORM_API_UNAVAILABLE', reason: 'capture failed' }),
      styleTargetSessions: ['iframe-1'],
      acquireMainChromeHide: async () => () => {
        released.count += 1;
      },
      emptyCaption: '',
      preferReasonCodeOnShotFail: true,
    });
    expect(failedShot.ok).toBe(false);
    expect(failedShot.reason).toBe('PLATFORM_API_UNAVAILABLE');
    expect(released.count).toBe(1);
    expect(evals.some((e) => e.expression.includes('appendChild') && e.sessionId === 'iframe-1')).toBe(true);
    expect(evals.some((e) => e.expression.includes('st.remove()') && e.sessionId === 'iframe-1')).toBe(true);

    // Even if releaseMainHide throws in finally, iframe clean-shot style cleanup must still execute
    const { ctx: cleanupCtx, evals: cleanupEvals } = createTestContext(() => ({}), () => true);
    const shotWithReleaseFailure = await captureHtml5VideoMoment<string>(cleanupCtx.transport, {
      inspect: async () => controlled,
      captureClip: async () => ({ available: true, dataBase64: 'AAAA', mimeType: 'image/png', width: 800, height: 450 }),
      styleTargetSessions: ['iframe-1'],
      acquireMainChromeHide: async () => () => {
        throw new Error('main hide release failed');
      },
      emptyCaption: '',
    });
    expect(shotWithReleaseFailure.ok).toBe(true);
    expect(cleanupEvals.some((e) => e.expression.includes('st.remove()') && e.sessionId === 'iframe-1')).toBe(true);
  });
});

describe('cdp-core::operations occlusion, scroll, dialog retry & semantic check', () => {
  it('blocks occluded refs and password hit-test targets using ignorePointerEventsNone=true', async () => {
    // 1. Password hit at target coordinate -> BLOCKED
    const pwdHit = createTestContext((method, params) => {
      if (method === 'DOM.getNodeForLocation') {
        expect(params?.ignorePointerEventsNone).toBe(true);
        return { backendNodeId: 999 };
      }
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'INPUT', attributes: ['type', 'password'] } };
      }
      return {};
    });
    await expect(
      assertRefNotOccluded(pwdHit.ctx, { ref: 'e1', targetBackendNodeId: 10, x: 50, y: 60 }),
    ).rejects.toMatchObject({ code: 'BLOCKED' });

    // 2. Modal dialog covering target -> ELEMENT_OCCLUDED
    const modalHit = createTestContext((method) => {
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 888 };
      if (method === 'DOM.describeNode') return { node: { nodeName: 'DIV', attributes: ['role', 'dialog', 'aria-label', 'Cookie Notice'] } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-' + String(Math.random()) } };
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: { occluded: true, blockerTag: 'div', blockerRole: 'dialog', blockerLabel: 'Cookie Notice' } } };
      }
      return {};
    });
    await expect(
      assertRefNotOccluded(modalHit.ctx, { ref: 'e2', role: 'button', name: 'Submit', targetBackendNodeId: 20, x: 100, y: 120 }),
    ).rejects.toMatchObject({ code: 'ELEMENT_OCCLUDED' });
  });

  it('performs directional and jump scrolls, retries dialog race once, and detects semantic drift', async () => {
    let scrollReads = 0;
    const scrollHarness = createTestContext(
      () => ({}),
      (expr) => {
        if (expr.includes('scrollTop')) {
          scrollReads += 1;
          return scrollReads === 1
            ? { scrollTop: 0, scrollHeight: 2000, clientHeight: 1000 }
            : { scrollTop: 500, scrollHeight: 2000, clientHeight: 1000 };
        }
        return true;
      },
    );
    const scrolled = await performScroll(scrollHarness.ctx, {
      direction: 'down',
      amount: 500,
      resolveDefaultCenter: async () => ({ x: 640, y: 400 }),
    });
    expect(scrolled).toMatchObject({ direction: 'down', deltaY: 500, movedPx: 500, scrollPercent: 50 });

    let dialogAttempts = 0;
    const dialogHarness = createTestContext((method) => {
      if (method === 'Page.handleJavaScriptDialog') {
        dialogAttempts += 1;
        if (dialogAttempts === 1) throw new Error('No dialog is showing');
        return {};
      }
      return {};
    });
    const dialogRes = await handleJavaScriptDialogWithRetry(dialogHarness.ctx, {
      accept: true,
      retryDelayMs: 5,
      retryOnlyOnNoDialogError: true,
    });
    expect(dialogRes).toEqual({ retried: true });

    const semanticHarness = createTestContext((method) => {
      if (method === 'Accessibility.getPartialAXTree') {
        return { nodes: [{ nodeId: '1', backendDOMNodeId: 42, role: { value: 'button' }, name: { value: 'Delete Account' } }] };
      }
      return {};
    });
    await expect(
      verifyRefSemantics(semanticHarness.ctx, {
        ref: 'e3',
        backendNodeId: 42,
        expectedRole: 'button',
        expectedName: 'Save Draft',
      }),
    ).rejects.toMatchObject({ code: 'STALE_SEMANTIC_TARGET' });
  });

  it('degrades gracefully on probe-install failure and transient readyState errors in waitForPageStability', async () => {
    // 1. useDomMutationProbe=true: probe install throws -> falls back to elapsed settle timers without evaluating document.readyState
    let probeEvalCalls = 0;
    const probeFallbackHarness = createTestContext(
      () => ({}),
      (expr) => {
        probeEvalCalls += 1;
        if (expr === 'document.readyState') {
          throw new Error('must not evaluate document.readyState when useDomMutationProbe=true fell back');
        }
        throw new Error('Runtime.evaluate blocked by CSP');
      },
    );
    const probeFallback = await waitForPageStability(probeFallbackHarness.ctx.transport, {
      timeoutMs: 600,
      domSettleMs: 30,
      layoutSettleMs: 30,
      networkQuietMs: 30,
      pollIntervalMs: 15,
      useDomMutationProbe: true,
      getActiveInflightCount: () => 0,
      getLastNetworkActivityAt: () => 0,
    });
    expect(probeFallback.stable).toBe(true);
    expect(probeFallback.timedOut).toBe(false);
    expect(probeEvalCalls).toBe(1);

    // 2. useDomMutationProbe=false: transient navigation error during document.readyState retries and settles once complete
    let readyChecks = 0;
    const transientHarness = createTestContext(
      () => ({}),
      (expr) => {
        if (expr === 'document.readyState') {
          readyChecks += 1;
          if (readyChecks <= 2) throw new Error('Execution context was destroyed');
          return 'complete';
        }
        return undefined;
      },
    );
    const recovered = await waitForPageStability(transientHarness.ctx.transport, {
      timeoutMs: 800,
      domSettleMs: 25,
      layoutSettleMs: 25,
      networkQuietMs: 25,
      pollIntervalMs: 15,
      useDomMutationProbe: false,
      getActiveInflightCount: () => 0,
      getLastNetworkActivityAt: () => 0,
    });
    expect(recovered.stable).toBe(true);
    expect(recovered.timedOut).toBe(false);
    expect(recovered.readyState).toBe('complete');
    expect(readyChecks).toBeGreaterThanOrEqual(3);

    // 3. useDomMutationProbe=false: persistent document.readyState errors time out cleanly instead of rejecting
    const persistentErrHarness = createTestContext(
      () => ({}),
      () => {
        throw new Error('Execution context was destroyed');
      },
    );
    const timedOut = await waitForPageStability(persistentErrHarness.ctx.transport, {
      timeoutMs: 100,
      domSettleMs: 25,
      layoutSettleMs: 25,
      networkQuietMs: 25,
      pollIntervalMs: 15,
      useDomMutationProbe: false,
      getActiveInflightCount: () => 0,
      getLastNetworkActivityAt: () => 0,
    });
    expect(timedOut.stable).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.readyState).toBe('loading');
  });

  it('re-evaluates password/OTP guards when performTypeTextOnRef detects inherited contenteditable=true', async () => {
    // 1. <div id="otp-input"> inherits contenteditable from an ancestor (no contenteditable attr on node itself)
    let detectedCount = 0;
    const otpInheritedHarness = createTestContext((method) => {
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'DIV', attributes: ['id', 'otp-input'] } };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-inherited-otp' } };
      }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: true } };
      }
      return {};
    });

    await expect(
      performTypeTextOnRef(otpInheritedHarness.ctx, {
        ref: 'e7',
        backendNodeId: 701,
        text: '987654',
        blockedMessage: 'password/OTP blocked',
        onDetectedPassword: () => {
          detectedCount += 1;
        },
      }),
    ).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', ref: 'e7' },
    });
    expect(detectedCount).toBe(1);
    const otpMethods = otpInheritedHarness.sent.map((c) => c.method);
    expect(otpMethods).not.toContain('DOM.scrollIntoViewIfNeeded');
    expect(otpMethods).not.toContain('DOM.getBoxModel');
    expect(otpMethods).not.toContain('Input.dispatchMouseEvent');
    expect(otpMethods).not.toContain('DOM.focus');
    expect(otpMethods).not.toContain('Input.insertText');

    // 2. <span aria-label="userPassword"> with inherited contenteditable=true is also blocked
    let spanDetectedCount = 0;
    const spanInheritedHarness = createTestContext((method) => {
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'SPAN', attributes: ['aria-label', 'userPassword'] } };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-inherited-pwd' } };
      }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: true } };
      }
      return {};
    });

    await expect(
      performTypeTextOnRef(spanInheritedHarness.ctx, {
        ref: 'e8',
        backendNodeId: 702,
        text: 'Hunter2!',
        blockedMessage: 'password/OTP blocked',
        onDetectedPassword: () => {
          spanDetectedCount += 1;
        },
      }),
    ).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', ref: 'e8' },
    });
    expect(spanDetectedCount).toBe(1);
    expect(spanInheritedHarness.sent.some((c) => c.method === 'Input.insertText')).toBe(false);

    // 3. Benign inherited contenteditable target (<div id="note-editor">) continues typing normally
    const benignHarness = createTestContext((method) => {
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'DIV', attributes: ['id', 'note-editor'] } };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-benign-editor' } };
      }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: true } };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 210, 20, 210, 60, 10, 60] } };
      }
      return {};
    });

    const typed = await performTypeTextOnRef(benignHarness.ctx, {
      ref: 'e9',
      backendNodeId: 703,
      text: 'Hello notes',
      blockedMessage: 'password/OTP blocked',
    });
    expect(typed).toEqual({ isContentEditable: true, cleared: false, submitted: false });
    expect(benignHarness.sent.some((c) => c.method === 'Input.insertText' && c.params?.text === 'Hello notes')).toBe(true);
  });
});
