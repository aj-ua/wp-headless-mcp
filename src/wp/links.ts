import { decodeEntities, htmlToText, looksLikeHtml } from './format.js';
import type { SiteAddresses } from './frontend.js';

const LINK_TEXT_CHARS = 80;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 10_000;
const CONCURRENCY = 5;

const IMAGE_FILE = /\.(jpe?g|png|gif|webp|avif|svg|ico)$/i;

/**
 * Query parameters that only choose what a page shows. Links with any other parameter are not
 * opened, because some act on a plain GET (add-to-cart, logout, delete with a nonce).
 */
const SAFE_PARAMS =
  /^(p|page_id|post_type|cat|tag|s|paged|page|lang|orderby|order|utm_\w+|attribute_\w+|filter_\w+|gclid|fbclid)$/i;

/** Paths that sign in or out, run tasks, or are not pages. index.php is an ordinary address. */
const UNSAFE_PATH = /\/wp-(admin|json)(\/|$)|logout|\/(?!index\.php)[^/]+\.php(\/|$)/i;

/** A link as written in an item, with the field it was found in. */
export interface FoundLink {
  readonly url: URL;
  readonly text: string;
  /** "content" or an ACF path such as "acf.images[0].info". */
  readonly field: string;
}

export type LinkStatus =
  /** Works, including after a temporary redirect. */
  | { readonly kind: 'ok' }
  | { readonly kind: 'broken'; readonly reason: string }
  | { readonly kind: 'redirects_to_home' }
  | { readonly kind: 'redirected'; readonly to: string }
  /** The site didn't give a clear answer, e.g. a timeout or a blocked request. */
  | { readonly kind: 'unverified'; readonly reason: string };

const bareHost = (url: URL): string => url.host.replace(/^www\./, '');

function decodePath(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/** Compares addresses without scheme, "www.", trailing slash, or #fragment. */
export function linkKey(url: URL, withQuery = true): string {
  return `${bareHost(url)}${decodePath(url.pathname).replace(/\/+$/, '')}${withQuery ? url.search : ''}`;
}

export function isSameSite(url: URL, site: URL): boolean {
  return bareHost(url) === bareHost(site);
}

/** True when opening the link can only show a page. */
export function isSafeToOpen(url: URL): boolean {
  return (
    !UNSAFE_PATH.test(decodePath(url.pathname)) && [...url.searchParams.keys()].every((key) => SAFE_PARAMS.test(key))
  );
}

/** Resolves an href to an http(s) URL; undefined for #anchors, mailto:, tel:, and invalid values. */
export function resolveHref(href: string, base: string): URL | undefined {
  const value = decodeEntities(href).trim();
  if (value === '' || value.startsWith('#')) {
    return undefined;
  }
  try {
    const url = new URL(value, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

function linksInHtml(html: string, field: string, base: string): FoundLink[] {
  const anchors = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .matchAll(/<a\s(?:[^>]*?\s)?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi);
  return [...anchors].flatMap(([, double, single, inner = '']) => {
    const url = resolveHref(double ?? single ?? '', base);
    return url ? [{ url, text: htmlToText(inner).slice(0, LINK_TEXT_CHARS), field }] : [];
  });
}

/** Collects links from ACF values: rich text, URL fields, and link fields. Images and files are skipped. */
function linksInAcf(value: unknown, field: string, base: string): FoundLink[] {
  if (typeof value === 'string') {
    if (looksLikeHtml(value)) {
      return linksInHtml(value, field, base);
    }
    const url = /^https?:\/\/\S+$/i.test(value.trim()) ? resolveHref(value, base) : undefined;
    return url && !IMAGE_FILE.test(url.pathname) ? [{ url, text: '', field }] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => linksInAcf(item, `${field}[${i}]`, base));
  }
  if (value === null || typeof value !== 'object') {
    return [];
  }
  const obj = value as Record<string, unknown>;
  // Media files, and related posts (WP_Post objects), which are read from the item's REST links instead.
  if ('mime_type' in obj || ('ID' in obj && 'post_type' in obj)) {
    return [];
  }
  if (typeof obj.url === 'string' && 'title' in obj && 'target' in obj) {
    const url = resolveHref(obj.url, base);
    return url ? [{ url, text: String(obj.title).slice(0, LINK_TEXT_CHARS), field }] : [];
  }
  return Object.entries(obj).flatMap(([key, inner]) => linksInAcf(inner, `${field}.${key}`, base));
}

/** Every link in an item's body and ACF fields. Relative links are resolved against `base`. */
export function collectLinks(item: { readonly html: string; readonly acf: unknown }, base: string): FoundLink[] {
  return [...linksInHtml(item.html, 'content', base), ...linksInAcf(item.acf, 'acf', base)];
}

/** Published items by address, so links to them need no request. */
export class AddressBook {
  private readonly ids = new Map<string, number>();
  private readonly exact = new Set<string>();

  public constructor(
    private readonly site: SiteAddresses,
    items: readonly { readonly id: number; readonly link: string; readonly type?: string }[],
  ) {
    for (const item of items) {
      for (const link of new Set([item.link, site.toPublic(item.link, item.type)])) {
        const url = new URL(link);
        this.ids.set(site.key(url), item.id);
        this.exact.add(linkKey(url));
      }
    }
  }

  public isHome(url: URL): boolean {
    return this.site.isHome(url);
  }

  /**
   * True when a link needs no request. A path that is published on the frontend can be missing on the
   * WordPress domain, or the other way around, so the domain has to match too.
   */
  public isKnown(url: URL): boolean {
    return (
      this.isHome(url) || (this.find(url) !== undefined && (this.hasDomainOf(url) || this.site.isHome(url, false)))
    );
  }

  /** The published item a link points to, if any. */
  public find(url: URL): number | undefined {
    const exact = this.ids.get(this.site.key(url));
    if (exact !== undefined || url.search === '') {
      return exact;
    }
    if (!this.site.isHome(url, false)) {
      return this.ids.get(this.site.key(url, false));
    }
    // On the home page the query picks the content: /?p=12 is post 12, or a dead link if there is no such post.
    const id = Number(url.searchParams.get('p') ?? url.searchParams.get('page_id'));
    return [...this.ids.values()].includes(id) ? id : undefined;
  }

  private hasDomainOf(url: URL): boolean {
    return this.exact.has(linkKey(url)) || this.exact.has(linkKey(url, false));
  }
}

/** Requests one address without credentials. Error answers to HEAD are confirmed with GET. */
async function request(url: URL): Promise<Response> {
  const send = async (method: 'HEAD' | 'GET'): Promise<Response> => {
    const response = await fetch(url, { method, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await response.body?.cancel();
    return response;
  };
  const head = await send('HEAD');
  return head.status >= 400 && head.status !== 429 ? send('GET') : head;
}

/** Opens an internal link and follows redirects, as long as they stay on the site and are safe to open. */
export async function checkLink(link: URL, site: SiteAddresses): Promise<LinkStatus> {
  let url = new URL(`${link.pathname}${link.search}`, site.originFor(link));
  const start = linkKey(url);
  const startsAtHome = site.isHome(url);
  let permanent = true;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const { status, headers } = await request(url);
      const location = headers.get('location');

      if (status >= 300 && status < 400 && location) {
        permanent &&= status === 301 || status === 308;
        const from = url.href;
        const target = new URL(location, url);
        url = site.redirectTarget(target);
        // WordPress only drops the port here, whether or not the page exists, so following it would never end.
        if (url.href === from && target.href !== from) {
          return { kind: 'unverified', reason: `WordPress redirects to its own address, ${target.origin}` };
        }
        if (site.isHome(url) && !startsAtHome) {
          return { kind: 'redirects_to_home' };
        }
        if (!site.isOwn(url) || !isSafeToOpen(url)) {
          return permanent ? { kind: 'redirected', to: url.href } : { kind: 'ok' };
        }
        continue;
      }
      // Firewalls and maintenance mode answer 401, 403, 429, or 503, which says nothing about the page.
      if ([401, 403, 429, 503].includes(status)) {
        return { kind: 'unverified', reason: `HTTP ${status}` };
      }
      if (status >= 400) {
        return { kind: 'broken', reason: `HTTP ${status}` };
      }
      return permanent && linkKey(url) !== start ? { kind: 'redirected', to: url.href } : { kind: 'ok' };
    }
    return { kind: 'broken', reason: 'Redirect loop' };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    return { kind: 'unverified', reason: timedOut ? 'No answer within 10 seconds' : 'Request failed' };
  }
}

/**
 * Checks links a few at a time until the deadline. Links left out of the result were not checked.
 * Stops early when the site answers 429 (too many requests).
 */
export async function checkLinks(
  links: ReadonlyMap<string, URL>,
  site: SiteAddresses,
  deadline: number,
): Promise<Map<string, LinkStatus>> {
  const results = new Map<string, LinkStatus>();
  const queue = [...links];
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && Date.now() < deadline) {
      const next = queue.shift();
      if (!next) {
        return;
      }
      const status = await checkLink(next[1], site);
      results.set(next[0], status);
      stopped ||= status.kind === 'unverified' && status.reason === 'HTTP 429';
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}
