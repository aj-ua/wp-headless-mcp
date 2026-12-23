import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyUser } from '../src/wp/auth.js';
import { WpClient } from '../src/wp/client.js';
import { requestError } from '../src/wp/request-error.js';
import { testConfig } from './helpers.js';

const failed = (code: string): Error =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
const message = (code: string, site = 'https://aj-ua.com', isWrite = false): string =>
  requestError(failed(code), site, 60_000, isWrite).message;

describe('requestError', () => {
  it.each([
    ['ENOTFOUND', /aj-ua\.com was not found/],
    ['ECONNREFUSED', /refused the connection/],
    ['CERT_HAS_EXPIRED', /certificate/],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', /certificate/],
    ['UND_ERR_CONNECT_TIMEOUT', /within 60 seconds/],
    ['ECONNRESET', /closed the connection/],
    ['EWEIRD', /fetch failed \(EWEIRD\)/],
  ])('explains %s', (code, expected) => {
    expect(message(code)).toMatch(expected);
  });

  it('suggests http:// only for local sites', () => {
    expect(message('ECONNREFUSED', 'https://aj-ua.local')).toContain('use http://aj-ua.local');
    expect(message('ECONNREFUSED', 'http://aj-ua.local')).not.toContain('use http://');
    expect(message('ECONNREFUSED')).not.toContain('use http://');
  });

  it('warns that a write may have been saved, only when it could have been', () => {
    expect(message('ECONNRESET', undefined, true)).toContain('may still have been saved');
    expect(message('ENOTFOUND', undefined, true)).not.toContain('may still have been saved');
    expect(message('ECONNRESET')).not.toContain('may still have been saved');
  });
});

describe('WpClient requests', () => {
  afterEach(() => vi.unstubAllGlobals());
  const auth = { MCP_PROFILE: 'editor', WP_USER: 'mcp-editor', WP_APP_PASSWORD: 'test' };

  it('sends a time limit and explains when it runs out', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return Promise.reject(new DOMException('timed out', 'TimeoutError'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const wp = new WpClient(testConfig(auth));
    await expect(wp.get('wp/v2/posts')).rejects.toThrow(/did not answer within 60 seconds/);
    await expect(wp.post('wp/v2/posts', {})).rejects.toThrow(/may still have been saved/);
  });

  it('drops cached reads after a failed write, which may still have been saved', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      init.method === 'POST' ? Promise.reject(failed('ECONNRESET')) : Promise.resolve(Response.json({ id: 1 })),
    );
    vi.stubGlobal('fetch', fetchMock);
    const wp = new WpClient(testConfig(auth));
    await wp.get('wp/v2/posts/1');
    await expect(wp.post('wp/v2/posts/1', {})).rejects.toThrow();
    await wp.get('wp/v2/posts/1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('explains an answer that is not from the REST API', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('<html>Hello</html>')));
    await expect(new WpClient(testConfig()).get('wp/v2/types')).rejects.toThrow(/is a WordPress site/);
  });

  it('names the right address when a redirect drops the login', async () => {
    const response = Response.json({ code: 'rest_not_logged_in', message: 'No' }, { status: 401 });
    Object.defineProperties(response, {
      redirected: { value: true },
      url: { value: 'https://www.aj-ua.local/wp-json/' },
    });
    vi.stubGlobal('fetch', () => Promise.resolve(response));
    await expect(verifyUser(new WpClient(testConfig(auth)), 'editor')).rejects.toThrow(
      /Use https:\/\/www\.aj-ua\.local as the site address/,
    );
  });
});
