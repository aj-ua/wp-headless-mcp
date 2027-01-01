import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import { registerContentResources } from './resources/content.js';
import { registerSiteResources } from './resources/site.js';
import { registerAcfTools } from './tools/acf.js';
import { registerPrompts } from './prompts/index.js';
import { registerAuditTools, registerMenuTools } from './tools/audit.js';
import { registerContentTools } from './tools/content.js';
import { registerCptTools, resolveCpts, withoutPostType, type ResolvedCpt } from './tools/cpt.js';
import { registerDevTools } from './tools/dev.js';
import { registerEditorTools } from './tools/editor.js';
import { registerFrontendTools } from './tools/frontend.js';
import { registerLinkTools } from './tools/links.js';
import { registerRevisionTools } from './tools/revisions.js';
import { registerSeoTools } from './tools/seo.js';
import { registerSiteTools } from './tools/site.js';
import { registerTextEditTools } from './tools/text-edit.js';
import { PRODUCT_POST_TYPE, registerWooTools } from './tools/woo.js';
import { AcfSchema } from './wp/acf-schema.js';
import { AcfSearch } from './wp/acf-search.js';
import { can, verifyUser, type CurrentUser } from './wp/auth.js';
import { WpClient } from './wp/client.js';
import { CompanyInfoService } from './wp/company.js';
import { detectFeatures, loadFeatures, type SiteFeatures } from './wp/features.js';
import { PostService } from './wp/posts.js';
import { RevisionService } from './wp/revisions.js';
import { SiteModel } from './wp/site-model.js';
import { WooCatalog } from './wp/woo.js';

export const VERSION = '1.1.4';

const NO_FEATURES: SiteFeatures = detectFeatures([]);

function buildInstructions(
  config: Config,
  cpts: ResolvedCpt[],
  features: SiteFeatures,
  user: CurrentUser | undefined,
  hasFrontend: boolean,
): string {
  const cptHint =
    cpts.length > 0
      ? `Custom post types have their own tools: ${cpts
          .map((cpt) => `list_${cpt.plural} / get_${cpt.singular} (${cpt.label})`)
          .join(', ')}. `
      : '';
  const seoHint = features.yoast
    ? 'For SEO questions, use get_seo_meta for one page and find_seo_issues for a site-wide check. '
    : '';
  const shopHint = features.woocommerce
    ? 'This site has a WooCommerce shop: use list_products and get_product for anything about products, prices, or stock. '
    : '';
  const editorHint =
    config.profile === 'editor'
      ? `You are signed in as "${user?.name ?? 'unknown'}". Post editing tools only create or change drafts and pending items; ` +
        'they never publish or delete. To change a published item, create_draft with copy_from, then share the ' +
        'preview and edit links so a person can review and publish it. Send bodies as simple HTML; they are saved in the format of the editor the site uses. To change existing text, use get_stored_html and edit_draft_text, which leave the rest of the item untouched. compare_draft shows what a draft copy changes. list_revisions and compare_revision show who changed the text of an item, when, and how; they do not cover ACF fields. Use find_media to reuse an image from the media library before ' +
        'uploading a new one, and content_audit to find content to improve. check_links finds broken internal links, and suggest_links finds places to add one. update_media sets alt text, captions, and ' +
        'titles on existing files; unlike post edits, those changes are live immediately, so tell the user. '
      : '';
  const devHint =
    config.profile === 'dev'
      ? 'For PWA development: describe_content_model for the overview, get_acf_schema for field details, ' +
        'generate_ts_types for TypeScript interfaces, sample_payload for raw REST JSON, and ' +
        'check_site_requirements and site_health to find setup problems. '
      : '';

  const intro =
    config.profile === 'public'
      ? `Tools for reading published content from the WordPress site at ${config.wpUrl}. `
      : `Tools for the WordPress site at ${config.wpUrl} (profile: ${config.profile}). `;

  const frontendHint = config.frontendUrl
    ? `Visitors use the site at ${config.frontendUrl}, and "url" in results points there. Links inside texts can still ` +
      'show the WordPress address, so cite "url" instead. '
    : '';

  const frontendCheckHint =
    hasFrontend && config.profile !== 'public'
      ? 'check_frontend compares frontend pages with WordPress: missing or outdated pages, canonical, and noindex. '
      : '';

  return (
    intro +
    frontendHint +
    'Start with list_post_types to see what the site contains, and get_company_info for who runs it. ' +
    cptHint +
    'Use search_content to find items by keyword, list_posts to browse any post type, ' +
    'list_terms for categories and tags, get_post to read one item in full (it also takes a URL), ' +
    'and get_acf_fields to see what each custom field means. ' +
    seoHint +
    shopHint +
    editorHint +
    devHint +
    frontendCheckHint +
    'Cite the item URL when answering questions about site content.'
  );
}

/** Builds a fresh MCP server instance. Cheap: all site data was read once at startup. */
export type ServerFactory = () => McpServer;

/**
 * Reads the site once (signed-in user, custom post types, plugins) and returns a factory
 * for server instances. stdio uses one instance; HTTP builds one per request or session,
 * and all of them share the same WordPress client and cache.
 */
export async function createServerFactory(config: Config): Promise<ServerFactory> {
  // The public profile never signs in, even if credentials are set,
  // so it can only ever see published content.
  const clientConfig: Config =
    config.profile === 'public' ? { ...config, wpUser: undefined, wpAppPassword: undefined } : config;

  const wp = new WpClient(clientConfig);
  const site = new SiteModel(wp, { url: config.frontendUrl, paths: config.frontendPaths });
  const posts = new PostService(wp, site);
  const revisions = new RevisionService(wp, site);
  const acfSchema = new AcfSchema(wp, site, config.acfJsonPath);
  const company = new CompanyInfoService(wp, site);
  const acfSearch = new AcfSearch(wp, site);
  const catalog = new WooCatalog(wp, site);

  // Fails fast on a wrong password or missing capabilities for editor and dev.
  const user = await verifyUser(wp, config.profile);

  let cpts: ResolvedCpt[] = [];
  try {
    cpts = await resolveCpts(config, site);
  } catch (error) {
    // A wrong MCP_CPTS entry is a config mistake and should stop startup.
    if (config.cpts !== 'auto') {
      throw error;
    }
    // In auto mode, an unreachable site shouldn't stop the server; the generic tools still work later.
    console.error(`Could not load post types for custom post type tools: ${(error as Error).message}`);
  }

  let features = NO_FEATURES;
  try {
    features = await loadFeatures(wp);
  } catch (error) {
    console.error(`Could not detect site features; optional tools are off: ${(error as Error).message}`);
  }

  // The generated product tools would lack prices and stock, so the WooCommerce tools take their place.
  if (features.woocommerce) {
    cpts = withoutPostType(cpts, PRODUCT_POST_TYPE);
  }

  let hasFrontend = config.frontendUrl !== undefined;
  try {
    hasFrontend = (await site.addresses()).frontend !== undefined;
  } catch (error) {
    console.error(`Could not look for a separate frontend: ${(error as Error).message}`);
  }

  const instructions = buildInstructions(config, cpts, features, user, hasFrontend);
  const canManageMenus = can(user, 'edit_theme_options');

  return () => {
    const server = new McpServer({ name: 'wp-headless-mcp', version: VERSION }, { instructions });

    // Read tools: every profile.
    registerContentTools(server, wp, site, posts, acfSearch, features.woocommerce);
    registerCptTools(server, posts, cpts);
    registerAcfTools(server, site, posts, acfSchema);
    registerSiteTools(server, company);
    if (features.yoast) {
      registerSeoTools(server, wp, site);
    }

    if (features.woocommerce) {
      registerWooTools(server, catalog, posts);
    }

    // Editing tools: editor profile only. Posts are saved as drafts, media text is changed live, and nothing is published or deleted.
    if (config.profile === 'editor') {
      registerEditorTools(server, wp, site, posts, revisions, acfSchema, features.woocommerce);
      registerTextEditTools(server, wp, site, posts);
      registerRevisionTools(server, wp, posts, revisions);
      registerAuditTools(server, wp, site, features);
      registerLinkTools(server, wp, site, canManageMenus);
      if (canManageMenus) {
        registerMenuTools(server, wp);
      }
    }

    // Developer tools: dev profile only. Read-only.
    if (config.profile === 'dev') {
      registerDevTools(server, wp, site, acfSchema, features);
    }

    if (hasFrontend && config.profile !== 'public') {
      registerFrontendTools(server, wp, site);
    }

    registerPrompts(server, {
      profile: config.profile,
      features,
      cptGetTools: [...cpts.map((cpt) => `get_${cpt.singular}`), ...(features.woocommerce ? ['get_product'] : [])],
    });

    registerSiteResources(server, site, company, acfSchema);
    registerContentResources(server, site, posts);

    return server;
  };
}
