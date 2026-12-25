/**
 * Unified password / OTP / split-OTP / contenteditable / Closed Shadow DOM security guards
 * shared across Electron (`BrowserCdpSession`) and Remote WebSocket (`RemoteCdpBrowserSurface`).
 */
import { errorMessageOf, type CdpOperationContext, type CdpSessionTransport } from './transport.ts';

export const PASSWORD_AUTOCOMPLETE_TOKENS: ReadonlySet<string> = new Set([
  'current-password', 'new-password', 'one-time-code',
]);

export const PASSWORD_OR_OTP_UNBOUNDED_RE =
  /(password|passwd|passcode|totp|one[-_ ]?time|pin[-_ ]?code|verification[-_ ]?code|security[-_ ]?code|密码|验证码|口令|动态码)/i;

export const PASSWORD_OR_OTP_SHORT_TOKEN_RE =
  /(?:^|[^a-z0-9])(otp|2fa|mfa)(?:$|[^a-z0-9])/i;

const SPLIT_OTP_HINT_RE =
  /(?:(?:^|[^a-z0-9])(digit|char(?:acter)?|pin|code|verify|verification|sms|auth)(?:\s*[-_#]?\s*\d+)?(?:$|[^a-z0-9])|第\s*\d+\s*[位格]|验证码|校验码|动态码)/i;

export function normalizeIdentifierBoundaries(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2');
}

export function matchesPasswordOrOtpFieldHint(text: string): boolean {
  if (text === '') return false;
  if (PASSWORD_OR_OTP_UNBOUNDED_RE.test(text)) return true;
  return PASSWORD_OR_OTP_SHORT_TOKEN_RE.test(normalizeIdentifierBoundaries(text));
}

export function matchesSplitOtpHint(text: string): boolean {
  if (text === '') return false;
  return SPLIT_OTP_HINT_RE.test(normalizeIdentifierBoundaries(text));
}

const NON_WRAPPER_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  'HTML', 'BODY', 'MAIN', 'ARTICLE', 'SECTION', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'TABLE', 'TBODY', 'UL', 'OL', '#DOCUMENT',
]);

export interface CdpDescribedNode {
  nodeName?: string;
  nodeValue?: string;
  backendNodeId?: number;
  attributes?: readonly string[] | unknown;
  children?: readonly CdpDescribedNode[];
  shadowRoots?: readonly CdpDescribedNode[];
  contentDocument?: CdpDescribedNode;
}

export function parseFlatAttributes(attributes: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(attributes)) return map;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    const key = attributes[i];
    const value = attributes[i + 1];
    if (typeof key === 'string' && typeof value === 'string') map.set(key.toLowerCase(), value);
  }
  return map;
}

export function isPasswordOrOtpAttributes(attrs: ReadonlyMap<string, string>, tagName?: string): boolean {
  const typeAttr = (attrs.get('type') ?? '').trim().toLowerCase();
  if (typeAttr === 'password') return true;
  const autocomplete = (attrs.get('autocomplete') ?? '').trim().toLowerCase();
  if (autocomplete !== '' && autocomplete.split(/\s+/).some((tok) => PASSWORD_AUTOCOMPLETE_TOKENS.has(tok))) return true;
  if (attrs.has('data-input-otp') || attrs.has('data-otp') || attrs.has('data-otp-input') || attrs.has('data-pin-input')) return true;

  const normalizedTag = (tagName ?? '').trim().toUpperCase();
  const roleAttr = (attrs.get('role') ?? '').trim().toLowerCase();
  const ceAttr = attrs.get('contenteditable');
  const isContentEditable = ceAttr !== undefined && ceAttr.trim().toLowerCase() !== 'false';
  const isTextField = normalizedTag === 'INPUT' || normalizedTag === 'TEXTAREA' || roleAttr === 'textbox' || roleAttr === 'spinbutton' || isContentEditable;
  if (!isTextField) return false;

  const hintText = [
    attrs.get('name') ?? '', attrs.get('id') ?? '', attrs.get('aria-label') ?? '',
    attrs.get('placeholder') ?? '', attrs.get('class') ?? '', attrs.get('data-testid') ?? '',
  ].join(' ');
  if (matchesPasswordOrOtpFieldHint(hintText)) return true;

  if (normalizedTag === 'INPUT' && (typeAttr === '' || typeAttr === 'text' || typeAttr === 'tel' || typeAttr === 'number')) {
    if ((attrs.get('maxlength') ?? '').trim() === '1') {
      const inputMode = (attrs.get('inputmode') ?? '').trim().toLowerCase();
      const pattern = (attrs.get('pattern') ?? '').trim();
      if (inputMode === 'numeric' || inputMode === 'decimal' || typeAttr === 'tel' || typeAttr === 'number' || /\[0-9\]|\\d/.test(pattern) || matchesSplitOtpHint(hintText)) {
        return true;
      }
    }
  }
  return false;
}

export function isPasswordOrOtpNode(node: CdpDescribedNode | null | undefined): boolean {
  if (!node) return false;
  if (isPasswordOrOtpAttributes(parseFlatAttributes(node.attributes), node.nodeName)) return true;
  const stack: CdpDescribedNode[] = [];
  if (Array.isArray(node.shadowRoots)) stack.push(...node.shadowRoots);
  if (node.contentDocument && typeof node.contentDocument === 'object') stack.push(node.contentDocument);
  const rootTag = (node.nodeName ?? '').trim().toUpperCase();
  if (
    Array.isArray(node.children) && node.children.length > 0 &&
    (rootTag === 'LABEL' || (node.children.length <= 16 && !NON_WRAPPER_CONTAINER_TAGS.has(rootTag) && rootTag !== 'FORM'))
  ) {
    stack.push(...node.children);
  }
  let visited = 0;
  while (stack.length > 0 && visited < 256) {
    const current = stack.pop()!;
    visited += 1;
    if (isPasswordOrOtpAttributes(parseFlatAttributes(current.attributes), current.nodeName)) return true;
    if (Array.isArray(current.shadowRoots)) stack.push(...current.shadowRoots);
    if (current.contentDocument && typeof current.contentDocument === 'object') stack.push(current.contentDocument);
    if (Array.isArray(current.children)) stack.push(...current.children);
  }
  return false;
}

export function isSensitiveEvaluatedHit(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((item) => isSensitiveEvaluatedHit(item));
  if (typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj.sensitive === true || obj.splitOtpGroup === true) return true;
  if (Array.isArray(obj.nodes) && obj.nodes.some((item) => isSensitiveEvaluatedHit(item))) return true;
  if (
    typeof obj.nodeName === 'string'
    || Array.isArray(obj.attributes)
    || Array.isArray(obj.shadowRoots)
    || (obj.contentDocument !== null && typeof obj.contentDocument === 'object')
  ) {
    return isPasswordOrOtpNode(obj as CdpDescribedNode);
  }
  return false;
}

const SERIALIZE_NODE_JS = `function serializeNode(el){if(!el||!el.nodeName)return null;var flat=[];if(el.attributes){for(var i=0;i<el.attributes.length;i+=1)flat.push(el.attributes[i].name,el.attributes[i].value);}var splitOtpGroup=false;if(String(el.tagName||'').toUpperCase()==='INPUT'&&Number(el.getAttribute&&el.getAttribute('maxlength'))===1){var scope=(typeof el.closest==='function'?el.closest('form,[role="group"],fieldset,div'):null)||el.parentElement;if(scope&&typeof scope.querySelectorAll==='function'&&scope.querySelectorAll('input[maxlength="1"]').length>=4)splitOtpGroup=true;}return{nodeName:String(el.nodeName),attributes:flat,splitOtpGroup:splitOtpGroup};}`;

export function buildInspectActiveElementScript(): string {
  return `(function(){${SERIALIZE_NODE_JS}var el=document.activeElement,depth=0;while(el&&depth<16){depth+=1;if(el.shadowRoot&&el.shadowRoot.activeElement){el=el.shadowRoot.activeElement;continue;}if(el.tagName==='IFRAME'||el.tagName==='FRAME'){try{if(el.contentDocument&&el.contentDocument.activeElement){el=el.contentDocument.activeElement;continue;}}catch(_e){}}break;}return serializeNode(el);})()`;
}

export function buildCoordinateHitNodesScript(x: number, y: number): string {
  return `(function(px,py){${SERIALIZE_NODE_JS}var out=[],el=typeof document!=='undefined'&&typeof document.elementFromPoint==='function'?document.elementFromPoint(px,py):null,depth=0;while(el&&depth<16){depth+=1;var s=serializeNode(el);if(s)out.push(s);var lbl=typeof el.closest==='function'?el.closest('label'):null;if(lbl){if(lbl.control){var cs=serializeNode(lbl.control);if(cs)out.push(cs);}var htmlFor=typeof lbl.getAttribute==='function'?lbl.getAttribute('for'):'';if(htmlFor&&typeof document.getElementById==='function'){var ls=serializeNode(document.getElementById(htmlFor));if(ls)out.push(ls);}if(typeof lbl.querySelector==='function'){var ns=serializeNode(lbl.querySelector('input,textarea'));if(ns)out.push(ns);}}if(el.shadowRoot&&typeof el.shadowRoot.elementFromPoint==='function'){var inner=el.shadowRoot.elementFromPoint(px,py);if(inner&&inner!==el){el=inner;continue;}}break;}return out;})(${JSON.stringify(x)},${JSON.stringify(y)})`;
}

export function buildLabelTargetInspectScript(htmlFor: string): string {
  return `(function(id){${SERIALIZE_NODE_JS}var t=typeof document!=='undefined'&&typeof document.getElementById==='function'?document.getElementById(id):null;return serializeNode(t);})(${JSON.stringify(htmlFor)})`;
}

export interface NodeAtPointResult { backendNodeId?: number; nodeId?: number; frameId?: string; }

export async function resolveNodeAtViewportPoint(
  transport: CdpSessionTransport,
  x: number,
  y: number,
  options: { sessionId?: string; ignorePointerEventsNone?: boolean; mapViewportToPageCoords?: boolean } = {},
): Promise<NodeAtPointResult> {
  let queryX = Math.round(x);
  let queryY = Math.round(y);
  if (options.mapViewportToPageCoords === true) {
    type Viewport = { pageX?: number; pageY?: number; scale?: number };
    const metrics = await transport.send<{ cssVisualViewport?: Viewport; cssLayoutViewport?: Viewport }>('Page.getLayoutMetrics', {}, options.sessionId);
    const vp = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport;
    if (typeof vp?.pageX !== 'number' || !Number.isFinite(vp.pageX) || typeof vp?.pageY !== 'number' || !Number.isFinite(vp.pageY) || (vp.scale !== undefined && vp.scale !== 1)) {
      throw new Error('unable to map the visible viewport to page coordinates');
    }
    queryX = Math.round(x + vp.pageX);
    queryY = Math.round(y + vp.pageY);
  }
  return transport.send<NodeAtPointResult>('DOM.getNodeForLocation', {
    x: queryX, y: queryY, includeUserAgentShadowDOM: true, ignorePointerEventsNone: options.ignorePointerEventsNone ?? false,
  }, options.sessionId);
}

export interface InspectNodeSecurityResult {
  node: CdpDescribedNode | undefined;
  attrs: Map<string, string>;
  tagName: string;
  isContentEditable: boolean;
}

export async function assertNodeNotPasswordOrOtp(
  ctx: CdpOperationContext,
  options: { backendNodeId: number; sessionId?: string; blockedMessage: string; blockedDetails: Record<string, unknown> },
): Promise<InspectNodeSecurityResult> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const described = await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { backendNodeId: options.backendNodeId, depth: -1, pierce: true }, sid);
  if (isPasswordOrOtpNode(described?.node)) {
    throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, options.blockedDetails);
  }
  const attrs = parseFlatAttributes(described?.node?.attributes);
  const tagName = (described?.node?.nodeName ?? '').trim().toUpperCase();
  const ceAttr = attrs.get('contenteditable');
  const isContentEditable = tagName !== 'INPUT' && tagName !== 'TEXTAREA' && tagName !== 'SELECT' && ceAttr !== undefined && ceAttr.trim().toLowerCase() !== 'false';
  return { node: described?.node, attrs, tagName, isContentEditable };
}

export async function assertActiveElementNotPasswordOrOtp(
  ctx: CdpOperationContext,
  options: {
    sessionIds?: ReadonlyArray<string | undefined>;
    checkAxFocusedNode?: boolean;
    blockedMessage: string;
    checkFailedMessage: string;
    contextDetails: Record<string, unknown>;
  },
): Promise<void> {
  const sessions: ReadonlyArray<string | undefined> = options.sessionIds ?? [ctx.defaultSessionId];
  const throwBlocked = () => {
    throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, { reason: 'password_field', takeoverRequired: true, ...options.contextDetails });
  };

  if (options.checkAxFocusedNode === true) {
    try {
      const axTree = await ctx.transport.send<{ nodes?: Array<{ backendDOMNodeId?: number; properties?: Array<{ name?: string; value?: { value?: unknown } }> }> }>('Accessibility.getFullAXTree', {}, ctx.defaultSessionId);
      const focusedAx = (axTree?.nodes ?? []).find((n) => typeof n.backendDOMNodeId === 'number' && n.properties?.some((p) => p.name === 'focused' && p.value?.value === true));
      if (focusedAx && typeof focusedAx.backendDOMNodeId === 'number') {
        const described = await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { backendNodeId: focusedAx.backendDOMNodeId, depth: -1, pierce: true }, ctx.defaultSessionId);
        if (isPasswordOrOtpNode(described?.node)) throwBlocked();
      }
    } catch (axErr) {
      if (ctx.errors.isBridgeError(axErr)) throw axErr;
      ctx.transport.log?.('debug', `[cdp-core] AX focused node probe fell back: ${errorMessageOf(axErr)}`);
    }
  }

  const inspectActiveExpr = buildInspectActiveElementScript();
  for (const sessionId of sessions) {
    try {
      const focused = await ctx.transport.evaluate<unknown>(inspectActiveExpr, { sessionId });
      if (isSensitiveEvaluatedHit(focused)) throwBlocked();
      const rec = focused !== null && typeof focused === 'object' ? (focused as Record<string, unknown>) : null;
      const focusedTag = (typeof rec?.nodeName === 'string' ? rec.nodeName : typeof rec?.tagName === 'string' ? rec.tagName : '').trim().toUpperCase();
      if (focusedTag !== '' && focusedTag !== 'BODY' && focusedTag !== 'HTML') {
        const activeObj = await ctx.transport.send<{
          result?: { objectId?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>('Runtime.evaluate', { expression: 'document.activeElement', returnByValue: false }, sessionId);
        if (activeObj?.exceptionDetails) {
          throw new Error(activeObj.exceptionDetails.exception?.description ?? activeObj.exceptionDetails.text ?? 'Runtime evaluation failed');
        }
        const activeObjectId = activeObj?.result?.objectId;
        if (typeof activeObjectId === 'string') {
          try {
            const pierced = await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { objectId: activeObjectId, depth: -1, pierce: true }, sessionId);
            if (isPasswordOrOtpNode(pierced?.node)) throwBlocked();
          } finally {
            try {
              await ctx.transport.send('Runtime.releaseObject', { objectId: activeObjectId }, sessionId);
            } catch (releaseErr) {
              ctx.transport.log?.('debug', `[cdp-core] Runtime.releaseObject skipped: ${errorMessageOf(releaseErr)}`);
            }
          }
        }
      }
    } catch (error) {
      if (ctx.errors.isBridgeError(error)) throw error;
      ctx.transport.log?.('warn', `[cdp-core] activeElement password/OTP check failed (fail-closed): ${errorMessageOf(error)}`);
      throw ctx.errors.createBridgeError('BLOCKED', options.checkFailedMessage, { reason: 'password_check_failed', takeoverRequired: true, ...options.contextDetails });
    }
  }
}

export async function assertCoordinateNotPasswordOrOtp(
  ctx: CdpOperationContext,
  x: number,
  y: number,
  options: {
    sessionId?: string;
    mapViewportToPageCoords?: boolean;
    requireLocatedNode?: boolean;
    blockedMessage: string;
    checkFailedMessage: string;
    makeDetails: (reason: string) => Record<string, unknown>;
    isContextStillValid?: () => boolean;
    contextChangedMessage?: string;
    contextChangedDetails?: Record<string, unknown>;
  },
): Promise<void> {
  const sid = options.sessionId ?? ctx.defaultSessionId;
  const rx = Math.round(x);
  const ry = Math.round(y);
  const failClosed = (label: string, error: unknown): never => {
    if (ctx.errors.isBridgeError(error)) throw error;
    ctx.transport.log?.('warn', `[cdp-core] ${label} failed (fail-closed): ${errorMessageOf(error)}`);
    throw ctx.errors.createBridgeError('BLOCKED', options.checkFailedMessage, options.makeDetails('password_check_failed'));
  };

  let hitBackendId: number | null = null;
  try {
    const located = await resolveNodeAtViewportPoint(ctx.transport, x, y, { sessionId: sid, ignorePointerEventsNone: false, mapViewportToPageCoords: options.mapViewportToPageCoords });
    if (typeof located?.backendNodeId === 'number' && located.backendNodeId > 0) hitBackendId = located.backendNodeId;
    else if (options.requireLocatedNode === true) throw new Error('no node at the visible point');
  } catch (error) {
    failClosed('DOM.getNodeForLocation', error);
  }

  if (hitBackendId !== null) {
    let describedNode: CdpDescribedNode | undefined;
    try {
      describedNode = (await ctx.transport.send<{ node?: CdpDescribedNode }>('DOM.describeNode', { backendNodeId: hitBackendId, depth: -1, pierce: true }, sid))?.node;
    } catch (error) {
      failClosed('DOM.describeNode', error);
    }
    if (isPasswordOrOtpNode(describedNode)) {
      throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, options.makeDetails('password_field'));
    }
    if ((describedNode?.nodeName ?? '').trim().toUpperCase() === 'LABEL') {
      const htmlFor = parseFlatAttributes(describedNode?.attributes).get('for');
      if (htmlFor) {
        try {
          if (isSensitiveEvaluatedHit(await ctx.transport.evaluate<unknown>(buildLabelTargetInspectScript(htmlFor), { sessionId: sid }))) {
            throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, options.makeDetails('password_field'));
          }
        } catch (error) {
          failClosed('label[for] check', error);
        }
      }
    }
  }

  try {
    const hitValue = await ctx.transport.evaluate<unknown>(buildCoordinateHitNodesScript(rx, ry), { sessionId: sid });
    if (options.isContextStillValid !== undefined && !options.isContextStillValid()) {
      throw ctx.errors.createBridgeError('BLOCKED', options.contextChangedMessage ?? 'page changed while checking the input target', options.contextChangedDetails ?? { x: rx, y: ry });
    }
    if (isSensitiveEvaluatedHit(hitValue)) {
      throw ctx.errors.createBridgeError('BLOCKED', options.blockedMessage, options.makeDetails('password_field'));
    }
  } catch (error) {
    failClosed('coordinate hit-test', error);
  }
}
