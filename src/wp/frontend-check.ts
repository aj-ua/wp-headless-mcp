import domino from '@mixmark-io/domino';
import { decodeEntities, looksLikeHtml } from './format.js';
import type { SiteAddresses } from './frontend.js';
import { isSafeToOpen, linkKey, resolveHref } from './links.js';
import type { YoastHeadJson } from './seo.js';
import type { WpRendered } from './types.js';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const CONCURRENCY = 5;
/** Shorter texts are left out: they are often settings, and they match by accident. */
const MIN_TEXT_CHARS = 20;
const MAX_TEXTS = 300;
/** Pages with less text than this are most likely built in the browser. */
const MIN_PAGE_CHARS = 50;
const SNIPPET_CHARS = 120;

const CACHE_HEADERS = ['age', 'cache-control', 'last-modified', 'x-vercel-cache', 'x-nextjs-cache', 'cf-cache-status'];
const BLOCK_TAG =
  /<\/?(?:p|h[1-6]|li|ul|ol|div|section|td|th|tr|blockquote|figcaption|dd|dt|summary|pre|br|hr)\b[^>]*>/gi;
const MEDIA_FILE = /\/uploads\/|\.(?!html?$|php$)[a-z0-9]{2,5}$/i;

export const FRONTEND_CHECK_FIELDS = 'id,type,status,link,modified,modified_gmt,title,content,acf,yoast_head_json';

/** A published item as WordPress has it now. */
export interface CheckedPost {
  readonly id: number;
  readonly type: string;
  readonly status: string;
  readonly link: string;
  readonly modified: string;
  readonly modified_gmt?: string;
  readonly title: WpRendered;
  readonly content?: { readonly rendered: string; readonly protected?: boolean };
  readonly acf?: unknown;
  readonly yoast_head_json?: YoastHeadJson;
}

export interface TextPart {
  /** "title", "content", or an ACF path without positions, such as "acf.sections[].text". */
  readonly field: string;
  readonly text: string;
}

export type FrontendIssue =
  | 'missing_page'
  | 'content_differs'
  | 'canonical_missing'
  | 'canonical_on_wordpress'
  | 'canonical_other_page'
  | 'noindex'
  | 'indexable';

export interface PageCheck {
  readonly post: CheckedPost;
  readonly url: string;
  /** Set when the page gave no clear answer; nothing else was checked then. */
  readonly unverified?: string;
  readonly issues: FrontendIssue[];
  /** Why the page counts as missing. */
  readonly reason?: string;
  readonly redirectedTo?: string;
  readonly canonical?: string | null;
  /** False when the page tells search engines not to list it. */
  readonly indexable?: boolean;
  readonly checkedFields: string[];
  readonly missing: TextPart[];
  readonly textsChecked: number;
  /** Texts that are only in the page's scripts or attributes, so they may appear once JavaScript runs. */
  readonly onlyInPageData: number;
  readonly wordpressLinks: string[];
  readonly cache: Record<string, string>;
}

/** Letters and digits only, so quotes, spacing, and markup inside sentences don't matter. */
const squash = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

function plainText(html: string): string {
  const holder = domino.createDocument().createElement('div');
  holder.innerHTML = html;
  return holder.textContent ?? '';
}

function splitText(value: string, field: string): TextPart[] {
  const text = looksLikeHtml(value)
    ? plainText(
        value
          .replace(/<!--[\s\S]*?-->|<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, '')
          .replace(/\s+/g, ' ')
          .replace(BLOCK_TAG, '\n'),
      )
    : decodeEntities(value);
  return text
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(
      (line) =>
        squash(line).length >= MIN_TEXT_CHARS &&
        // One long word is a setting, an address, or a token.
        !/^[\x21-\x7e]+$/.test(line) &&
        !/^(?:https?:)?\/\//i.test(line),
    )
    .map((line) => ({ field, text: line }));
}

function acfTexts(value: unknown, field: string): TextPart[] {
  if (typeof value === 'string') {
    return splitText(value, field);
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => acfTexts(item, `${field}[]`));
  }
  if (value === null || typeof value !== 'object') {
    return [];
  }
  // Media files, related posts, terms, and users: their text belongs to another item.
  if (['mime_type', 'post_type', 'term_id', 'user_email'].some((key) => key in value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, inner]) => acfTexts(inner, `${field}.${key}`));
}

/** The texts of an item that its page should show. */
export function textsOf(post: CheckedPost): TextPart[] {
  // The text of a password-protected item must not be on its page.
  if (post.content?.protected) {
    return [];
  }
  return [...splitText(post.content?.rendered ?? '', 'content'), ...acfTexts(post.acf ?? [], 'acf')].slice(
    0,
    MAX_TEXTS,
  );
}

interface FetchedPage {
  readonly url: URL;
  readonly status: number;
  readonly headers: Headers;
  readonly html: string;
}

/** Reads a page up to the size limit; undefined when it is larger. */
async function readBody(response: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).byteLength;
    if (size > MAX_PAGE_BYTES) {
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Opens a frontend page without any login. Redirects are followed only on the frontend.
 * Returns a text when the page can't be judged.
 */
async function fetchPage(start: URL, site: SiteAddresses, deadline: number): Promise<FetchedPage | string> {
  const signal = AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now())));
  let url = start;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetch(url, { redirect: 'manual', signal, headers: { accept: 'text/html' } });
      const { status, headers } = response;
      const location = headers.get('location');
      if (status >= 300 && status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, url);
        if (!site.isOnFrontend(url) || !isSafeToOpen(url)) {
          return `Redirects to ${url.origin}${url.pathname}`;
        }
        continue;
      }
      if (status === 404 || status === 410) {
        await response.body?.cancel();
        return { url, status, headers, html: '' };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return `HTTP ${status}`;
      }
      if (!(headers.get('content-type') ?? '').includes('html')) {
        await response.body?.cancel();
        return 'The address does not return an HTML page';
      }
      const html = await readBody(response);
      return html === undefined ? 'The page is larger than 2 MB' : { url, status, headers, html };
    }
    return 'Too many redirects';
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'No answer in time' : 'Request failed';
  }
}

const pathKey = (url: URL): string => linkKey(new URL(url.pathname, 'http://path.invalid'));

function canonicalIssue(
  canonical: URL | undefined,
  page: URL,
  post: CheckedPost,
  site: SiteAddresses,
): FrontendIssue | undefined {
  if (!canonical) {
    return 'canonical_missing';
  }
  if (site.isOwn(canonical) && !site.isOnFrontend(canonical)) {
    return 'canonical_on_wordpress';
  }
  // Another domain with the same path is fine: a local or preview copy names the live site.
  if (pathKey(canonical) === pathKey(page)) {
    return undefined;
  }
  // An editor can choose another canonical in Yoast.
  const wanted = post.yoast_head_json?.canonical;
  const chosen = wanted && URL.canParse(wanted) ? new URL(site.toPublic(wanted, post.type)) : undefined;
  return chosen && pathKey(chosen) === pathKey(canonical) ? undefined : 'canonical_other_page';
}

const blocksIndexing = (rules: string): boolean => /\b(?:noindex|none)\b/i.test(rules);

/** Compares one item with the page visitors get for it. */
export async function checkPage(post: CheckedPost, site: SiteAddresses, deadline: number): Promise<PageCheck> {
  const url = site.toPublic(post.link, post.type);
  const start = new URL(url);
  const result: PageCheck = {
    post,
    url,
    issues: [],
    checkedFields: [],
    missing: [],
    textsChecked: 0,
    onlyInPageData: 0,
    wordpressLinks: [],
    cache: {},
  };

  const page = await fetchPage(start, site, deadline);
  if (typeof page === 'string') {
    return { ...result, unverified: page };
  }
  const cache = Object.fromEntries(
    CACHE_HEADERS.flatMap((name) => {
      const value = page.headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
  if (page.status !== 200 && page.html === '') {
    return { ...result, cache, issues: ['missing_page'], reason: `HTTP ${page.status}` };
  }
  if (site.isHome(page.url, false) && !site.isHome(start, false)) {
    return { ...result, cache, issues: ['missing_page'], reason: 'Redirects to the home page' };
  }

  const document = domino.createDocument(page.html);
  const head = (selector: string, attribute: string): string | undefined =>
    document.querySelector(selector)?.getAttribute(attribute)?.trim() || undefined;
  const pageTitle = [document.querySelector('title')?.textContent, head('meta[property="og:title"]', 'content')].join(
    ' ',
  );
  const canonicalHref = head('link[rel~="canonical"]', 'href');
  const canonical = canonicalHref ? resolveHref(canonicalHref, page.url.href) : undefined;
  const robots = [...document.querySelectorAll('meta[name="robots" i], meta[name="googlebot" i]')]
    .map((meta) => meta.getAttribute('content') ?? '')
    .concat(page.headers.get('x-robots-tag') ?? '');
  const links = [...document.querySelectorAll('a[href]')].flatMap((anchor) => {
    const link = resolveHref(anchor.getAttribute('href') ?? '', page.url.href);
    return link && site.isOwn(link) && !site.isOnFrontend(link) && !MEDIA_FILE.test(link.pathname) ? [link.href] : [];
  });

  for (const element of [...document.querySelectorAll('script, style, noscript, svg')]) {
    element.parentNode?.removeChild(element);
  }
  const visible = squash(document.body?.textContent ?? '');
  if (visible.length < MIN_PAGE_CHARS) {
    return {
      ...result,
      cache,
      unverified: 'The HTML has almost no text, so the page is probably built in the browser',
    };
  }

  const texts = textsOf(post);
  const title = decodeEntities(plainText(post.title.rendered)).trim();
  // The title of the home page, such as "Home", is rarely shown.
  const parts = site.isHome(start) || squash(title) === '' ? texts : [{ field: 'title', text: title }, ...texts];
  const raw = squash(page.html);
  const shownTitle = squash(pageTitle);
  const absent = parts.filter(
    ({ field, text }) => !visible.includes(squash(text)) && !(field === 'title' && shownTitle.includes(squash(text))),
  );
  const missing = absent.filter(({ text }) => !raw.includes(squash(text)));

  const issues: FrontendIssue[] = [];
  if (missing.length > 0) {
    issues.push('content_differs');
  }
  const wrongCanonical = canonicalIssue(canonical, page.url, post, site);
  if (wrongCanonical) {
    issues.push(wrongCanonical);
  }
  const blocked = robots.some(blocksIndexing);
  const allowed = post.yoast_head_json ? post.yoast_head_json.robots?.index !== 'noindex' : undefined;
  if (blocked && allowed !== false) {
    issues.push('noindex');
  } else if (!blocked && allowed === false) {
    issues.push('indexable');
  }

  return {
    ...result,
    issues,
    ...(linkKey(page.url) !== linkKey(start) ? { redirectedTo: page.url.href } : {}),
    canonical: canonical?.href ?? null,
    indexable: !blocked,
    checkedFields: [...new Set(parts.map((part) => part.field))],
    missing: missing.map(({ field, text }) => ({
      field,
      text: text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS)}…` : text,
    })),
    textsChecked: parts.length,
    onlyInPageData: absent.length - missing.length,
    wordpressLinks: [...new Set(links)],
    cache,
  };
}

/** Checks pages a few at a time until the deadline, and stops when the frontend answers 429 (too many requests). */
export async function checkPages(
  posts: readonly CheckedPost[],
  site: SiteAddresses,
  deadline: number,
): Promise<PageCheck[]> {
  const results = new Map<CheckedPost, PageCheck>();
  const queue = [...posts];
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && Date.now() < deadline) {
      const post = queue.shift();
      if (!post) {
        return;
      }
      const check = await checkPage(post, site, deadline);
      results.set(post, check);
      stopped ||= check.unverified === 'HTTP 429';
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return posts.flatMap((post) => results.get(post) ?? []);
}

export interface Findings {
  readonly checks: PageCheck[];
  /** Fields by post type that no checked page shows, so the frontend probably doesn't use them. */
  readonly fieldsNotShown: Record<string, string[]>;
  /** True when WordPress sets every checked item to noindex, which is usual for a backend. */
  readonly backendIsNoindex: boolean;
}

/** Takes out findings that say something about the whole site and not about one page. */
export function summarize(checks: readonly PageCheck[]): Findings {
  const fieldsNotShown: Record<string, string[]> = {};
  for (const type of new Set(checks.map((check) => check.post.type))) {
    const pages = checks.filter((check) => check.post.type === type);
    const hidden = [...new Set(pages.flatMap((check) => check.checkedFields))].filter((field) => {
      const using = pages.filter((check) => check.checkedFields.includes(field));
      return field !== 'content' && using.length >= 3 && using.every((c) => c.missing.some((m) => m.field === field));
    });
    if (hidden.length > 0) {
      fieldsNotShown[type] = hidden;
    }
  }

  const withYoast = checks.filter((check) => check.post.yoast_head_json);
  const backendIsNoindex =
    withYoast.length >= 3 && withYoast.every((check) => check.post.yoast_head_json?.robots?.index === 'noindex');

  return {
    fieldsNotShown,
    backendIsNoindex,
    checks: checks.map((check) => {
      const missing = check.missing.filter(({ field }) => !fieldsNotShown[check.post.type]?.includes(field));
      return {
        ...check,
        missing,
        issues: check.issues.filter(
          (issue) =>
            !(issue === 'content_differs' && missing.length === 0) && !(issue === 'indexable' && backendIsNoindex),
        ),
      };
    }),
  };
}
