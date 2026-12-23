import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WpClient } from '../wp/client.js';
import { decodeEntities } from '../wp/format.js';
import {
  AddressBook,
  checkLinks,
  collectLinks,
  isSafeToOpen,
  isSameSite,
  linkKey,
  resolveHref,
  type LinkStatus,
} from '../wp/links.js';
import type { SiteModel } from '../wp/site-model.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';
import { getScanPage, SCAN_PAGE_SIZE } from './scan.js';

const MAX_ITEMS_PER_TYPE = 500;
const MAX_SOURCES_PER_LINK = 10;
const MAX_UNLINKED = 100;
/** Many MCP clients give up after 60 seconds. */
const TIME_BUDGET_MS = 40_000;

const UNLINKED_NOTE =
  'A hint, not an error: links from theme templates, archives, and shop pages are not visible to this check.';

interface LinkPost {
  readonly id: number;
  readonly type: string;
  readonly status: string;
  readonly link: string;
  readonly title: { readonly rendered: string };
  readonly content?: { readonly rendered: string };
  readonly acf?: unknown;
  /** ACF lists related posts here whatever the field's return format is. */
  readonly _links?: { readonly 'acf:post'?: { readonly href: string }[] };
}

interface MenuItem {
  readonly id: number;
  readonly title: { readonly rendered: string };
  readonly url: string;
  readonly type: string;
  readonly object_id: number;
}

/** Where a link was found. */
interface LinkSource {
  readonly id?: number;
  readonly type: string;
  readonly status?: string;
  readonly title: string;
  readonly field?: string;
  readonly link_text?: string;
  readonly edit_url: string;
}

interface LinkUse {
  readonly url: URL;
  readonly source: LinkSource;
}

/** Reads all items of a type, up to the limit, a page at a time. */
async function loadItems<T>(
  wp: WpClient,
  route: string,
  query: Record<string, string>,
): Promise<{ items: T[]; total: number }> {
  const items: T[] = [];
  for (let page = 1; page <= MAX_ITEMS_PER_TYPE / SCAN_PAGE_SIZE; page += 1) {
    const res = await getScanPage<T>(wp, route, page, query);
    items.push(...(res?.data ?? []));
    if (!res || page >= (res.totalPages ?? 1)) {
      return { items, total: items.length };
    }
    if (page === MAX_ITEMS_PER_TYPE / SCAN_PAGE_SIZE) {
      return { items, total: res.total ?? items.length };
    }
  }
  return { items, total: items.length };
}

export function registerLinkTools(server: McpServer, wp: WpClient, site: SiteModel, canReadMenus: boolean): void {
  server.registerTool(
    'check_links',
    {
      title: 'Check internal links',
      description:
        'Finds internal links that are broken, permanently redirected, or redirected to the home page (usually a deleted ' +
        'page), in body text, ACF fields, and, for Administrators, menus. Also lists published items that no scanned ' +
        'content links to. Read-only; can take up to a minute. External links, images, #anchors, and links made by ' +
        'the theme are not checked. Fix links in a draft copy, or tell the user where to edit them.',
      inputSchema: {
        post_type: z
          .string()
          .optional()
          .describe('Only report on this post type, e.g. "page". Omit for all content and menus.'),
        include_drafts: z.boolean().default(false).describe('Also check links in drafts and items pending review'),
        include_unlinked: z.boolean().default(true).describe('Also list published items nothing links to'),
        max_checks: z
          .number()
          .int()
          .min(1)
          .max(300)
          .default(100)
          .describe('Most addresses to request. Links to known published items need no request.'),
      },
      annotations: READ_ONLY,
    },
    async ({ post_type, include_drafts, include_unlinked, max_checks }) => {
      const deadline = Date.now() + TIME_BUDGET_MS;
      try {
        const siteUrl = new URL(wp.siteUrl);
        const types = await site.postTypes();
        const only = post_type && types.find((type) => type.slug === post_type || type.rest_base === post_type)?.slug;
        if (post_type && !only) {
          // Throws the error that lists the available types.
          await site.postTypeRoute(post_type);
        }

        // Every type is read even with post_type set: links between types decide what is known and unlinked.
        const loaded = await Promise.all(
          types.map(async (type) => ({
            slug: type.slug,
            ...(await loadItems<LinkPost>(wp, `${type.rest_namespace}/${type.rest_base}`, {
              status: include_drafts ? 'publish,draft,pending' : 'publish',
              acf_format: 'standard',
              _fields: 'id,type,status,link,title,content,acf,_links',
            })),
          })),
        );
        const posts = loaded.flatMap((type) => type.items);
        const published = posts.filter((post) => post.status === 'publish');
        const book = new AddressBook(siteUrl, published);
        /** IDs of items that another published item or a menu links to. */
        const linked = new Set<number>();
        const uses: LinkUse[] = [];

        for (const post of posts) {
          const isPublished = post.status === 'publish';
          const base = isPublished ? post.link : `${wp.siteUrl}/`;
          const links = collectLinks({ html: post.content?.rendered ?? '', acf: post.acf }, base);
          if (isPublished) {
            const related = (post._links?.['acf:post'] ?? []).map((ref) => Number(/\/(\d+)$/.exec(ref.href)?.[1]));
            [...related, ...links.map((link) => book.find(link.url))]
              .filter((id): id is number => id !== undefined && id !== post.id)
              .forEach((id) => linked.add(id));
          }
          if (only && post.type !== only) {
            continue;
          }
          for (const link of links) {
            uses.push({
              url: link.url,
              source: {
                id: post.id,
                type: post.type,
                ...(isPublished ? {} : { status: post.status }),
                title: decodeEntities(post.title.rendered) || '(no title)',
                field: link.field,
                ...(link.text ? { link_text: link.text } : {}),
                edit_url: `${wp.siteUrl}/wp-admin/post.php?post=${post.id}&action=edit`,
              },
            });
          }
        }

        if (canReadMenus) {
          const menuItems = await loadItems<MenuItem>(wp, 'wp/v2/menu-items', {
            _fields: 'id,title,url,type,object_id',
          });
          for (const item of menuItems.items) {
            const url = resolveHref(item.url, `${wp.siteUrl}/`);
            const id = item.type === 'post_type' ? item.object_id : url && book.find(url);
            if (id !== undefined) {
              linked.add(id);
            }
            if (url && !only) {
              uses.push({
                url,
                source: {
                  type: 'menu_item',
                  title: decodeEntities(item.title.rendered),
                  edit_url: `${wp.siteUrl}/wp-admin/nav-menus.php`,
                },
              });
            }
          }
        }

        const skipped = { external: 0, not_safe_to_open: 0 };
        const toCheck = new Map<string, URL>();
        const sources = new Map<string, LinkSource[]>();
        for (const { url, source } of uses) {
          if (book.isHome(url) || book.find(url) !== undefined) {
            continue;
          }
          if (!isSameSite(url, siteUrl)) {
            skipped.external += 1;
          } else if (!isSafeToOpen(url)) {
            skipped.not_safe_to_open += 1;
          } else {
            const key = linkKey(url);
            toCheck.set(key, toCheck.get(key) ?? url);
            sources.set(key, [...(sources.get(key) ?? []), source]);
          }
        }

        const results = await checkLinks(new Map([...toCheck].slice(0, max_checks)), siteUrl, deadline);
        const report = (kind: LinkStatus['kind']): Record<string, unknown>[] =>
          [...results].flatMap(([key, status]) => {
            if (status.kind !== kind) {
              return [];
            }
            const found = sources.get(key) ?? [];
            return [
              {
                url: toCheck.get(key)!.href,
                ...('reason' in status ? { reason: status.reason } : {}),
                ...('to' in status ? { new_url: status.to } : {}),
                found_in: found.slice(0, MAX_SOURCES_PER_LINK),
                ...(found.length > MAX_SOURCES_PER_LINK ? { found_in_total: found.length } : {}),
              },
            ];
          });

        const unlinked = published.filter(
          (post) => (!only || post.type === only) && !linked.has(post.id) && !book.isHome(new URL(post.link)),
        );
        const truncated = loaded.filter((type) => type.total > type.items.length).map((type) => type.slug);
        const unchecked = toCheck.size - results.size;
        const unverified = report('unverified');

        return jsonResult({
          scanned: Object.fromEntries(loaded.map((type) => [type.slug, type.items.length])),
          menus_checked: canReadMenus && !only,
          links_found: uses.length,
          addresses_requested: results.size,
          skipped,
          ...(unchecked > 0
            ? { not_checked: unchecked, not_checked_note: 'Raise max_checks or set post_type to check the rest.' }
            : {}),
          ...(truncated.length > 0
            ? { scan_note: `Only the newest ${MAX_ITEMS_PER_TYPE} items were read for: ${truncated.join(', ')}.` }
            : {}),
          broken: report('broken'),
          redirects_to_home: report('redirects_to_home'),
          redirected: report('redirected'),
          ...(unverified.length > 0 ? { unverified } : {}),
          ...(include_unlinked
            ? {
                unlinked_total: unlinked.length,
                unlinked_note: UNLINKED_NOTE,
                unlinked: unlinked.slice(0, MAX_UNLINKED).map((post) => ({
                  id: post.id,
                  type: post.type,
                  title: decodeEntities(post.title.rendered),
                  url: post.link,
                })),
              }
            : {}),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
