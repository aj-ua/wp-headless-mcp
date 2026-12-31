import { WpApiError, type WpClient, type WpResponse } from './client.js';
import type { SiteModel } from './site-model.js';

/** One stored version of an item. WordPress keeps title, body, and excerpt; ACF values aren't in REST revisions. */
export interface Revision {
  readonly id: number;
  /** Site time, like other dates in REST. */
  readonly date: string;
  readonly authorId: number;
  /** Unsaved work that WordPress stored in the background, not a version someone saved. */
  readonly autosave: boolean;
  readonly title: string;
  readonly content: string;
  readonly excerpt: string;
}

export type RevisionField = 'title' | 'content' | 'excerpt';

export interface RevisionEntry {
  readonly revision: Revision;
  /** Fields that differ from the version saved before; undefined when that version isn't known. */
  readonly changed: RevisionField[] | undefined;
}

export interface RevisionPage {
  readonly total: number;
  readonly entries: RevisionEntry[];
}

interface RestRevision {
  readonly id: number;
  readonly date: string;
  readonly author: number;
  readonly slug: string;
  readonly title?: { readonly raw?: string };
  readonly content?: { readonly raw?: string };
  readonly excerpt?: { readonly raw?: string };
}

const FIELDS = 'id,date,author,slug,title,content,excerpt';
const TEXT_FIELDS: readonly RevisionField[] = ['title', 'content', 'excerpt'];

/** Extra revisions read after a page, to find the version before its last entry past any autosaves. */
const LOOKBACK = 5;
const ID_PAGE_SIZE = 100;

const isAutosave = (slug: string): boolean => slug.includes('-autosave-');

function toRevision(raw: RestRevision): Revision {
  return {
    id: raw.id,
    date: raw.date,
    authorId: raw.author,
    autosave: isAutosave(raw.slug),
    title: raw.title?.raw ?? '',
    content: raw.content?.raw ?? '',
    excerpt: raw.excerpt?.raw ?? '',
  };
}

/** Line endings differ between editors, and aren't a change. */
const normalize = (text: string): string => text.replace(/\r\n?/g, '\n');

/** Reads the stored versions of an item. Always fresh, and needs a user who may edit the item. */
export class RevisionService {
  public constructor(
    private readonly wp: WpClient,
    private readonly site: SiteModel,
  ) {}

  /** Newest first. */
  public async list(postType: string, postId: number, page: number, perPage: number): Promise<RevisionPage> {
    const res = await this.read<RestRevision[]>(postType, postId, '', {
      _fields: FIELDS,
      per_page: perPage + LOOKBACK,
      offset: (page - 1) * perPage,
    });
    const found = res.data.map(toRevision);

    const entries = found.slice(0, perPage).map((revision, i): RevisionEntry => {
      const previous = found.slice(i + 1).find((item) => !item.autosave);
      if (!previous) {
        return { revision, changed: undefined };
      }
      return {
        revision,
        changed: TEXT_FIELDS.filter((field) => normalize(revision[field]) !== normalize(previous[field])),
      };
    });
    return { total: res.total ?? found.length, entries };
  }

  public async get(postType: string, postId: number, revisionId: number): Promise<Revision> {
    const res = await this.read<RestRevision>(postType, postId, `/${revisionId}`, { _fields: FIELDS });
    return toRevision(res.data);
  }

  /** The version saved before a revision, skipping autosaves. */
  public async previous(postType: string, postId: number, revisionId: number): Promise<Revision | undefined> {
    let passed = false;
    for (let offset = 0; ; offset += ID_PAGE_SIZE) {
      const res = await this.read<Pick<RestRevision, 'id' | 'slug'>[]>(postType, postId, '', {
        _fields: 'id,slug',
        per_page: ID_PAGE_SIZE,
        offset,
      });
      for (const item of res.data) {
        if (passed && !isAutosave(item.slug)) {
          return this.get(postType, postId, item.id);
        }
        passed ||= item.id === revisionId;
      }
      if (offset + ID_PAGE_SIZE >= (res.total ?? 0)) {
        return undefined;
      }
    }
  }

  /** Display names by user ID. Users the signed-in user may not read get "User #<id>". */
  public async authorNames(ids: readonly number[]): Promise<Map<number, string>> {
    const names = await Promise.all(
      [...new Set(ids)].map(async (id): Promise<[number, string]> => {
        if (id === 0) {
          return [id, 'Unknown'];
        }
        try {
          const res = await this.wp.get<{ name?: string }>(`wp/v2/users/${id}`, { _fields: 'id,name' });
          return [id, res.data.name || `User #${id}`];
        } catch (error) {
          if (error instanceof WpApiError && [401, 403, 404].includes(error.status)) {
            return [id, `User #${id}`];
          }
          throw error;
        }
      }),
    );
    return new Map(names);
  }

  private async read<T>(
    postType: string,
    postId: number,
    suffix: string,
    query: Record<string, string | number>,
  ): Promise<WpResponse<T>> {
    const route = await this.site.postTypeRoute(postType);
    try {
      return await this.wp.getFresh<T>(`${route}/${postId}/revisions${suffix}`, { context: 'edit', ...query });
    } catch (error) {
      const message = error instanceof WpApiError ? this.explain(error.code, postType, postId) : undefined;
      throw message ? new Error(message, { cause: error }) : error;
    }
  }

  private explain(code: string | undefined, postType: string, postId: number): string | undefined {
    switch (code) {
      case 'rest_no_route':
        return `WordPress keeps no revisions for the post type "${postType}", so it has no history to show.`;
      case 'rest_post_invalid_id':
      case 'rest_revision_parent_id_mismatch':
        return `That revision doesn't belong to ${postType} ${postId}. Find its revisions with list_revisions.`;
      case 'rest_revision_invalid_offset_number':
        return 'That page is past the oldest revision. Use a lower page number.';
      default:
        return undefined;
    }
  }
}
