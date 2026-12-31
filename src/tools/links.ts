import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { WpApiError, type WpClient } from '../wp/client.js';
import { decodeEntities } from '../wp/format.js';
import {
  AddressBook,
  checkLinks,
  collectLinks,
  isSafeToOpen,
  linkKey,
  resolveHref,
  type FoundLink,
  type LinkStatus,
} from '../wp/links.js';
import {
  findMention,
  linkableTexts,
  longerTitles,
  maskPhrases,
  type LinkableText,
  type Mention,
} from '../wp/link-suggestions.js';
import type { SiteAddresses } from '../wp/frontend.js';
import type { SiteModel } from '../wp/site-model.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';
import { getScanPage, SCAN_PAGE_SIZE } from './scan.js';

const LINK_FIELDS = 'id,type,status,link,title,content,acf,_links';
const MAX_ITEMS_PER_TYPE = 500;
const MAX_SOURCES_PER_LINK = 10;
const MAX_UNLINKED = 100;
/** Many MCP clients give up after 60 seconds. */
const TIME_BUDGET_MS = 40_000;

const UNLINKED_NOTE =
  'A hint, not an error: links from theme templates, archives, and shop pages are not visible to this check.';

const PRIVATE_FRONTEND_NOTE =
  "WordPress's Site Address is on a private network, so links to it were not opened. Check Settings > General in wp-admin.";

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

interface LoadedType {
  readonly slug: string;
  readonly items: LinkPost[];
  readonly total: number;
  /** True when drafts were wanted, but the signed-in user may not list them. */
  readonly draftsRefused: boolean;
}

/** WordPress answers 400 for the whole request when the user may not list one of the statuses. */
const isStatusRefused = (error: unknown): boolean =>
  error instanceof WpApiError && error.code === 'rest_invalid_param' && /\bstatus\b/.test(error.message);

/**
 * Reads every content type at once, with the fields needed to find links. Types whose drafts the user may not
 * list, such as WooCommerce products for an Editor, are read without them.
 */
async function loadLinkPosts(wp: WpClient, site: SiteModel, includeDrafts: boolean): Promise<LoadedType[]> {
  return Promise.all(
    (await site.postTypes()).map(async (type): Promise<LoadedType> => {
      const load = (status: string): Promise<{ items: LinkPost[]; total: number }> =>
        loadItems<LinkPost>(wp, `${type.rest_namespace}/${type.rest_base}`, {
          status,
          acf_format: 'standard',
          _fields: LINK_FIELDS,
        });
      if (includeDrafts) {
        try {
          return { slug: type.slug, ...(await load('publish,draft,pending')), draftsRefused: false };
        } catch (error) {
          if (!isStatusRefused(error)) {
            throw error;
          }
        }
      }
      return { slug: type.slug, ...(await load('publish')), draftsRefused: includeDrafts };
    }),
  );
}

/** Relative links are read as visitors would follow them: from the item, or for drafts from the home page. */
function linksOf(post: LinkPost, addresses: SiteAddresses): FoundLink[] {
  const base = post.status === 'publish' ? addresses.toPublic(post.link, post.type) : homeBase(addresses);
  return collectLinks({ html: post.content?.rendered ?? '', acf: post.acf }, base);
}

const homeBase = (addresses: SiteAddresses): string =>
  `${(addresses.frontend ?? addresses.home).href.replace(/\/+$/, '')}/`;

/** IDs of the other items a post links to, in text or through ACF relationship fields. */
function linkedIds(post: LinkPost, links: readonly FoundLink[], book: AddressBook): Set<number> {
  const related = (post._links?.['acf:post'] ?? []).map((ref) => Number(/\/(\d+)$/.exec(ref.href)?.[1]));
  const ids = [...related, ...links.map((link) => book.find(link.url))];
  return new Set(ids.filter((id): id is number => id !== undefined && id !== post.id));
}

const titleOf = (post: LinkPost): string => decodeEntities(post.title.rendered).trim();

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
        const addresses = await site.addresses();
        const types = await site.postTypes();
        const only = post_type && types.find((type) => type.slug === post_type || type.rest_base === post_type)?.slug;
        if (post_type && !only) {
          // Throws the error that lists the available types.
          await site.postTypeRoute(post_type);
        }

        // Every type is read even with post_type set: links between types decide what is known and unlinked.
        const loaded = await loadLinkPosts(wp, site, include_drafts);
        const posts = loaded.flatMap((type) => type.items);
        const published = posts.filter((post) => post.status === 'publish');
        const book = new AddressBook(addresses, published);
        /** IDs of items that another published item or a menu links to. */
        const linked = new Set<number>();
        const uses: LinkUse[] = [];

        for (const post of posts) {
          const isPublished = post.status === 'publish';
          const links = linksOf(post, addresses);
          if (isPublished) {
            linkedIds(post, links, book).forEach((id) => linked.add(id));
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
            const url = resolveHref(item.url, homeBase(addresses));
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

        const requestable = await addresses.forRequests();
        const skipped = { external: 0, not_safe_to_open: 0, private_frontend: 0 };
        const toCheck = new Map<string, URL>();
        const sources = new Map<string, LinkSource[]>();
        for (const { url, source } of uses) {
          if (book.isKnown(url)) {
            continue;
          }
          if (!addresses.isOwn(url)) {
            skipped.external += 1;
          } else if (!requestable.isOwn(url)) {
            skipped.private_frontend += 1;
          } else if (!isSafeToOpen(url)) {
            skipped.not_safe_to_open += 1;
          } else {
            const key = linkKey(url);
            toCheck.set(key, toCheck.get(key) ?? url);
            sources.set(key, [...(sources.get(key) ?? []), source]);
          }
        }

        const results = await checkLinks(new Map([...toCheck].slice(0, max_checks)), requestable, deadline);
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
        const withoutDrafts = loaded
          .filter((type) => type.draftsRefused && (!only || type.slug === only))
          .map((type) => type.slug);
        const unchecked = toCheck.size - results.size;
        const unverified = report('unverified');

        return jsonResult({
          scanned: Object.fromEntries(loaded.map((type) => [type.slug, type.items.length])),
          menus_checked: canReadMenus && !only,
          links_found: uses.length,
          addresses_requested: results.size,
          skipped: {
            external: skipped.external,
            not_safe_to_open: skipped.not_safe_to_open,
            ...(skipped.private_frontend > 0 ? { private_frontend: skipped.private_frontend } : {}),
          },
          ...(skipped.private_frontend > 0 ? { skipped_note: PRIVATE_FRONTEND_NOTE } : {}),
          ...(unchecked > 0
            ? { not_checked: unchecked, not_checked_note: 'Raise max_checks or set post_type to check the rest.' }
            : {}),
          ...(truncated.length > 0
            ? { scan_note: `Only the newest ${MAX_ITEMS_PER_TYPE} items were read for: ${truncated.join(', ')}.` }
            : {}),
          ...(withoutDrafts.length > 0
            ? {
                drafts_note: `Your WordPress user may not list drafts of: ${withoutDrafts.join(', ')}. Only published items were checked there.`,
              }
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
                  url: addresses.toPublic(post.link, post.type),
                })),
              }
            : {}),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'suggest_links',
    {
      title: 'Suggest internal links',
      description:
        'For one item, finds published items that mention it without linking to it (incoming), and published items it ' +
        'mentions without linking to them (outgoing). Matches whole titles, plus phrases you add for incoming ' +
        'mentions, in body text and ACF fields. Low confidence means the title may just be an ordinary word: read ' +
        'the context before suggesting the link. Read-only.',
      inputSchema: {
        post_type: z.string().default('post'),
        id: z.number().int().positive(),
        phrases: z
          .array(z.string().trim().min(3))
          .max(10)
          .default([])
          .describe('Other names for the item, e.g. ["web design", "website design"], matched in any letter case'),
        limit: z.number().int().min(1).max(100).default(25).describe('Most suggestions per direction'),
      },
      annotations: READ_ONLY,
    },
    async ({ post_type, id, phrases, limit }) => {
      try {
        const route = await site.postTypeRoute(post_type);
        const [target, loaded] = await Promise.all([
          wp.get<LinkPost>(`${route}/${id}`, { acf_format: 'standard', _fields: LINK_FIELDS }).then((res) => res.data),
          loadLinkPosts(wp, site, false),
        ]);
        const published = loaded.flatMap((type) => type.items);
        const addresses = await site.addresses();
        const book = new AddressBook(addresses, published);
        const others = published.filter((post) => post.id !== id);
        const titles = others.map(titleOf);
        const textsOf = (post: LinkPost): LinkableText[] =>
          linkableTexts({ html: post.content?.rendered ?? '', acf: post.acf });
        const edit = (post: LinkPost): string => `${wp.siteUrl}/wp-admin/post.php?post=${post.id}&action=edit`;
        const describe = (post: LinkPost, found: Mention): Record<string, unknown> => ({
          id: post.id,
          type: post.type,
          title: titleOf(post),
          url: addresses.toPublic(post.link, post.type),
          confidence: found.confidence,
          mention: found.mention,
          field: found.field,
          context: found.context,
          ...(found.plain ? { plain_text_field: true } : {}),
        });
        const best = (items: Record<string, unknown>[]): Record<string, unknown>[] => [
          ...items.filter((item) => item.confidence === 'high'),
          ...items.filter((item) => item.confidence === 'low'),
        ];

        // Incoming links only make sense for a page visitors can open.
        const incoming: Record<string, unknown>[] = [];
        if (target.status === 'publish') {
          const longer = longerTitles(titleOf(target), titles);
          const wanted = [
            ...phrases.map((text) => ({ text, given: true })),
            // Nobody links to the home page by its title ("Home").
            ...(book.isHome(new URL(target.link)) ? [] : [{ text: titleOf(target), given: false }]),
          ];
          for (const post of others) {
            if (linkedIds(post, linksOf(post, addresses), book).has(id)) {
              continue;
            }
            const found = findMention(maskPhrases(textsOf(post), longer), wanted);
            if (found) {
              incoming.push({ ...describe(post, found), edit_url: edit(post) });
            }
          }
        }

        const outgoing: Record<string, unknown>[] = [];
        const linked = linkedIds(target, linksOf(target, addresses), book);
        const targetTexts = textsOf(target);
        for (const post of others) {
          if (linked.has(post.id) || book.isHome(new URL(post.link))) {
            continue;
          }
          const title = titleOf(post);
          const masked = maskPhrases(targetTexts, longerTitles(title, [...titles, titleOf(target)]));
          const found = findMention(masked, [{ text: title, given: false }]);
          if (found) {
            outgoing.push(describe(post, found));
          }
        }

        const truncated = loaded.filter((type) => type.total > type.items.length).map((type) => type.slug);
        return jsonResult({
          item: {
            id: target.id,
            type: target.type,
            status: target.status,
            title: titleOf(target),
            edit_url: edit(target),
          },
          scanned: Object.fromEntries(loaded.map((type) => [type.slug, type.items.length])),
          ...(truncated.length > 0
            ? { scan_note: `Only the newest ${MAX_ITEMS_PER_TYPE} items were read for: ${truncated.join(', ')}.` }
            : {}),
          incoming_total: incoming.length,
          ...(target.status === 'publish'
            ? {}
            : { incoming_note: 'Not checked, because the item is not published yet.' }),
          incoming: best(incoming).slice(0, limit),
          outgoing_total: outgoing.length,
          outgoing: best(outgoing).slice(0, limit),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
