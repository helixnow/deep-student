/** Catalog templates are fresh on every call. Protocol normalization mutates only the supplied row. */
export { loadAllBuiltins } from './src/config_builtins.ts';
export { normalizeVendorProtocolConfig, normalizeModelProfileProtocolConfig } from './src/protocol.ts';
