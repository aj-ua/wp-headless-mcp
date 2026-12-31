import { isSameSite, linkKey } from './links.js';
import { isPrivateHost } from './media.js';

/** An unknown name can't be reached either way, and the request itself reports that. */
const isPrivate = (url: URL): Promise<boolean> => isPrivateHost(url).catch(() => false);

/**
 * The addresses that belong to the site. On headless sites WordPress runs on one domain, and its
 * Site Address ("home" in the REST index, used for permalinks) can be the frontend on another.
 */
export class SiteAddresses {
  public readonly wordpress: URL;
  /** Where visitors enter the site. Same as `wordpress` unless WordPress reports another address. */
  public readonly home: URL;

  public constructor(wordpress: string, home?: string) {
    this.wordpress = new URL(wordpress);
    this.home = home && /^https?:\/\//i.test(home) && URL.canParse(home) ? new URL(home) : this.wordpress;
  }

  /** True when visitors use another domain than WordPress. */
  public get hasFrontend(): boolean {
    return !isSameSite(this.home, this.wordpress) && !this.isPortAlias;
  }

  /**
   * True when WordPress is reached through a port its own address doesn't mention, as with Lando or Docker
   * (WP_URL http://site.test:8000, Site Address http://site.test). Both are the same server.
   */
  private get isPortAlias(): boolean {
    return this.home.hostname === this.wordpress.hostname && this.home.port === '' && this.wordpress.port !== '';
  }

  public isOwn(url: URL): boolean {
    return isSameSite(url, this.wordpress) || isSameSite(url, this.home);
  }

  /** True for the home page. A query can choose other content (/?p=12), so it counts unless it's ignored. */
  public isHome(url: URL, withQuery = true): boolean {
    const key = linkKey(url, withQuery);
    return key === linkKey(this.wordpress) || key === linkKey(this.home);
  }

  /** Like linkKey, but the same path on WordPress and on the frontend gives the same key. */
  public key(url: URL, withQuery = true): string {
    return isSameSite(url, this.wordpress) ? linkKey(this.onHome(url), withQuery) : linkKey(url, withQuery);
  }

  /** The configured origin to request for one of the site's own links, so a link can't choose the scheme or "www.". */
  public originFor(url: URL): string {
    return isSameSite(url, this.wordpress) || !this.hasFrontend ? this.wordpress.origin : this.home.origin;
  }

  /** Where to follow a redirect: as given, except that WordPress leaves out a port it doesn't know about. */
  public redirectTarget(url: URL): URL {
    return this.isPortAlias && isSameSite(url, this.home)
      ? new URL(`${url.pathname}${url.search}`, this.wordpress.origin)
      : url;
  }

  /**
   * The addresses the server may send requests to. A frontend that only WordPress names is left out when it is on a
   * private network and WordPress isn't, so a site can't point the server at internal hosts.
   */
  public async forRequests(): Promise<SiteAddresses> {
    if (!this.hasFrontend || !(await isPrivate(this.home)) || (await isPrivate(this.wordpress))) {
      return this;
    }
    return new SiteAddresses(this.wordpress.href);
  }

  private onHome(url: URL): URL {
    return this.hasFrontend || this.isPortAlias ? new URL(`${url.pathname}${url.search}`, this.home.origin) : url;
  }
}
