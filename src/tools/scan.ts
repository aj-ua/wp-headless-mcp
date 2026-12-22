import { WpApiError, type QueryValue, type WpClient, type WpResponse } from '../wp/client.js';

/** Items read per post type and page by the site-wide scans. */
export const SCAN_PAGE_SIZE = 100;

/**
 * Reads one page of a post type for a site-wide scan. Returns undefined when the type has fewer pages:
 * WordPress answers 400 there, which must not stop the scan of the other types.
 */
export async function getScanPage<T>(
  wp: WpClient,
  route: string,
  page: number,
  query: Record<string, QueryValue>,
): Promise<WpResponse<T[]> | undefined> {
  try {
    return await wp.get<T[]>(route, { ...query, per_page: SCAN_PAGE_SIZE, page });
  } catch (error) {
    if (error instanceof WpApiError && error.code === 'rest_post_invalid_page_number') {
      return undefined;
    }
    throw error;
  }
}
