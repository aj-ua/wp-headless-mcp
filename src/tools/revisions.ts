import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WpClient } from '../wp/client.js';
import { diffValues } from '../wp/diff.js';
import type { EditablePost, PostService } from '../wp/posts.js';
import type { Revision, RevisionService } from '../wp/revisions.js';
import { editUrl } from './editor.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult, toolError } from './result.js';

/** Added whenever an item has ACF values, so "nothing changed" is never read as covering them. */
const ACF_NOTE =
  'This item has ACF fields. WordPress REST revisions do not include them, so ACF changes are NOT covered here: ' +
  'an entry without text changes may still have changed ACF fields. Check the revisions screen in wp-admin.';

const NO_REVISIONS_NOTE =
  'No revisions are stored. WordPress adds the first one when an item is updated, and a site can turn revisions off.';

const acfNote = (post: EditablePost): Record<string, string> =>
  Object.keys(post.acf).length > 0 ? { acf_note: ACF_NOTE } : {};

const texts = ({
  title,
  content,
  excerpt,
}: Pick<Revision, 'title' | 'content' | 'excerpt'>): Record<string, string> => ({
  title,
  content,
  excerpt,
});

/** True when a was saved before b. */
const isOlder = (a: Revision, b: Revision): boolean => (a.date === b.date ? a.id < b.id : a.date < b.date);

export function registerRevisionTools(
  server: McpServer,
  wp: WpClient,
  posts: PostService,
  revisions: RevisionService,
): void {
  const describeItem = (post: EditablePost): Record<string, unknown> => ({
    id: post.id,
    type: post.type,
    status: post.status,
    title: post.title,
    edit_url: editUrl(wp.siteUrl, post.id),
  });

  server.registerTool(
    'list_revisions',
    {
      title: 'List revisions',
      description:
        'History of one item, newest first: when it was saved, by whom, and whether the title, body, or excerpt ' +
        "changed. ACF, SEO, image, and term changes aren't covered. Use compare_revision to see the changed text.",
      inputSchema: {
        post_type: z.string().default('post'),
        id: z.number().int().positive().describe('ID of the item, not of a revision'),
        per_page: z.number().int().min(1).max(50).default(20),
        page: z.number().int().min(1).default(1),
      },
      annotations: READ_ONLY,
    },
    async ({ post_type, id, per_page, page }) => {
      try {
        const post = await posts.getForEdit(post_type, id);
        const { total, entries } = await revisions.list(post_type, id, page, per_page);
        const names = await revisions.authorNames(entries.map((entry) => entry.revision.authorId));
        return jsonResult({
          item: describeItem(post),
          total,
          total_pages: Math.ceil(total / per_page),
          page,
          ...(total === 0 ? { note: NO_REVISIONS_NOTE } : {}),
          ...acfNote(post),
          revisions: entries.map(({ revision, changed }) => ({
            revision_id: revision.id,
            date: revision.date,
            author: names.get(revision.authorId),
            ...(revision.autosave ? { autosave: true } : {}),
            text_changes: changed ?? 'unknown: no older version to compare with',
          })),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'compare_revision',
    {
      title: 'Compare a revision',
      description:
        'Shows text changes between a stored revision and the current item, the version saved before it, or another ' +
        'revision. Covers title, body, and excerpt; long text lists only the changed paragraphs. "removed" is the ' +
        'older text and "added" the newer. For all changes since a date, compare the last revision before that date ' +
        'with "current". To bring an old version back, use create_draft with copy_from and from_revision.',
      inputSchema: {
        post_type: z.string().default('post'),
        id: z.number().int().positive().describe('ID of the item, not of a revision'),
        revision_id: z.number().int().positive().describe('From list_revisions'),
        compare_to: z
          .enum(['current', 'previous'])
          .default('current')
          .describe('"current" for the item as it is now, "previous" for what this revision itself changed'),
        other_revision_id: z.number().int().positive().optional().describe('Compare with this revision instead'),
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
    async ({ post_type, id, revision_id, compare_to, other_revision_id, max_chars }) => {
      try {
        if (revision_id === other_revision_id) {
          throw new Error('revision_id and other_revision_id are the same revision.');
        }
        const [post, revision] = await Promise.all([
          posts.getForEdit(post_type, id),
          revisions.get(post_type, id, revision_id),
        ]);

        let older: Revision = revision;
        let newer: Revision | undefined;
        if (other_revision_id !== undefined) {
          const other = await revisions.get(post_type, id, other_revision_id);
          [older, newer] = isOlder(revision, other) ? [revision, other] : [other, revision];
        } else if (compare_to === 'previous') {
          const previous = await revisions.previous(post_type, id, revision_id);
          if (!previous) {
            throw new Error(`Revision ${revision_id} is the oldest stored version, so there is nothing before it.`);
          }
          [older, newer] = [previous, revision];
        }

        const names = await revisions.authorNames([older, ...(newer ? [newer] : [])].map((item) => item.authorId));
        const describeRevision = (item: Revision): Record<string, unknown> => ({
          revision_id: item.id,
          date: item.date,
          author: names.get(item.authorId),
          ...(item.autosave ? { autosave: true } : {}),
        });
        const changes = diffValues('', texts(older), texts(newer ?? post), max_chars);
        return jsonResult({
          item: describeItem(post),
          older: describeRevision(older),
          newer: newer ? describeRevision(newer) : 'current item',
          ...(!newer && older.autosave
            ? { autosave_note: 'An autosave can hold unsaved work that is newer than the current item.' }
            : {}),
          ...acfNote(post),
          text_change_count: changes.length,
          changes,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
