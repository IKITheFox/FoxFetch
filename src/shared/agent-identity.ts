export const AGENT_GLOBAL_KEY = '__foxfetchMediaAgentV6__';
declare const __FOXFETCH_AGENT_BUILD_ID__: string;
// Direct unit/module fixtures have no bundler define. Installed builds always
// receive the source fingerprint from the shared WXT configuration.
export const AGENT_BUILD_ID = typeof __FOXFETCH_AGENT_BUILD_ID__ === 'string'
  ? __FOXFETCH_AGENT_BUILD_ID__
  : 'foxfetch-media-agent-unbundled-source';
