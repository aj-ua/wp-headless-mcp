import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AcfSchema } from '../wp/acf-schema.js';
import { detectBodyFormat, hasBlocks, htmlToBlocks } from '../wp/blocks.js';
import type { WpClient } from '../wp/client.js';
import { diffValues, type FieldChange } from '../wp/diff.js';
import { decodeEntities } from '../wp/format.js';
import { downloadForUpload } from '../wp/media.js';
import type { EditablePost, PostService } from '../wp/posts.js';
import type { RevisionService } from '../wp/revisions.js';
import type { SiteModel } from '../wp/site-model.js';
import type { WpPost, WpTerm } from '../wp/types.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';

/** Statuses the editor tools may change. Anything else (publish, future, private) is live or scheduled. */
const EDITABLE_STATUSES = new Set(['draft', 'pending', 'auto-draft']);

export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

export interface SavedPost {
  readonly id: number;
  readonly type: string;
  readonly status: string;
  readonly link: string;
  readonly title: { readonly raw?: string; readonly rendered: string };
}

interface WpMedia {
  readonly id: number;
  readonly source_url: string;
  readonly alt_text: string;
  readonly media_type: string;
  readonly mime_type: string;
}

/** A media library item as listed by find_media. */
interface WpMediaListItem extends WpMedia {
  readonly date: string;
  readonly title: { readonly rendered: string };
  /** ID of the item the file is attached to, or null. */
  readonly post: number | null;
  readonly media_details?: { readonly width?: number; readonly height?: number };
}

/** A media library item in edit context, with the caption and title as stored. */
interface EditableMedia extends WpMedia {
  readonly title: { readonly raw?: string };
  readonly caption: { readonly raw?: string };
}

const MEDIA_LIST_FIELDS = 'id,date,title,alt_text,media_type,mime_type,source_url,post,media_details';

/** REST can't filter by alt text, so missing_alt reads this many images per page and filters them here. */
const ALT_SCAN_PAGE_SIZE = 100;

const MEDIA_EDIT_FIELDS = 'id,title,caption,alt_text,media_type,mime_type,source_url';

const mediaText = z.string().trim().min(1).optional();

const termsInput = z
  .record(z.string(), z.array(z.string()))
  .optional()
  .describe('Terms by taxonomy slug, e.g. {"category": ["news"], "post_tag": ["gsap"]}. Replaces existing terms.');

const bodyFormatInput = z
  .enum(['auto', 'blocks', 'html'])
  .default('auto')
  .describe(
    'How to store content_html. "auto" follows the existing content of the item or site, "blocks" makes block ' +
      'editor blocks, "html" keeps plain HTML for the Classic Editor.',
  );

/** Prepares a new body for the editor the site uses, and describes the choice for the tool result. */
async function prepareBody(
  wp: WpClient,
  site: SiteModel,
  input: { post_type: string; content_html: string; body_format: 'auto' | 'blocks' | 'html' },
  existingBody?: string,
): Promise<{ content: string; info: Record<string, unknown> }> {
  const html = input.content_html;
  if (html.trim() === '') {
    return { content: html, info: {} };
  }
  if (hasBlocks(html)) {
    return { content: html, info: { body_format: 'blocks', body_format_reason: 'content_html already has blocks' } };
  }
  const { format, reason } =
    input.body_format === 'auto'
      ? await detectBodyFormat(wp, site, input.post_type, existingBody)
      : { format: input.body_format, reason: 'set by body_format' };
  const info = { body_format: format, body_format_reason: reason };
  if (format === 'html') {
    return { content: html, info };
  }
  const { content, customHtml } = htmlToBlocks(html);
  return { content, info: { ...info, ...(customHtml > 0 ? { custom_html_blocks: customHtml } : {}) } };
}

/** Added to results for WooCommerce products, whose shop data isn't in the core REST API. */
const PRODUCT_NOTE =
  "Prices, stock, SKU, variations, and other shop settings can't be read or set here; handle them in wp-admin.";

/** Where to review an item in wp-admin. */
export function editUrl(siteUrl: string, id: number): string {
  return `${siteUrl}/wp-admin/post.php?post=${id}&action=edit`;
}

export function savedResult(
  siteUrl: string,
  post: SavedPost,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: post.id,
    type: post.type,
    status: post.status,
    title: decodeEntities(post.title.raw ?? post.title.rendered),
    preview_url: `${siteUrl}/?p=${post.id}&preview=true`,
    edit_url: editUrl(siteUrl, post.id),
    ...extra,
  };
}

export function assertEditable(post: EditablePost): void {
  if (!EDITABLE_STATUSES.has(post.status)) {
    throw new Error(
      `${post.type} ${post.id} is "${post.status}", so it is live or scheduled and can't be changed here. ` +
        `Use create_draft with copy_from: ${post.id} to make a draft copy for review.`,
    );
  }
}

/** Lists terms added to and removed from each taxonomy, by name. Term order doesn't matter. */
async function diffTerms(
  wp: WpClient,
  site: SiteModel,
  before: EditablePost['terms'],
  after: EditablePost['terms'],
): Promise<FieldChange[]> {
  const taxonomies = await site.taxonomies();
  const changes = await Promise.all(
    Object.keys(after).map(async (field): Promise<FieldChange[]> => {
      const oldIds = before[field] ?? [];
      const newIds = after[field] ?? [];
      const removed = oldIds.filter((id) => !newIds.includes(id));
      const added = newIds.filter((id) => !oldIds.includes(id));
      const tax = taxonomies.find((taxonomy) => taxonomy.rest_base === field);
      if (!tax || removed.length + added.length === 0) {
        return [];
      }
      const res = await wp.get<Pick<WpTerm, 'id' | 'name'>[]>(`${tax.rest_namespace}/${tax.rest_base}`, {
        include: [...removed, ...added].join(','),
        per_page: 100,
        _fields: 'id,name',
      });
      const label = (id: number): string => {
        const term = res.data.find((item) => item.id === id);
        return term ? decodeEntities(term.name) : `#${id}`;
      };
      return [
        {
          field: `terms.${tax.slug}`,
          change: 'changed',
          removed_text: removed.map(label),
          added_text: added.map(label),
        },
      ];
    }),
  );
  return changes.flat();
}

/** Checks ACF field names against the field groups that apply to the item. */
async function validateAcfFields(
  acfSchema: AcfSchema,
  target: { postType: string; postId: number; template: string },
  fields: Record<string, unknown>,
): Promise<void> {
  const schema = await acfSchema.forPost(target);
  const known = new Set(schema.groups.flatMap((group) => group.fields.map((field) => field.name)));
  const unknown = Object.keys(fields).filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown ACF field(s) for ${target.postType}: ${unknown.join(', ')}. ` +
        (known.size > 0 ? `Known fields: ${[...known].join(', ')}.` : 'No ACF field groups apply to this item.'),
    );
  }
  const hidden = schema.groups.filter((group) => !group.showInRest);
  if (hidden.length > 0) {
    throw new Error(
      `Field group(s) ${hidden.map((g) => `"${g.title}"`).join(', ')} have "Show in REST API" off, so their fields can't be saved.`,
    );
  }
}

export function registerEditorTools(
  server: McpServer,
  wp: WpClient,
  site: SiteModel,
  posts: PostService,
  revisions: RevisionService,
  acfSchema: AcfSchema,
  hasShop: boolean,
): void {
  const siteUrl = wp.siteUrl;

  server.registerTool(
    'create_draft',
    {
      title: 'Create a draft',
      description:
        'Creates a new draft post, page, or custom post. It is never published: an editor reviews it in wp-admin. ' +
        'Use copy_from to start from an existing (for example published) item, then override any field. ' +
        'Returns preview and edit links.',
      inputSchema: {
        post_type: z.string().default('post').describe('Post type slug, e.g. "post", "page", "project"'),
        copy_from: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'ID of an item of the same post type to copy (title, content, excerpt, template, image, terms, ACF)',
          ),
        from_revision: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'With copy_from: take title, content, and excerpt from this older revision (see list_revisions). ' +
              'Everything else comes from the item as it is now.',
          ),
        title: z.string().min(1).optional().describe('Title. Required unless copy_from is set.'),
        content_html: z
          .string()
          .optional()
          .describe('Body as simple HTML (headings, paragraphs, lists, images, quotes, tables), without inline styles'),
        body_format: bodyFormatInput,
        excerpt: z.string().optional(),
        slug: z.string().optional(),
        template: z.string().optional().describe('Page template file, e.g. "page-templates/home.php"'),
        featured_media: z.number().int().nonnegative().optional().describe('Media ID for the featured image'),
        terms: termsInput,
        acf: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('ACF field values by field name. Images and related posts take IDs.'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (input) => {
      try {
        if (input.from_revision && !input.copy_from) {
          throw new Error('from_revision needs copy_from: the ID of the item the revision belongs to.');
        }
        const current = input.copy_from ? await posts.getForEdit(input.post_type, input.copy_from) : undefined;
        const revision =
          current && input.from_revision
            ? await revisions.get(input.post_type, current.id, input.from_revision)
            : undefined;
        const source =
          current && revision
            ? { ...current, title: revision.title, content: revision.content, excerpt: revision.excerpt }
            : current;
        const title = input.title ?? (source ? `${source.title} (draft copy)` : undefined);
        if (!title) {
          throw new Error('Provide a title, or copy_from to copy one.');
        }

        const template = input.template ?? source?.template ?? '';
        const acf = { ...(source?.acf ?? {}), ...(input.acf ?? {}) };
        if (input.acf && Object.keys(input.acf).length > 0) {
          await validateAcfFields(acfSchema, { postType: input.post_type, postId: 0, template }, input.acf);
        }

        const newBody =
          input.content_html !== undefined
            ? await prepareBody(wp, site, { ...input, content_html: input.content_html }, source?.content)
            : undefined;

        const body: Record<string, unknown> = {
          status: 'draft',
          title,
          content: newBody?.content ?? source?.content ?? '',
          excerpt: input.excerpt ?? source?.excerpt ?? '',
          ...(input.slug ? { slug: input.slug } : {}),
          ...(template ? { template } : {}),
          ...((input.featured_media ?? source?.featuredMedia)
            ? { featured_media: input.featured_media ?? source?.featuredMedia }
            : {}),
          ...(source?.terms ?? {}),
          ...(input.terms ? await posts.termFields(input.terms) : {}),
          ...(Object.keys(acf).length > 0 ? { acf } : {}),
        };

        const route = await site.postTypeRoute(input.post_type);
        const saved = (await wp.post<SavedPost>(route, body)).data;
        const toPublic = await site.publicLinks();
        return jsonResult(
          savedResult(siteUrl, saved, {
            ...newBody?.info,
            ...(source
              ? { copied_from: { id: source.id, url: toPublic(source.link, source.type, source.status) } }
              : {}),
            ...(revision
              ? {
                  from_revision: { id: revision.id, date: revision.date },
                  revision_note:
                    'Only title, content, and excerpt come from the revision. Template, image, terms, and ACF fields ' +
                    'are the current ones, so check that they still fit the older text.',
                }
              : {}),
            ...(hasShop && saved.type === 'product' ? { product_note: PRODUCT_NOTE } : {}),
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'update_post',
    {
      title: 'Update a draft',
      description:
        'Updates a draft or pending item: title, HTML content, excerpt, slug, template, featured image, terms, ' +
        'or status (draft ↔ pending review). content_html replaces the whole body; to change existing text, use ' +
        'edit_draft_text. Published or scheduled items are refused; copy them with create_draft first.',
      inputSchema: {
        post_type: z.string().default('post'),
        id: z.number().int().positive(),
        title: z.string().min(1).optional(),
        content_html: z.string().optional().describe('New body as simple HTML, without inline styles'),
        body_format: bodyFormatInput,
        excerpt: z.string().optional(),
        slug: z.string().optional(),
        template: z.string().optional(),
        featured_media: z.number().int().nonnegative().optional(),
        terms: termsInput,
        status: z.enum(['draft', 'pending']).optional().describe('"pending" submits it for review; it never publishes'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (input) => {
      try {
        const current = await posts.getForEdit(input.post_type, input.id);
        assertEditable(current);

        const newBody =
          input.content_html !== undefined
            ? await prepareBody(wp, site, { ...input, content_html: input.content_html }, current.content)
            : undefined;
        const body: Record<string, unknown> = {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(newBody ? { content: newBody.content } : {}),
          ...(input.excerpt !== undefined ? { excerpt: input.excerpt } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          ...(input.template !== undefined ? { template: input.template } : {}),
          ...(input.featured_media !== undefined ? { featured_media: input.featured_media } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.terms ? await posts.termFields(input.terms) : {}),
        };
        if (Object.keys(body).length === 0) {
          throw new Error('Nothing to update: pass at least one field.');
        }

        const route = await site.postTypeRoute(input.post_type);
        const saved = (await wp.post<SavedPost>(`${route}/${input.id}`, body)).data;
        return jsonResult(savedResult(siteUrl, saved, { ...newBody?.info, updated_fields: Object.keys(body) }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'update_acf_fields',
    {
      title: 'Update ACF fields on a draft',
      description:
        'Sets ACF custom field values on a draft or pending item. Field names are checked against its field groups ' +
        '(see get_acf_fields). Images and related posts take IDs; repeaters take an array of row objects. ' +
        'Only the given fields change.',
      inputSchema: {
        post_type: z.string().default('page'),
        id: z.number().int().positive(),
        fields: z.record(z.string(), z.unknown()).describe('Field values by field name'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ post_type, id, fields }) => {
      try {
        if (Object.keys(fields).length === 0) {
          throw new Error('Pass at least one field.');
        }
        const current = await posts.getForEdit(post_type, id);
        assertEditable(current);
        await validateAcfFields(acfSchema, { postType: current.type, postId: id, template: current.template }, fields);

        const route = await site.postTypeRoute(post_type);
        const saved = (await wp.post<SavedPost>(`${route}/${id}`, { acf: fields })).data;
        return jsonResult(savedResult(siteUrl, saved, { updated_fields: Object.keys(fields) }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'list_drafts',
    {
      title: 'List drafts and pending items',
      description: 'Lists unpublished items (drafts and items pending review) of one post type, newest change first.',
      inputSchema: {
        post_type: z.string().default('post'),
        per_page: z.number().int().min(1).max(50).default(20),
        page: z.number().int().min(1).default(1),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ post_type, per_page, page }) => {
      try {
        const route = await site.postTypeRoute(post_type);
        const res = await wp.get<WpPost[]>(route, {
          status: 'draft,pending',
          orderby: 'modified',
          order: 'desc',
          per_page,
          page,
          _fields: 'id,type,status,modified,title',
        });
        return jsonResult({
          post_type,
          total: res.total ?? res.data.length,
          page,
          items: res.data.map((post) => ({
            id: post.id,
            status: post.status,
            title: decodeEntities(post.title.rendered) || '(no title)',
            modified: post.modified,
            edit_url: editUrl(siteUrl, post.id),
          })),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'compare_draft',
    {
      title: 'Compare a draft with its original',
      description:
        'Shows what a draft or pending item changes compared with another item of the same post type, usually the ' +
        'published one it was copied from: title, body, excerpt, template, featured image, terms, and ACF fields. ' +
        'Long text lists only the changed paragraphs; repeater rows count from 0. Slug, parent, dates, and Yoast SEO ' +
        "fields aren't compared. Publishing a draft copy creates a second item and doesn't replace the original, so " +
        'use the result as the list of changes to apply to the original in wp-admin.',
      inputSchema: {
        post_type: z.string().default('post').describe('Post type slug of both items'),
        draft_id: z.number().int().positive(),
        original_id: z
          .number()
          .int()
          .positive()
          .describe("ID the draft was copied from (copied_from in create_draft's result). WordPress doesn't store it."),
        max_chars: z
          .number()
          .int()
          .min(500)
          .max(50000)
          .default(4000)
          .describe('Maximum characters of removed and of added text per field'),
      },
      annotations: READ_ONLY,
    },
    async ({ post_type, draft_id, original_id, max_chars }) => {
      try {
        if (draft_id === original_id) {
          throw new Error('draft_id and original_id are the same item.');
        }
        const [draft, original] = await Promise.all([
          posts.getForEdit(post_type, draft_id),
          posts.getForEdit(post_type, original_id),
        ]);
        if (!EDITABLE_STATUSES.has(draft.status)) {
          throw new Error(
            `${draft.type} ${draft_id} is "${draft.status}", not a draft or pending item. Check that the IDs aren't swapped.`,
          );
        }

        const compared = (post: EditablePost): Record<string, unknown> => ({
          title: post.title,
          content: post.content,
          excerpt: post.excerpt,
          template: post.template,
          featured_media: post.featuredMedia,
          acf: post.acf,
        });
        const toPublic = await site.publicLinks();
        const changes = [
          ...diffValues('', compared(original), compared(draft), max_chars),
          ...(await diffTerms(wp, site, original.terms, draft.terms)),
        ];

        return jsonResult({
          draft: { id: draft.id, status: draft.status, title: draft.title, edit_url: editUrl(siteUrl, draft.id) },
          original: {
            id: original.id,
            status: original.status,
            title: original.title,
            url: toPublic(original.link, original.type, original.status),
            edit_url: editUrl(siteUrl, original.id),
          },
          ...(hasShop && draft.type === 'product' ? { product_note: PRODUCT_NOTE } : {}),
          change_count: changes.length,
          changes,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'find_media',
    {
      title: 'Find media library files',
      description:
        'Searches the media library, newest first, and returns IDs for featured_media or ACF image fields. ' +
        'Use it before upload_media to reuse a file that is already there. The keyword matches title, caption, ' +
        'description, and file name, not alt text. Set missing_alt to list images without alt text.',
      inputSchema: {
        search: z.string().min(1).optional().describe('Keyword filter'),
        type: z
          .enum(['image', 'video', 'audio', 'document'])
          .optional()
          .describe('File type; "document" covers PDFs, Office files, and archives. Omit for all types.'),
        missing_alt: z
          .boolean()
          .default(false)
          .describe(
            `Only images without alt text. Each page then checks ${ALT_SCAN_PAGE_SIZE} images; per_page is ignored.`,
          ),
        per_page: z.number().int().min(1).max(50).default(20),
        page: z.number().int().min(1).default(1),
      },
      annotations: READ_ONLY,
    },
    async ({ search, type, missing_alt, per_page, page }) => {
      try {
        if (missing_alt && type && type !== 'image') {
          throw new Error('missing_alt only works for images: omit type or set it to "image".');
        }
        const mediaType = missing_alt ? 'image' : type === 'document' ? 'application' : type;
        const res = await wp.get<WpMediaListItem[]>('wp/v2/media', {
          search,
          media_type: mediaType,
          orderby: 'date',
          order: 'desc',
          per_page: missing_alt ? ALT_SCAN_PAGE_SIZE : per_page,
          page,
          _fields: MEDIA_LIST_FIELDS,
        });
        const files = missing_alt ? res.data.filter((media) => !media.alt_text.trim()) : res.data;

        return jsonResult({
          ...(missing_alt
            ? { missing_alt_count: files.length, images_checked: res.data.length, images_total: res.total }
            : { total: res.total }),
          page,
          total_pages: res.totalPages,
          items: files.map((media) => ({
            id: media.id,
            title: decodeEntities(media.title.rendered),
            url: media.source_url,
            mime_type: media.mime_type,
            ...(media.media_type === 'image' ? { alt_text: media.alt_text } : {}),
            ...(media.media_details?.width && media.media_details.height
              ? { width: media.media_details.width, height: media.media_details.height }
              : {}),
            uploaded: media.date.slice(0, 10),
            ...(media.post ? { attached_to: media.post } : {}),
            edit_url: editUrl(siteUrl, media.id),
          })),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'upload_media',
    {
      title: 'Upload an image or PDF',
      description:
        'Downloads a file from a public URL and adds it to the media library with alt text and caption. ' +
        'Accepts JPEG, PNG, GIF, WebP, AVIF, and PDF up to 10 MB. Returns the media ID for featured_media or ACF image fields.',
      inputSchema: {
        url: z.string().url().describe('Public http(s) URL of the file'),
        alt_text: z.string().describe('Alt text describing the image, for accessibility and SEO'),
        caption: z.string().optional(),
        title: z.string().optional(),
        filename: z.string().optional().describe('File name to store, without path'),
        attach_to: z.number().int().positive().optional().describe('ID of a draft to attach the file to'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async ({ url, alt_text, caption, title, filename, attach_to }) => {
      try {
        const file = await downloadForUpload(url, filename);
        const uploaded = (await wp.upload<WpMedia>(file.bytes, file.filename, file.contentType)).data;
        const media = (
          await wp.post<WpMedia>(`wp/v2/media/${uploaded.id}`, {
            alt_text,
            ...(caption ? { caption } : {}),
            ...(title ? { title } : {}),
            ...(attach_to ? { post: attach_to } : {}),
          })
        ).data;

        return jsonResult({
          id: media.id,
          url: media.source_url,
          alt_text: media.alt_text,
          mime_type: media.mime_type,
          edit_url: editUrl(siteUrl, media.id),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'update_media',
    {
      title: 'Update media alt text, caption, or title',
      description:
        'Sets alt text, caption, or title on a file already in the media library. Changes are LIVE immediately: ' +
        'media has no draft state. Existing text is kept unless overwrite is true; ask the user before replacing it. ' +
        'Featured images and ACF images use the new alt text everywhere; images already inserted in body HTML keep ' +
        'their old one. Use find_media with missing_alt to find images to fix.',
      inputSchema: {
        id: z.number().int().positive().describe('Media ID (see find_media)'),
        alt_text: mediaText.describe('Alt text describing the image, for accessibility and SEO. Images only.'),
        caption: mediaText,
        title: mediaText.describe('Title in the media library. WordPress sets one on upload, so this needs overwrite.'),
        overwrite: z.boolean().default(false).describe('Replace existing text. Only set it when the user agreed.'),
      },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async ({ id, alt_text, caption, title, overwrite }) => {
      try {
        const requested = Object.entries({ alt_text, caption, title }).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        );
        if (requested.length === 0) {
          throw new Error('Nothing to update: pass alt_text, caption, or title.');
        }

        const media = (
          await wp.getFresh<EditableMedia>(`wp/v2/media/${id}`, { context: 'edit', _fields: MEDIA_EDIT_FIELDS })
        ).data;
        if (alt_text !== undefined && !media.mime_type.startsWith('image/')) {
          throw new Error(`Media ${id} is ${media.mime_type}, not an image, so it can't have alt text.`);
        }

        const current: Record<string, string> = {
          alt_text: media.alt_text.trim(),
          caption: (media.caption.raw ?? '').trim(),
          title: (media.title.raw ?? '').trim(),
        };
        const changes = requested.filter(([field, value]) => current[field] !== value);
        const replaced = changes.filter(([field]) => current[field] !== '');
        if (replaced.length > 0 && !overwrite) {
          throw new Error(
            `Media ${id} already has ${replaced.map(([field]) => `${field} "${current[field]}"`).join(', ')}. ` +
              'Nothing was changed. Set overwrite to true to replace it, if the user agrees.',
          );
        }
        if (changes.length > 0) {
          await wp.post<WpMedia>(`wp/v2/media/${id}`, Object.fromEntries(changes));
        }

        return jsonResult({
          id,
          url: media.source_url,
          changed: Object.fromEntries(
            changes.map(([field, value]) => [field, { before: current[field], after: value }]),
          ),
          ...(changes.length === 0 ? { note: 'The file already has these values.' } : {}),
          edit_url: editUrl(siteUrl, id),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
