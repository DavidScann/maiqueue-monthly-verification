/**
 * Shared plugin registry — single source of truth for all plugin metadata.
 *
 * Consumed by both `packages/demo` and `app/mobile`.
 */

export interface PluginMetadata {
  /** Unique plugin identifier (used as filename and route param) */
  id: string;
  /** Display name */
  name: string;
  /** User-facing description */
  description: string;
  /** Emoji logo */
  logo: string;
  /** Label shown above the key result value (e.g. "Top Artist") */
  resultLabel: string;
  /** Accent colour for UI theming */
  accentColor: string;
  /** Which platforms include this plugin */
  platforms: ('demo' | 'mobile')[];
  /**
   * Marks a work-in-progress / experimental plugin. On mobile it is only listed
   * while the app's Debug mode is enabled; on the demo it is shown with a "WIP"
   * badge.
   */
  debug?: boolean;
  /** Plugin config (mirrors the plugin's internal `config` object) */
  pluginConfig: {
    name: string;
    description: string;
    requests: {
      method: string;
      host: string;
      pathname: string;
    }[];
    urls: string[];
    oauthHosts?: string[];
  };
}

export const PLUGIN_REGISTRY: PluginMetadata[] = [];

for (const game of [
  { id: 'maimai', name: 'maimai DX NET', host: 'maimaidx-eng.com', prefix: 'maimai-mobile', color: '#e35d6a', logo: '🎧' },
  { id: 'chunithm', name: 'CHUNITHM-NET', host: 'chunithm-net-eng.com', prefix: 'mobile', color: '#4f8fd9', logo: '🎮' },
]) {
  PLUGIN_REGISTRY.push({
    id: game.id, name: game.name,
    description: 'Prove your game account and a selected play record with the local verifier.',
    logo: game.logo, resultLabel: 'Verified game data', accentColor: game.color,
    platforms: ['mobile'],
    pluginConfig: {
      name: `${game.name} Prover`,
      description: 'Sign in, open a play detail, and approve the game fields to reveal. Session cookies stay private.',
      requests: [{ method: 'GET', host: game.host, pathname: `/${game.prefix}/*` }],
      urls: [`https://${game.host}/${game.prefix}/*`],
    },
  });
}

export function getPluginById(id: string): PluginMetadata | undefined {
  return PLUGIN_REGISTRY.find((p) => p.id === id);
}

export function getPluginsForPlatform(platform: 'demo' | 'mobile'): PluginMetadata[] {
  return PLUGIN_REGISTRY.filter((p) => p.platforms.includes(platform));
}
