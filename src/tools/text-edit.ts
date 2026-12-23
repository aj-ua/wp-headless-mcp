import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WpClient } from '../wp/client.js';
import type { PostService } from '../wp/posts.js';
import type { SiteModel } from '../wp/site-model.js';
import { applyEdits, changesBlockStructure, fieldUpdate, readField, textFields } from '../wp/text-edit.js';
import { assertEditable, savedResult, WRITE, type SavedPost } from './editor.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';

const MAX_EDITS = 20;
const MAX_LISTED_FIELDS = 100;

const fieldInput = z
  .string()
  .default('content')
  .describe(
    '"content", "excerpt", or an ACF text field such as "acf.info" or "acf.images[1].desc" (rows count from 0)',
  );

export function registerTextEditTools(server: McpServer, wp: WpClient, site: SiteModel, posts: PostService): void {
  server.registerTool(
    'get_stored_html',
    {
      title: 'Get stored HTML',
      description:
        'Returns the body, excerpt, or one ACF text field of an item exactly as WordPress stores it, including HTML ' +
        'and block editor markers, plus the list of its text fields. Use it to copy exact text for edit_draft_text. ' +
        'To just read an item, use get_post.',
      inputSchema: {
        post_type: z.string().default('post'),
        id: z.number().int().positive(),
        field: fieldInput,
        offset: z
          .number()
          .int()
          .nonnegative()
          .default(0)
          .describe('Start at this character, to read long text in parts'),
        max_chars: z.number().int().min(500).max(50000).default(10000),
      },
      annotations: READ_ONLY,
    },
    async ({ post_type, id, field, offset, max_chars }) => {
      try {
        const post = await posts.getForEdit(post_type, id);
        const text = readField(post, field);
        const fields = textFields(post);
        const end = offset + max_chars;
        return jsonResult({
          id: post.id,
          type: post.type,
          status: post.status,
          field,
          total_chars: text.length,
          ...(end < text.length ? { next_offset: end } : {}),
          html: text.slice(offset, end),
          text_fields: fields.slice(0, MAX_LISTED_FIELDS),
          ...(fields.length > MAX_LISTED_FIELDS ? { text_fields_total: fields.length } : {}),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'edit_draft_text',
    {
      title: 'Edit text in a draft',
      description:
        'Replaces exact pieces of text in the body, excerpt, or one ACF text field of a draft or pending item, and ' +
        'leaves everything else as it is. Prefer it to update_post for changes to existing text, because update_post ' +
        'replaces the whole body. Copy the text to find from get_stored_html, not from get_post, which returns ' +
        'Markdown. All edits are saved together, or none if one fails. Published items are refused; copy them with ' +
        'create_draft first.',
      inputSchema: {
        post_type: z.string().default('post'),
        id: z.number().int().positive(),
        field: fieldInput,
        edits: z
          .array(
            z.object({
              find: z.string().min(1).describe('Exact stored text, which must appear once unless replace_all is set'),
              replace: z.string().describe('New text or HTML; empty removes the found text'),
              replace_all: z.boolean().default(false),
            }),
          )
          .min(1)
          .max(MAX_EDITS)
          .describe('Applied in order'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async ({ post_type, id, field, edits }) => {
      try {
        const post = await posts.getForEdit(post_type, id);
        assertEditable(post);
        const source = readField(post, field);
        const { text, applied } = applyEdits(
          source,
          edits.map((edit) => ({ find: edit.find, replace: edit.replace, replaceAll: edit.replace_all })),
        );

        const route = await site.postTypeRoute(post_type);
        const saved = (await wp.post<SavedPost>(`${route}/${id}`, fieldUpdate(post, field, text))).data;
        // WordPress removes HTML the user may not save (scripts, iframes), so the stored result is compared.
        const stored = readField(await posts.getForEdit(post_type, id), field);

        return jsonResult(
          savedResult(wp.siteUrl, saved, {
            field,
            edits: applied,
            ...(stored !== text
              ? { stored_note: 'WordPress changed the text while saving. Check it with get_stored_html.' }
              : {}),
            ...(changesBlockStructure(source, text)
              ? {
                  block_warning:
                    'The HTML structure of block editor content changed. Ask the user to open the draft in the editor and check for invalid blocks.',
                }
              : {}),
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
