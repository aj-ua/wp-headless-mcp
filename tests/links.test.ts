import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerLinkTools } from '../src/tools/links.js';
import { WpApiError, type QueryValue } from '../src/wp/client.js';
import { SiteAddresses } from '../src/wp/frontend.js';
import { AddressBook, checkLink, checkLinks, collectLinks, isSafeToOpen, linkKey } from '../src/wp/links.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

const SITE = new URL('http://aj-ua.local');
const ADDRESSES = new SiteAddresses(SITE.origin);
const at = (path: string): URL => new URL(path, SITE);

/** Answers by path: a status, or [status, redirect target]. Unlisted paths are 404. Returns the requests made. */
function stubSite(answers: Record<string, number | [number, string]>): string[] {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: URL, init: RequestInit) => {
      requests.push(`${init.method} ${input.href}`);
      expect(init.headers).toBeUndefined();
      const answer = answers[`${input.pathname}${input.search}`] ?? 404;
      const [status, location] = Array.isArray(answer) ? answer : [answer, undefined];
      return Promise.resolve(new Response(null, { status, headers: location ? { location } : {} }));
    }),
  );
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('collectLinks', () => {
  it('finds links in body HTML and resolves relative ones', () => {
    const html =
      '<!-- <a href="/hidden/">x</a> --><p><a class="b" href="/about/">About <b>us</b></a> <a href=\'http://x.test/?a=1&#038;b=2\'>X</a>' +
      '<a href="#main">Top</a><a href="mailto:hi@aj-ua.local">Mail</a><a data-href="/no/">No</a></p>';
    const links = collectLinks({ html, acf: [] }, 'http://aj-ua.local/work/');
    expect(links.map((link) => [link.url.href, link.text, link.field])).toEqual([
      ['http://aj-ua.local/about/', 'About us', 'content'],
      ['http://x.test/?a=1&b=2', 'X', 'content'],
    ]);
  });

  it('finds links in ACF rich text, URL, and link fields, but not images, files, or related posts', () => {
    const acf = {
      rows: [{ info: '<a href="/a/">A</a>' }],
      url: 'http://aj-ua.local/b/',
      cta: { title: 'Go', url: '/c/', target: '' },
      photo: { url: 'http://aj-ua.local/x.png', mime_type: 'image/png', title: 'x' },
      photo_url: 'http://aj-ua.local/y.jpg',
      related: [{ ID: 5, post_type: 'project', guid: 'http://aj-ua.local/?p=5' }],
      note: 'see http://aj-ua.local/z/ for more',
    };
    expect(collectLinks({ html: '', acf }, SITE.href).map((link) => [link.field, link.url.pathname])).toEqual([
      ['acf.rows[0].info', '/a/'],
      ['acf.url', '/b/'],
      ['acf.cta', '/c/'],
    ]);
  });
});

describe('addresses', () => {
  const book = new AddressBook(ADDRESSES, [
    { id: 4, link: 'http://aj-ua.local/' },
    { id: 7, link: 'http://aj-ua.local/caf%C3%A9/' },
  ]);

  it('ignores scheme, www, trailing slash, and fragment', () => {
    expect(linkKey(new URL('https://www.aj-ua.local/about#team'))).toBe(linkKey(at('/about/')));
  });

  it('finds published items by address, plain ID link, or address with extra parameters', () => {
    expect(book.find(at('/café'))).toBe(7);
    expect(book.find(at('/café/?utm_source=x'))).toBe(7);
    expect(book.find(at('/?p=7'))).toBe(7);
    expect(book.find(at('/?p=8'))).toBeUndefined();
    expect(book.find(at('/other/'))).toBeUndefined();
  });

  it.each(['/about/', '/?p=8', '/blog/page/2/', '/index.php/about/', '/files/a.pdf', '/shop/?orderby=price'])(
    'may open %s',
    (path) => expect(isSafeToOpen(at(path))).toBe(true),
  );
  it.each([
    '/wp-admin/',
    '/wp-login.php?action=logout',
    '/shop/?add-to-cart=5',
    '/cart/?remove_item=a&_wpnonce=b',
    '/my-account/customer-logout/',
    '/wp-cron.php',
    '/wp-json/wp/v2/posts',
  ])('never opens %s', (path) => expect(isSafeToOpen(at(path))).toBe(false));
});

describe('checkLink', () => {
  it('reports working, missing, and failing pages', async () => {
    stubSite({ '/ok/': 200, '/error/': 500 });
    expect(await checkLink(at('/ok/'), ADDRESSES)).toEqual({ kind: 'ok' });
    expect(await checkLink(at('/gone/'), ADDRESSES)).toEqual({ kind: 'broken', reason: 'HTTP 404' });
    expect(await checkLink(at('/error/'), ADDRESSES)).toEqual({ kind: 'broken', reason: 'HTTP 500' });
  });

  it('confirms an error with GET, for servers that reject HEAD', async () => {
    const send = vi.fn((_url: URL, init: RequestInit) =>
      Promise.resolve(new Response(null, { status: init.method === 'HEAD' ? 405 : 200 })),
    );
    vi.stubGlobal('fetch', send);
    expect(await checkLink(at('/ok/'), ADDRESSES)).toEqual({ kind: 'ok' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('flags a redirect to the home page, whatever its status', async () => {
    stubSite({ '/old/': [301, 'http://aj-ua.local/'], '/old-2/': [302, '/'] });
    expect(await checkLink(at('/old/'), ADDRESSES)).toEqual({ kind: 'redirects_to_home' });
    expect(await checkLink(at('/old-2/'), ADDRESSES)).toEqual({ kind: 'redirects_to_home' });
  });

  it('reports only permanent redirects to another address', async () => {
    stubSite({
      '/moved/': [301, '/new/'],
      '/temporary/': [302, '/new/'],
      '/slash': [301, '/slash/'],
      '/dead-end/': [301, '/gone/'],
      '/loop/': [301, '/loop/?page=1'],
      '/loop/?page=1': [301, '/loop/'],
      '/new/': 200,
      '/slash/': 200,
    });
    expect(await checkLink(at('/moved/'), ADDRESSES)).toEqual({ kind: 'redirected', to: 'http://aj-ua.local/new/' });
    expect(await checkLink(at('/temporary/'), ADDRESSES)).toEqual({ kind: 'ok' });
    expect(await checkLink(at('/slash'), ADDRESSES)).toEqual({ kind: 'ok' });
    expect(await checkLink(at('/dead-end/'), ADDRESSES)).toEqual({ kind: 'broken', reason: 'HTTP 404' });
    expect(await checkLink(at('/loop/'), ADDRESSES)).toEqual({ kind: 'broken', reason: 'Redirect loop' });
  });

  it('never leaves the site or opens an unsafe redirect target', async () => {
    const requests = stubSite({
      '/out/': [301, 'http://127.0.0.1:8080/admin'],
      '/account/': [302, '/wp-login.php?redirect_to=x'],
    });
    expect(await checkLink(at('/out/'), ADDRESSES)).toEqual({ kind: 'redirected', to: 'http://127.0.0.1:8080/admin' });
    expect(await checkLink(at('/account/'), ADDRESSES)).toEqual({ kind: 'ok' });
    await checkLink(new URL('https://www.aj-ua.local/out/'), ADDRESSES);
    expect(requests.every((entry) => entry.startsWith('HEAD http://aj-ua.local/'))).toBe(true);
  });

  it('does not call a blocked or failed request a broken link', async () => {
    stubSite({ '/private/': 403, '/maintenance/': 503 });
    expect(await checkLink(at('/private/'), ADDRESSES)).toEqual({ kind: 'unverified', reason: 'HTTP 403' });
    expect(await checkLink(at('/maintenance/'), ADDRESSES)).toEqual({ kind: 'unverified', reason: 'HTTP 503' });
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));
    expect(await checkLink(at('/x/'), ADDRESSES)).toEqual({ kind: 'unverified', reason: 'Request failed' });
  });
});

describe('checkLinks', () => {
  const many = new Map(Array.from({ length: 40 }, (_, i) => [`k${i}`, at(`/p${i}/`)]));

  it('stops at the deadline and when the site asks for fewer requests', async () => {
    const requests = stubSite({});
    expect((await checkLinks(many, ADDRESSES, Date.now() - 1)).size).toBe(0);
    expect(requests).toEqual([]);
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 429 })));
    expect((await checkLinks(many, ADDRESSES, Date.now() + 5000)).size).toBeLessThanOrEqual(5);
  });
});

interface Report {
  readonly drafts_note?: string;
  readonly error?: string;
  readonly broken: { readonly url: string; readonly found_in: unknown[] }[];
  readonly unlinked: { readonly id: number }[];
  readonly skipped: unknown;
}

describe('check_links', () => {
  const post = (
    id: number,
    type: string,
    slug: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    type,
    status: 'publish',
    link: `http://aj-ua.local/${slug}`,
    title: { rendered: `Item ${id}` },
    content: { rendered: '' },
    acf: [],
    ...extra,
  });
  const PAGES = [
    post(4, 'page', '', {
      content: { rendered: '<a href="/about/">About</a><a href="/gone/">Old</a><a href="https://x.test/">X</a>' },
      _links: { 'acf:post': [{ href: 'http://aj-ua.local/wp-json/wp/v2/project/20' }] },
    }),
    post(5, 'page', 'about/', {
      content: {
        rendered: '<a href="/about/">Self</a><a href="http://aj-ua.local/gone">Old</a><a href="/wp-admin/">A</a>',
      },
    }),
  ];
  const PROJECTS = [post(20, 'project', 'p20/'), post(21, 'project', 'p21/'), post(22, 'project', 'p22/')];
  const DRAFT = post(30, 'project', '?p=30', {
    status: 'draft',
    acf: { info: '<a href="/p22/">Link</a><a href="/lost/">Lost</a>' },
  });

  async function run(
    args: Record<string, unknown>,
    menus = false,
    routes: Record<string, unknown> = {},
  ): Promise<Report> {
    const { wp } = fakeWp({
      'wp/v2/posts': [],
      'wp/v2/pages': PAGES,
      'wp/v2/project': (query: Record<string, QueryValue>) =>
        String(query.status).includes('draft') ? [...PROJECTS, DRAFT] : PROJECTS,
      'wp/v2/menu-items': [
        { id: 90, title: { rendered: 'P21' }, url: 'http://aj-ua.local/p21/', type: 'post_type', object_id: 21 },
        { id: 91, title: { rendered: 'Lost' }, url: '/lost/', type: 'custom', object_id: 91 },
      ],
      ...routes,
    });
    const server = new McpServer({ name: 'test', version: '0' });
    registerLinkTools(server, wp, new SiteModel(wp), menus);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    const result = await client.callTool({ name: 'check_links', arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    return result.isError ? { error: text, broken: [], unlinked: [], skipped: {} } : (JSON.parse(text) as Report);
  }

  it('requests each unknown address once and lists every place it is used', async () => {
    const requests = stubSite({});
    const data = await run({});
    expect(requests).toEqual(['HEAD http://aj-ua.local/gone/', 'GET http://aj-ua.local/gone/']);
    expect(data.broken).toHaveLength(1);
    expect(data.broken[0]!.found_in).toMatchObject([
      { id: 4, field: 'content', link_text: 'Old' },
      { id: 5, field: 'content' },
    ]);
    expect(data.skipped).toEqual({ external: 1, not_safe_to_open: 1 });
  });

  it('counts related posts and menus as links, but not drafts or links to itself', async () => {
    stubSite({});
    const ids = (data: Report): number[] => data.unlinked.map((item) => item.id);
    expect(ids(await run({}))).toEqual([21, 22]);
    expect(ids(await run({ include_drafts: true }, true))).toEqual([22]);
    expect(await run({ include_unlinked: false })).not.toHaveProperty('unlinked');
  });

  it('checks menu links and drafts, and reports what it left out', async () => {
    stubSite({});
    const data = await run({ include_drafts: true, max_checks: 1 }, true);
    expect(data).toMatchObject({ menus_checked: true, addresses_requested: 1, not_checked: 1 });
    const lost = (await run({ include_drafts: true }, true)).broken[1]!;
    expect(lost.found_in).toMatchObject([
      { id: 30, status: 'draft', field: 'acf.info' },
      { type: 'menu_item', title: 'Lost' },
    ]);
  });

  it('reads only published items of a type whose drafts the user may not list, and says so', async () => {
    stubSite({});
    const refuse = (query: Record<string, QueryValue>): unknown => {
      if (String(query.status).includes('draft')) {
        throw new WpApiError('Invalid parameter(s): status', 400, 'rest_invalid_param');
      }
      return PAGES;
    };
    const data = await run({ include_drafts: true }, false, { 'wp/v2/pages': refuse });
    expect(data.drafts_note).toContain('drafts of: page.');
    // Drafts of the other types are still checked.
    expect(data.broken.map((item) => item.url)).toEqual(['http://aj-ua.local/gone/', 'http://aj-ua.local/lost/']);
    expect(
      await run({ post_type: 'project', include_drafts: true }, false, { 'wp/v2/pages': refuse }),
    ).not.toHaveProperty('drafts_note');
    expect(await run({}, false, { 'wp/v2/pages': refuse })).not.toHaveProperty('drafts_note');
  });

  it('still reports other errors', async () => {
    const fail = (): never => {
      throw new WpApiError('Database error', 500, 'db_error');
    };
    expect((await run({ include_drafts: true }, false, { 'wp/v2/pages': fail })).error).toContain('Database error');
  });

  it('limits the report to one post type, and rejects an unknown one', async () => {
    stubSite({});
    const data = await run({ post_type: 'project', include_drafts: true });
    expect(data.broken.map((item) => item.url)).toEqual(['http://aj-ua.local/lost/']);
    expect((await run({ post_type: 'nope' })).error).toContain('Unknown post type "nope"');
  });
});

describe('a Site Address on a separate frontend', () => {
  const page = (id: number, path: string, html = ''): Record<string, unknown> => ({
    id,
    type: 'page',
    status: 'publish',
    link: `https://203.0.113.5${path}`,
    title: { rendered: `Item ${id}` },
    content: { rendered: html },
    acf: [],
  });

  /** Literal IP addresses keep DNS out of the tests: 203.0.113.0/24 and 198.51.100.0/24 count as public. */
  async function run(wordpress: string, frontend: string, answers: Parameters<typeof stubSite>[0]): Promise<unknown> {
    const move = (value: string): string => value.replaceAll('https://203.0.113.5', frontend);
    const pages = [
      page(
        1,
        '/',
        '<a href="https://203.0.113.5/gone/">Old</a><a href="/about/">About</a><a href="https://x.test/">X</a>',
      ),
      page(2, '/about/', `<a href="${wordpress}/about/">Backend</a>`),
    ];
    const { wp } = fakeWp({
      '': { home: frontend },
      'wp/v2/posts': [],
      'wp/v2/project': [],
      'wp/v2/pages': JSON.parse(move(JSON.stringify(pages))),
    });
    Object.assign(wp, { siteUrl: wordpress });
    const requests = stubSite(answers);
    const tools: Record<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
    const server = { registerTool: (name: string, _config: unknown, handler: never) => (tools[name] = handler) };
    registerLinkTools(server as unknown as McpServer, wp, new SiteModel(wp), false);
    const result = await tools.check_links!({ include_drafts: false, include_unlinked: true, max_checks: 100 });
    return { requests, ...(JSON.parse(result.content[0]!.text) as object) };
  }

  it('checks frontend links on the frontend, and WordPress links on WordPress', async () => {
    const data = await run('http://198.51.100.7', 'https://203.0.113.5', {
      '/about/': [301, 'https://203.0.113.5/about/?x'],
    });
    expect(data).toMatchObject({
      requests: expect.arrayContaining(['GET https://203.0.113.5/gone/', 'HEAD http://198.51.100.7/about/']),
      skipped: { external: 1, not_safe_to_open: 0 },
      broken: [{ url: 'https://203.0.113.5/gone/' }],
      unlinked_total: 0,
    });
  });

  it('does not open a private frontend named by a public site', async () => {
    const data = await run('http://198.51.100.7', 'http://10.0.0.5', { '/about/': 200 });
    expect(data).toMatchObject({ requests: ['HEAD http://198.51.100.7/about/'], skipped: { private_frontend: 1 } });
    expect(data).toHaveProperty('skipped_note');
  });

  it('opens a private frontend when WordPress is private too, as in local development', async () => {
    const data = await run('http://10.0.0.4', 'http://10.0.0.5:4321', { '/about/': 200 });
    expect(data).toMatchObject({ broken: [{ url: 'http://10.0.0.5:4321/gone/' }], skipped: { external: 1 } });
  });

  it('follows a redirect from WordPress to the frontend', async () => {
    const site = new SiteAddresses('http://wp.test', 'https://front.test');
    vi.stubGlobal(
      'fetch',
      vi.fn((url: URL) =>
        Promise.resolve(
          url.host === 'wp.test'
            ? new Response(null, { status: 301, headers: { location: `https://front.test${url.pathname}` } })
            : new Response(null, { status: url.pathname === '/a/' ? 200 : 404 }),
        ),
      ),
    );
    expect(await checkLink(new URL('http://wp.test/a/'), site)).toEqual({
      kind: 'redirected',
      to: 'https://front.test/a/',
    });
    expect(await checkLink(new URL('http://wp.test/b/'), site)).toEqual({ kind: 'broken', reason: 'HTTP 404' });
  });
});

describe('SiteAddresses', () => {
  it('treats a missing, invalid, or same-domain Site Address as one site', () => {
    for (const home of [undefined, '', 'nonsense', 'https://www.wp.test/']) {
      expect(new SiteAddresses('http://wp.test', home).frontend).toBeUndefined();
    }
  });

  it('treats a port that WordPress leaves out as the same server', async () => {
    const site = new SiteAddresses('http://wp.test:8000', 'http://wp.test');
    expect(site.frontend).toBeUndefined();
    expect(site.isHome(new URL('http://wp.test/'))).toBe(true);
    expect(site.key(new URL('http://wp.test:8000/a/'))).toBe(site.key(new URL('http://wp.test/a')));

    const requests = stubSite({
      '/old/': [301, 'http://wp.test/new/'],
      '/new/': 200,
      '/slash': [301, '/slash/'],
      '/slash/': 200,
    });
    expect(await checkLink(new URL('http://wp.test/old/'), site)).toMatchObject({ kind: 'redirected' });
    expect(await checkLink(new URL('http://wp.test/slash'), site)).toEqual({ kind: 'ok' });
    expect(requests.every((request) => request.includes('http://wp.test:8000/'))).toBe(true);

    stubSite({ '/any/': [301, 'http://wp.test/any/'] });
    expect(await checkLink(new URL('http://wp.test/any/'), site)).toEqual({
      kind: 'unverified',
      reason: 'WordPress redirects to its own address, http://wp.test',
    });
  });

  it('treats another port as a frontend when WordPress names it', () => {
    expect(new SiteAddresses('http://localhost:8080', 'http://localhost:4321').frontend?.port).toBe('4321');
  });

  it('knows the home page of a WordPress installed in a subfolder', () => {
    const site = new SiteAddresses('http://wp.test/core', 'http://wp.test');
    expect(site.isHome(new URL('http://wp.test/'))).toBe(true);
    expect(site.isHome(new URL('http://wp.test/about/'))).toBe(false);
  });
});
