import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServerFactory } from '../src/server.js';
import { PRODUCT_TYPE, TAXONOMIES, TYPES, testConfig } from './helpers.js';

const EDITOR = {
  id: 3,
  name: 'MCP Editor',
  roles: ['editor'],
  capabilities: { edit_posts: true, edit_pages: true, upload_files: true },
};

let authHeaders: (string | undefined)[];

/** Answers the startup requests createServerFactory makes, by URL path. */
function stubWordPress(namespaces: string[], types: Record<string, unknown> = TYPES): void {
  authHeaders = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL, init: RequestInit = {}) => {
      authHeaders.push((init.headers as Record<string, string> | undefined)?.Authorization);
      const path = new URL(String(input)).pathname;
      const body: Record<string, unknown> = {
        '/wp-json/': { name: 'AJ Digital Solutions', namespaces },
        '/wp-json/wp/v2/types': types,
        '/wp-json/wp/v2/taxonomies': TAXONOMIES,
        '/wp-json/wp/v2/users/me': EDITOR,
      };
      const data = body[path];
      return Promise.resolve(
        new Response(JSON.stringify(data ?? { code: 'rest_no_route' }), {
          status: data ? 200 : 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }),
  );
}

async function capabilities(env: Record<string, string>): Promise<{ tools: string[]; prompts: string[] }> {
  const createMcpServer = await createServerFactory(testConfig(env));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  const prompts = (await client.listPrompts()).prompts.map((prompt) => prompt.name);
  await client.close();
  return { tools, prompts };
}

const CREDENTIALS = { WP_USER: 'mcp-editor', WP_APP_PASSWORD: 'abcd efgh' };
const WRITE_TOOLS = [
  'create_draft',
  'update_post',
  'update_acf_fields',
  'upload_media',
  'update_media',
  'edit_draft_text',
];
const DEV_TOOLS = ['describe_content_model', 'generate_ts_types', 'sample_payload'];

beforeEach(() => {
  stubWordPress(['wp/v2', 'yoast/v1']);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('check_frontend', () => {
  const FRONTEND = { FRONTEND_URL: 'https://front.test' };

  it.each(['editor', 'dev'])('is in the %s profile when the site has a frontend', async (profile) => {
    const env = { MCP_PROFILE: profile, ...CREDENTIALS };
    expect((await capabilities({ ...env, ...FRONTEND })).tools).toContain('check_frontend');
    expect((await capabilities(env)).tools).not.toContain('check_frontend');
  });

  it('is not in the public profile', async () => {
    expect((await capabilities({ MCP_PROFILE: 'public', ...FRONTEND })).tools).not.toContain('check_frontend');
  });
});

describe('profiles', () => {
  it('public: read tools only, and never signs in even with credentials set', async () => {
    const { tools, prompts } = await capabilities({ MCP_PROFILE: 'public', ...CREDENTIALS });
    expect(tools).toEqual(expect.arrayContaining(['search_content', 'get_post', 'list_projects', 'get_project']));
    for (const tool of [
      ...WRITE_TOOLS,
      ...DEV_TOOLS,
      'content_audit',
      'list_drafts',
      'find_media',
      'compare_draft',
      'list_revisions',
      'compare_revision',
      'check_links',
      'suggest_links',
      'get_stored_html',
    ]) {
      expect(tools).not.toContain(tool);
    }
    expect(prompts.sort()).toEqual(['answer_visitor_question', 'seo_review']);
    expect(authHeaders.every((header) => header === undefined)).toBe(true);
  });

  it('editor: adds draft-only editing tools and editor prompts, without menus for an Editor', async () => {
    const { tools, prompts } = await capabilities({ MCP_PROFILE: 'editor', ...CREDENTIALS });
    expect(tools).toEqual(
      expect.arrayContaining([
        ...WRITE_TOOLS,
        'content_audit',
        'list_drafts',
        'find_media',
        'compare_draft',
        'list_revisions',
        'compare_revision',
        'check_links',
        'suggest_links',
        'get_stored_html',
      ]),
    );
    expect(tools).not.toContain('get_menu');
    expect(prompts).toEqual(expect.arrayContaining(['write_blog_draft', 'weekly_content_report']));
  });

  it('dev: adds developer tools but no editing tools', async () => {
    const { tools } = await capabilities({ MCP_PROFILE: 'dev', ...CREDENTIALS });
    expect(tools).toEqual(expect.arrayContaining(DEV_TOOLS));
    expect(tools).not.toContain('find_media');
    expect(tools).not.toContain('compare_draft');
    expect(tools).not.toContain('list_revisions');
    expect(tools).not.toContain('compare_revision');
    expect(tools).not.toContain('check_links');
    expect(tools).not.toContain('suggest_links');
    expect(tools).not.toContain('get_stored_html');
    for (const tool of WRITE_TOOLS) {
      expect(tools).not.toContain(tool);
    }
  });

  it('editor without credentials fails at startup', async () => {
    await expect(createServerFactory(testConfig({ MCP_PROFILE: 'editor' }))).rejects.toThrow(/needs WP_USER/);
  });
});

describe('optional tools', () => {
  it('leaves out SEO tools when Yoast is not installed', async () => {
    stubWordPress(['wp/v2']);
    const { tools, prompts } = await capabilities({});
    expect(tools).not.toContain('get_seo_meta');
    expect(prompts).not.toContain('seo_review');
  });

  it('offers one set of product tools with WooCommerce, even when CPT tools are off', async () => {
    const types = { ...TYPES, product: PRODUCT_TYPE };
    stubWordPress(['wp/v2', 'wc/store/v1'], types);
    const count = (tools: string[]): number =>
      tools.filter((tool) => /^(list_products|get_product)$/.test(tool)).length;
    expect(count((await capabilities({ MCP_PROFILE: 'public' })).tools)).toBe(2);
    expect(count((await capabilities({ MCP_CPTS: 'none' })).tools)).toBe(2);
    stubWordPress(['wp/v2']);
    expect(count((await capabilities({})).tools)).toBe(0);
  });

  it('names CPT tools from MCP_CPTS, or leaves them out', async () => {
    const custom = await capabilities({
      MCP_CPTS: '[{"postType":"project","singular":"work_item","plural":"portfolio"}]',
    });
    expect(custom.tools).toEqual(expect.arrayContaining(['list_portfolio', 'get_work_item']));
    const none = await capabilities({ MCP_CPTS: 'none' });
    expect(none.tools).not.toContain('list_projects');
  });
});
