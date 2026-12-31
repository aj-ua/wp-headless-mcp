import { describe, expect, it } from 'vitest';
import { detectBodyFormat, htmlToBlocks } from '../src/wp/blocks.js';
import { WpApiError } from '../src/wp/client.js';
import { SiteModel } from '../src/wp/site-model.js';
import { fakeWp, PRODUCT_TYPE, TYPES } from './helpers.js';

const convert = (html: string): string => htmlToBlocks(html).content;
const customHtml = (html: string): string => `<!-- wp:html -->\n${html}\n<!-- /wp:html -->`;
const paragraph = (html: string): string => `<!-- wp:paragraph -->\n<p>${html}</p>\n<!-- /wp:paragraph -->`;

describe('htmlToBlocks', () => {
  it('converts headings and paragraphs, and keeps inline markup and entities', () => {
    expect(convert('<h2>Q&amp;A</h2>\n<h3 id="why">Why</h3><p>A <a href="/x?a=1&amp;b=2">link</a> &lt;b&gt;</p>')).toBe(
      [
        '<!-- wp:heading -->\n<h2 class="wp-block-heading">Q&amp;A</h2>\n<!-- /wp:heading -->',
        '<!-- wp:heading {"level":3} -->\n<h3 class="wp-block-heading" id="why">Why</h3>\n<!-- /wp:heading -->',
        paragraph('A <a href="/x?a=1&amp;b=2">link</a> &lt;b&gt;'),
      ].join('\n\n'),
    );
  });

  it('converts nested and numbered lists', () => {
    const result = convert('<ol start="3"><li><p>One</p><ul><li>Inner</li></ul></li><li>Two</li></ol>');
    expect(result).toContain('<!-- wp:list {"ordered":true,"start":3} -->\n<ol start="3" class="wp-block-list">');
    expect(result).toContain(
      '<li>One<!-- wp:list -->\n<ul class="wp-block-list"><!-- wp:list-item -->\n<li>Inner</li>',
    );
    expect(result).not.toContain('wp:html');
  });

  it('converts images with an ID, link, and caption, also when they are alone in a paragraph', () => {
    expect(
      convert(
        '<figure><a href="/big"><img class="wp-image-7" src="/a.png" alt="A"></a><figcaption>Cap</figcaption></figure>',
      ),
    ).toBe(
      '<!-- wp:image {"id":7,"linkDestination":"custom"} -->\n<figure class="wp-block-image"><a href="/big">' +
        '<img src="/a.png" alt="A" class="wp-image-7"/></a><figcaption class="wp-element-caption">Cap</figcaption></figure>\n<!-- /wp:image -->',
    );
    expect(convert('<p><img src="/a.png" alt=""></p>')).toContain('<!-- wp:image -->');
  });

  it('treats blank lines in loose text as paragraphs and recognizes shortcodes', () => {
    expect(convert('First\nline\n\nSecond <em>one</em>\n\n[gallery ids="1,2"]')).toBe(
      [
        paragraph('First<br>line'),
        paragraph('Second <em>one</em>'),
        '<!-- wp:shortcode -->\n[gallery ids="1,2"]\n<!-- /wp:shortcode -->',
      ].join('\n\n'),
    );
  });

  it('escapes shortcodes and bare URLs in code, so WordPress does not run them', () => {
    expect(convert('<pre><code>[gallery]\nhttps://aj-ua.com/</code></pre>')).toContain(
      '<code>&#91;gallery]\nhttps:&#47;&#47;aj-ua.com/</code>',
    );
  });

  it('drops plain wrappers and empty paragraphs', () => {
    expect(convert('<article><div><p>Text</p><p> </p></div></article>')).toBe(paragraph('Text'));
  });

  it.each([
    '<p style="color:red">Red</p>',
    '<div class="cta"><p>Call us</p></div>',
    '<iframe src="https://aj-ua.com/"></iframe>',
    '<ul><li>One<p>Two</p></li></ul>',
    '<img src="/a.png" width="10">',
    '<!-- a note -->',
  ])('keeps %s as Custom HTML', (html) => {
    expect(htmlToBlocks(html)).toEqual({ content: customHtml(html), customHtml: 1 });
  });

  it('only falls back for the part that has no block', () => {
    const result = htmlToBlocks('<p>Before</p><video src="/v.mp4"></video><p>After</p>');
    expect(result.customHtml).toBe(1);
    expect(result.content).toContain(paragraph('Before'));
    expect(result.content).toContain(paragraph('After'));
  });

  it('returns HTML with blocks, and empty HTML, as sent', () => {
    const blocks = '<!-- wp:acme/cta {"id":1} /-->\n<p style="x">Loose</p>';
    expect(htmlToBlocks(blocks)).toEqual({ content: blocks, customHtml: 0 });
    expect(convert(' ')).toBe(' ');
  });
});

describe('detectBodyFormat', () => {
  const item = (raw: string): unknown => ({ content: { raw } });
  const BLOCK = item('<!-- wp:paragraph -->\n<p>x</p>\n<!-- /wp:paragraph -->');
  const PLAIN = item('<p>x</p>');
  const detect = async (
    routes: Record<string, unknown>,
    type = 'project',
    body?: string,
  ): Promise<{ format: string; requests: string[] }> => {
    const { wp, calls } = fakeWp({ 'wp/v2/project': [], 'wp/v2/posts': [], 'wp/v2/pages': [], ...routes });
    const { format } = await detectBodyFormat(wp, new SiteModel(wp), type, body);
    return { format, requests: calls.map((call) => call.route).filter((route) => route !== 'wp/v2/types') };
  };

  it('follows the existing body without a request', async () => {
    expect(await detect({}, 'project', '<p>x</p>')).toEqual({ format: 'html', requests: [] });
    expect(await detect({}, 'project', '<!-- wp:separator /-->')).toEqual({ format: 'blocks', requests: [] });
  });

  it('uses recent items of the same type, ignoring empty bodies', async () => {
    const result = await detect({ 'wp/v2/project': [item(''), BLOCK, BLOCK, PLAIN], 'wp/v2/posts': [PLAIN] });
    expect(result).toEqual({ format: 'blocks', requests: ['wp/v2/project'] });
  });

  it('falls back to posts, then pages', async () => {
    const result = await detect({ 'wp/v2/pages': [BLOCK] });
    expect(result).toEqual({ format: 'blocks', requests: ['wp/v2/project', 'wp/v2/posts', 'wp/v2/pages'] });
  });

  it('keeps plain HTML without evidence', async () => {
    expect((await detect({})).format).toBe('html');
  });

  it('never applies the site format to products, which use the Classic Editor', async () => {
    const result = await detect(
      { 'wp/v2/types': { ...TYPES, product: PRODUCT_TYPE }, 'wp/v2/product': [], 'wp/v2/posts': [BLOCK] },
      'product',
    );
    expect(result).toEqual({ format: 'html', requests: ['wp/v2/product'] });
  });

  it('skips a type the user may not edit, but reports server errors', async () => {
    const fail = (status: number) => (): never => {
      throw new WpApiError('Refused', status, 'x');
    };
    expect((await detect({ 'wp/v2/project': fail(403), 'wp/v2/posts': [BLOCK] })).format).toBe('blocks');
    await expect(detect({ 'wp/v2/project': fail(500) })).rejects.toThrow('Refused');
  });
});
