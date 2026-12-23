import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerContentResources } from '../src/resources/content.js';
import { PostService } from '../src/wp/posts.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

function item(id: number, type: string, slug: string): Record<string, unknown> {
  return {
    id,
    type,
    slug,
    status: 'publish',
    link: `http://aj-ua.local/${slug}/`,
    date: '2026-03-04T10:00:00',
    modified: '2026-03-04T10:00:00',
    title: { rendered: slug },
    excerpt: { rendered: '' },
  };
}

const ROUTES = {
  'wp/v2/posts': [item(10, 'post', 'news')],
  'wp/v2/pages': [item(2, 'page', 'about')],
  'wp/v2/project': [item(310, 'project', 'acme')],
};

function fail(message: string): () => never {
  return () => {
    throw new Error(message);
  };
}

/** Lists resources the way a client does right after connecting. */
async function resourceUris(routes: Record<string, unknown>): Promise<string[]> {
  const { wp } = fakeWp(routes);
  const site = new SiteModel(wp);
  const server = new McpServer({ name: 'test', version: '0' });
  registerContentResources(server, site, new PostService(wp, site));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  const { resources } = await client.listResources();
  await client.close();
  return resources.map((resource) => resource.uri).sort();
}

describe('resource listing', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists posts, custom posts, and pages', async () => {
    expect(await resourceUris(ROUTES)).toEqual(['wp://page/about', 'wp://post/post/10', 'wp://post/project/310']);
    expect(log).not.toHaveBeenCalled();
  });

  it('leaves out a post type the site refuses to list, and says so in the log', async () => {
    const uris = await resourceUris({ ...ROUTES, 'wp/v2/project': fail('Sorry, you are not allowed to do that.') });
    expect(uris).toEqual(['wp://page/about', 'wp://post/post/10']);
    expect(log.mock.calls).toEqual([
      ['Left post type "project" out of the resource list: Sorry, you are not allowed to do that.'],
    ]);
  });

  it('still lists posts when pages fail', async () => {
    const uris = await resourceUris({ ...ROUTES, 'wp/v2/pages': fail('HTTP 500') });
    expect(uris).toEqual(['wp://post/post/10', 'wp://post/project/310']);
  });

  it('returns an empty list when the site cannot be reached', async () => {
    expect(await resourceUris({ 'wp/v2/types': fail('HTTP 404') })).toEqual([]);
    expect(log).toHaveBeenCalledTimes(2);
  });
});
