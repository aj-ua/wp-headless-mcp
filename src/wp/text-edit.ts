import { htmlToText } from './format.js';
import type { EditablePost } from './posts.js';

const CONTEXT_CHARS = 60;

/** Tags that can change inside a block without making it invalid in the block editor. */
const INLINE_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'br',
  'code',
  'em',
  'i',
  'kbd',
  'mark',
  's',
  'span',
  'strong',
  'sub',
  'sup',
]);

export interface TextEdit {
  readonly find: string;
  readonly replace: string;
  readonly replaceAll?: boolean;
}

export interface AppliedEdit {
  readonly before: string;
  readonly after: string;
  /** Set when the text was replaced in more than one place; before and after show the first. */
  readonly replaced?: number;
}

export interface TextField {
  readonly field: string;
  readonly chars: number;
}

type PathStep = string | number;

/** "acf.images[1].desc" → ["images", 1, "desc"]; undefined when the path isn't an ACF path. */
function acfPath(field: string): PathStep[] | undefined {
  if (!/^acf(\.[\w-]+(\[\d+\])*)+$/.test(field)) {
    return undefined;
  }
  return [...field.slice(4).matchAll(/([\w-]+)|\[(\d+)\]/g)].map(([, name, index]) => name ?? Number(index));
}

function step(value: unknown, key: PathStep): unknown {
  if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
    return undefined;
  }
  return (value as Record<PathStep, unknown>)[key];
}

/** Every non-empty text in an item that can be read and edited, with its path. */
export function textFields(post: Pick<EditablePost, 'content' | 'excerpt' | 'acf'>): TextField[] {
  const found: TextField[] = [];
  const walk = (value: unknown, field: string): void => {
    if (typeof value === 'string') {
      if (value.trim() !== '') {
        found.push({ field, chars: value.length });
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${field}[${i}]`));
    } else if (value !== null && typeof value === 'object') {
      Object.entries(value).forEach(([key, item]) => walk(item, `${field}.${key}`));
    }
  };
  walk(post.content, 'content');
  walk(post.excerpt, 'excerpt');
  walk(post.acf, 'acf');
  return found;
}

/** Reads one text field as stored. */
export function readField(post: Pick<EditablePost, 'content' | 'excerpt' | 'acf'>, field: string): string {
  if (field === 'content' || field === 'excerpt') {
    return post[field];
  }
  const value = acfPath(field)?.reduce<unknown>(step, post.acf);
  if (typeof value !== 'string') {
    const available = textFields(post).map((item) => item.field);
    throw new Error(
      `"${field}" is not a text field of this item. ` +
        (available.length > 0 ? `Text fields: ${available.join(', ')}.` : 'The item has no text yet.'),
    );
  }
  return value;
}

/** The REST body that saves one text field. ACF saves whole top-level fields, so the rest of the field is kept as read. */
export function fieldUpdate(
  post: Pick<EditablePost, 'content' | 'excerpt' | 'acf'>,
  field: string,
  text: string,
): Record<string, unknown> {
  if (field === 'content' || field === 'excerpt') {
    return { [field]: text };
  }
  const path = acfPath(field)!;
  const name = String(path[0]);
  const root: Record<string, unknown> = { [name]: structuredClone(post.acf[name]) };
  const parent = path.slice(0, -1).reduce<unknown>(step, root) as Record<PathStep, unknown>;
  parent[path.at(-1)!] = text;
  return { acf: root };
}

const blockMarkers = (html: string): string => (html.match(/<!--\s*\/?wp:[\s\S]*?-->/g) ?? []).join('\n');

/** Block-level tags with their attributes, which the block editor compares with the block's settings. */
function blockTags(html: string): string {
  return (html.replace(/<!--[\s\S]*?-->/g, '').match(/<\/?[a-z][^>]*>/gi) ?? [])
    .filter((tag) => !INLINE_TAGS.has((/^<\/?([a-z0-9-]+)/i.exec(tag)?.[1] ?? '').toLowerCase()))
    .join('\n');
}

/** True when edits changed the HTML structure of block editor content, which can make blocks invalid. */
export function changesBlockStructure(before: string, after: string): boolean {
  return blockMarkers(before) !== '' && blockTags(before) !== blockTags(after);
}

function excerptAround(text: string, start: number, length: number): string {
  const from = Math.max(0, start - CONTEXT_CHARS);
  const to = Math.min(text.length, start + length + CONTEXT_CHARS);
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
}

/** Applies all edits in order, or throws without a result when one of them doesn't fit. */
export function applyEdits(source: string, edits: readonly TextEdit[]): { text: string; applied: AppliedEdit[] } {
  let text = source;
  const applied = edits.map((edit, i): AppliedEdit => {
    const label = `Edit ${i + 1}`;
    let { find, replace } = edit;
    // The Classic Editor stores Windows line endings, which are easily lost when text is copied.
    if (!text.includes(find) && text.includes('\r\n')) {
      find = find.replace(/\r?\n/g, '\r\n');
      replace = replace.replace(/\r?\n/g, '\r\n');
    }
    if (find === replace) {
      throw new Error(`${label}: find and replace are the same. Nothing was saved.`);
    }

    const parts = text.split(find);
    const count = parts.length - 1;
    if (count === 0) {
      const words = htmlToText(find);
      const hint =
        words !== '' && htmlToText(text).includes(words)
          ? 'The words are there, but the stored HTML has tags or entities in between. Copy the text from get_stored_html.'
          : 'Read the current text with get_stored_html.';
      throw new Error(`${label}: "${excerptAround(find, 0, 40)}" was not found. ${hint} Nothing was saved.`);
    }
    if (count > 1 && !edit.replaceAll) {
      throw new Error(
        `${label}: "${excerptAround(find, 0, 40)}" appears ${count} times. ` +
          'Add surrounding text to make it unique, or set replace_all. Nothing was saved.',
      );
    }

    const start = parts[0]!.length;
    const next = parts.join(replace);
    const result = {
      before: excerptAround(text, start, find.length),
      after: excerptAround(next, start, replace.length),
      ...(count > 1 ? { replaced: count } : {}),
    };
    text = next;
    return result;
  });

  if (blockMarkers(source) !== blockMarkers(text)) {
    throw new Error(
      'The edits would change block editor markers (<!-- wp:... -->), which can break the page in the editor. ' +
        'Edit only the text and HTML between them, or change the block in wp-admin. Nothing was saved.',
    );
  }
  return { text, applied };
}
