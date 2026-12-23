import { describe, expect, it } from 'vitest';
import { diffParagraphs, diffValues, type FieldChange } from '../src/wp/diff.js';

const diff = (before: unknown, after: unknown, maxChars = 4000): FieldChange[] =>
  diffValues('f', before, after, maxChars);

describe('diffParagraphs', () => {
  it('reports only the paragraphs that differ, in order', () => {
    expect(diffParagraphs(['a', 'b', 'c', 'd', 'e'], ['a', 'x', 'c', 'e', 'f'])).toEqual({
      removed: ['b', 'd'],
      added: ['x', 'f'],
    });
  });
});

describe('diffValues: text', () => {
  it('shows short text whole', () => {
    expect(diff('Old', 'New')).toEqual([{ field: 'f', change: 'changed', before: 'Old', after: 'New' }]);
  });

  it('shows only changed paragraphs of HTML', () => {
    expect(diff('<p>Same</p><p>Old</p>', '<p>Same</p><p>New</p>')).toEqual([
      { field: 'f', change: 'changed', removed_text: ['Old'], added_text: ['New'] },
    ]);
  });

  it('splits Classic Editor text, which has blank lines instead of <p> tags', () => {
    expect(diff('<b>One</b>\r\n\r\nTwo\r\n\r\nThree', '<b>One</b>\n\nTwo changed\n\nThree')).toEqual([
      { field: 'f', change: 'changed', removed_text: ['Two'], added_text: ['Two changed'] },
    ]);
  });

  it('flags changes that Markdown hides, such as embeds and classes', () => {
    expect(diff('<p>Hi</p><iframe src="a"></iframe>', '<p>Hi</p><iframe src="b"></iframe>')).toMatchObject([
      { change: 'markup_only' },
    ]);
  });

  it('ignores line ending differences and limits long output', () => {
    expect(diff('a\r\nb', 'a\nb')).toEqual([]);
    const [change] = diff('', ['x'.repeat(300), 'y', 'z'].join('\n\n'), 250);
    expect(change!.added_text).toHaveLength(2);
    expect(change!.added_text![1]).toContain('2 more paragraphs left out');
  });
});

describe('diffValues: ACF values', () => {
  it('treats all ACF empty values as equal', () => {
    const empty = [null, false, '', [], undefined];
    for (const before of empty) {
      for (const after of empty) {
        expect(diff(before, after)).toEqual([]);
      }
    }
  });

  it('still reports a toggle, a zero, and a cleared image', () => {
    expect(diff(false, true)).toEqual([{ field: 'f', change: 'changed', before: false, after: true }]);
    expect(diff('', 0)).toHaveLength(1);
    expect(diff(311, false)).toEqual([{ field: 'f', change: 'changed', before: 311, after: false }]);
  });

  it('compares relationship IDs as a whole list, including order', () => {
    expect(diff([1, 2], [2, 1])).toEqual([{ field: 'f', change: 'changed', before: [1, 2], after: [2, 1] }]);
    expect(diff([1, 2], [1, 2])).toEqual([]);
  });

  it('gives the path of a changed repeater cell and nested group field', () => {
    const rows = [
      { image: 1, desc: 'a' },
      { image: 2, desc: 'b' },
    ];
    expect(diff(rows, [rows[0], { image: 2, desc: 'c' }])).toEqual([
      { field: 'f[1].desc', change: 'changed', before: 'b', after: 'c' },
    ]);
    expect(diff({ cta: { label: 'Go' } }, { cta: { label: 'Start' } })).toMatchObject([{ field: 'f.cta.label' }]);
  });

  it('reports a row added or removed in the middle as one change', () => {
    const [a, b, c] = [{ desc: 'a' }, { desc: 'b' }, { desc: 'c' }];
    expect(diff([a, b, c], [a, c])).toEqual([{ field: 'f[1]', change: 'removed', before: b }]);
    expect(diff([a, c], [a, b, c])).toEqual([{ field: 'f[1]', change: 'added', after: b }]);
    expect(diff(false, [a])).toEqual([{ field: 'f[0]', change: 'added', after: a }]);
  });
});
