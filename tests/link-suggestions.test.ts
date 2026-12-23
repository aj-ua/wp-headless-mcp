import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { registerLinkTools } from '../src/tools/links.js';
import { findMention, linkableTexts, longerTitles, maskPhrases, type Mention } from '../src/wp/link-suggestions.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

const mention = (html: string, title: string, given = false): Mention | undefined =>
  findMention(linkableTexts({ html, acf: [] }), [{ text: title, given }]);

describe('findMention', () => {
  it('finds whole words only, outside existing links', () => {
    expect(mention('<p>We built Acme last year.</p>', 'Acme')).toMatchObject({
      field: 'content',
      mention: 'Acme',
      context: 'We built Acme last year.',
      confidence: 'high',
    });
    expect(mention('<p>We built Acmeville.</p>', 'Acme')).toBeUndefined();
    expect(mention('<p>See <a href="/x/">Acme</a>.</p>', 'Acme')).toBeUndefined();
    expect(mention('<p>Web</p><p>Design</p>', 'Web Design')).toBeUndefined();
    expect(mention('<p>Кафе Київ відкрито</p>', 'Київ')?.confidence).toBe('high');
    expect(mention('<p>Go to C++ (beta) now</p>', 'C++ (beta)')).toBeDefined();
  });

  it('shows links near a mention in brackets', () => {
    expect(
      mention('<p>Like Acme and <a href="/x/"><b>Fiat</b> cars</a>, fast &amp; simple.</p>', 'Acme')?.context,
    ).toBe('Like Acme and [Fiat cars], fast & simple.');
    expect(mention('<p><a href="/x/">Acme</a> and Acme</p>', 'Acme')?.context).toBe('[Acme] and Acme');
  });

  it('marks ordinary words as low confidence', () => {
    expect(mention('<p>True beauty lasts.</p>', 'Beauty')?.confidence).toBe('low');
    expect(mention('<p>Nice. Beauty matters.</p>', 'Beauty')?.confidence).toBe('low');
    expect(mention('<p>We built an online store.</p>', 'Online store')?.confidence).toBe('low');
    expect(mention('<p>Our project Online store won.</p>', 'Online store')?.confidence).toBe('high');
    expect(mention('<p>True beauty lasts.</p>', 'Beauty', true)?.confidence).toBe('high');
  });

  it('prefers a confident mention over an earlier doubtful one', () => {
    expect(mention('<p>True beauty.</p><p>For the client Beauty we did more.</p>', 'Beauty')?.context).toContain(
      'client',
    );
  });

  it('does not find a title inside a longer title', () => {
    const texts = linkableTexts({ html: '<p>Buy the Hoodie with Logo today.</p>', acf: [] });
    const longer = longerTitles('Hoodie', ['Hoodie with Logo', 'Cap']);
    expect(longer).toEqual(['Hoodie with Logo']);
    expect(findMention(maskPhrases(texts, longer), [{ text: 'Hoodie', given: false }])).toBeUndefined();
  });

  it('reads ACF text, and flags plain text fields', () => {
    const acf = {
      rows: [{ desc: 'Made for Acme' }],
      photo: { mime_type: 'image/png', title: 'Acme' },
      url: 'https://acme.test/Acme',
      cta: { title: 'Acme', url: '/x/', target: '' },
    };
    const texts = linkableTexts({ html: '', acf });
    expect(texts.map((entry) => entry.field)).toEqual(['acf.rows[0].desc']);
    expect(findMention(texts, [{ text: 'Acme', given: false }])).toMatchObject({ plain: true });
  });
});

describe('suggest_links', () => {
  interface Suggestion {
    readonly id: number;
    readonly confidence: string;
  }
  interface Report {
    readonly incoming: Suggestion[];
    readonly outgoing: Suggestion[];
    readonly incoming_note?: string;
  }

  const post = (
    id: number,
    title: string,
    html: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    type: 'page',
    status: 'publish',
    link: `http://aj-ua.local/p${id}/`,
    title: { rendered: title },
    content: { rendered: html },
    acf: [],
    ...extra,
  });
  const PAGES = [
    post(1, 'Home', '<p>We made Acme Shop.</p>', { link: 'http://aj-ua.local/' }),
    post(2, 'Acme Shop', '<p>Go Home. Read about our Team Page and the Studio.</p><p><a href="/p5/">x</a></p>'),
    post(3, 'Team Page', '<p>Already linked: <a href="/p2/">case</a>, Acme Shop.</p>'),
    post(4, 'Studio', '<p>An acme shop, and the big store.</p>'),
    post(5, 'Read', '<p>Nothing.</p>'),
    post(6, 'Related', '<p>Acme Shop again.</p>', {
      _links: { 'acf:post': [{ href: 'http://aj-ua.local/wp-json/wp/v2/pages/2' }] },
    }),
  ];
  const DRAFT = post(9, 'Plan', '<p>About Acme Shop.</p>', { status: 'draft', link: 'http://aj-ua.local/?p=9' });

  async function run(args: Record<string, unknown>): Promise<Report> {
    const { wp } = fakeWp({
      'wp/v2/posts': [],
      'wp/v2/project': [],
      'wp/v2/pages': PAGES,
      'wp/v2/pages/2': PAGES[1],
      'wp/v2/pages/9': DRAFT,
    });
    const server = new McpServer({ name: 'test', version: '0' });
    registerLinkTools(server, wp, new SiteModel(wp), false);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    const result = await client.callTool({ name: 'suggest_links', arguments: { post_type: 'page', ...args } });
    return JSON.parse((result.content as { text: string }[])[0]!.text) as Report;
  }
  const summary = (items: Suggestion[]): unknown[] => items.map((item) => [item.id, item.confidence]);

  it('suggests both directions, best first, without items that are already linked', async () => {
    const data = await run({ id: 2 });
    expect(summary(data.incoming)).toEqual([
      [1, 'high'],
      [4, 'low'],
    ]);
    expect(summary(data.outgoing)).toEqual([
      [3, 'high'],
      [4, 'high'],
    ]);
  });

  it('also matches phrases, and limits each direction', async () => {
    expect(summary((await run({ id: 2, phrases: ['Big Store'] })).incoming)).toContainEqual([4, 'high']);
    const limited = await run({ id: 2, limit: 1 });
    expect([limited.incoming.length, limited.outgoing.length]).toEqual([1, 1]);
  });

  it('only suggests outgoing links for a draft', async () => {
    const data = await run({ id: 9 });
    expect(data.incoming_note).toContain('not published');
    expect(summary(data.outgoing)).toEqual([[2, 'high']]);
  });
});
