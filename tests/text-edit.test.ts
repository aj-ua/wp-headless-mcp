import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { registerTextEditTools } from '../src/tools/text-edit.js';
import type { WpClient } from '../src/wp/client.js';
import { PostService } from '../src/wp/posts.js';
import { SiteModel } from '../src/wp/site-model.js';
import { applyEdits, changesBlockStructure, fieldUpdate, readField, textFields } from '../src/wp/text-edit.js';
import { fakeWp } from './helpers.js';

const BLOCKS =
  '<!-- wp:heading {"level":2} -->\n<h2 class="wp-block-heading">Our work</h2>\n<!-- /wp:heading -->\n\n' +
  '<!-- wp:paragraph -->\n<p>We build <strong>fast</strong> sites.</p>\n<!-- /wp:paragraph -->';

describe('applyEdits', () => {
  it('changes only the found text and shows it in context', () => {
    const { text, applied } = applyEdits(BLOCKS, [
      { find: 'Our work', replace: 'Projects' },
      { find: '<strong>fast</strong>', replace: '<em>quick</em>' },
    ]);
    expect(text).toBe(BLOCKS.replace('Our work', 'Projects').replace('<strong>fast</strong>', '<em>quick</em>'));
    expect(applied[0]!.before).toContain('>Our work</h2>');
    expect(applied[0]!.after).toContain('>Projects</h2>');
    expect(changesBlockStructure(BLOCKS, text)).toBe(false);
  });

  it('treats $ and other special characters as plain text', () => {
    expect(applyEdits('Price: (10.00)', [{ find: '(10.00)', replace: "$& $1 $'" }]).text).toBe("Price: $& $1 $'");
  });

  it('refuses text that is missing or not unique, and says how to continue', () => {
    expect(() => applyEdits('a b a', [{ find: 'a', replace: 'x' }])).toThrow('appears 2 times');
    expect(() => applyEdits('abc', [{ find: 'z', replace: 'x' }])).toThrow('Read the current text');
    expect(() => applyEdits(BLOCKS, [{ find: 'We build fast sites', replace: 'x' }])).toThrow('tags or entities');
    expect(() => applyEdits('abc', [{ find: 'a', replace: 'a' }])).toThrow('the same');
  });

  it('replaces every match with replaceAll', () => {
    const { text, applied } = applyEdits('a b a', [{ find: 'a', replace: 'x', replaceAll: true }]);
    expect(text).toBe('x b x');
    expect(applied[0]!.replaced).toBe(2);
  });

  it('matches across Windows line endings and keeps them', () => {
    expect(applyEdits('One\r\n\r\nTwo', [{ find: 'One\n\nTwo', replace: 'One\n\n2' }]).text).toBe('One\r\n\r\n2');
  });

  it('refuses to change block markers, and notices changed block structure', () => {
    expect(() => applyEdits(BLOCKS, [{ find: '{"level":2}', replace: '{"level":3}' }])).toThrow('block editor markers');
    expect(() => applyEdits(BLOCKS, [{ find: '<!-- /wp:heading -->', replace: '' }])).toThrow('block editor markers');
    expect(changesBlockStructure(BLOCKS, BLOCKS.replaceAll('h2', 'h3'))).toBe(true);
    expect(changesBlockStructure('<h2>A</h2>', '<h3>A</h3>')).toBe(false);
  });
});

describe('fields', () => {
  const post = {
    content: '',
    excerpt: 'Short',
    acf: {
      info: '<p>Info</p>',
      logo: 5,
      images: [
        { image: 1, desc: 'a' },
        { image: 2, desc: 'b' },
      ],
    },
  };

  it('lists text fields and reads them by path', () => {
    expect(textFields(post).map((item) => item.field)).toEqual([
      'excerpt',
      'acf.info',
      'acf.images[0].desc',
      'acf.images[1].desc',
    ]);
    expect(readField(post, 'acf.images[1].desc')).toBe('b');
    expect(readField(post, 'content')).toBe('');
  });

  it.each(['acf.nope', 'acf.logo', 'acf.images[9].desc', 'title', 'acf', 'acf.__proto__', 'acf.info.length'])(
    'rejects %s and lists the valid fields',
    (field) => expect(() => readField(post, field)).toThrow('Text fields: excerpt, acf.info'),
  );

  it('saves a repeater whole, changing only one cell and not the source', () => {
    expect(fieldUpdate(post, 'acf.images[1].desc', 'B')).toEqual({
      acf: {
        images: [
          { image: 1, desc: 'a' },
          { image: 2, desc: 'B' },
        ],
      },
    });
    expect(post.acf.images[1]!.desc).toBe('b');
    expect(fieldUpdate(post, 'excerpt', 'New')).toEqual({ excerpt: 'New' });
  });
});

describe('edit_draft_text and get_stored_html', () => {
  interface Setup {
    call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
    writes: { route: string; body: Record<string, unknown> }[];
  }

  /** Cached reads of the item fail, so the tools must read it fresh. `strip` mimics WordPress removing HTML on save. */
  async function setup(status = 'draft', strip = (html: string): string => html): Promise<Setup> {
    const item = {
      id: 10,
      type: 'post',
      status,
      link: 'http://aj-ua.local/?p=10',
      title: { raw: 'Draft', rendered: 'Draft' },
      content: { raw: BLOCKS },
      excerpt: { raw: '' },
      acf: [],
    };
    const { wp } = fakeWp({ 'wp/v2/posts/10': () => item });
    const writes: Setup['writes'] = [];
    const writer = Object.assign(wp, {
      get: (route: string, query: Record<string, string>) =>
        route === 'wp/v2/posts/10'
          ? Promise.reject(new Error('read from the cache before a write'))
          : wp.getFresh(route, query),
      post: (route: string, body: Record<string, unknown>) => {
        writes.push({ route, body });
        item.content = { raw: strip(String(body.content)) };
        return Promise.resolve({ data: item, total: undefined, totalPages: undefined });
      },
    }) as WpClient;
    const site = new SiteModel(writer);
    const server = new McpServer({ name: 'test', version: '0' });
    registerTextEditTools(server, writer, site, new PostService(writer, site));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    return {
      writes,
      call: async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        return { isError: result.isError === true, text: (result.content as { text: string }[])[0]?.text ?? '' };
      },
    };
  }

  it('saves only the edited field, from an uncached read', async () => {
    const { call, writes } = await setup();
    const result = await call('edit_draft_text', { id: 10, edits: [{ find: 'Our work', replace: 'Projects' }] });
    expect(result.isError).toBe(false);
    expect(writes).toEqual([{ route: 'wp/v2/posts/10', body: { content: BLOCKS.replace('Our work', 'Projects') } }]);
    expect(JSON.parse(result.text)).not.toHaveProperty('stored_note');
  });

  it('saves nothing when one of several edits fails', async () => {
    const { call, writes } = await setup();
    const edits = [
      { find: 'Our work', replace: 'Projects' },
      { find: 'missing', replace: 'x' },
    ];
    expect((await call('edit_draft_text', { id: 10, edits })).text).toContain('Edit 2');
    expect(writes).toEqual([]);
  });

  it.each(['publish', 'future', 'private'])('refuses an item with status "%s"', async (status) => {
    const { call, writes } = await setup(status);
    const result = await call('edit_draft_text', { id: 10, edits: [{ find: 'Our work', replace: 'x' }] });
    expect(result.text).toContain('copy_from: 10');
    expect(writes).toEqual([]);
    expect((await call('get_stored_html', { id: 10 })).isError).toBe(false);
  });

  it('says when WordPress stored something else, and when block structure changed', async () => {
    const { call } = await setup('draft', (html) => html.replace(/<iframe.*?<\/iframe>/g, ''));
    const edits = [{ find: 'We build', replace: '<iframe src="x"></iframe>We build' }];
    const data = JSON.parse((await call('edit_draft_text', { id: 10, edits })).text);
    expect(data.stored_note).toContain('changed the text while saving');
    expect(data.block_warning).toContain('invalid blocks');
  });

  it('returns long HTML in parts that join up exactly', async () => {
    const { call } = await setup();
    const long = 'x'.repeat(600);
    await call('edit_draft_text', { id: 10, edits: [{ find: 'We build', replace: long }] });
    const first = JSON.parse((await call('get_stored_html', { id: 10, max_chars: 500 })).text);
    const rest = JSON.parse((await call('get_stored_html', { id: 10, offset: first.next_offset })).text);
    expect(first.html + rest.html).toBe(BLOCKS.replace('We build', long));
    expect(rest).not.toHaveProperty('next_offset');
  });
});
