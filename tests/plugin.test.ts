import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

interface Plugin {
  readonly name: string;
  readonly version: string;
  readonly mcpServers: {
    readonly wordpress: { readonly args: readonly string[]; readonly env: Record<string, string> };
  };
  readonly userConfig: Record<
    string,
    {
      readonly required?: boolean;
      readonly sensitive?: boolean;
      readonly default?: string;
      readonly options?: readonly string[];
    }
  >;
}
interface Marketplace {
  readonly plugins: readonly { readonly name: string; readonly source: { readonly package: string } }[];
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as T;
const plugin = readJson<Plugin>('../.claude-plugin/plugin.json');
const marketplace = readJson<Marketplace>('../.claude-plugin/marketplace.json');
const npmPackage = readJson<{ name: string; version: string; files: string[] }>('../package.json');
const desktop = readJson<{ server: { mcp_config: { env: Record<string, string> } } }>('../mcpb/manifest.json');
const { args, env } = plugin.mcpServers.wordpress;

describe('Claude Code plugin', () => {
  it('runs the server version it ships with', () => {
    expect(plugin.version).toBe(npmPackage.version);
    expect(args).toEqual(['-y', `${npmPackage.name}@${npmPackage.version}`]);
  });

  it('has the same settings as the Claude Desktop extension', () => {
    expect(env).toEqual(desktop.server.mcp_config.env);
    expect(Object.values(env).sort()).toEqual(
      Object.keys(plugin.userConfig)
        .map((key) => `\${user_config.${key}}`)
        .sort(),
    );
  });

  it('needs only the site address, and masks the password', () => {
    const required = Object.entries(plugin.userConfig).filter(([, option]) => option.required);
    expect(required.map(([key]) => key)).toEqual(['wp_url']);
    expect(plugin.userConfig.wp_app_password!.sensitive).toBe(true);
  });

  it('offers only access levels the server accepts', () => {
    const profiles = plugin.userConfig.profile!.options!;
    expect(profiles).toContain(plugin.userConfig.profile!.default);
    for (const profile of profiles) {
      expect(loadConfig({ WP_URL: 'https://aj-ua.com', MCP_PROFILE: profile }).profile).toBe(profile);
    }
  });

  it('is installed from the npm package, which includes the manifest and the skill', () => {
    expect(marketplace.plugins).toHaveLength(1);
    expect(marketplace.plugins[0]).toMatchObject({ name: plugin.name, source: { package: npmPackage.name } });
    expect(npmPackage.files).toEqual(expect.arrayContaining(['.claude-plugin/plugin.json', 'skills']));
  });
});
