import type { QueryValue, WpClient } from './client.js';
import { decodeEntities, htmlToMarkdown, htmlToText, truncate } from './format.js';
import type { SiteModel } from './site-model.js';

/** WooCommerce's public storefront API. Only product routes are used: never cart, checkout, orders, or customers. */
const PRODUCTS_ROUTE = 'wc/store/v1/products';

const LIST_DESCRIPTION_CHARS = 300;
const MAX_IMAGES = 10;
const MAX_VARIATIONS = 100;

/** Prices as the Store API sends them: strings in minor units, e.g. "4200" for $42.00. */
interface StorePrices {
  readonly price: string;
  readonly regular_price: string;
  readonly sale_price: string;
  readonly price_range: { readonly min_amount: string; readonly max_amount: string } | null;
  readonly currency_code: string;
  readonly currency_minor_unit: number;
  readonly currency_decimal_separator: string;
  readonly currency_thousand_separator: string;
  readonly currency_prefix: string;
  readonly currency_suffix: string;
}

interface StoreTerm {
  readonly id: number;
  readonly name: string;
  readonly slug: string;
}

interface StoreAttribute {
  readonly id: number;
  readonly name: string;
  readonly taxonomy: string;
}

/** The parts of a Store API product (or variation) used here. */
export interface StoreProduct {
  readonly id: number;
  readonly name: string;
  readonly slug: string;
  readonly parent: number;
  readonly type: string;
  readonly variation: string;
  readonly permalink: string;
  readonly sku: string;
  readonly short_description: string;
  readonly description: string;
  readonly on_sale: boolean;
  readonly prices: StorePrices;
  readonly price_html: string;
  readonly average_rating: string;
  readonly review_count: number;
  readonly images: { readonly src: string; readonly alt: string }[];
  readonly categories: StoreTerm[];
  readonly tags: StoreTerm[];
  readonly brands?: StoreTerm[];
  readonly attributes: { readonly name: string; readonly has_variations: boolean; readonly terms: StoreTerm[] }[];
  readonly grouped_products?: number[];
  readonly is_in_stock: boolean;
  readonly is_on_backorder: boolean;
  readonly low_stock_remaining: number | null;
  readonly stock_availability?: { readonly text: string };
  readonly formatted_weight?: string;
  readonly formatted_dimensions?: string;
  readonly add_to_cart?: { readonly url: string };
  readonly is_password_protected?: boolean;
}

export type StockStatus = 'instock' | 'outofstock' | 'onbackorder';
export type ProductOrderBy = 'date' | 'title' | 'price' | 'popularity' | 'rating' | 'menu_order';

export interface ListProductsOptions {
  readonly search?: string;
  readonly category?: string[];
  readonly tag?: string[];
  readonly attributes?: Record<string, string[]>;
  readonly minPrice?: number;
  readonly maxPrice?: number;
  readonly onSale?: boolean;
  readonly stockStatus?: StockStatus;
  readonly sku?: string;
  readonly orderby: ProductOrderBy;
  readonly order?: 'asc' | 'desc';
  readonly perPage: number;
  readonly page: number;
}

/** Turns minor units into the shop's own price format, e.g. "123456" → "$1,234.56". */
export function formatPrice(amount: string, prices: StorePrices): string {
  const unit = prices.currency_minor_unit;
  const digits = amount.replace(/\D/g, '').padStart(unit + 1, '0');
  const whole = digits.slice(0, digits.length - unit).replace(/\B(?=(\d{3})+$)/g, prices.currency_thousand_separator);
  const fraction = unit > 0 ? `${prices.currency_decimal_separator}${digits.slice(-unit)}` : '';
  const sign = amount.startsWith('-') ? '-' : '';
  return `${sign}${decodeEntities(prices.currency_prefix)}${whole}${fraction}${decodeEntities(prices.currency_suffix)}`;
}

function toPrice(product: StoreProduct): Record<string, unknown> {
  const { prices } = product;
  // The API sends "0" both for free products and for products without a price; only price_html tells them apart.
  if (product.price_html === '') {
    return { price: null, price_note: 'No price is set for this product.' };
  }
  const range = prices.price_range;
  if (range && range.min_amount !== range.max_amount) {
    return {
      price_from: formatPrice(range.min_amount, prices),
      price_to: formatPrice(range.max_amount, prices),
      currency: prices.currency_code,
      on_sale: product.on_sale,
    };
  }
  return {
    price: formatPrice(prices.price, prices),
    ...(product.on_sale && prices.regular_price !== prices.price
      ? { regular_price: formatPrice(prices.regular_price, prices) }
      : {}),
    currency: prices.currency_code,
    on_sale: product.on_sale,
  };
}

function toStock(product: StoreProduct): Record<string, unknown> {
  const text = htmlToText(product.stock_availability?.text ?? '');
  return {
    stock: product.is_on_backorder ? 'on_backorder' : product.is_in_stock ? 'in_stock' : 'out_of_stock',
    ...(product.low_stock_remaining !== null ? { only_left: product.low_stock_remaining } : {}),
    ...(text ? { stock_text: text } : {}),
  };
}

const names = (terms: readonly StoreTerm[] | undefined): string[] =>
  (terms ?? []).map((term) => decodeEntities(term.name));

/** Fields shared by list and detail results. */
function toBase(product: StoreProduct): Record<string, unknown> {
  return {
    id: product.id,
    name: decodeEntities(product.name),
    type: product.type,
    url: product.permalink,
    ...(product.sku ? { sku: product.sku } : {}),
    ...toPrice(product),
    ...toStock(product),
    ...(product.review_count > 0 ? { rating: Number(product.average_rating), reviews: product.review_count } : {}),
    categories: names(product.categories),
  };
}

export function toProductSummary(product: StoreProduct): Record<string, unknown> {
  const image = product.images[0];
  const description = product.is_password_protected ? '' : htmlToText(product.short_description);
  return {
    ...toBase(product),
    ...(description ? { short_description: truncate(description, LIST_DESCRIPTION_CHARS) } : {}),
    ...(image ? { image: { url: image.src, alt: image.alt } } : {}),
  };
}

export function toProductDetail(product: StoreProduct, maxChars: number): Record<string, unknown> {
  const known = (value: string | undefined): value is string => value !== undefined && value !== '' && value !== 'N/A';
  const locked = product.is_password_protected === true;
  return {
    ...toBase(product),
    slug: product.slug,
    ...(locked ? { password_protected: true } : {}),
    ...(product.tags.length > 0 ? { tags: names(product.tags) } : {}),
    ...(product.brands && product.brands.length > 0 ? { brands: names(product.brands) } : {}),
    ...(product.attributes.length > 0
      ? {
          attributes: product.attributes.map((attribute) => ({
            name: decodeEntities(attribute.name),
            values: names(attribute.terms),
            ...(attribute.has_variations ? { choose_when_buying: true } : {}),
          })),
        }
      : {}),
    ...(known(product.formatted_weight) ? { weight: decodeEntities(product.formatted_weight) } : {}),
    ...(known(product.formatted_dimensions) ? { dimensions: decodeEntities(product.formatted_dimensions) } : {}),
    ...(product.type === 'external' && product.add_to_cart ? { sold_at: product.add_to_cart.url } : {}),
    images: product.images.slice(0, MAX_IMAGES).map((image) => ({ url: image.src, alt: image.alt })),
    short_description: locked ? '' : htmlToMarkdown(product.short_description),
    description: locked ? '[Password protected]' : truncate(htmlToMarkdown(product.description), maxChars),
  };
}

function toVariation(variation: StoreProduct): Record<string, unknown> {
  return {
    id: variation.id,
    options: decodeEntities(variation.variation),
    url: variation.permalink,
    ...(variation.sku ? { sku: variation.sku } : {}),
    ...toPrice(variation),
    ...toStock(variation),
  };
}

/** Finds an item by ID, slug, or name, ignoring case. */
function findTerm<T extends { id: number; name: string }>(
  items: readonly T[],
  wanted: string,
  slug: (item: T) => string,
): T | undefined {
  const value = wanted.trim().toLowerCase();
  return (
    items.find((item) => String(item.id) === value || slug(item).toLowerCase() === value) ??
    items.find((item) => decodeEntities(item.name).toLowerCase() === value)
  );
}

/** Reads the WooCommerce catalog through the Store API, which needs no login. */
export class WooCatalog {
  public constructor(
    private readonly wp: WpClient,
    private readonly site?: SiteModel,
  ) {}

  public async list(options: ListProductsOptions): Promise<Record<string, unknown>> {
    const [category, tag, attributes, unit] = await Promise.all([
      this.termSlugs('category', `${PRODUCTS_ROUTE}/categories`, options.category),
      this.termSlugs('tag', `${PRODUCTS_ROUTE}/tags`, options.tag),
      this.attributeQuery(options.attributes ?? {}),
      options.minPrice === undefined && options.maxPrice === undefined ? 0 : this.minorUnit(),
    ]);
    const minor = (amount: number | undefined): number | undefined =>
      amount === undefined ? undefined : Math.round(amount * 10 ** unit);

    const res = await this.wp.get<StoreProduct[]>(PRODUCTS_ROUTE, {
      search: options.search,
      category,
      tag,
      ...attributes,
      min_price: minor(options.minPrice),
      max_price: minor(options.maxPrice),
      on_sale: options.onSale,
      stock_status: options.stockStatus,
      sku: options.sku,
      // Leaves out products the shop hides from its catalog or search pages.
      catalog_visibility: options.search ? 'search' : 'catalog',
      orderby: options.orderby,
      order: options.order ?? (['title', 'price', 'menu_order'].includes(options.orderby) ? 'asc' : 'desc'),
      per_page: options.perPage,
      page: options.page,
    });

    return {
      total: res.total ?? res.data.length,
      total_pages: res.totalPages,
      page: options.page,
      products: (await this.withPublicLinks(res.data)).map(toProductSummary),
    };
  }

  /** Returns one product with its variations. A variation ID returns the product it belongs to. */
  public async get(ref: { id?: number; slug?: string }, maxChars: number): Promise<Record<string, unknown>> {
    if ((ref.id === undefined) === (ref.slug === undefined)) {
      throw new Error('Provide either id or slug.');
    }

    let variationId: number | undefined;
    let product = await this.findOne(ref.id !== undefined ? { include: ref.id } : { slug: ref.slug });
    if (!product && ref.id !== undefined) {
      const variation = await this.findOne({ include: ref.id, type: 'variation' });
      if (variation) {
        variationId = variation.id;
        product = await this.findOne({ include: variation.parent });
      }
    }
    if (!product) {
      throw new Error(
        `No published product found with ${ref.id !== undefined ? `ID ${ref.id}` : `slug "${ref.slug}"`}.`,
      );
    }

    return {
      ...toProductDetail(product, maxChars),
      ...(variationId !== undefined ? { requested_variation_id: variationId } : {}),
      // Descriptions, variations, and grouped items of a password-protected product stay private.
      ...(product.is_password_protected ? {} : await this.children(product)),
    };
  }

  private async children(product: StoreProduct): Promise<Record<string, unknown>> {
    if (product.type.startsWith('variable')) {
      const res = await this.wp.get<StoreProduct[]>(PRODUCTS_ROUTE, {
        type: 'variation',
        parent: product.id,
        orderby: 'menu_order',
        order: 'asc',
        per_page: MAX_VARIATIONS,
      });
      return {
        variations: (await this.withPublicLinks(res.data)).map(toVariation),
        ...((res.total ?? 0) > res.data.length ? { variations_total: res.total } : {}),
      };
    }
    if (product.grouped_products && product.grouped_products.length > 0) {
      const res = await this.wp.get<StoreProduct[]>(PRODUCTS_ROUTE, {
        include: product.grouped_products.join(','),
        per_page: 100,
      });
      return {
        grouped_products: (await this.withPublicLinks(res.data)).map((item) => ({
          id: item.id,
          name: decodeEntities(item.name),
          url: item.permalink,
          ...toPrice(item),
          ...toStock(item),
        })),
      };
    }
    return {};
  }

  /**
   * Looks a product up in the collection, which only holds published products. The /products/<id>
   * route isn't used, because it doesn't check the status in every WooCommerce version.
   */
  private async findOne(query: Record<string, QueryValue>): Promise<StoreProduct | undefined> {
    const res = await this.wp.get<StoreProduct[]>(PRODUCTS_ROUTE, { ...query, per_page: 1 });
    return (await this.withPublicLinks(res.data))[0];
  }

  private async withPublicLinks(products: readonly StoreProduct[]): Promise<StoreProduct[]> {
    const toPublic = await this.site?.publicLinks();
    return products.map((product) =>
      toPublic ? { ...product, permalink: toPublic(product.permalink, 'product') } : product,
    );
  }

  /** Price filters use minor units, so the shop's currency has to be known first. */
  private async minorUnit(): Promise<number> {
    return (await this.findOne({}))?.prices.currency_minor_unit ?? 2;
  }

  /** The Store API answers an unknown term with an empty list, so terms are checked first. */
  private async termSlugs(kind: string, route: string, wanted: string[] | undefined): Promise<string | undefined> {
    if (!wanted || wanted.length === 0) {
      return undefined;
    }
    const terms = (await this.wp.get<StoreTerm[]>(route)).data;
    const slugs = wanted.map((value) => {
      const term = findTerm(terms, value, (item) => item.slug);
      if (!term) {
        throw new Error(
          terms.length > 0
            ? `Unknown product ${kind} "${value}". Available: ${terms.map((item) => item.slug).join(', ')}.`
            : `Unknown product ${kind} "${value}": the shop has none.`,
        );
      }
      return term.slug;
    });
    return slugs.join(',');
  }

  private async attributeQuery(wanted: Record<string, string[]>): Promise<Record<string, QueryValue>> {
    const entries = Object.entries(wanted).filter(([, values]) => values.length > 0);
    if (entries.length === 0) {
      return {};
    }
    const known = (await this.wp.get<StoreAttribute[]>(`${PRODUCTS_ROUTE}/attributes`)).data;
    const parts = await Promise.all(
      entries.map(async ([name, values], i) => {
        const attribute =
          findTerm(known, name, (item) => item.taxonomy) ?? findTerm(known, `pa_${name}`, (item) => item.taxonomy);
        if (!attribute) {
          throw new Error(
            `Unknown product attribute "${name}". ` +
              (known.length > 0
                ? `Available: ${known.map((item) => decodeEntities(item.name)).join(', ')}.`
                : 'The shop has no shared attributes to filter by.'),
          );
        }
        return [
          [`attributes[${i}][attribute]`, attribute.taxonomy],
          [
            `attributes[${i}][slug]`,
            await this.termSlugs(
              `attribute value for ${attribute.name}`,
              `${PRODUCTS_ROUTE}/attributes/${attribute.id}/terms`,
              values,
            ),
          ],
        ] as [string, QueryValue][];
      }),
    );
    return { ...Object.fromEntries(parts.flat()), attribute_relation: 'and' };
  }
}
