import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { registerEditorTools } from '../src/tools/editor.js';
import { AcfSchema } from '../src/wp/acf-schema.js';
import type { WpClient } from '../src/wp/client.js';
import { PostService } from '../src/wp/posts.js';
import { RevisionService } from '../src/wp/revisions.js';
import { SiteModel } from '../src/wp/site-model.js';
import { ACF_JSON_DIR, fakeWp, PRODUCT_TYPE, TYPES } from './helpers.js';

interface Write {
  route: string;
  body: Record<string, unknown>;
}

/** Items as WordPress returns them in edit context. */
const ITEMS: Record<string, Record<string, unknown>> = {
  'wp/v2/project/310': {
    id: 310,
    type: 'project',
    status: 'publish',
    link: 'http://aj-ua.local/project/acme/',
    slug: 'acme',
    title: { raw: 'Acme' },
    content: { raw: '' },
    excerpt: { raw: '' },
    template: '',
    featured_media: 311,
    acf: { subtitle: 'Company website', url: 'https://acme.test', info: '<p>Info</p>', images: [] },
  },
  'wp/v2/project/324': {
    id: 324,
    type: 'project',
    status: 'draft',
    link: 'http://aj-ua.local/?post_type=project&p=324',
    slug: '',
    title: { raw: 'Acme (draft copy)' },
    content: { raw: '' },
    excerpt: { raw: '' },
    template: '',
    featured_media: 311,
    acf: { subtitle: 'Company website' },
  },
};

/** Posts with categories, to compare terms by name. */
const POSTS = {
  'wp/v2/posts/10': {
    ...ITEMS['wp/v2/project/310'],
    id: 10,
    type: 'post',
    categories: [1, 2],
    tags: [],
    acf: [],
  },
  'wp/v2/posts/11': {
    ...ITEMS['wp/v2/project/310'],
    id: 11,
    type: 'post',
    status: 'pending',
    categories: [3, 2],
    tags: [],
    acf: [],
  },
  'wp/v2/categories': [
    { id: 1, name: 'News' },
    { id: 3, name: 'Q&amp;A' },
  ],
};

/** Media library items as the list endpoint returns them. */
const MEDIA = [
  {
    id: 311,
    date: '2026-03-04T10:00:00',
    title: { rendered: 'Acme &amp; Co' },
    alt_text: 'Acme home page',
    media_type: 'image',
    mime_type: 'image/png',
    source_url: 'http://aj-ua.local/wp-content/uploads/acme.png',
    post: 310,
    media_details: { width: 1200, height: 800 },
  },
  {
    id: 312,
    date: '2026-03-03T10:00:00',
    title: { rendered: 'Logo' },
    alt_text: ' ',
    media_type: 'image',
    mime_type: 'image/png',
    source_url: 'http://aj-ua.local/wp-content/uploads/logo.png',
    post: null,
    media_details: {},
  },
];

/** Single media items in edit context. */
const MEDIA_ITEMS = {
  'wp/v2/media/311': {
    ...MEDIA[0],
    title: { raw: 'acme' },
    caption: { raw: '' },
  },
  'wp/v2/media/312': {
    ...MEDIA[1],
    title: { raw: 'logo' },
    caption: { raw: 'Old caption' },
  },
  'wp/v2/media/313': {
    id: 313,
    title: { raw: 'brochure' },
    caption: { raw: '' },
    alt_text: '',
    media_type: 'file',
    mime_type: 'application/pdf',
    source_url: 'http://aj-ua.local/wp-content/uploads/brochure.pdf',
  },
};

let writes: Write[];
let calls: ReturnType<typeof fakeWp>['calls'];
let client: Client;

async function connect(hasShop = false, routes: Record<string, unknown> = {}): Promise<Client> {
  const fake = fakeWp({
    'wp/v2/types': { ...TYPES, product: PRODUCT_TYPE },
    ...ITEMS,
    ...POSTS,
    ...MEDIA_ITEMS,
    'wp/v2/media': MEDIA,
    'wp/v2/project': [],
    'wp/v2/posts': [],
    'wp/v2/pages': [],
    ...routes,
  });
  const { wp } = fake;
  calls = fake.calls;
  writes = [];
  const writer = Object.assign(Object.create(Object.getPrototypeOf(wp) as object) as object, wp, {
    post: (route: string, body: Record<string, unknown>) => {
      writes.push({ route, body });
      return Promise.resolve({
        data: {
          id: 999,
          type: route.split('/')[2] ?? 'project',
          status: body.status ?? 'draft',
          link: '',
          title: { raw: body.title ?? 'x', rendered: '' },
        },
        total: undefined,
        totalPages: undefined,
      });
    },
  }) as WpClient;

  const site = new SiteModel(writer);
  const server = new McpServer({ name: 'test', version: '0' });
  registerEditorTools(
    server,
    writer,
    site,
    new PostService(writer, site),
    new RevisionService(writer, site),
    new AcfSchema(writer, site, ACF_JSON_DIR),
    hasShop,
  );

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const mcp = new Client({ name: 'test', version: '0' });
  await mcp.connect(clientSide);
  return mcp;
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0]?.text ?? '';
  return { isError: result.isError === true, text };
}

beforeEach(async () => {
  client = await connect();
});

describe('editor tools never touch published content', () => {
  it('refuses to update a published item and suggests a draft copy', async () => {
    const result = await call('update_post', { post_type: 'project', id: 310, title: 'Changed' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('copy_from: 310');
    expect(writes).toEqual([]);
  });

  it('refuses ACF changes on a published item', async () => {
    const result = await call('update_acf_fields', { post_type: 'project', id: 310, fields: { subtitle: 'x' } });
    expect(result.isError).toBe(true);
    expect(writes).toEqual([]);
  });

  it('rejects publish as a status before anything is sent', async () => {
    const result = await call('update_post', { post_type: 'project', id: 324, status: 'publish' });
    expect(result.isError).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe('create_draft', () => {
  it('always saves as a draft', async () => {
    await call('create_draft', { post_type: 'project', title: 'New project', content_html: '<p>Body</p>' });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ route: 'wp/v2/project', body: { status: 'draft', title: 'New project' } });
  });

  it('copies a published item, including ACF, and lets given fields override', async () => {
    const result = await call('create_draft', { post_type: 'project', copy_from: 310, acf: { subtitle: 'Updated' } });
    expect(result.isError).toBe(false);
    expect(writes[0]!.body).toMatchObject({
      status: 'draft',
      title: 'Acme (draft copy)',
      featured_media: 311,
      acf: { subtitle: 'Updated', url: 'https://acme.test' },
    });
    expect(JSON.parse(result.text).copied_from).toEqual({ id: 310, url: 'http://aj-ua.local/project/acme/' });
  });

  it('rejects unknown ACF fields and lists the valid ones', async () => {
    const result = await call('create_draft', { post_type: 'project', title: 'x', acf: { not_a_field: 1 } });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Known fields: subtitle, url, info, images');
    expect(writes).toEqual([]);
  });
});

describe('create_draft from a revision', () => {
  const REVISION = {
    id: 400,
    date: '2026-10-01T09:00:00',
    author: 1,
    slug: '310-revision-v1',
    title: { raw: 'Old title' },
    content: { raw: '<p>Old</p>' },
    excerpt: { raw: 'Old excerpt' },
  };

  it('takes the text from the revision and the rest from the current item', async () => {
    client = await connect(false, { 'wp/v2/project/310/revisions/400': REVISION });
    const result = await call('create_draft', { post_type: 'project', copy_from: 310, from_revision: 400 });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      route: 'wp/v2/project',
      body: {
        status: 'draft',
        title: 'Old title (draft copy)',
        content: '<p>Old</p>',
        excerpt: 'Old excerpt',
        featured_media: 311,
        acf: { subtitle: 'Company website' },
      },
    });
    const data = JSON.parse(result.text);
    expect(data.from_revision).toEqual({ id: 400, date: '2026-10-01T09:00:00' });
    expect(data.revision_note).toContain('ACF');
  });

  it('refuses from_revision without copy_from', async () => {
    const result = await call('create_draft', { post_type: 'project', title: 'x', from_revision: 400 });
    expect(result.isError).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe('body format', () => {
  const BLOCK_BODY = '<!-- wp:paragraph -->\n<p>Body</p>\n<!-- /wp:paragraph -->';

  it('keeps plain HTML on a Classic Editor site', async () => {
    const result = await call('create_draft', { title: 'x', content_html: '<p>Body</p>' });
    expect(writes[0]!.body.content).toBe('<p>Body</p>');
    expect(JSON.parse(result.text).body_format).toBe('html');
  });

  it('saves blocks on a block editor site, and reports parts kept as Custom HTML', async () => {
    client = await connect(false, { 'wp/v2/posts': [{ content: { raw: BLOCK_BODY } }] });
    const result = await call('create_draft', { title: 'x', content_html: '<p>Body</p><video src="/v.mp4"></video>' });
    expect(writes[0]!.body.content).toContain(BLOCK_BODY);
    expect(JSON.parse(result.text)).toMatchObject({ body_format: 'blocks', custom_html_blocks: 1 });
  });

  it('never converts a copied body, even with body_format blocks', async () => {
    const source = { ...ITEMS['wp/v2/project/310'], content: { raw: '<p>Old</p>' } };
    client = await connect(false, { 'wp/v2/project/310': source });
    await call('create_draft', { post_type: 'project', copy_from: 310, body_format: 'blocks' });
    expect(writes[0]!.body.content).toBe('<p>Old</p>');
  });

  it('follows body_format in update_post, and adds nothing when the body is not sent', async () => {
    await call('update_post', { post_type: 'project', id: 324, content_html: '<p>Body</p>', body_format: 'blocks' });
    expect(writes[0]!.body).toEqual({ content: BLOCK_BODY });
    const result = await call('update_post', { post_type: 'project', id: 324, title: 'T' });
    expect(writes[1]!.body).toEqual({ title: 'T' });
    expect(JSON.parse(result.text)).not.toHaveProperty('body_format');
  });
});

describe('drafts can be edited', () => {
  it('updates a draft and moves it to pending review', async () => {
    const result = await call('update_post', { post_type: 'project', id: 324, status: 'pending', title: 'Ready' });
    expect(result.isError).toBe(false);
    expect(writes[0]).toEqual({ route: 'wp/v2/project/324', body: { title: 'Ready', status: 'pending' } });
  });

  it('updates ACF fields on a draft', async () => {
    await call('update_acf_fields', { post_type: 'project', id: 324, fields: { subtitle: 'New subtitle' } });
    expect(writes[0]).toEqual({ route: 'wp/v2/project/324', body: { acf: { subtitle: 'New subtitle' } } });
  });
});

describe('find_media', () => {
  it('searches the library and returns IDs with trimmed details', async () => {
    const result = await call('find_media', { search: 'acme', type: 'document', per_page: 5, page: 2 });
    expect(result.isError).toBe(false);
    expect(calls.at(-1)).toMatchObject({
      route: 'wp/v2/media',
      query: { search: 'acme', media_type: 'application', per_page: 5, page: 2 },
    });
    const data = JSON.parse(result.text);
    expect(data.total).toBe(2);
    expect(data.items[0]).toEqual({
      id: 311,
      title: 'Acme & Co',
      url: 'http://aj-ua.local/wp-content/uploads/acme.png',
      mime_type: 'image/png',
      alt_text: 'Acme home page',
      width: 1200,
      height: 800,
      uploaded: '2026-03-04',
      attached_to: 310,
      edit_url: 'http://aj-ua.local/wp-admin/post.php?post=311&action=edit',
    });
    expect(data.items[1]).not.toHaveProperty('width');
    expect(data.items[1]).not.toHaveProperty('attached_to');
    expect(writes).toEqual([]);
  });

  it('lists only images without alt text, treating blank alt text as missing', async () => {
    const result = await call('find_media', { missing_alt: true });
    expect(calls.at(-1)!.query).toMatchObject({ media_type: 'image', per_page: 100 });
    const data = JSON.parse(result.text) as { items: { id: number }[] };
    expect(data).toMatchObject({ missing_alt_count: 1, images_checked: 2, images_total: 2 });
    expect(data.items.map((item) => item.id)).toEqual([312]);
  });

  it('refuses missing_alt for other file types', async () => {
    const result = await call('find_media', { missing_alt: true, type: 'video' });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('update_media', () => {
  it('fills blank alt text and sends only the given field', async () => {
    const result = await call('update_media', { id: 312, alt_text: ' Company logo ' });
    expect(result.isError).toBe(false);
    expect(writes).toEqual([{ route: 'wp/v2/media/312', body: { alt_text: 'Company logo' } }]);
    expect(JSON.parse(result.text).changed).toEqual({ alt_text: { before: '', after: 'Company logo' } });
  });

  it('keeps existing text without overwrite, even when another field is empty', async () => {
    const result = await call('update_media', { id: 311, alt_text: 'New alt', caption: 'New caption' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('alt_text "Acme home page"');
    expect(writes).toEqual([]);
  });

  it('replaces existing text with overwrite and returns the old values', async () => {
    const result = await call('update_media', { id: 312, caption: 'New caption', title: 'Logo', overwrite: true });
    expect(writes).toEqual([{ route: 'wp/v2/media/312', body: { caption: 'New caption', title: 'Logo' } }]);
    expect(JSON.parse(result.text).changed).toEqual({
      caption: { before: 'Old caption', after: 'New caption' },
      title: { before: 'logo', after: 'Logo' },
    });
  });

  it('writes nothing when the values are already set', async () => {
    const result = await call('update_media', { id: 311, alt_text: 'Acme home page' });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text).changed).toEqual({});
    expect(writes).toEqual([]);
  });

  it.each([
    ['alt text on a PDF', { id: 313, alt_text: 'Brochure' }],
    ['blank alt text', { id: 312, alt_text: ' ', overwrite: true }],
    ['a call without fields', { id: 312 }],
  ])('refuses %s', async (_label, args) => {
    expect((await call('update_media', args)).isError).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe('compare_draft', () => {
  it('lists changed fields with the original as "before", and writes nothing', async () => {
    const result = await call('compare_draft', { post_type: 'project', draft_id: 324, original_id: 310 });
    expect(result.isError).toBe(false);
    const data = JSON.parse(result.text);
    expect(data).toMatchObject({ draft: { id: 324, status: 'draft' }, original: { id: 310, status: 'publish' } });
    expect(data.changes).toEqual([
      { field: 'title', change: 'changed', before: 'Acme', after: 'Acme (draft copy)' },
      { field: 'acf.url', change: 'changed', before: 'https://acme.test', after: '' },
      { field: 'acf.info', change: 'changed', removed_text: ['Info'], added_text: [] },
    ]);
    expect(data.change_count).toBe(3);
    expect(writes).toEqual([]);
  });

  it('names the terms that were added and removed', async () => {
    const result = await call('compare_draft', { draft_id: 11, original_id: 10 });
    expect(JSON.parse(result.text).changes).toEqual([
      { field: 'terms.category', change: 'changed', removed_text: ['News'], added_text: ['Q&A'] },
    ]);
  });

  it.each([
    ['swapped IDs', { draft_id: 310, original_id: 324 }, 'swapped'],
    ['the same item twice', { draft_id: 324, original_id: 324 }, 'same item'],
  ])('refuses %s', async (_label, ids, message) => {
    const result = await call('compare_draft', { post_type: 'project', ...ids });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
  });
});

describe('WooCommerce products', () => {
  const draft = { post_type: 'product', title: 'Mug' };

  it('says that shop data is not part of a product draft', async () => {
    client = await connect(true);
    expect(JSON.parse((await call('create_draft', draft)).text).product_note).toContain('Prices, stock');
    expect(JSON.parse((await call('create_draft', { ...draft, post_type: 'project' })).text)).not.toHaveProperty(
      'product_note',
    );
  });

  it('adds no note for a "product" post type without WooCommerce', async () => {
    expect(JSON.parse((await call('create_draft', draft)).text)).not.toHaveProperty('product_note');
  });
});
