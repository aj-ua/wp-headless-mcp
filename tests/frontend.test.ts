import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { registerContentTools } from '../src/tools/content.js';
import { registerSeoTools } from '../src/tools/seo.js';
import { AcfSearch } from '../src/wp/acf-search.js';
import type { QueryValue, WpClient } from '../src/wp/client.js';
import { CompanyInfoService } from '../src/wp/company.js';
import { SiteAddresses, type FrontendSettings } from '../src/wp/frontend.js';
import { AddressBook, checkLink } from '../src/wp/links.js';
import { PostService } from '../src/wp/posts.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

const WP = 'http://aj-ua.local';
const FRONT = 'https://front.test';
const PATHS = { project: '/work/{slug}', product: null };

describe('SiteAddresses.toPublic', () => {
  const site = new SiteAddresses(WP, WP, { url: FRONT, paths: PATHS });

  it.each([
    ['keeps the path and query', `${WP}/about/team/?x=1`, 'page', `${FRONT}/about/team/?x=1`],
    ['uses the path of the type', `${WP}/project/acme/`, 'project', `${FRONT}/work/acme`],
    ['keeps types set to null', `${WP}/product/hoodie/`, 'product', `${WP}/product/hoodie/`],
    ['moves the home page', `${WP}/`, 'page', `${FRONT}/`],
    ['moves the home page without a slash', WP, '', FRONT],
    ['keeps plain ID links', `${WP}/?p=5`, 'post', `${WP}/?p=5`],
    ['keeps other sites', 'https://other.test/a/', 'post', 'https://other.test/a/'],
    ['keeps text that is no address', '', 'post', ''],
    ['does not read "constructor" as a type with a path', `${WP}/a/`, 'constructor', `${FRONT}/a/`],
  ])('%s', (_label, link, type, expected) => {
    expect(site.toPublic(link, type)).toBe(expected);
  });

  it('keeps drafts on WordPress', () => {
    expect(site.toPublic(`${WP}/project/acme/`, 'project', 'draft')).toBe(`${WP}/project/acme/`);
  });

  it('applies "*" to types that are not listed', () => {
    const all = new SiteAddresses(WP, WP, { url: FRONT, paths: { ...PATHS, '*': '/{path}' } });
    expect(all.toPublic(`${WP}/about/team/`, 'page')).toBe(`${FRONT}/about/team`);
    expect(all.toPublic(`${WP}/product/hoodie/`, 'product')).toBe(`${WP}/product/hoodie/`);
    expect(all.toPublic(`${WP}/`, 'page')).toBe(`${FRONT}/`);
  });

  it('handles WordPress and the frontend in subfolders', () => {
    const both = new SiteAddresses(`${WP}/cms`, `${WP}/cms`, { url: `${FRONT}/en` });
    expect(both.toPublic(`${WP}/cms/about/`)).toBe(`${FRONT}/en/about/`);
    expect(both.toPublic(`${WP}/cms/`)).toBe(`${FRONT}/en/`);
    expect(both.key(new URL(`${FRONT}/en/about`))).toBe(both.key(new URL(`${WP}/cms/about/`)));
    expect(both.toPermalink(new URL(`${FRONT}/en/about/`)).href).toBe(`${WP}/cms/about/`);
  });

  it('changes nothing without settings, and only the paths when the Site Address is the frontend', () => {
    expect(new SiteAddresses(WP, FRONT).toPublic(`${FRONT}/project/acme/`, 'project')).toBe(`${FRONT}/project/acme/`);
    const home = new SiteAddresses(WP, `${FRONT}/en`, { paths: PATHS });
    expect(home.toPublic(`${FRONT}/en/project/acme/`, 'project')).toBe(`${FRONT}/en/work/acme`);
    expect(home.toPublic(`${FRONT}/en/about/`, 'page')).toBe(`${FRONT}/en/about/`);
  });

  it('moves links that leave out the port of a local WordPress', () => {
    const lando = new SiteAddresses('http://site.test:8000', 'http://site.test', { url: 'http://localhost:4321' });
    expect(lando.toPublic('http://site.test/about/')).toBe('http://localhost:4321/about/');
  });
});

describe('requests with a configured frontend', () => {
  const site = new SiteAddresses(WP, WP, { url: FRONT, paths: PATHS });

  it('sends each link to its own domain', () => {
    expect(site.originFor(new URL('http://www.front.test/a/'))).toBe(FRONT);
    expect(site.originFor(new URL(`${WP}/a/`))).toBe(WP);
  });

  it('requests a private frontend that the settings name, but not one that only WordPress names', async () => {
    const own = 'http://127.0.0.1:4321';
    const internal = 'http://10.0.0.8';
    const both = await new SiteAddresses('http://203.0.113.5', internal, { url: own }).forRequests();
    expect(both.isOwn(new URL(own))).toBe(true);
    expect(both.isOwn(new URL(internal))).toBe(false);
  });

  it('sends no login to the frontend', async () => {
    const fetchMock = vi.fn((_url: string | URL, _init?: RequestInit) => Promise.resolve(new Response('')));
    vi.stubGlobal('fetch', fetchMock);
    const own = new SiteAddresses('http://203.0.113.5', undefined, { url: 'https://198.51.100.7' });
    await checkLink(new URL('https://198.51.100.7/a/'), own);
    vi.unstubAllGlobals();
    expect(fetchMock).toHaveBeenCalled();
    for (const [url, init] of fetchMock.mock.calls) {
      expect(new URL(url).origin).toBe('https://198.51.100.7');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
    }
  });

  it('knows an item by its WordPress and its frontend address', () => {
    const book = new AddressBook(site, [{ id: 20, link: `${WP}/project/acme/`, type: 'project' }]);
    for (const link of [`${WP}/project/acme/`, `${FRONT}/work/acme/`]) {
      expect(book.isKnown(new URL(link))).toBe(true);
    }
    expect(book.isKnown(new URL(`${FRONT}/work/other`))).toBe(false);
  });
});

describe('results with a configured frontend', () => {
  const item = (id: number, type: string, slug: string, path: string): Record<string, unknown> => ({
    id,
    type,
    slug,
    status: 'publish',
    link: `${WP}${path}`,
    date: '2026-03-04T10:00:00',
    modified: '2026-03-04T10:00:00',
    title: { rendered: slug },
    content: { rendered: `<a href="${WP}/about/">About</a>` },
    acf: { note: 'Retail', related: [{ ID: 20, post_title: 'Acme', post_type: 'project', post_name: 'acme' }] },
    yoast_head_json: { title: slug, canonical: `${FRONT}${path}` },
  });
  const PAGES = [item(4, 'page', 'home', '/'), item(5, 'page', 'about', '/about/')];
  const PROJECTS = [item(20, 'project', 'acme', '/project/acme/')];
  const list =
    (items: Record<string, unknown>[]) =>
    (query: Record<string, QueryValue>): unknown =>
      items.filter((entry) => query.slug === undefined || entry.slug === query.slug);

  interface Setup {
    readonly wp: WpClient;
    readonly site: SiteModel;
    readonly posts: PostService;
    readonly calls: ReturnType<typeof fakeWp>['calls'];
    readonly call: (name: string, args: Record<string, unknown>) => Promise<never>;
  }

  function setup(settings: FrontendSettings = { url: FRONT, paths: PATHS }): Setup {
    const { wp, calls } = fakeWp({
      '': { name: 'AJ', description: '', home: WP, namespaces: [] },
      'wp/v2/posts': [],
      'wp/v2/pages': list(PAGES),
      'wp/v2/project': list(PROJECTS),
      'wp/v2/pages/4': PAGES[0],
      'wp/v2/pages/5': PAGES[1],
      'wp/v2/project/20': PROJECTS[0],
      'wp/v2/search': [{ id: 5, title: 'About', url: `${WP}/about/`, subtype: 'page' }],
      'wp/v2/categories': [{ id: 1, name: 'News', slug: 'news', taxonomy: 'category', link: `${WP}/category/news/` }],
      'yoast/v1/get_head': { json: { title: 'News', canonical: `${WP}/category/news/` } },
    });
    const site = new SiteModel(wp, settings);
    const posts = new PostService(wp, site);
    const tools: Record<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
    const server = {
      registerTool: (name: string, _config: unknown, handler: never) => (tools[name] = handler),
    } as unknown as McpServer;
    registerContentTools(server, wp, site, posts, new AcfSearch(wp, site), false);
    registerSeoTools(server, wp, site);
    const call = async (name: string, args: Record<string, unknown>): Promise<never> =>
      JSON.parse((await tools[name]!(args)).content[0]!.text) as never;
    return { wp, site, posts, calls, call };
  }

  it('finds items by frontend address, also when the path differs', async () => {
    const { posts } = setup();
    const options = { includeAcf: true, maxChars: 1000 };
    expect(await posts.getByUrl(`${FRONT}/work/acme`, options)).toMatchObject({ id: 20, url: `${FRONT}/work/acme` });
    expect(await posts.getByUrl(`${WP}/project/acme/`, options)).toMatchObject({ id: 20 });
    expect(await posts.getByUrl(`${FRONT}/`, options)).toMatchObject({ id: 4, url: `${FRONT}/` });
    const about = await posts.getByUrl(`${FRONT}/about`, options);
    expect(about).toMatchObject({ id: 5, acf: { related: [{ id: 20, url: `${FRONT}/work/acme` }] } });
    // Text stays as the editor wrote it.
    expect(about.content).toContain(`${WP}/about/`);
  });

  it('uses frontend addresses in search, ACF matches, terms, and company info', async () => {
    const { wp, site, call } = setup();
    expect(await call('search_content', { query: 'retail', include_acf: true, per_page: 10, page: 1 })).toMatchObject({
      results: [{ url: `${FRONT}/about/` }],
      acf_matches: expect.arrayContaining([expect.objectContaining({ id: 20, url: `${FRONT}/work/acme` })]),
    });
    expect(await call('list_terms', { taxonomy: 'category', per_page: 50, page: 1 })).toMatchObject({
      terms: [{ url: `${FRONT}/category/news/` }],
    });
    expect(await new CompanyInfoService(wp, site).get()).toMatchObject({
      site: { url: FRONT },
      home_page: { url: `${FRONT}/` },
    });
  });

  it('accepts a canonical on the frontend, and asks Yoast for the WordPress address', async () => {
    const { call, calls } = setup();
    const page: { issues: { code: string }[] } = await call('get_seo_meta', { url: `${FRONT}/about/` });
    expect(page.issues.map((issue) => issue.code)).not.toContain('canonical_mismatch');
    const archive: { issues: { code: string }[] } = await call('get_seo_meta', { url: `${FRONT}/category/news/` });
    expect(archive).toMatchObject({ url: `${FRONT}/category/news/` });
    expect(archive.issues.map((issue) => issue.code)).not.toContain('canonical_mismatch');
    expect(calls.find((entry) => entry.route === 'yoast/v1/get_head')?.query.url).toBe(`${WP}/category/news/`);
  });

  it('leaves everything on WordPress without the setting', async () => {
    const { posts, call } = setup({});
    expect(await posts.getByUrl(`${WP}/project/acme/`, { includeAcf: false, maxChars: 100 })).toMatchObject({
      url: `${WP}/project/acme/`,
    });
    const page: { issues: { code: string }[] } = await call('get_seo_meta', { url: `${WP}/about/` });
    expect(page.issues.map((issue) => issue.code)).toContain('canonical_mismatch');
  });
});
