import { HostMcpService as HostMcpServiceCore, type McpServiceOptions } from './service-core.ts';
import { createTransportForConfig, type McpRemoteNetwork } from './probe.ts';

export { createWebSearchToolRegistry, type McpServiceOptions, type WebSearchRegistryOptions, type WebSearchToolDb, type WebSearchToolLog } from './service-core.ts';

export class HostMcpService extends HostMcpServiceCore {
  constructor(options: McpServiceOptions, network?: McpRemoteNetwork) {
    super(options, (config, log) => createTransportForConfig(config, log, network));
  }
}
