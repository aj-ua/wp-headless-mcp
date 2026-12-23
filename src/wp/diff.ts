import { htmlToMarkdown, looksLikeHtml, truncate } from './format.js';

/** One difference between an original value and its changed version. */
export interface FieldChange {
  /** Field path, e.g. "title" or "acf.images[2].desc" (rows count from 0). */
  readonly field: string;
  readonly change: 'changed' | 'added' | 'removed' | 'markup_only';
  readonly before?: unknown;
  readonly after?: unknown;
  /** Long text: only the paragraphs that differ. */
  readonly removed_text?: string[];
  readonly added_text?: string[];
  readonly note?: string;
}

/** Plain strings up to this length are shown whole; longer ones as changed paragraphs. */
const SHORT_TEXT_CHARS = 200;

/** Largest paragraph table to compare exactly (rows × columns), so huge texts can't use up memory. */
const MAX_TABLE_CELLS = 4_000_000;

/** ACF returns null, false, "", or [] for an empty field, depending on its type and how it was saved. */
function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === false ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRowList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every(isRecord);
}

/** Splits stored HTML or text into Markdown paragraphs. The Classic Editor stores blank lines instead of <p> tags. */
function toParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .flatMap((part) => (looksLikeHtml(part) || part.includes('<!--') ? htmlToMarkdown(part) : part).split(/\n+/))
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** Counts equal items at the start and end of two lists, without overlap. */
function commonEnds<T>(before: T[], after: T[], same: (a: T, b: T) => boolean): { start: number; end: number } {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && same(before[start]!, after[start]!)) {
    start += 1;
  }
  let end = 0;
  while (end < shorter - start && same(before[before.length - 1 - end]!, after[after.length - 1 - end]!)) {
    end += 1;
  }
  return { start, end };
}

/** Finds the paragraphs that were removed and added, using the longest common subsequence. */
export function diffParagraphs(before: string[], after: string[]): { removed: string[]; added: string[] } {
  const { start, end } = commonEnds(before, after, (a, b) => a === b);
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  const width = b.length + 1;
  if ((a.length + 1) * width > MAX_TABLE_CELLS) {
    return { removed: a, added: b };
  }

  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }

  const removed: string[] = [];
  const added: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      removed.push(a[i]!);
      i += 1;
    } else {
      added.push(b[j]!);
      j += 1;
    }
  }
  return { removed: [...removed, ...a.slice(i)], added: [...added, ...b.slice(j)] };
}

/** Keeps paragraphs up to a character budget and says how many were left out. */
function clipParagraphs(paragraphs: string[], maxChars: number): string[] {
  const kept: string[] = [];
  let left = maxChars;
  for (const paragraph of paragraphs) {
    if (left <= 0) {
      kept.push(`[${paragraphs.length - kept.length} more paragraphs left out. Raise max_chars to see more.]`);
      break;
    }
    kept.push(truncate(paragraph, left));
    left -= paragraph.length;
  }
  return kept;
}

/** Shortens long strings anywhere inside a value, e.g. in an added repeater row. */
function clipValue(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string') {
    return truncate(value, maxChars);
  }
  if (Array.isArray(value)) {
    return value.map((item) => clipValue(item, maxChars));
  }
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipValue(item, maxChars)]))
    : value;
}

function diffText(field: string, before: string, after: string, maxChars: number): FieldChange[] {
  const a = before.replace(/\r\n?/g, '\n');
  const b = after.replace(/\r\n?/g, '\n');
  if (a === b) {
    return [];
  }
  const isShort = (text: string): boolean =>
    text.length <= SHORT_TEXT_CHARS && !text.includes('\n') && !looksLikeHtml(text);
  if (isShort(a) && isShort(b)) {
    return [{ field, change: 'changed', before, after }];
  }

  const { removed, added } = diffParagraphs(toParagraphs(a), toParagraphs(b));
  if (removed.length === 0 && added.length === 0) {
    return [
      {
        field,
        change: 'markup_only',
        note: 'The text is the same; only HTML markup, embeds, or spacing differ. Compare the HTML in wp-admin.',
      },
    ];
  }
  return [
    {
      field,
      change: 'changed',
      removed_text: clipParagraphs(removed, maxChars),
      added_text: clipParagraphs(added, maxChars),
    },
  ];
}

/** Compares repeater rows. Equal rows at both ends are skipped, so one added or removed row is reported as just that. */
function diffRows(
  field: string,
  before: Record<string, unknown>[],
  after: Record<string, unknown>[],
  maxChars: number,
): FieldChange[] {
  const { start, end } = commonEnds(before, after, (a, b) => diffValues('', a, b, maxChars).length === 0);
  const oldRows = before.slice(start, before.length - end);
  const newRows = after.slice(start, after.length - end);
  const changes: FieldChange[] = [];
  for (let i = 0; i < Math.max(oldRows.length, newRows.length); i += 1) {
    const path = `${field}[${start + i}]`;
    if (i >= newRows.length) {
      changes.push({ field: path, change: 'removed', before: clipValue(oldRows[i], maxChars) });
    } else if (i >= oldRows.length) {
      changes.push({ field: path, change: 'added', after: clipValue(newRows[i], maxChars) });
    } else {
      changes.push(...diffValues(path, oldRows[i], newRows[i], maxChars));
    }
  }
  return changes;
}

/** Compares two stored values (text, IDs, ACF groups, repeaters) and lists what differs. */
export function diffValues(field: string, before: unknown, after: unknown, maxChars: number): FieldChange[] {
  if (isEmpty(before) && isEmpty(after)) {
    return [];
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((key) => diffValues(field ? `${field}.${key}` : key, before[key], after[key], maxChars));
  }
  if ((isRowList(before) || isEmpty(before)) && (isRowList(after) || isEmpty(after))) {
    return diffRows(field, isRowList(before) ? before : [], isRowList(after) ? after : [], maxChars);
  }

  const textOrEmpty = (value: unknown): value is string => typeof value === 'string' || isEmpty(value);
  if (textOrEmpty(before) && textOrEmpty(after)) {
    return diffText(field, before || '', after || '', maxChars);
  }
  if (JSON.stringify(before) === JSON.stringify(after)) {
    return [];
  }
  return [
    {
      field,
      change: 'changed',
      before: clipValue(before ?? null, maxChars),
      after: clipValue(after ?? null, maxChars),
    },
  ];
}
