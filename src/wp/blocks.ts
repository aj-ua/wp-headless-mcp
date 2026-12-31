import domino from '@mixmark-io/domino';
import { WpApiError, type WpClient } from './client.js';
import type { SiteModel } from './site-model.js';

export type BodyFormat = 'blocks' | 'html';

export interface BlockConversion {
  readonly content: string;
  /** How many parts had no matching block and were kept as Custom HTML. */
  readonly customHtml: number;
}

const BLOCK_MARKER = /<!--\s*\/?wp:[\s\S]*?-->/g;

/** All block editor comments in stored HTML, in order. Empty for Classic Editor content. */
export function blockMarkers(html: string): string {
  return (html.match(BLOCK_MARKER) ?? []).join('\n');
}

export function hasBlocks(html: string): boolean {
  return blockMarkers(html) !== '';
}

/** Elements that a block's text field can hold. Anything else inside text makes the part Custom HTML. */
const TEXT_ELEMENTS = new Set([
  'a',
  'abbr',
  'b',
  'bdo',
  'br',
  'cite',
  'code',
  'del',
  'dfn',
  'em',
  'i',
  'img',
  'ins',
  'kbd',
  'mark',
  'q',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
]);

/** Wrappers that only group content. They are dropped when they have no attributes. */
const PLAIN_WRAPPERS = new Set(['article', 'div', 'section']);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;

/** Thrown inside the converter when an element can't be stored in its block without losing something. */
class NoMatchingBlock extends Error {}

const tagOf = (el: Element): string => el.tagName.toLowerCase();
const isElement = (node: Node): node is Element => node.nodeType === ELEMENT_NODE;
const isBlank = (node: Node): boolean => node.nodeType === TEXT_NODE && (node.textContent ?? '').trim() === '';
const childNodes = (el: Element): Node[] => Array.from(el.childNodes);

function wrap(name: string, html: string, attributes?: Record<string, unknown>): string {
  const json = attributes && Object.keys(attributes).length > 0 ? ` ${JSON.stringify(attributes)}` : '';
  return `<!-- wp:${name}${json} -->\n${html}\n<!-- /wp:${name} -->`;
}

/** Refuses attributes the block can't store. Classes that the block adds itself are fine. */
function requireOnly(el: Element, attributes: readonly string[] = [], classes: readonly string[] = []): void {
  for (const { name, value } of Array.from(el.attributes)) {
    const allowed =
      attributes.includes(name) ||
      (name === 'class' &&
        value
          .split(/\s+/)
          .filter(Boolean)
          .every((item) => classes.includes(item)));
    if (!allowed) {
      throw new NoMatchingBlock();
    }
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function requireText(nodes: readonly Node[]): void {
  for (const node of nodes) {
    if (isElement(node)) {
      if (!TEXT_ELEMENTS.has(tagOf(node))) {
        throw new NoMatchingBlock();
      }
      requireText(childNodes(node));
    } else if (node.nodeType !== TEXT_NODE) {
      throw new NoMatchingBlock();
    }
  }
}

function nodeHtml(node: Node): string {
  // Serializing through a parent keeps text escaped the same way as innerHTML.
  const holder = node.ownerDocument!.createElement('div');
  holder.appendChild(node.cloneNode(true));
  return holder.innerHTML;
}

function textHtml(nodes: readonly Node[]): string {
  requireText(nodes);
  return nodes.map(nodeHtml).join('').trim();
}

/** The text of an element that may hold a single plain <p>, as in <li><p>Text</p></li>. */
function unwrapParagraph(el: Element): Node[] {
  const nodes = childNodes(el).filter((node) => !isBlank(node));
  const only = nodes.length === 1 ? nodes[0]! : undefined;
  if (only && isElement(only) && tagOf(only) === 'p' && only.attributes.length === 0) {
    return childNodes(only);
  }
  return childNodes(el);
}

function paragraph(nodes: readonly Node[]): string {
  const html = textHtml(nodes);
  return html === '' ? '' : wrap('paragraph', `<p>${html}</p>`);
}

function heading(el: Element): string {
  requireOnly(el, ['id'], ['wp-block-heading']);
  const level = Number(tagOf(el).slice(1));
  const id = el.getAttribute('id');
  const html = textHtml(childNodes(el));
  if (html === '') {
    return '';
  }
  return wrap(
    'heading',
    `<h${level} class="wp-block-heading"${id ? ` id="${escapeAttribute(id)}"` : ''}>${html}</h${level}>`,
    level === 2 ? undefined : { level },
  );
}

function listItem(el: Element): string {
  requireOnly(el);
  const nodes = childNodes(el).filter((node) => !isBlank(node));
  const isList = (node: Node): node is Element => isElement(node) && ['ul', 'ol'].includes(tagOf(node));
  const firstList = nodes.findIndex(isList);
  const lists = firstList === -1 ? [] : nodes.slice(firstList);
  // The block holds text first, then one nested list.
  if (lists.length > 1) {
    throw new NoMatchingBlock();
  }

  let text = childNodes(el);
  if (firstList !== -1) {
    text = text.slice(0, text.indexOf(lists[0]!));
    const visible = text.filter((node) => !isBlank(node));
    const only = visible.length === 1 ? visible[0]! : undefined;
    if (only && isElement(only) && tagOf(only) === 'p' && only.attributes.length === 0) {
      text = childNodes(only);
    }
  } else {
    text = unwrapParagraph(el);
  }
  return wrap('list-item', `<li>${textHtml(text)}${lists.map((node) => list(node as Element)).join('')}</li>`);
}

function list(el: Element): string {
  const tag = tagOf(el);
  requireOnly(el, tag === 'ol' ? ['start', 'reversed'] : [], ['wp-block-list']);
  const items = childNodes(el).filter((node) => !isBlank(node));
  if (items.length === 0 || !items.every((node) => isElement(node) && tagOf(node) === 'li')) {
    throw new NoMatchingBlock();
  }

  const attributes: Record<string, unknown> = {};
  let html = '';
  if (tag === 'ol') {
    attributes.ordered = true;
    if (el.hasAttribute('reversed')) {
      attributes.reversed = true;
      html += ' reversed';
    }
    const start = el.getAttribute('start');
    if (start !== null) {
      if (!/^-?\d+$/.test(start)) {
        throw new NoMatchingBlock();
      }
      attributes.start = Number(start);
      html += ` start="${Number(start)}"`;
    }
  }
  const content = items.map((item) => listItem(item as Element)).join('\n\n');
  return wrap('list', `<${tag}${html} class="wp-block-list">${content}</${tag}>`, attributes);
}

function image(img: Element, link?: Element, caption?: Element): string {
  const imageClasses = (img.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  const idClass = imageClasses.find((name) => /^wp-image-\d+$/.test(name));
  requireOnly(img, ['src', 'alt', 'title'], idClass ? [idClass] : []);
  const src = img.getAttribute('src');
  if (!src) {
    throw new NoMatchingBlock();
  }

  const attributes: Record<string, unknown> = idClass ? { id: Number(idClass.slice('wp-image-'.length)) } : {};
  const title = img.getAttribute('title');
  let html =
    `<img src="${escapeAttribute(src)}" alt="${escapeAttribute(img.getAttribute('alt') ?? '')}"` +
    `${idClass ? ` class="${idClass}"` : ''}${title ? ` title="${escapeAttribute(title)}"` : ''}/>`;

  if (link) {
    requireOnly(link, ['href', 'target', 'rel']);
    const href = link.getAttribute('href');
    if (!href) {
      throw new NoMatchingBlock();
    }
    attributes.linkDestination = 'custom';
    const extra = ['target', 'rel']
      .filter((name) => link.getAttribute(name))
      .map((name) => ` ${name}="${escapeAttribute(link.getAttribute(name)!)}"`)
      .join('');
    html = `<a href="${escapeAttribute(href)}"${extra}>${html}</a>`;
  }
  if (caption) {
    requireOnly(caption, [], ['wp-element-caption']);
    const text = textHtml(childNodes(caption));
    html += text === '' ? '' : `<figcaption class="wp-element-caption">${text}</figcaption>`;
  }
  return wrap('image', `<figure class="wp-block-image">${html}</figure>`, attributes);
}

/** Matches one image, with or without a link around it. */
function soleImage(nodes: readonly Node[]): { img: Element; link?: Element } | undefined {
  const visible = nodes.filter((node) => !isBlank(node));
  const only = visible.length === 1 ? visible[0]! : undefined;
  if (!only || !isElement(only)) {
    return undefined;
  }
  if (tagOf(only) === 'img') {
    return { img: only };
  }
  const inner = tagOf(only) === 'a' ? soleImage(childNodes(only)) : undefined;
  return inner && !inner.link ? { img: inner.img, link: only } : undefined;
}

function figure(el: Element): string {
  requireOnly(el, [], ['wp-block-image', 'wp-block-table']);
  const nodes = childNodes(el).filter((node) => !isBlank(node));
  const last = nodes.at(-1);
  const caption = last && isElement(last) && tagOf(last) === 'figcaption' ? last : undefined;
  const content = caption ? nodes.slice(0, -1) : nodes;
  const found = soleImage(content);
  if (found) {
    return image(found.img, found.link, caption);
  }
  const only = content.length === 1 ? content[0]! : undefined;
  if (only && isElement(only) && tagOf(only) === 'table') {
    return table(only, caption);
  }
  throw new NoMatchingBlock();
}

function quote(el: Element): string {
  requireOnly(el, [], ['wp-block-quote']);
  const nodes = childNodes(el).filter((node) => !isBlank(node));
  const last = nodes.at(-1);
  let citation = '';
  if (last && isElement(last) && ['cite', 'footer'].includes(tagOf(last))) {
    nodes.pop();
    requireOnly(last);
    const inner = childNodes(last).filter((node) => !isBlank(node));
    const cite = inner.length === 1 && isElement(inner[0]!) && tagOf(inner[0]) === 'cite' ? inner[0] : last;
    requireOnly(cite);
    citation = `<cite>${textHtml(childNodes(cite))}</cite>`;
  }
  const converted = convertNodes(nodes);
  if (converted.blocks.length === 0 || converted.customHtml > 0) {
    throw new NoMatchingBlock();
  }
  return wrap('quote', `<blockquote class="wp-block-quote">${converted.blocks.join('\n\n')}${citation}</blockquote>`);
}

/** Escapes shortcodes and bare URLs as the Code block does, so WordPress shows them instead of running them. */
function escapeCode(html: string): string {
  return html.replace(/\[/g, '&#91;').replace(/^(\s*https?:)\/\/([^\s<>"]+\s*)$/gm, '$1&#47;&#47;$2');
}

function preformatted(el: Element): string {
  const nodes = childNodes(el);
  const only = nodes.length === 1 && isElement(nodes[0]!) && tagOf(nodes[0]) === 'code' ? nodes[0] : undefined;
  requireOnly(el, [], only ? ['wp-block-code'] : ['wp-block-preformatted']);
  requireText(nodes);
  if (only) {
    requireOnly(only);
    return wrap('code', `<pre class="wp-block-code"><code>${escapeCode(only.innerHTML)}</code></pre>`);
  }
  return wrap('preformatted', `<pre class="wp-block-preformatted">${el.innerHTML}</pre>`);
}

function tableRow(row: Element): string {
  requireOnly(row);
  const cells = childNodes(row)
    .filter((node) => !isBlank(node))
    .map((cell) => {
      if (!isElement(cell) || !['td', 'th'].includes(tagOf(cell))) {
        throw new NoMatchingBlock();
      }
      const tag = tagOf(cell);
      requireOnly(cell, tag === 'th' ? ['scope', 'colspan', 'rowspan'] : ['colspan', 'rowspan']);
      const extra = ['scope', 'colspan', 'rowspan']
        .filter((name) => cell.getAttribute(name))
        .map((name) => ` ${name}="${escapeAttribute(cell.getAttribute(name)!)}"`)
        .join('');
      return `<${tag}${extra}>${textHtml(unwrapParagraph(cell))}</${tag}>`;
    });
  return `<tr>${cells.join('')}</tr>`;
}

function table(el: Element, figcaption?: Element): string {
  requireOnly(el);
  let caption = figcaption;
  const sections: Record<'thead' | 'tbody' | 'tfoot', string> = { thead: '', tbody: '', tfoot: '' };
  for (const node of childNodes(el).filter((child) => !isBlank(child))) {
    const tag = isElement(node) ? tagOf(node) : '';
    if (tag === 'caption' && !caption) {
      caption = node as Element;
    } else if ((tag === 'thead' || tag === 'tbody' || tag === 'tfoot') && sections[tag] === '') {
      requireOnly(node as Element);
      const rows = childNodes(node as Element).filter((child) => !isBlank(child));
      if (!rows.every((row) => isElement(row) && tagOf(row) === 'tr')) {
        throw new NoMatchingBlock();
      }
      sections[tag] = rows.map((row) => tableRow(row as Element)).join('');
    } else {
      throw new NoMatchingBlock();
    }
  }
  const body = (['thead', 'tbody', 'tfoot'] as const)
    .filter((tag) => sections[tag] !== '')
    .map((tag) => `<${tag}>${sections[tag]}</${tag}>`)
    .join('');
  if (body === '') {
    throw new NoMatchingBlock();
  }
  if (caption) {
    requireOnly(caption, [], ['wp-element-caption']);
  }
  const text = caption ? textHtml(childNodes(caption)) : '';
  // The default for fixed column widths differs between WordPress versions, so it's always stated.
  return wrap(
    'table',
    `<figure class="wp-block-table"><table>${body}</table>${
      text === '' ? '' : `<figcaption class="wp-element-caption">${text}</figcaption>`
    }</figure>`,
    { hasFixedLayout: false },
  );
}

function convertElement(el: Element): string {
  const tag = tagOf(el);
  if (/^h[1-6]$/.test(tag)) {
    return heading(el);
  }
  switch (tag) {
    case 'p': {
      const found = soleImage(childNodes(el));
      requireOnly(el);
      return found ? image(found.img, found.link) : paragraph(childNodes(el));
    }
    case 'ul':
    case 'ol':
      return list(el);
    case 'figure':
      return figure(el);
    case 'blockquote':
      return quote(el);
    case 'pre':
      return preformatted(el);
    case 'table':
      return table(el);
    case 'hr':
      requireOnly(el, [], ['wp-block-separator', 'has-alpha-channel-opacity']);
      return wrap('separator', '<hr class="wp-block-separator has-alpha-channel-opacity"/>');
    default:
      throw new NoMatchingBlock();
  }
}

/** Loose text, as the Classic Editor stores it: blank lines separate paragraphs. */
function looseText(nodes: readonly Node[]): string[] {
  const found = soleImage(nodes);
  if (found) {
    return [image(found.img, found.link)];
  }
  requireText(nodes);
  return nodes
    .map(nodeHtml)
    .join('')
    .split(/\n[^\S\n]*\n\s*/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) =>
      /^\[[a-z][\w-]*(\s[^\]]*)?\]([\s\S]*\[\/[\w-]+\])?$/.test(part)
        ? wrap('shortcode', part)
        : wrap('paragraph', `<p>${part.replace(/\n/g, '<br>')}</p>`),
    );
}

function convertNodes(nodes: readonly Node[]): { blocks: string[]; customHtml: number } {
  const blocks: string[] = [];
  let customHtml = 0;
  let loose: Node[] = [];

  const add = (source: readonly Node[], convert: () => string[]): void => {
    try {
      blocks.push(...convert().filter((block) => block !== ''));
    } catch (error) {
      if (!(error instanceof NoMatchingBlock)) {
        throw error;
      }
      customHtml += 1;
      blocks.push(wrap('html', source.map(nodeHtml).join('').trim()));
    }
  };
  const flushLoose = (): void => {
    const pending = loose;
    loose = [];
    if (pending.some((node) => !isBlank(node))) {
      add(pending, () => looseText(pending));
    }
  };

  for (const node of nodes) {
    if (node.nodeType === TEXT_NODE || (isElement(node) && TEXT_ELEMENTS.has(tagOf(node)))) {
      loose.push(node);
      continue;
    }
    flushLoose();
    if (node.nodeType === COMMENT_NODE) {
      const name = /^(more|nextpage)\b/.exec(node.textContent ?? '')?.[1];
      const plain = node.textContent === name;
      add([node], () => {
        if (!name || !plain) {
          throw new NoMatchingBlock();
        }
        return [wrap(name, `<!--${name}-->`)];
      });
    } else if (isElement(node) && PLAIN_WRAPPERS.has(tagOf(node)) && node.attributes.length === 0) {
      const inner = convertNodes(childNodes(node));
      blocks.push(...inner.blocks);
      customHtml += inner.customHtml;
    } else if (isElement(node)) {
      add([node], () => [convertElement(node)]);
    }
  }
  flushLoose();
  return { blocks, customHtml };
}

/**
 * Converts simple HTML to block editor markup, written the way the editor saves it.
 * Parts without a safe match become Custom HTML blocks. HTML that already has blocks is returned as it is.
 */
export function htmlToBlocks(html: string): BlockConversion {
  if (html.trim() === '' || hasBlocks(html)) {
    return { content: html, customHtml: 0 };
  }
  const holder = domino.createDocument().createElement('div');
  holder.innerHTML = html.replace(/\r\n?/g, '\n');
  const { blocks, customHtml } = convertNodes(childNodes(holder));
  return { content: blocks.join('\n\n'), customHtml };
}

/** How many recent items to look at when working out which editor a site uses. */
const SAMPLE_SIZE = 10;

/** WooCommerce products use the Classic Editor even on block editor sites. */
const PRODUCT_POST_TYPE = 'product';

export interface DetectedFormat {
  readonly format: BodyFormat;
  readonly reason: string;
}

/**
 * Works out how to store a new body. REST doesn't say which editor a site uses, so stored content decides:
 * the body being replaced or copied, then recent items of the same type, then posts and pages.
 */
export async function detectBodyFormat(
  wp: WpClient,
  site: SiteModel,
  postType: string,
  existingBody = '',
): Promise<DetectedFormat> {
  if (existingBody.trim() !== '') {
    return hasBlocks(existingBody)
      ? { format: 'blocks', reason: 'the existing body uses blocks' }
      : { format: 'html', reason: 'the existing body has no blocks' };
  }

  const type = (await site.postTypes()).find((item) => item.slug === postType || item.rest_base === postType);
  const own = type?.slug ?? postType;
  const samples = own === PRODUCT_POST_TYPE ? [own] : [...new Set([own, 'post', 'page'])];
  for (const slug of samples) {
    const bodies = await recentBodies(wp, site, slug);
    if (bodies.length > 0) {
      const withBlocks = bodies.filter(hasBlocks).length;
      return {
        format: withBlocks * 2 >= bodies.length ? 'blocks' : 'html',
        reason: `${withBlocks} of ${bodies.length} recent published items of type "${slug}" use blocks`,
      };
    }
  }
  return { format: 'html', reason: 'no published content shows which editor the site uses' };
}

/** Bodies of recent published items. Drafts are left out, because this server may have written them. */
async function recentBodies(wp: WpClient, site: SiteModel, postType: string): Promise<string[]> {
  const type = (await site.postTypes()).find((item) => item.slug === postType);
  if (!type) {
    return [];
  }
  try {
    const res = await wp.get<{ content?: { raw?: string } }[]>(`${type.rest_namespace}/${type.rest_base}`, {
      context: 'edit',
      per_page: SAMPLE_SIZE,
      _fields: 'id,content',
    });
    return res.data.map((item) => item.content?.raw ?? '').filter((body) => body.trim() !== '');
  } catch (error) {
    // The user may not be allowed to edit this type; other types can still answer.
    if (error instanceof WpApiError && error.status >= 400 && error.status < 500) {
      return [];
    }
    throw error;
  }
}
