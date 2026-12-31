import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerFrontendTools } from '../src/tools/frontend.js';
import type { QueryValue } from '../src/wp/client.js';
import { textsOf, type CheckedPost } from '../src/wp/frontend-check.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

const WP = 'http://aj-ua.local';
const TEXT = 'We build fast websites for small companies in Kyiv.';
const NOTE = 'Our second office opened in Lviv this spring.';

type Page = (request: IncomingMessage, response: ServerResponse) => void;

let server: Server;
let front = '';
let pages: Record<string, Page> = {};
let requests: IncomingMessage[] = [];

/** A frontend page the way a static site would send it. */
const html =
  (body: string, head?: string, headers: Record<string, string> = {}): Page =>
  (request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    response.end(
      `<html><head>${head ?? `<link rel="canonical" href="${front}${request.url}">`}</head><body>${body}</body></html>`,
    );
  };

const redirect =
  (to: string): Page =>
  (_request, response) => {
    response.writeHead(301, { location: to }).end();
  };

const status =
  (code: number): Page =>
  (_request, response) => {
    response.writeHead(code).end();
  };

beforeAll(async () => {
  server = createServer((request, response) => {
    requests.push(request);
    (pages[request.url ?? ''] ?? status(404))(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  front = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  pages = {};
  requests = [];
});

const post = (id: number, slug: string, extra: Partial<CheckedPost> = {}): CheckedPost => ({
  id,
  type: 'page',
  status: 'publish',
  link: `${WP}/${slug}`,
  modified: `2026-03-04T10:00:${String(id).padStart(2, '0')}`,
  title: { rendered: `Services ${id}` },
  content: { rendered: `<p>${TEXT}</p>` },
  acf: [],
  ...extra,
});

interface Report {
  readonly result?: string;
  readonly reason?: string;
  readonly issues?: Record<string, string>;
  readonly items?: { id: number; issues: string[] }[];
  readonly notes?: string[];
  readonly [key: string]: unknown;
}

async function run(
  posts: readonly CheckedPost[],
  args: Record<string, unknown> = {},
  paths: Record<string, string | null> = {},
): Promise<Report> {
  const { wp } = fakeWp({
    'wp/v2/posts': [],
    'wp/v2/project': posts.filter((entry) => entry.type === 'project'),
    'wp/v2/pages': (query: Record<string, QueryValue>) =>
      posts.filter((entry) => entry.type === 'page' && (!query.slug || entry.link.includes(String(query.slug)))),
    ...Object.fromEntries(posts.map((entry) => [`wp/v2/pages/${entry.id}`, entry])),
  });
  const tools: Record<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
  const fake = { registerTool: (name: string, _config: unknown, handler: never) => (tools[name] = handler) };
  registerFrontendTools(fake as unknown as McpServer, wp, new SiteModel(wp, { url: front, paths }));
  const text = (await tools.check_frontend!({ max_items: 30, ...args })).content[0]!.text;
  return text.startsWith('{') ? (JSON.parse(text) as Report) : { error: text };
}

/** Checks one item whose page is `page`, and returns the codes of its issues. */
async function codes(page: Page, extra: Partial<CheckedPost> = {}): Promise<string[]> {
  pages = { '/a/': page };
  return Object.keys((await run([post(1, 'a/', extra)], { post_type: 'page', id: 1 })).issues ?? {});
}

const GOOD = `<h1>Services 1</h1><p>${TEXT}</p>`;

describe('check_frontend for one item', () => {
  it('finds nothing wrong with a page that matches, whatever its markup and quotes', async () => {
    pages = {
      '/a/': html(`<h1><span>Services</span> <b>1</b></h1><p>We build fast <em>websites</em> for “small companies” in
        <span>K</span><span>yiv</span>.</p>`),
    };
    const item = post(1, 'a/', {
      content: { rendered: '<p>We build fast websites for "small companies" in Kyiv.</p>' },
    });
    const data = await run([item], { url: `${front}/a/` });
    expect(data).toMatchObject({ result: 'ok', issues: {}, texts_checked: 2, texts_missing: 0 });
    expect(requests.map((request) => request.headers.authorization)).toEqual([undefined]);
  });

  it('names the texts that are missing and shows the cache headers', async () => {
    pages = { '/a/': html(GOOD, undefined, { age: '5000', 'x-vercel-cache': 'HIT' }) };
    const item = post(1, 'a/', { acf: { sections: [{ text: `<p>${NOTE}</p>` }] } });
    expect(await run([item], { post_type: 'page', id: 1 })).toMatchObject({
      result: 'issues_found',
      missing_text: [{ field: 'acf.sections[].text', text: NOTE }],
      cache_headers: { age: '5000', 'x-vercel-cache': 'HIT' },
    });
  });

  it('does not report text that is only in scripts or attributes as missing', async () => {
    pages = { '/a/': html(`<h1>Services 1</h1><p>${'Other text. '.repeat(9)}</p><script>x="${TEXT}"</script>`) };
    expect(await run([post(1, 'a/')], { post_type: 'page', id: 1 })).toMatchObject({
      result: 'ok',
      texts_only_in_page_data: 1,
    });
  });

  it('reports deleted pages and redirects to the home page as missing', async () => {
    expect(await codes(status(404))).toEqual(['missing_page']);
    expect(await codes(status(410))).toEqual(['missing_page']);
    pages = { '/': html(GOOD) };
    pages['/a/'] = redirect('/');
    expect(await run([post(1, 'a/')], { post_type: 'page', id: 1 })).toMatchObject({
      reason: 'Redirects to the home page',
    });
  });

  it('checks the canonical address', async () => {
    const canonical = (href: string): Page => html(GOOD, `<link rel="canonical" href="${href}">`);
    expect(await codes(html(GOOD, ''))).toEqual(['canonical_missing']);
    expect(await codes(canonical(`${WP}/a/`))).toEqual(['canonical_on_wordpress']);
    expect(await codes(canonical('/b/'))).toEqual(['canonical_other_page']);
    // A preview copy names the live site, and an editor can choose another page in Yoast.
    expect(await codes(canonical('https://live.test/a'))).toEqual([]);
    expect(await codes(canonical('/b/'), { yoast_head_json: { canonical: `${WP}/b/` } })).toEqual([]);
  });

  it('compares noindex with WordPress', async () => {
    const link = '<link rel="canonical" href="/a/">';
    const blocked = html(GOOD, `${link}<meta name="robots" content="noindex, follow">`);
    const header = html(GOOD, link, { 'x-robots-tag': 'noindex' });
    const yoast = (index: string): Partial<CheckedPost> => ({ yoast_head_json: { robots: { index } } });
    expect(await codes(blocked)).toEqual(['noindex']);
    expect(await codes(header, yoast('index'))).toEqual(['noindex']);
    expect(await codes(blocked, yoast('noindex'))).toEqual([]);
    expect(await codes(html(GOOD), yoast('noindex'))).toEqual(['indexable']);
  });

  it('lists links to WordPress pages, but not to its media files', async () => {
    pages = {
      '/a/': html(`${GOOD}<a href="${WP}/b/">B</a><a href="${WP}/wp-content/uploads/a.pdf">PDF</a><a href="/c/">C</a>`),
    };
    expect((await run([post(1, 'a/')], { post_type: 'page', id: 1 })).links_to_wordpress).toEqual([`${WP}/b/`]);
  });

  it.each([
    ['a server error', status(503), 'HTTP 503'],
    ['a page built in the browser', html('<div id="app"></div>'), 'almost no text'],
    ['a redirect to another site', redirect('https://other.test/a/'), 'Redirects to https://other.test/a/'],
    ['a redirect loop', redirect('/a/'), 'Too many redirects'],
    ['a page over 2 MB', html(`<p>${'x'.repeat(2_100_000)}</p>`), 'larger than 2 MB'],
  ])('gives no verdict on %s', async (_label, page, reason) => {
    pages = { '/a/': page };
    const data = await run([post(1, 'a/')], { post_type: 'page', id: 1 });
    expect(data).toMatchObject({ result: 'unverified', issues: {} });
    expect(data.reason).toContain(reason);
  });

  it('explains why an item has no page', async () => {
    const draft = post(1, 'a/', { status: 'draft' });
    expect((await run([draft], { post_type: 'page', id: 1 })).error).toContain('not published');
    expect((await run([post(1, 'a/')], { post_type: 'page', id: 1 }, { page: null })).error).toContain('on WordPress');
    expect((await run([], { url: `${front}/a/`, id: 1 })).error).toContain('either url or id');
    expect((await run([], { url: `${front}/nope/` })).error).toContain('No item found');
    expect(requests).toEqual([]);
  });
});

describe('check_frontend scan', () => {
  const three = (extra: (id: number) => Partial<CheckedPost>): CheckedPost[] =>
    [1, 2, 3].map((id) => post(id, `p${id}/`, extra(id)));
  const serve = (body: (id: number) => string): void => {
    pages = Object.fromEntries([1, 2, 3].map((id) => [`/p${id}/`, html(`<h1>Services ${id}</h1>${body(id)}`)]));
  };

  it('reports a field that no page shows once, and one missing text as an issue', async () => {
    serve((id) => (id === 2 ? `<p>${'Old text. '.repeat(9)}</p>` : `<p>${TEXT}</p>`));
    const data = await run(three(() => ({ acf: { internal_note: NOTE } })));
    expect(data).toMatchObject({
      pages_checked: 3,
      pages_without_issues: 2,
      fields_not_shown_anywhere: { page: ['acf.internal_note'] },
      items: [{ id: 2, issues: ['content_differs'], missing_text: [{ field: 'content', text: TEXT }] }],
    });
  });

  it('never hides body text that is missing everywhere', async () => {
    serve(() => `<p>${'Old text. '.repeat(9)}</p>`);
    expect((await run(three(() => ({})))).issue_counts).toEqual({ content_differs: 3 });
  });

  it('does not compare noindex when the whole backend is noindex', async () => {
    serve(() => `<p>${TEXT}</p>`);
    const data = await run(three(() => ({ yoast_head_json: { robots: { index: 'noindex' } } })));
    expect(data).toMatchObject({ pages_without_issues: 3, issue_counts: {} });
    expect(data.notes?.join()).toContain('0 of 3 pages are noindex');
  });

  it('points to FRONTEND_PATHS when a type has no pages, and leaves out types that stay on WordPress', async () => {
    serve(() => `<p>${TEXT}</p>`);
    const projects = [4, 5].map((id) => post(id, `project/${id}/`, { type: 'project' }));
    const posts = [...three(() => ({})), ...projects];
    expect((await run(posts)).notes?.join()).toContain('No checked page exists for: project.');
    expect(await run(posts, {}, { project: null })).toMatchObject({ pages_checked: 3, issue_counts: {} });
    expect(await run(posts, { max_items: 2 })).toMatchObject({ pages_checked: 2 });
  });

  it('stops when the frontend asks to slow down', async () => {
    const posts = Array.from({ length: 20 }, (_, i) => post(i + 1, `x${i}/`));
    pages = Object.fromEntries(posts.map((_, i) => [`/x${i}/`, status(429)]));
    const data = await run(posts);
    expect(data.not_checked).toBeGreaterThanOrEqual(10);
    expect(requests.length).toBeLessThanOrEqual(10);
  });
});

describe('textsOf', () => {
  it('takes sentences, not settings, addresses, or text of other items', () => {
    const item = post(1, 'a/', {
      content: {
        rendered: '<h2>Short</h2><ul><li>A list item that is long enough</li></ul><style>a long style rule</style>',
      },
      acf: {
        color: 'a-very-long-css-class-name-here',
        link: 'https://aj-ua.local/a/very/long/address',
        image: { url: 'x', mime_type: 'image/png', caption: 'A caption that is long enough' },
        related: [{ ID: 2, post_type: 'page', post_title: 'A related page with a long title' }],
        body: 'First line of the text area\nSecond line of the text area',
      },
    });
    expect(textsOf(item).map((part) => part.text)).toEqual([
      'A list item that is long enough',
      'First line of the text area',
      'Second line of the text area',
    ]);
    expect(textsOf(post(1, 'a/', { content: { rendered: `<p>${TEXT}</p>`, protected: true } }))).toEqual([]);
  });
});
