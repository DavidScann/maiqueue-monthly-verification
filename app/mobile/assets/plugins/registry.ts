import { getPluginsForPlatform, type PluginMetadata } from '@tlsn/plugins';
import type { PluginConfig } from '../../lib/MobilePluginHost';

export interface PluginEntry {
  id: string;
  name: string;
  description: string;
  logo: string;
  /** Label shown above the key result value (e.g. "Top Artist") */
  resultLabel: string;
  /** Accent colour for the result header gradient */
  accentColor: string;
  /** Only listed while the app's Debug mode is enabled. */
  debug: boolean;
  pluginConfig: PluginConfig;
  getPluginCode: () => string;
  /** GitHub URL pointing at the plugin's source on `main`. */
  sourceUrl?: string;
}

// Static require map — Metro needs static require() calls for bundling.
// These reference the auto-generated string exports from @tlsn/plugins/mobile/*.
// Run `npm run build:plugins` to generate these files.
const CODE_MAP: Record<string, () => string> = {
  maimai: () => require('@tlsn/plugins/mobile/maimai.js').MAIMAI_PLUGIN_CODE,
  chunithm: () => require('@tlsn/plugins/mobile/chunithm.js').CHUNITHM_PLUGIN_CODE,
};

const DEFAULT_VERIFIER_URL = 'http://127.0.0.1:7047';

const SOURCE_BASE = 'https://github.com/DavidScann/maiqueue-monthly-verification/blob/main/packages/plugins/src';

function toPluginEntry(meta: PluginMetadata, verifierUrl: string): PluginEntry {
  return {
    id: meta.id,
    name: meta.name,
    description: meta.description,
    logo: meta.logo,
    resultLabel: meta.resultLabel,
    accentColor: meta.accentColor,
    debug: meta.debug ?? false,
    pluginConfig: {
      name: meta.pluginConfig.name,
      description: meta.pluginConfig.description,
      requests: meta.pluginConfig.requests.map((r) => ({
        ...r,
        verifierUrl,
      })),
      urls: meta.pluginConfig.urls,
      oauthHosts: meta.pluginConfig.oauthHosts,
    },
    getPluginCode: CODE_MAP[meta.id] || (() => ''),
    sourceUrl: `${SOURCE_BASE}/${meta.id}.plugin.ts`,
  };
}

export function getPluginRegistry(verifierUrl?: string): PluginEntry[] {
  const url = verifierUrl || DEFAULT_VERIFIER_URL;
  return getPluginsForPlatform('mobile').map((m) => toPluginEntry(m, url));
}

export function getPluginById(id: string, verifierUrl?: string): PluginEntry | undefined {
  return getPluginRegistry(verifierUrl).find((p) => p.id === id);
}

/** @deprecated Use getPluginRegistry(verifierUrl) instead */
export const PLUGIN_REGISTRY: PluginEntry[] = getPluginRegistry();
