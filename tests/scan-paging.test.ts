import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { registerAuditTools } from '../src/tools/audit.js';
import { registerSeoTools } from '../src/tools/seo.js';
import { WpApiError } from '../src/wp/client.js';
import { detectFeatures } from '../src/wp/features.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

interface ScanResult {
  scanned: Record<string, unknown>;
  no_more_items?: string[];
  items: { id: number }[];
}

const PROJECT = {
  id: 310,
  type: 'project',
  status: 'publish',
  link: 'http://aj-ua.local/project/acme/',
  modified: '2026-03-04T10:00:00',
  title: { rendered: 'Acme' },
  featured_media: 0,
  yoast_head_json: { title: 'Acme' },
};

function pastLastPage(): never {
  throw new WpApiError('The page number requested is larger.', 400, 'rest_post_invalid_page_number');
}

/** Only projects have a second page, unless a route is overridden. */
async function call(
  name: string,
  args: Record<string, unknown>,
  routes: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
  const { wp } = fakeWp({
    'wp/v2/posts': [],
    'wp/v2/pages': pastLastPage,
    'wp/v2/project': [PROJECT],
    ...routes,
  });
  const site = new SiteModel(wp);
  const server = new McpServer({ name: 'test', version: '0' });
  registerAuditTools(server, wp, site, detectFeatures(['yoast/v1']));
  registerSeoTools(server, wp, site);

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: (result.content as { text: string }[])[0]?.text ?? '' };
}

describe.each(['content_audit', 'find_seo_issues'])('%s paging', (tool) => {
  it('keeps scanning when some post types have no such page', async () => {
    const result = await call(tool, { page: 2 });
    expect(result.isError).toBe(false);
    const data = JSON.parse(result.text) as ScanResult;
    expect(data.no_more_items).toEqual(['page']);
    expect(data.scanned).not.toHaveProperty('page');
    expect(data.items.map((item) => item.id)).toEqual([310]);
  });

  it('says so when a single post type has no such page', async () => {
    const result = await call(tool, { post_type: 'page', page: 2 });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ no_more_items: ['page'], scanned: {}, items: [] });
  });

  it('still reports other WordPress errors', async () => {
    const forbidden = (): never => {
      throw new WpApiError('Sorry, you are not allowed.', 403, 'rest_forbidden');
    };
    const result = await call(tool, { page: 2 }, { 'wp/v2/pages': forbidden });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('rest_forbidden');
  });
});
