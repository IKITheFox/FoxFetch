import { resolve } from 'node:path';
import { defineConfig } from 'wxt';
import { computeAgentBuildId } from './scripts/agent-build-identity';
import { privateMainProofCompletion } from './scripts/private-main-proof-plugin';
import { orderBilibiliStaticOwnerScripts } from './scripts/bilibili-static-order';
import { CACHE_WORKER_PATH, MERGE_WORKER_PATH } from './src/shared/constants';

const agentBuildId = computeAgentBuildId(import.meta.dirname);
const mediaWorkers = [
  {
    host: 'cache-host',
    name: 'cache.worker-entry',
    path: CACHE_WORKER_PATH,
    source: 'src/entrypoints/cache-host/cache.worker.ts',
  },
  {
    host: 'offscreen',
    name: 'merge.worker-entry',
    path: MERGE_WORKER_PATH,
    source: 'src/entrypoints/job/merge.worker.ts',
  },
];

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  hooks: {
    'build:manifestGenerated': (_wxt, manifest) => orderBilibiliStaticOwnerScripts(manifest),
    'vite:build:extendConfig': (entries, config) => {
      const workers = mediaWorkers.filter(({ host }) => entries.some(({ name }) => name === host));
      if (!workers.length) return;
      // Both extension pages and their module workers share this build graph.
      // Each page still starts its own worker for the original protocol.
      const rollup = config.build?.rollupOptions;
      const input = rollup?.input;
      const output = rollup?.output;
      if (!rollup || typeof input !== 'object' || !input || Array.isArray(input) || !output || Array.isArray(output)) {
        throw new Error('Media worker entries require named inputs and an output for the extension pages.');
      }
      const originalNames = output.entryFileNames;
      const paths = new Map(workers.map(({ name, path }) => [name, path]));
      rollup.input = {
        ...input,
        ...Object.fromEntries(workers.map(({ name, source }) => [name, resolve(import.meta.dirname, source)])),
      };
      output.entryFileNames = (entry) =>
        paths.get(entry.name) ??
        (typeof originalNames === 'function' ? originalNames(entry) : originalNames ?? '[name].js');
    },
  },
  vite: () => ({
    define: { __FOXFETCH_AGENT_BUILD_ID__: JSON.stringify(agentBuildId) },
    plugins: [
      privateMainProofCompletion({
        ...(process.env.FOXFETCH_MAIN_PROOF_AUDIT_DIR
          ? { auditDirectory: process.env.FOXFETCH_MAIN_PROOF_AUDIT_DIR }
          : {}),
      }),
    ],
    // Chrome cannot reliably reuse extension preloads across execution worlds.
    // Keep normal module imports, but omit HTML and dynamic-import preload hints.
    build: { modulePreload: false },
  }),
  manifest: {
    version_name: '1.0.3 Beta',
    name: '__MSG_extensionName__',
    description: '__MSG_extensionDescription__',
    default_locale: 'zh_CN',
    minimum_chrome_version: '120',
    incognito: 'not_allowed',
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; worker-src 'self'",
    },
    permissions: [
      'activeTab',
      'tabs',
      'scripting',
      'storage',
      'downloads',
      'offscreen',
      'unlimitedStorage',
      'sidePanel',
      'declarativeNetRequestWithHostAccess',
    ],
    host_permissions: [
      'https://bilibili.com/*',
      'https://*.bilibili.com/*',
      'https://youtube.com/*',
      'https://*.youtube.com/*',
      'https://youtube-nocookie.com/*',
      'https://*.youtube-nocookie.com/*',
    ],
    optional_permissions: ['webRequest'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    web_accessible_resources: [
      {
        resources: [
          'cache-host.html',
          'settings-float.html',
          'icons/icon-48.png',
          'icons/foxfetch.svg',
          'icons/foxfetch-dark.svg',
        ],
        matches: ['http://*/*', 'https://*/*'],
      },
    ],
    action: {
      default_title: '__MSG_extensionName__',
      default_icon: {
        16: 'icons/icon-16.png',
        32: 'icons/icon-32.png',
      },
    },
    icons: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png',
    },
    commands: {
      'increase-rate': {
        suggested_key: { default: 'Alt+Shift+Period' },
        description: '__MSG_commandIncreaseRate__',
      },
      'decrease-rate': {
        suggested_key: { default: 'Alt+Shift+Comma' },
        description: '__MSG_commandDecreaseRate__',
      },
      'reset-rate': {
        suggested_key: { default: 'Alt+Shift+0' },
        description: '__MSG_commandResetRate__',
      },
      'toggle-controller': {
        suggested_key: { default: 'Alt+Shift+M' },
        description: '__MSG_commandToggleController__',
      },
    },
  },
});
