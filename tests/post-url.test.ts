import { describe, expect, it } from 'vitest';
import { WpApiError, type QueryValue } from '../src/wp/client.js';
import { PostService } from '../src/wp/posts.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

const item = (id: number, type: string, slug: string, link: string): Record<string, unknown> => ({
  id,
  type,
  slug,
  link: `http://aj-ua.local${link}`,
  title: { rendered: `Item ${id}` },
  content: { rendered: '' },
});
const PAGES = [
  item(4, 'page', 'home', '/'),
  item(5, 'page', 'team', '/about/team/'),
  item(6, 'page', 'café', '/caf%C3%A9/'),
];
const PROJECTS = [item(20, 'project', 'team', '/project/team/'), item(30, 'project', '', '/?post_type=project&p=30')];

function find(url: string, draftStatus = 200): Promise<Record<string, unknown>> {
  const list =
    (items: Record<string, unknown>[]) =>
    (query: Record<string, QueryValue>): unknown =>
      items.filter((entry) => query.slug === undefined || entry.slug === query.slug);
  const byId = (items: Record<string, unknown>[], base: string): Record<string, unknown> =>
    Object.fromEntries(
      [4, 5, 6, 20, 30, 99].map((id) => [
        `wp/v2/${base}/${id}`,
        () => {
          const found = items.find((entry) => entry.id === id);
          if (!found) {
            throw new WpApiError('Invalid post ID.', 404, 'rest_post_invalid_id');
          }
          if (id === 30 && draftStatus !== 200) {
            throw new WpApiError('Sorry, you are not allowed to do that.', draftStatus, 'rest_forbidden');
          }
          return found;
        },
      ]),
    );
  const { wp } = fakeWp({
    'wp/v2/posts': [],
    'wp/v2/pages': list(PAGES),
    'wp/v2/project': list(PROJECTS),
    ...byId([], 'posts'),
    ...byId(PAGES, 'pages'),
    ...byId(PROJECTS, 'project'),
  });
  // The real client is async, so its errors arrive as rejections.
  const get = wp.get.bind(wp);
  wp.get = async (route, query) => get(route, query);
  return new PostService(wp, new SiteModel(wp)).getByUrl(url, { includeAcf: false, maxChars: 1000 });
}

describe('getByUrl', () => {
  it.each([
    ['a nested page, not another item with the same slug', 'http://aj-ua.local/about/team/', 5],
    ['a custom post type', 'https://www.aj-ua.local/project/team?utm_source=x#top', 20],
    ['the static home page', 'http://aj-ua.local', 4],
    ['an encoded address', 'http://aj-ua.local/caf%C3%A9/', 6],
    ['a plain ID link', 'http://aj-ua.local/?p=5', 5],
    ['a draft preview', 'http://aj-ua.local/?post_type=project&p=30&preview=true', 30],
    ['a wp-admin edit link', 'http://aj-ua.local/wp-admin/post.php?post=20&action=edit', 20],
  ])('finds %s', async (_label, url, id) => {
    expect((await find(url)).id).toBe(id);
  });

  it.each([
    ['an unknown address', 'http://aj-ua.local/nope/'],
    ['the right slug at the wrong path', 'http://aj-ua.local/team/'],
    ['an unknown ID', 'http://aj-ua.local/?p=99'],
    ['another site', 'https://other.test/about/team/'],
    ['an ID on another site', 'https://other.test/?p=5'],
  ])('finds nothing for %s', async (_label, url) => {
    await expect(find(url)).rejects.toThrow('No item found at');
  });

  it.each([401, 403])('reports a draft like a missing item when access is refused (%i)', async (status) => {
    await expect(find('http://aj-ua.local/?p=30', status)).rejects.toThrow('No item found at');
  });
});

describe('getByUrl when the Site Address is a separate frontend', () => {
  const HOME = item(4, 'page', 'home', '/');
  const ABOUT = item(5, 'page', 'about', '/about/');
  const onFrontend = (entry: Record<string, unknown>): Record<string, unknown> => ({
    ...entry,
    link: String(entry.link).replace('http://aj-ua.local', 'https://www.front.test'),
  });
  const { wp } = fakeWp({
    '': { home: 'https://www.front.test' },
    'wp/v2/posts/5': () => Promise.reject(new WpApiError('Invalid post ID.', 404, 'rest_post_invalid_id')),
    'wp/v2/posts': [],
    'wp/v2/project': [],
    'wp/v2/pages': [HOME, ABOUT].map(onFrontend),
    'wp/v2/pages/4': onFrontend(HOME),
    'wp/v2/pages/5': onFrontend(ABOUT),
  });
  const get = wp.get.bind(wp);
  wp.get = async (route, query) => {
    const res = await get(route, query);
    return { ...res, data: (await res.data) as never };
  };
  const posts = new PostService(wp, new SiteModel(wp));

  it.each([
    ['the frontend home page', 'https://front.test/', 4],
    ['the WordPress home page', 'http://aj-ua.local', 4],
    ['a frontend page', 'https://front.test/about', 5],
    ['the same page on the WordPress domain', 'http://aj-ua.local/about/', 5],
    ['a plain ID link on the frontend', 'https://front.test/?p=5', 5],
  ])('finds %s', async (_label, url, id) => {
    expect((await posts.getByUrl(url, { includeAcf: false, maxChars: 1000 })).id).toBe(id);
  });
});
