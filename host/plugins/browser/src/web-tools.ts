import type { Context } from '../../../kernel/core.ts';
import { createSearchPort, createWebTools, createWebSearchFallback, HostWebService, type WebSearchToolLog } from '../../web/portable.ts';

/** Minimal profiles may only install the browser. Prefer the shared registry whenever it is present. */
function webLookup(ctx: Context, log: WebSearchToolLog) {
  let standalone: HostWebService | undefined;
  return () => ctx.get('web') ?? (standalone ??= new HostWebService(
    ctx.settings, () => ctx.get('http'), message => log('warn', message)));
}

export function mobileSearchFallback(ctx: Context, log: WebSearchToolLog) {
  return createWebSearchFallback(ctx, log, createSearchPort(webLookup(ctx, log), log));
}

export function installWebTools(ctx: Context, log: WebSearchToolLog) {
  const { service, webFetch, testSearchEngine } = createWebTools(ctx, webLookup(ctx, log), log);
  ctx.provide('webSearch', service);
  ctx.provide('webFetch', webFetch);
  return { testSearchEngine, fallback: createWebSearchFallback(ctx, log, service) };
}
