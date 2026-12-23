import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PostService } from '../wp/posts.js';
import { simplifyAcf } from '../wp/shape.js';
import type { WooCatalog } from '../wp/woo.js';
import { getInputs, READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';

/** The post type these tools replace the generated custom post type tools for. */
export const PRODUCT_POST_TYPE = 'product';

/** ACF fields come from the core REST API; the Store API doesn't include them. */
async function productAcf(posts: PostService, id: number, maxChars: number): Promise<Record<string, unknown>> {
  try {
    const post = await posts.getRaw({ postType: PRODUCT_POST_TYPE, id, includeAcf: true });
    const acf = simplifyAcf(post.acf, { maxChars, compact: false });
    if (!acf) {
      return {};
    }
    await posts.addRelatedUrls(acf);
    return { acf };
  } catch {
    return { acf_note: 'The ACF fields of this product could not be read.' };
  }
}

export function registerWooTools(server: McpServer, catalog: WooCatalog, posts: PostService): void {
  server.registerTool(
    'list_products',
    {
      title: 'List shop products',
      description:
        'Finds published WooCommerce products by keyword, category, tag, attribute, price, sale, stock, or SKU. ' +
        'Returns price, stock, rating, and URL for each. Prices are formatted in the shop currency. ' +
        'Use get_product for the description and the price and stock of each variation (size, color).',
      inputSchema: {
        search: z.string().min(1).optional().describe('Keyword filter'),
        category: z
          .array(z.string())
          .optional()
          .describe('Category slugs, names, or IDs; matches any, including subcategories'),
        tag: z.array(z.string()).optional().describe('Tag slugs, names, or IDs; matches any'),
        attributes: z
          .record(z.string(), z.array(z.string()))
          .optional()
          .describe(
            'Values by attribute, e.g. {"color": ["blue", "red"], "size": ["small"]}. All attributes must match.',
          ),
        min_price: z.number().nonnegative().optional().describe('Lowest price in the shop currency, e.g. 19.99'),
        max_price: z.number().nonnegative().optional().describe('Highest price in the shop currency, e.g. 50'),
        on_sale: z.boolean().optional().describe('true for products on sale, false for products at full price'),
        stock_status: z.enum(['instock', 'outofstock', 'onbackorder']).optional(),
        sku: z.string().min(1).optional().describe('Exact SKU'),
        orderby: z.enum(['date', 'title', 'price', 'popularity', 'rating', 'menu_order']).default('date'),
        order: z
          .enum(['asc', 'desc'])
          .optional()
          .describe('Defaults to asc for title, price, and menu_order, and to desc for the rest'),
        per_page: z.number().int().min(1).max(50).default(10),
        page: z.number().int().min(1).default(1),
      },
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        return jsonResult(
          await catalog.list({
            search: input.search,
            category: input.category,
            tag: input.tag,
            attributes: input.attributes,
            minPrice: input.min_price,
            maxPrice: input.max_price,
            onSale: input.on_sale,
            stockStatus: input.stock_status,
            sku: input.sku,
            orderby: input.orderby,
            order: input.order,
            perPage: input.per_page,
            page: input.page,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'get_product',
    {
      title: 'Get a shop product',
      description:
        'Returns one published WooCommerce product by ID or slug: price, stock, description as Markdown, attributes, ' +
        'images, and the price and stock of each variation. A variation ID returns the product it belongs to.',
      inputSchema: getInputs,
      annotations: READ_ONLY,
    },
    async ({ id, slug, include_acf, max_chars }) => {
      try {
        const product = await catalog.get({ id, slug }, max_chars);
        const acf =
          include_acf && !product.password_protected ? await productAcf(posts, Number(product.id), max_chars) : {};
        return jsonResult({ ...product, ...acf });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
