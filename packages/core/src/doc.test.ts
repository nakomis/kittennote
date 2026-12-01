import {
  attachmentIdsOf,
  type Doc,
  docFromPlainText,
  emptyDoc,
  isSafeUrl,
  paragraph,
  plainTextOf,
  snippetOf,
  text,
  validateDoc,
} from './doc';
import { isId, isSha256, newId } from './id';

const SHA = 'a'.repeat(64);

describe('plainTextOf', () => {
  it('puts blocks on separate lines and marks tasks', () => {
    const doc: Doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [text('Shopping')] },
        {
          type: 'taskList',
          content: [
            { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Milk'))] },
            { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text('Tuna'))] },
          ],
        },
        { type: 'paragraph', content: [text('a'), { type: 'hardBreak' }, text('b')] },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [paragraph(text('Cat'))] },
                { type: 'tableCell', content: [paragraph(text('Boots'))] },
              ],
            },
          ],
        },
        { type: 'image', attrs: { src: `kn-attachment:${SHA}`, filename: 'boots.jpg' } },
      ],
    };
    const plain = plainTextOf(doc);
    expect(plain).toContain('Shopping');
    expect(plain).toContain('[x] Milk');
    expect(plain).toContain('[ ] Tuna');
    expect(plain).toContain('a\nb');
    expect(plain).toContain('Cat');
    expect(plain).toContain('Boots');
    expect(plain).toContain('boots.jpg');
  });

  it('round-trips plain text through docFromPlainText', () => {
    expect(plainTextOf(docFromPlainText('one\r\ntwo\n\nthree'))).toBe('one\ntwo\n\nthree');
  });

  it('handles an empty doc', () => {
    expect(plainTextOf(emptyDoc())).toBe('');
  });
});

describe('snippetOf', () => {
  it('collapses whitespace and truncates with an ellipsis', () => {
    expect(snippetOf('a\n\n b')).toBe('a b');
    const long = snippetOf('x'.repeat(300), 10);
    expect(long).toHaveLength(10);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('attachmentIdsOf', () => {
  it('collects attachment ids once, in order', () => {
    const other = 'b'.repeat(64);
    const doc: Doc = {
      type: 'doc',
      content: [
        { type: 'image', attrs: { src: `kn-attachment:${SHA}` } },
        { type: 'fileAttachment', attrs: { href: `kn-attachment:${other}` } },
        { type: 'image', attrs: { src: `kn-attachment:${SHA}` } },
        { type: 'image', attrs: { src: 'https://example.com/x.png' } },
      ],
    };
    expect(attachmentIdsOf(doc)).toEqual([SHA, other]);
  });
});

describe('validateDoc', () => {
  it('accepts a normal doc', () => {
    expect(validateDoc(docFromPlainText('hello'))).toBeUndefined();
  });

  it('rejects non-docs and unknown nodes', () => {
    expect(validateDoc(null)).toBeDefined();
    expect(validateDoc({ type: 'paragraph' })).toBeDefined();
    expect(validateDoc({ type: 'doc', content: [{ type: 'script' }] })).toMatch(/unknown node/);
    expect(validateDoc({ type: 'doc', content: 'x' })).toMatch(/array/);
    expect(validateDoc({ type: 'doc', content: [{ type: 'text' }] })).toMatch(/without text/);
  });

  it('rejects unknown marks and javascript: links', () => {
    const withMark = (mark: unknown) => ({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [mark] }] }],
    });
    expect(validateDoc(withMark({ type: 'blink' }))).toMatch(/unknown mark/);
    expect(validateDoc(withMark({ type: 'link', attrs: { href: 'javascript:alert(1)' } }))).toMatch(
      /unsafe link/,
    );
    expect(
      validateDoc(withMark({ type: 'link', attrs: { href: 'https://nakomis.com' } })),
    ).toBeUndefined();
  });

  it('rejects unsafe image sources', () => {
    expect(
      validateDoc({ type: 'doc', content: [{ type: 'image', attrs: { src: 'javascript:x' } }] }),
    ).toMatch(/unsafe image/);
  });

  it('limits nesting depth', () => {
    let node: Record<string, unknown> = { type: 'paragraph' };
    for (let i = 0; i < 10; i++) node = { type: 'blockquote', content: [node] };
    expect(validateDoc({ type: 'doc', content: [node] }, 5)).toMatch(/too deeply/);
  });
});

describe('isSafeUrl', () => {
  it('classifies urls', () => {
    expect(isSafeUrl('https://x.com')).toBe(true);
    expect(isSafeUrl('mailto:a@b.c')).toBe(true);
    expect(isSafeUrl('#anchor')).toBe(true);
    expect(isSafeUrl('javascript:x')).toBe(false);
    expect(isSafeUrl('  JavaScript:x')).toBe(false);
    expect(isSafeUrl('data:image/png;base64,xx')).toBe(false);
    expect(isSafeUrl('data:image/png;base64,xx', true)).toBe(true);
    expect(isSafeUrl(`kn-attachment:${SHA}`)).toBe(true);
    expect(isSafeUrl('kn-attachment:nothex')).toBe(false);
    expect(isSafeUrl(42)).toBe(false);
  });
});

describe('ids', () => {
  it('makes sortable ULIDs', () => {
    const a = newId(1_000);
    const b = newId(2_000);
    expect(isId(a)).toBe(true);
    expect(a < b).toBe(true);
    expect(isId('nope')).toBe(false);
  });

  it('recognises sha256', () => {
    expect(isSha256(SHA)).toBe(true);
    expect(isSha256('A'.repeat(64))).toBe(false);
  });
});
