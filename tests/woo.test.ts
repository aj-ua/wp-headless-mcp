import { describe, expect, it } from 'vitest';
import type { QueryValue } from '../src/wp/client.js';
import { formatPrice, toProductDetail, toProductSummary, WooCatalog, type StoreProduct } from '../src/wp/woo.js';
import { fakeWp, fixture } from './helpers.js';

/** Recorded from a WooCommerce 11.4 sample shop, trimmed to the fields the server reads. */
const { products, variations } = fixture<{ products: StoreProduct[]; variations: StoreProduct[] }>('woo-products.json');

const byId = (id: number): StoreProduct => products.find((product) => product.id === id)!;
const HOODIE = byId(14);
const BEANIE = byId(34);

const ROUTE = 'wc/store/v1/products';

/** Answers like the Store API: variations only with type=variation, and unknown IDs with an empty list. */
function store(items: StoreProduct[] = products): ReturnType<typeof fakeWp> {
  return fakeWp({
    [ROUTE]: (query: Record<string, QueryValue>) => {
      const pool = query.type === 'variation' ? variations : items;
      const ids = query.include === undefined ? undefined : String(query.include).split(',').map(Number);
      return pool.filter(
        (item) =>
          (!ids || ids.includes(item.id)) &&
          (query.slug === undefined || item.slug === query.slug) &&
          (query.parent === undefined || item.parent === query.parent),
      );
    },
    [`${ROUTE}/categories`]: [
      { id: 16, name: 'Clothing', slug: 'clothing' },
      { id: 20, name: 'Music &amp; Film', slug: 'music' },
    ],
    [`${ROUTE}/tags`]: [],
    [`${ROUTE}/attributes`]: [
      { id: 1, name: 'Color', taxonomy: 'pa_color' },
      { id: 2, name: 'Size', taxonomy: 'pa_size' },
    ],
    [`${ROUTE}/attributes/1/terms`]: [
      { id: 22, name: 'Blue', slug: 'blue' },
      { id: 24, name: 'Red', slug: 'red' },
    ],
    [`${ROUTE}/attributes/2/terms`]: [{ id: 30, name: 'Small', slug: 'small' }],
  });
}

const LIST = { orderby: 'date', perPage: 10, page: 1 } as const;

describe('formatPrice', () => {
  const usd = BEANIE.prices;

  it('converts minor units into the shop format', () => {
    expect(formatPrice('4200', usd)).toBe('$42.00');
    expect(formatPrice('5', usd)).toBe('$0.05');
    expect(formatPrice('123456789', usd)).toBe('$1,234,567.89');
  });

  it('supports currencies without decimals, suffixes, and other separators', () => {
    expect(formatPrice('1500', { ...usd, currency_minor_unit: 0, currency_prefix: '&yen;' })).toMatch(/1,500$/);
    expect(
      formatPrice('123456', {
        ...usd,
        currency_prefix: '',
        currency_suffix: '&nbsp;€',
        currency_decimal_separator: ',',
        currency_thousand_separator: '.',
      }),
    ).toBe('1.234,56 €');
  });
});

describe('product results', () => {
  it('shows a sale price with the regular price', () => {
    expect(toProductSummary(BEANIE)).toMatchObject({
      name: 'Beanie with Logo',
      price: '$18.00',
      regular_price: '$20.00',
      currency: 'USD',
      on_sale: true,
      stock: 'in_stock',
    });
  });

  it('shows a price range for products with variations', () => {
    const summary = toProductSummary(HOODIE);
    expect(summary).toMatchObject({ price_from: '$42.00', price_to: '$45.00' });
    expect(summary).not.toHaveProperty('price');
  });

  it('tells a missing price from a free product', () => {
    const zero = { ...BEANIE, on_sale: false, prices: { ...BEANIE.prices, price: '0', regular_price: '0' } };
    expect(toProductSummary({ ...zero, price_html: '' }).price).toBeNull();
    expect(toProductSummary(zero).price).toBe('$0.00');
  });

  it('reports out of stock, backorder, and low stock', () => {
    expect(toProductSummary({ ...BEANIE, is_in_stock: false }).stock).toBe('out_of_stock');
    expect(toProductSummary({ ...BEANIE, is_on_backorder: true }).stock).toBe('on_backorder');
    expect(
      toProductSummary({ ...BEANIE, low_stock_remaining: 2, stock_availability: { text: 'Only 2 left in stock' } }),
    ).toMatchObject({ stock: 'in_stock', only_left: 2, stock_text: 'Only 2 left in stock' });
  });

  it('gives details as Markdown, and links external products to their seller', () => {
    const detail = toProductDetail(byId(36), 4000);
    expect(detail.description).toContain('**WordPress Pennant**');
    expect(detail.sold_at).toBe('https://mercantile.wordpress.org/product/wordpress-pennant/');
    expect(toProductDetail(BEANIE, 4000)).not.toHaveProperty('sold_at');
  });
});

describe('WooCatalog.get', () => {
  it('returns each variation with its options, price, and stock', async () => {
    const product = await new WooCatalog(store().wp).get({ slug: 'hoodie' }, 4000);
    expect(product.variations).toHaveLength(4);
    expect(product.variations).toContainEqual(
      expect.objectContaining({ id: 30, options: 'Color: Red, Logo: No', price: '$42.00', stock: 'in_stock' }),
    );
  });

  it('returns the parent product for a variation ID', async () => {
    const product = await new WooCatalog(store().wp).get({ id: 37 }, 4000);
    expect(product).toMatchObject({ id: 14, requested_variation_id: 37 });
  });

  it('does not reveal unpublished products, or variations of them', async () => {
    const { wp, calls } = store(products.filter((product) => product.id !== 14));
    await expect(new WooCatalog(wp).get({ id: 14 }, 4000)).rejects.toThrow('No published product found with ID 14');
    await expect(new WooCatalog(wp).get({ id: 37 }, 4000)).rejects.toThrow('No published product found with ID 37');
    expect(calls.every((call) => call.route === ROUTE)).toBe(true);
  });

  it('hides the content of password-protected products', async () => {
    const locked = { ...HOODIE, is_password_protected: true };
    const product = await new WooCatalog(store([locked]).wp).get({ id: 14 }, 4000);
    expect(product).toMatchObject({ password_protected: true, description: '[Password protected]' });
    expect(product).not.toHaveProperty('variations');
  });

  it('lists the items of a grouped product', async () => {
    const product = await new WooCatalog(store([byId(35), { ...BEANIE, id: 17 }]).wp).get({ id: 35 }, 4000);
    expect(product.grouped_products).toEqual([expect.objectContaining({ id: 17, price: '$18.00' })]);
  });

  it('needs exactly one of id and slug', async () => {
    await expect(new WooCatalog(store().wp).get({}, 4000)).rejects.toThrow('either id or slug');
    await expect(new WooCatalog(store().wp).get({ id: 1, slug: 'a' }, 4000)).rejects.toThrow('either id or slug');
  });
});

describe('WooCatalog.list', () => {
  it('sends resolved terms, attributes, and prices in minor units', async () => {
    const { wp, calls } = store();
    await new WooCatalog(wp).list({
      ...LIST,
      orderby: 'price',
      category: ['Music & Film', '16'],
      attributes: { Color: ['blue', 'Red'], size: ['small'] },
      minPrice: 19.99,
      maxPrice: 50,
    });
    expect(calls.at(-1)!.query).toMatchObject({
      category: 'music,clothing',
      'attributes[0][attribute]': 'pa_color',
      'attributes[0][slug]': 'blue,red',
      'attributes[1][attribute]': 'pa_size',
      'attributes[1][slug]': 'small',
      min_price: 1999,
      max_price: 5000,
      orderby: 'price',
      order: 'asc',
    });
  });

  it('leaves out products hidden from the catalog or from search', async () => {
    const { wp, calls } = store();
    const catalog = new WooCatalog(wp);
    await catalog.list(LIST);
    expect(calls.at(-1)!.query).toMatchObject({ catalog_visibility: 'catalog', order: 'desc' });
    await catalog.list({ ...LIST, search: 'hoodie' });
    expect(calls.at(-1)!.query).toMatchObject({ catalog_visibility: 'search', search: 'hoodie' });
  });

  it.each([
    ['category', { category: ['shoes'] }, 'Available: clothing, music'],
    ['tag', { tag: ['new'] }, 'the shop has none'],
    ['attribute', { attributes: { material: ['wool'] } }, 'Available: Color, Size'],
    ['attribute value', { attributes: { color: ['pink'] } }, 'Available: blue, red'],
  ])('explains an unknown %s instead of returning nothing', async (_label, filter, message) => {
    await expect(new WooCatalog(store().wp).list({ ...LIST, ...filter })).rejects.toThrow(message);
  });
});
