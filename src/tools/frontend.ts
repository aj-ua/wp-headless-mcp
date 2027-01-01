import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WpClient } from '../wp/client.js';
import { decodeEntities } from '../wp/format.js';
import {
  checkPage,
  checkPages,
  FRONTEND_CHECK_FIELDS,
  summarize,
  type CheckedPost,
  type FrontendIssue,
  type PageCheck,
} from '../wp/frontend-check.js';
import type { SiteAddresses } from '../wp/frontend.js';
import { findPostByUrl } from '../wp/posts.js';
import type { SiteModel } from '../wp/site-model.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';

/** MCP clients often give up after 60 seconds. */
const TIME_BUDGET_MS = 40_000;
const MAX_LINKS = 20;
const MAX_TEXTS_ONE = 10;
const MAX_TEXTS_SCAN = 2;

const DESCRIPTIONS: Readonly<Record<FrontendIssue, string>> = {
  missing_page: 'The item is published in WordPress, but its page is not on the frontend.',
  content_differs:
    'Some text from WordPress is not on the page. Either the page is outdated, or the frontend does not show that field.',
  canonical_missing: 'The page has no canonical address.',
  canonical_on_wordpress: 'The canonical address points to the WordPress domain, so search engines may list that one.',
  canonical_other_page: 'The canonical address names another page.',
  noindex: 'The page tells search engines not to list it, but WordPress does not ask for that.',
  indexable:
    'The item is set to noindex in WordPress, but the page does not say so. Ignore this if the whole WordPress backend is set to noindex.',
};

const describe = (issues: Iterable<FrontendIssue>): Record<string, string> =>
  Object.fromEntries([...issues].map((code) => [code, DESCRIPTIONS[code]]));

const itemOf = ({ post, url }: PageCheck): Record<string, unknown> => ({
  id: post.id,
  type: post.type,
  title: decodeEntities(post.title.rendered),
  url,
});

function oneResult(check: PageCheck): Record<string, unknown> {
  const { post } = check;
  return {
    item: itemOf(check),
    result: check.unverified ? 'unverified' : check.issues.length > 0 ? 'issues_found' : 'ok',
    ...(check.unverified ? { reason: check.unverified } : {}),
    ...(check.reason ? { reason: check.reason } : {}),
    issues: describe(check.issues),
    ...(check.redirectedTo ? { redirected_to: check.redirectedTo } : {}),
    ...(check.textsChecked > 0
      ? {
          texts_checked: check.textsChecked,
          texts_missing: check.missing.length,
          missing_text: check.missing.slice(0, MAX_TEXTS_ONE),
        }
      : {}),
    ...(check.onlyInPageData > 0
      ? { texts_only_in_page_data: check.onlyInPageData, page_data_note: 'These may appear once JavaScript has run.' }
      : {}),
    ...(check.canonical !== undefined ? { canonical: check.canonical, indexable: check.indexable } : {}),
    ...(check.wordpressLinks.length > 0 ? { links_to_wordpress: check.wordpressLinks.slice(0, MAX_LINKS) } : {}),
    changed_in_wordpress: post.modified_gmt ? `${post.modified_gmt}Z` : post.modified,
    ...(Object.keys(check.cache).length > 0 ? { cache_headers: check.cache } : {}),
  };
}

function scanResult(checked: readonly PageCheck[], notChecked: number): Record<string, unknown> {
  const { checks, fieldsNotShown, backendIsNoindex } = summarize(checked);
  const counts: Partial<Record<FrontendIssue, number>> = {};
  const links = new Map<string, number>();
  for (const check of checks) {
    check.issues.forEach((code) => (counts[code] = (counts[code] ?? 0) + 1));
    check.wordpressLinks.forEach((link) => links.set(link, (links.get(link) ?? 0) + 1));
  }

  const notes: string[] = [];
  const isMissing = (check: PageCheck): boolean => check.issues.includes('missing_page');
  const withoutPages = [...new Set(checks.map((check) => check.post.type))].filter((type) => {
    const pages = checks.filter((check) => check.post.type === type);
    return pages.length >= 2 && pages.every(isMissing);
  });
  if (withoutPages.length > 0) {
    notes.push(
      `No checked page exists for: ${withoutPages.join(', ')}. The frontend may use another path for them ` +
        '(set it in FRONTEND_PATHS) or have no pages for them.',
    );
  }
  if (backendIsNoindex) {
    const blocked = checks.filter((check) => check.indexable === false).length;
    notes.push(
      'WordPress sets every checked item to noindex, probably for the whole backend, so that was not compared. ' +
        `On the frontend, ${blocked} of ${checks.length} pages are noindex${blocked > 0 ? '; on a live site, check that this is wanted' : ''}.`,
    );
  }

  const withIssues = checks.filter((check) => check.issues.length > 0);
  const unverified = checks.filter((check) => check.unverified);
  const topLinks = [...links].sort((a, b) => b[1] - a[1]);
  return {
    pages_checked: checks.length,
    ...(notChecked > 0 ? { not_checked: notChecked } : {}),
    pages_without_issues: checks.length - withIssues.length - unverified.length,
    issue_counts: counts,
    issue_descriptions: describe(Object.keys(counts) as FrontendIssue[]),
    items: withIssues.map((check) => ({
      ...itemOf(check),
      issues: check.issues,
      ...(check.reason ? { reason: check.reason } : {}),
      ...(check.missing.length > 0
        ? { texts_missing: check.missing.length, missing_text: check.missing.slice(0, MAX_TEXTS_SCAN) }
        : {}),
      changed_in_wordpress: check.post.modified_gmt ? `${check.post.modified_gmt}Z` : check.post.modified,
    })),
    ...(Object.keys(fieldsNotShown).length > 0 ? { fields_not_shown_anywhere: fieldsNotShown } : {}),
    ...(topLinks.length > 0
      ? {
          links_to_wordpress: topLinks.slice(0, MAX_LINKS).map(([url, pages]) => ({ url, on_pages: pages })),
          links_to_wordpress_total: topLinks.length,
        }
      : {}),
    ...(unverified.length > 0
      ? { unverified: unverified.map((check) => ({ ...itemOf(check), reason: check.unverified })) }
      : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

async function loadOne(
  wp: WpClient,
  site: SiteModel,
  ref: { post_type: string | undefined; id: number | undefined; url: string | undefined },
): Promise<CheckedPost> {
  let { id, post_type: type } = ref;
  if (ref.url !== undefined) {
    const found = await findPostByUrl<{ id: number; type: string; link: string }>(wp, site, ref.url, 'id,type,link');
    if (!found) {
      throw new Error(`No item found at ${ref.url}. Check the address, or pass post_type and id.`);
    }
    ({ id, type } = found);
  }
  const route = await site.postTypeRoute(type ?? 'post');
  // Fresh, because a cached answer could be older than the page.
  const post = (
    await wp.getFresh<CheckedPost>(`${route}/${id}`, { acf_format: 'standard', _fields: FRONTEND_CHECK_FIELDS })
  ).data;
  if (post.status !== 'publish') {
    throw new Error(`Item ${id} is not published (${post.status}), so it has no page on the frontend.`);
  }
  return post;
}

/** The most recently changed published items. */
async function loadRecent(
  wp: WpClient,
  site: SiteModel,
  addresses: SiteAddresses,
  postType: string | undefined,
  maxItems: number,
): Promise<CheckedPost[]> {
  const types = postType
    ? [postType]
    : (await site.postTypes()).map((type) => type.slug).filter((slug) => !addresses.staysOnWordPress(slug));
  const lists = await Promise.all(
    types.map(async (type) => {
      const res = await wp.getFresh<CheckedPost[]>(await site.postTypeRoute(type), {
        status: 'publish',
        orderby: 'modified',
        order: 'desc',
        per_page: maxItems,
        acf_format: 'standard',
        _fields: FRONTEND_CHECK_FIELDS,
      });
      return res.data;
    }),
  );
  return lists
    .flat()
    .sort((a, b) => b.modified.localeCompare(a.modified))
    .slice(0, maxItems);
}

/** Registered only when the site has a separate frontend. */
export function registerFrontendTools(server: McpServer, wp: WpClient, site: SiteModel): void {
  server.registerTool(
    'check_frontend',
    {
      title: 'Compare the frontend with WordPress',
      description:
        'Opens frontend pages as a visitor and compares them with WordPress: missing pages, text that differs, ' +
        'canonical address, noindex, and links that lead to WordPress instead of the frontend. Pass url, or post_type ' +
        'and id, for one item with cache details. Without them it checks the most recently changed items. Results are ' +
        'findings to look at, not proof: a frontend can leave out fields on purpose. "unverified" pages gave no clear ' +
        'answer, for example because they are built in the browser.',
      inputSchema: {
        url: z.string().url().optional().describe('Address of one item, on the frontend or on WordPress'),
        post_type: z.string().optional().describe('Post type slug: of the item, or to limit the scan'),
        id: z.number().int().positive().optional().describe('ID of one item; post_type defaults to "post"'),
        max_items: z.number().int().min(1).max(100).default(30).describe('Items to check in a scan'),
      },
      annotations: READ_ONLY,
    },
    async ({ url, post_type, id, max_items }) => {
      try {
        if (url !== undefined && id !== undefined) {
          throw new Error('Pass either url or id, not both.');
        }
        const deadline = Date.now() + TIME_BUDGET_MS;
        const addresses = await (await site.addresses()).forRequests();
        if (!addresses.frontend) {
          throw new Error(
            'The frontend that WordPress names is on a private network, so it is not opened. Set FRONTEND_URL to allow it.',
          );
        }
        if (post_type !== undefined && addresses.staysOnWordPress(post_type)) {
          throw new Error(`FRONTEND_PATHS keeps "${post_type}" on WordPress, so it has no pages on the frontend.`);
        }

        if (url !== undefined || id !== undefined) {
          const post = await loadOne(wp, site, { post_type, id, url });
          if (!addresses.isOnFrontend(new URL(addresses.toPublic(post.link, post.type)))) {
            throw new Error(`Item ${post.id} (${post.type}) stays on WordPress, so it has no page on the frontend.`);
          }
          return jsonResult(oneResult(await checkPage(post, addresses, deadline)));
        }

        const posts = (await loadRecent(wp, site, addresses, post_type, max_items)).filter((post) =>
          addresses.isOnFrontend(new URL(addresses.toPublic(post.link, post.type))),
        );
        const checks = await checkPages(posts, addresses, deadline);
        return jsonResult({
          frontend: addresses.frontend.href,
          ...scanResult(checks, posts.length - checks.length),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
