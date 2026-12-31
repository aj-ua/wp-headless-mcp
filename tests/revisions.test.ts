import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { registerRevisionTools } from '../src/tools/revisions.js';
import { WpApiError } from '../src/wp/client.js';
import { PostService } from '../src/wp/posts.js';
import { RevisionService } from '../src/wp/revisions.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp } from './helpers.js';

const revision = (
  id: number,
  date: string,
  author: number,
  title: string,
  content: string,
  slug = '4-revision-v1',
): { id: number; [field: string]: unknown } => ({
  id,
  date: `${date}T10:00:00`,
  author,
  slug,
  title: { raw: title },
  content: { raw: content },
  excerpt: { raw: '' },
});

/** Newest first, as WordPress returns them. */
const REVISIONS = [
  revision(50, '2026-12-01', 1, 'About us', '<p>One</p>\r\n<p>Three</p>'),
  revision(45, '2026-11-20', 2, 'Unsaved', '<p>Unsaved</p>', '4-autosave-v1'),
  revision(40, '2026-11-01', 2, 'About us', '<p>One</p>\n<p>Three</p>'),
  revision(30, '2026-10-01', 2, 'About us', '<p>One</p>\n<p>Two</p>'),
  revision(20, '2026-09-01', 1, 'About', '<p>One</p>\n<p>Two</p>'),
];

const page = (acf: unknown = []): Record<string, unknown> => ({
  id: 4,
  type: 'page',
  status: 'publish',
  link: 'http://aj-ua.local/about/',
  title: { raw: 'About us' },
  content: { raw: '<p>One</p>\n<p>Three</p>\n<p>Four</p>' },
  excerpt: { raw: '' },
  acf,
});

const apiError = (status: number, code: string) => (): never => {
  throw new WpApiError('Refused', status, code);
};

/** fakeWp counts the returned rows as the total, so paging tests check requests and rows, not totals. */
const ROUTES: Record<string, unknown> = {
  'wp/v2/pages/4': page(),
  'wp/v2/pages/4/revisions': ({ offset = 0, per_page = 10 }: Record<string, number>) =>
    REVISIONS.slice(offset, offset + per_page),
  ...Object.fromEntries(REVISIONS.map((item) => [`wp/v2/pages/4/revisions/${item.id}`, item])),
  'wp/v2/pages/4/revisions/999': apiError(404, 'rest_post_invalid_id'),
  'wp/v2/users/1': { id: 1, name: 'Olena' },
  'wp/v2/users/2': apiError(403, 'rest_user_cannot_view'),
};

interface ToolData {
  readonly revisions: unknown[];
  readonly changes: unknown[];
  readonly [key: string]: unknown;
}

async function call(
  name: string,
  args: Record<string, unknown>,
  routes: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; data: ToolData }> {
  const { wp } = fakeWp({ ...ROUTES, ...routes });
  const site = new SiteModel(wp);
  const server = new McpServer({ name: 'test', version: '0' });
  registerRevisionTools(server, wp, new PostService(wp, site), new RevisionService(wp, site));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  const result = await client.callTool({ name, arguments: { post_type: 'page', id: 4, ...args } });
  const text = (result.content as { text: string }[])[0]?.text ?? '';
  const isError = result.isError === true;
  return { isError, text, data: (isError ? {} : JSON.parse(text)) as ToolData };
}

describe('list_revisions', () => {
  it('lists who saved what, comparing with the version saved before and skipping autosaves', async () => {
    const { data } = await call('list_revisions', {});
    expect(data.revisions).toEqual([
      { revision_id: 50, date: '2026-12-01T10:00:00', author: 'Olena', text_changes: [] },
      {
        revision_id: 45,
        date: '2026-11-20T10:00:00',
        author: 'User #2',
        autosave: true,
        text_changes: ['title', 'content'],
      },
      { revision_id: 40, date: '2026-11-01T10:00:00', author: 'User #2', text_changes: ['content'] },
      { revision_id: 30, date: '2026-10-01T10:00:00', author: 'User #2', text_changes: ['title'] },
      {
        revision_id: 20,
        date: '2026-09-01T10:00:00',
        author: 'Olena',
        text_changes: 'unknown: no older version to compare with',
      },
    ]);
    expect(data).not.toHaveProperty('acf_note');
  });

  it('compares the last entry of a page with the next page', async () => {
    const { data } = await call('list_revisions', { per_page: 1, page: 3 });
    expect(data.revisions).toHaveLength(1);
    expect(data.revisions[0]).toMatchObject({ revision_id: 40, text_changes: ['content'] });
  });

  it('says that ACF changes are not covered', async () => {
    const { data } = await call('list_revisions', {}, { 'wp/v2/pages/4': page({ about_content: 'x' }) });
    expect(data.acf_note).toContain('NOT covered');
  });

  it('explains an empty history and post types without revisions', async () => {
    const empty = await call('list_revisions', {}, { 'wp/v2/pages/4/revisions': [] });
    expect(empty.data).toMatchObject({ total: 0, note: expect.stringContaining('No revisions are stored') });
    const none = await call('list_revisions', {}, { 'wp/v2/pages/4/revisions': apiError(404, 'rest_no_route') });
    expect(none.isError).toBe(true);
    expect(none.text).toContain('keeps no revisions');
  });
});

describe('compare_revision', () => {
  it('compares with the current item by default', async () => {
    const { data } = await call('compare_revision', { revision_id: 30 });
    expect(data).toMatchObject({ older: { revision_id: 30 }, newer: 'current item', text_change_count: 1 });
    expect(data.changes[0]).toMatchObject({ field: 'content', removed_text: ['Two'], added_text: ['Three', 'Four'] });
  });

  it('compares with the version before it, skipping autosaves', async () => {
    const { data } = await call('compare_revision', { revision_id: 50, compare_to: 'previous' });
    expect(data).toMatchObject({ older: { revision_id: 40 }, newer: { revision_id: 50 }, text_change_count: 0 });
  });

  it('puts the older revision first, whatever the order of the IDs in the call', async () => {
    const { data } = await call('compare_revision', { revision_id: 40, other_revision_id: 20 });
    expect(data).toMatchObject({ older: { revision_id: 20 }, newer: { revision_id: 40 } });
    expect(data.changes[0]).toMatchObject({ field: 'title', before: 'About', after: 'About us' });
  });

  it('warns that an autosave may be newer than the current item', async () => {
    expect((await call('compare_revision', { revision_id: 45 })).data).toHaveProperty('autosave_note');
  });

  it.each([
    ['a revision of another item', { revision_id: 999 }, "doesn't belong to page 4"],
    ['the oldest revision compared with the one before', { revision_id: 20, compare_to: 'previous' }, 'oldest stored'],
    ['a revision compared with itself', { revision_id: 20, other_revision_id: 20 }, 'same revision'],
  ])('refuses %s', async (_label, args, message) => {
    const result = await call('compare_revision', args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
  });
});
