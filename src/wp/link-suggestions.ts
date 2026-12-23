import { decodeEntities, htmlToText, looksLikeHtml } from './format.js';

const CONTEXT_CHARS = 100;
const MIN_PHRASE_CHARS = 3;

/** Text of an item that isn't part of a link yet. */
export interface LinkableText {
  /** "content" or an ACF path such as "acf.images[0].desc". */
  readonly field: string;
  /** Text to search, with parts that must not match blanked out. */
  readonly text: string;
  /** The same text for people to read, character for character, with linked text in [brackets]. */
  readonly display: string;
  /** The field holds plain text, so it may not be able to hold a link. */
  readonly plain: boolean;
}

export interface Mention {
  readonly field: string;
  readonly mention: string;
  readonly context: string;
  readonly confidence: 'high' | 'low';
  readonly plain: boolean;
}

export interface Phrase {
  readonly text: string;
  /** Phrases the user gave match in any letter case with full confidence; titles are only a guess. */
  readonly given: boolean;
}

const blank = (text: string): string => '\0'.repeat(text.length);

/** Blanks out linked text, and separates blocks so a phrase can't match across two of them. */
function fromHtml(html: string): Pick<LinkableText, 'text' | 'display'> {
  const marked = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|button)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    // Link edges become private-use characters, which survive the conversion to text.
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (_link, inner: string) => `\uE000${htmlToText(inner)}\uE001`)
    .split(/<\/?(?:p|div|h[1-6]|li|ul|ol|td|th|tr|table|section|figure|figcaption|blockquote|br|hr)\b[^>]*>|\n/i)
    .map(htmlToText)
    .filter((text) => text !== '')
    .join('\n');
  return {
    text: marked.replace(/\uE000[^\uE001]*\uE001/g, blank),
    display: marked.replace(/\uE000/g, '[').replace(/\uE001/g, ']'),
  };
}

function acfText(value: unknown, field: string): LinkableText[] {
  if (typeof value === 'string') {
    const plain = !looksLikeHtml(value);
    if (/^\s*(https?:\/\/\S+)?\s*$/i.test(value)) {
      return [];
    }
    const text = decodeEntities(value);
    return [{ field, plain, ...(plain ? { text, display: text } : fromHtml(value)) }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => acfText(item, `${field}[${i}]`));
  }
  if (value === null || typeof value !== 'object') {
    return [];
  }
  // Media files, related posts, and link fields hold no running text.
  if ('mime_type' in value || ('ID' in value && 'post_type' in value) || ('url' in value && 'target' in value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, item]) => acfText(item, `${field}.${key}`));
}

export function linkableTexts(item: { readonly html: string; readonly acf: unknown }): LinkableText[] {
  return [{ field: 'content', plain: false, ...fromHtml(item.html) }, ...acfText(item.acf, 'acf')].filter(
    (entry) => entry.text !== '',
  );
}

/** Matches a phrase as whole words, in any letter case and with any spacing. */
function phrasePattern(phrase: string): RegExp | undefined {
  const words = phrase.trim().split(/\s+/);
  if (phrase.trim().length < MIN_PHRASE_CHARS) {
    return undefined;
  }
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\S\\n]+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
}

/** Blanks out phrases without moving other text, so "Hoodie" isn't found inside "Hoodie with Logo". */
export function maskPhrases(texts: readonly LinkableText[], phrases: readonly string[]): LinkableText[] {
  const patterns = phrases.map(phrasePattern).filter((pattern) => pattern !== undefined);
  return texts.map((entry) => ({
    ...entry,
    text: patterns.reduce((text, pattern) => text.replace(pattern, blank), entry.text),
  }));
}

/** Titles that contain another title as whole words, e.g. "Hoodie with Logo" for "Hoodie". */
export function longerTitles(title: string, titles: readonly string[]): string[] {
  return titles.filter((other) => other.length > title.length && phrasePattern(title)?.test(other));
}

/**
 * A title is a likely mention when it's written with the same capitals, and not just as the first
 * word of a sentence, where every word has a capital.
 */
function isLikelyName(match: string, title: string, textBefore: string): boolean {
  if (match !== title || title === title.toLowerCase()) {
    return false;
  }
  return /\s/.test(title) || !/(^|[.!?:\n])\s*$/.test(textBefore);
}

/** The best mention of any phrase in an item's texts, or undefined. */
export function findMention(texts: readonly LinkableText[], phrases: readonly Phrase[]): Mention | undefined {
  let best: Mention | undefined;
  for (const phrase of phrases) {
    const pattern = phrasePattern(phrase.text);
    if (!pattern) {
      continue;
    }
    for (const { field, text, display, plain } of texts) {
      for (const match of text.matchAll(pattern)) {
        const high = phrase.given || isLikelyName(match[0], phrase.text, text.slice(0, match.index));
        const better =
          !best || (high && best.confidence === 'low') || (best.plain && !plain && (high || best.confidence === 'low'));
        if (better) {
          const start = Math.max(0, match.index - CONTEXT_CHARS, display.lastIndexOf('\n', match.index) + 1);
          const lineEnd = display.indexOf('\n', match.index);
          const end = Math.min(match.index + match[0].length + CONTEXT_CHARS, lineEnd < 0 ? display.length : lineEnd);
          best = {
            field,
            mention: match[0],
            context: display.slice(start, end).trim(),
            confidence: high ? 'high' : 'low',
            plain,
          };
        }
      }
    }
  }
  return best;
}
