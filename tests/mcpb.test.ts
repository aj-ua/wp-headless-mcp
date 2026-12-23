import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

interface Option {
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly required: boolean;
  readonly default?: string;
  readonly sensitive?: boolean;
}
interface Manifest {
  readonly name: string;
  readonly version?: string;
  readonly icon: string;
  readonly server: { readonly entry_point: string; readonly mcp_config: { readonly env: Record<string, string> } };
  readonly user_config: Record<string, Option>;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as T;
const manifest = readJson<Manifest>('../mcpb/manifest.json');
const server = readJson<{ packages: { environmentVariables: { name: string }[] }[] }>('../server.json');

/** Fills in the form as Claude Desktop does: defaults first, then what the user typed. */
function env(typed: Record<string, string>, defaults = true): Record<string, string> {
  return Object.fromEntries(
    Object.entries(manifest.server.mcp_config.env).map(([name, value]) => [
      name,
      value.replace(/\$\{user_config\.(\w+)\}/g, (placeholder, key: string) => {
        const fallback = defaults ? manifest.user_config[key]!.default : undefined;
        return typed[key] ?? fallback ?? placeholder;
      }),
    ]),
  );
}

describe('Claude Desktop extension', () => {
  it('passes every form field to a setting the server has', () => {
    const { env: settings } = manifest.server.mcp_config;
    const known = server.packages[0]!.environmentVariables.map((variable) => variable.name);
    expect(known).toEqual(expect.arrayContaining(Object.keys(settings)));
    expect(Object.values(settings).sort()).toEqual(
      Object.keys(manifest.user_config)
        .map((key) => `\${user_config.${key}}`)
        .sort(),
    );
  });

  it('needs only the site address, and masks the password', () => {
    const required = Object.entries(manifest.user_config).filter(([, option]) => option.required);
    expect(required.map(([key]) => key)).toEqual(['wp_url']);
    expect(manifest.user_config.wp_app_password!.sensitive).toBe(true);
  });

  it.each([
    ['with the form defaults', true],
    ['when the app leaves placeholders in place', false],
  ])('starts as public with blank optional fields %s', (_label, defaults) => {
    expect(loadConfig(env({ wp_url: 'https://aj-ua.com/' }, defaults))).toMatchObject({
      wpUrl: 'https://aj-ua.com',
      profile: 'public',
      wpUser: undefined,
      wpAppPassword: undefined,
      acfJsonPath: undefined,
    });
  });

  it('has a square 512 px PNG icon', () => {
    const icon = readFileSync(new URL(`../mcpb/${manifest.icon}`, import.meta.url));
    expect(icon.subarray(1, 4).toString()).toBe('PNG');
    expect([icon.readUInt32BE(16), icon.readUInt32BE(20)]).toEqual([512, 512]);
  });

  it('takes its version from package.json when it is built', () => {
    expect(manifest).not.toHaveProperty('version');
  });
});
