import { isSameSite, linkKey } from './links.js';
import { isPrivateHost } from './media.js';

/** Frontend settings from the configuration. */
export interface FrontendSettings {
  /** Address of the frontend, without a trailing slash. */
  readonly url?: string | undefined;
  /**
   * Path patterns by post type or taxonomy, e.g. { project: "/work/{slug}" }. "*" covers everything else,
   * and null keeps the WordPress address.
   */
  readonly paths?: Readonly<Record<string, string | null>>;
}

/** An unknown name can't be reached either way, and the request itself reports that. */
const isPrivate = (url: URL): Promise<boolean> => isPrivateHost(url).catch(() => false);

const basePath = (url: URL): string => url.pathname.replace(/\/+$/, '');

function parseHttpUrl(value: string | undefined): URL | undefined {
  return value && /^https?:\/\//i.test(value) && URL.canParse(value) ? new URL(value) : undefined;
}

/**
 * The addresses that belong to the site. On headless sites visitors use a frontend on another domain than
 * WordPress. It is either configured, or WordPress's own Site Address ("home" in the REST index, used for permalinks).
 */
export class SiteAddresses {
  public readonly wordpress: URL;
  /** The Site Address, which permalinks start with. */
  public readonly home: URL;
  /** Where visitors use the site, when that isn't WordPress itself. */
  public readonly frontend: URL | undefined;

  public constructor(
    wordpress: string,
    home?: string,
    private readonly settings: FrontendSettings = {},
  ) {
    this.wordpress = new URL(wordpress);
    this.home = parseHttpUrl(home) ?? this.wordpress;
    this.frontend = parseHttpUrl(settings.url) ?? (this.homeIsElsewhere ? this.home : undefined);
  }

  /** True when the Site Address is on another domain than WordPress. */
  private get homeIsElsewhere(): boolean {
    return !isSameSite(this.home, this.wordpress) && !this.isPortAlias;
  }

  /**
   * True when WordPress is reached through a port its own address doesn't mention, as with Lando or Docker
   * (WP_URL http://site.test:8000, Site Address http://site.test). Both are the same server.
   */
  private get isPortAlias(): boolean {
    return this.home.hostname === this.wordpress.hostname && this.home.port === '' && this.wordpress.port !== '';
  }

  private get all(): URL[] {
    return [this.wordpress, this.home, ...(this.frontend ? [this.frontend] : [])];
  }

  public isOwn(url: URL): boolean {
    return this.all.some((site) => isSameSite(url, site));
  }

  public isOnFrontend(url: URL): boolean {
    return this.frontend !== undefined && isSameSite(url, this.frontend);
  }

  /** True for types whose pages the settings keep on WordPress. */
  public staysOnWordPress(type: string): boolean {
    return this.patternFor(type) === null;
  }

  /** True for the home page. A query can choose other content (/?p=12), so it counts unless it's ignored. */
  public isHome(url: URL, withQuery = true): boolean {
    const key = linkKey(url, withQuery);
    return this.all.some((site) => key === linkKey(site));
  }

  /** Like linkKey, but the same path on any of the site's own domains gives the same key. */
  public key(url: URL, withQuery = true): string {
    return this.isOwn(url)
      ? linkKey(new URL(`${this.pathOf(url)}${url.search}`, this.wordpress.origin), withQuery)
      : linkKey(url, withQuery);
  }

  /** The configured origin to request for one of the site's own links, so a link can't choose the scheme or "www.". */
  public originFor(url: URL): string {
    if (this.frontend && isSameSite(url, this.frontend)) {
      return this.frontend.origin;
    }
    return isSameSite(url, this.home) && this.homeIsElsewhere ? this.home.origin : this.wordpress.origin;
  }

  /** Where to follow a redirect: as given, except that WordPress leaves out a port it doesn't know about. */
  public redirectTarget(url: URL): URL {
    return this.isPortAlias && isSameSite(url, this.home)
      ? new URL(`${url.pathname}${url.search}`, this.wordpress.origin)
      : url;
  }

  /**
   * The addresses the server may send requests to. A Site Address that isn't configured here is left out when it is
   * on a private network and WordPress isn't, so a site can't point the server at internal hosts.
   */
  public async forRequests(): Promise<SiteAddresses> {
    const configured = parseHttpUrl(this.settings.url);
    if (
      !this.homeIsElsewhere ||
      (configured && isSameSite(configured, this.home)) ||
      !(await isPrivate(this.home)) ||
      (await isPrivate(this.wordpress))
    ) {
      return this;
    }
    return new SiteAddresses(this.wordpress.href, undefined, this.settings);
  }

  /**
   * The address where visitors find a published item or term. Returned as it is for drafts, for plain ID links,
   * and for types that stay on WordPress.
   */
  public toPublic(link: string, type = '', status = 'publish'): string {
    const url = parseHttpUrl(link);
    const pattern = this.patternFor(type);
    if (!this.frontend || !url || pattern === null || status !== 'publish' || !this.isOwn(url)) {
      return link;
    }
    if (pattern === undefined && (!this.settings.url || isSameSite(url, this.frontend))) {
      return link;
    }
    const root = `${this.frontend.origin}${basePath(this.frontend)}`;
    if (this.isHome(url)) {
      return link.endsWith('/') ? `${root}/` : root;
    }
    if (url.searchParams.has('p') || url.searchParams.has('page_id')) {
      return link;
    }
    const path = this.pathOf(url);
    const trimmed = path.replace(/^\/+|\/+$/g, '');
    // Functions as replacements, because "$" has a special meaning in a replacement text.
    const target = pattern
      ?.replaceAll('{path}', () => trimmed)
      .replaceAll('{slug}', () => trimmed.split('/').pop() ?? '');
    return `${root}${target ?? path}${url.search}`;
  }

  /** The slug in an item's address: the last part of its path, or the part a frontend pattern puts it in. */
  public slugIn(url: URL, type: string): string | undefined {
    const path = this.pathOf(url).replace(/\/+$/, '');
    const pattern = this.frontend && isSameSite(url, this.frontend) ? this.patternFor(type) : undefined;
    if (pattern) {
      const escaped = pattern.replace(/\/+$/, '').replace(/[.*+?^$()|[\]\\]/g, '\\$&');
      const found = new RegExp(`^${escaped.replace('{slug}', '([^/]+)').replace('{path}', '(.+)')}$`).exec(path)?.[1];
      if (found) {
        return found.split('/').pop();
      }
    }
    return path.split('/').pop() || undefined;
  }

  /** A frontend address as WordPress would write it, for lookups that WordPress does itself. */
  public toPermalink(url: URL): URL {
    return this.frontend && isSameSite(url, this.frontend) && !isSameSite(url, this.home)
      ? new URL(`${basePath(this.home)}${this.pathOf(url)}${url.search}`, this.home.origin)
      : url;
  }

  private patternFor(type: string): string | null | undefined {
    const { paths = {} } = this.settings;
    return Object.hasOwn(paths, type) ? paths[type] : paths['*'];
  }

  private get isConfigured(): boolean {
    return this.settings.url !== undefined || Object.keys(this.settings.paths ?? {}).length > 0;
  }

  /** The path below the site's own root, so a frontend or WordPress in a subfolder compares equal. */
  private pathOf(url: URL): string {
    if (!this.isConfigured) {
      return url.pathname;
    }
    const base = [this.frontend, this.home]
      .filter((site): site is URL => site !== undefined && isSameSite(url, site))
      .map(basePath)
      .filter((path) => path !== '' && (url.pathname === path || url.pathname.startsWith(`${path}/`)))
      .sort((a, b) => b.length - a.length)[0];
    return base ? url.pathname.slice(base.length) || '/' : url.pathname;
  }
}
