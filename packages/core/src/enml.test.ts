import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type DocNode, plainTextOf, validateDoc } from './doc';
import type { EnexResource } from './enex';
import { ENCRYPTED_PLACEHOLDER, enmlToDoc, enmlToPlainText, parseStyle } from './enml';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function resource(name: string, mime: string, extra: Partial<EnexResource> = {}): EnexResource {
  const bytes = new TextEncoder().encode(name);
  return {
    md5: createHash('md5').update(name).digest('hex'),
    sha256: sha(name),
    mime,
    bytes,
    ...extra,
  };
}

const wrap = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">\n<en-note>${inner}</en-note>`;

function convert(inner: string, resources: EnexResource[] = []) {
  const map = new Map(resources.map((r) => [r.md5, r]));
  const result = enmlToDoc(wrap(inner), map);
  expect(validateDoc(result.doc)).toBeUndefined();
  return result;
}

const blocks = (inner: string, resources: EnexResource[] = []): DocNode[] =>
  convert(inner, resources).doc.content;

const t = (value: string, ...marks: string[]): DocNode =>
  marks.length > 0
    ? { type: 'text', text: value, marks: marks.map((type) => ({ type })) as DocNode['marks'] }
    : { type: 'text', text: value };

describe('paragraphs and whitespace', () => {
  it('maps each div to a paragraph', () => {
    expect(blocks('<div>one</div><div>two</div>')).toEqual([
      { type: 'paragraph', content: [t('one')] },
      { type: 'paragraph', content: [t('two')] },
    ]);
  });

  it('treats a div containing only <br/> as an empty paragraph', () => {
    expect(blocks('<div>a</div><div><br/></div><div>b</div>')).toEqual([
      { type: 'paragraph', content: [t('a')] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [t('b')] },
    ]);
  });

  it('drops a trailing <br/> but keeps an interior one as a hard break', () => {
    expect(blocks('<div>a<br/>b<br/></div>')).toEqual([
      { type: 'paragraph', content: [t('a'), { type: 'hardBreak' }, t('b')] },
    ]);
  });

  it('flattens nested divs into separate paragraphs', () => {
    expect(blocks('<div>before<div>inner</div>after</div>')).toEqual([
      { type: 'paragraph', content: [t('before')] },
      { type: 'paragraph', content: [t('inner')] },
      { type: 'paragraph', content: [t('after')] },
    ]);
  });

  it('collapses source whitespace but keeps non-breaking spaces', () => {
    expect(blocks('<div>  a \n   b&nbsp;&nbsp;c  </div>')).toEqual([
      { type: 'paragraph', content: [t('a b  c')] },
    ]);
  });

  it('turns a nbsp-only div into an empty paragraph and ignores empty divs', () => {
    expect(blocks('<div>&nbsp;</div><div></div><div>x</div>')).toEqual([
      { type: 'paragraph' },
      { type: 'paragraph', content: [t('x')] },
    ]);
  });

  it('wraps bare top-level text in a paragraph and decodes entities', () => {
    expect(blocks('R&amp;D &lt;3')).toEqual([{ type: 'paragraph', content: [t('R&D <3')] }]);
  });

  it('returns an empty doc for an empty note', () => {
    expect(convert('').doc).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });

  it('converts an ENML fragment with no en-note root and warns', () => {
    const r = enmlToDoc('<div>loose</div>');
    expect(plainTextOf(r.doc)).toBe('loose');
    expect(r.warnings[0]).toMatch(/no <en-note>/);
  });

  it('ignores script and style content', () => {
    expect(plainTextOf(convert('<style>p{}</style><script>x()</script><div>ok</div>').doc)).toBe(
      'ok',
    );
  });
});

describe('headings, rules, quotes', () => {
  it('maps h1-h6', () => {
    for (let n = 1; n <= 6; n++) {
      expect(blocks(`<h${n}>Title</h${n}>`)).toEqual([
        { type: 'heading', attrs: { level: n }, content: [t('Title')] },
      ]);
    }
  });

  it('maps hr and blockquote', () => {
    expect(blocks('<hr/><blockquote><div>quoted</div></blockquote>')).toEqual([
      { type: 'horizontalRule' },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [t('quoted')] }] },
    ]);
  });

  it('gives an empty blockquote a paragraph', () => {
    expect(blocks('<blockquote></blockquote>')).toEqual([
      { type: 'blockquote', content: [{ type: 'paragraph' }] },
    ]);
  });
});

describe('marks', () => {
  it('maps tag marks', () => {
    const cases: [string, string][] = [
      ['<b>x</b>', 'bold'],
      ['<strong>x</strong>', 'bold'],
      ['<i>x</i>', 'italic'],
      ['<em>x</em>', 'italic'],
      ['<u>x</u>', 'underline'],
      ['<s>x</s>', 'strike'],
      ['<strike>x</strike>', 'strike'],
      ['<del>x</del>', 'strike'],
      ['<code>x</code>', 'code'],
      ['<sub>x</sub>', 'subscript'],
      ['<sup>x</sup>', 'superscript'],
    ];
    for (const [html, mark] of cases) {
      expect(blocks(`<div>${html}</div>`)).toEqual([
        { type: 'paragraph', content: [t('x', mark)] },
      ]);
    }
  });

  it('maps style-based marks', () => {
    expect(blocks('<div><span style="font-weight: bold">b</span></div>')[0].content).toEqual([
      t('b', 'bold'),
    ]);
    expect(blocks('<div><span style="font-weight:700">b</span></div>')[0].content).toEqual([
      t('b', 'bold'),
    ]);
    expect(
      blocks('<div><span style="text-decoration: underline line-through">b</span></div>')[0]
        .content,
    ).toEqual([{ type: 'text', text: 'b', marks: [{ type: 'strike' }, { type: 'underline' }] }]);
    expect(blocks('<div><span style="font-style: italic">b</span></div>')[0].content).toEqual([
      t('b', 'italic'),
    ]);
  });

  it('maps a background colour to a highlight and ignores white', () => {
    const hl = blocks(
      '<div><span style="background-color: rgb(255, 250, 165); -evernote-highlight:true;">h</span></div>',
    )[0].content;
    expect(hl).toEqual([
      {
        type: 'text',
        text: 'h',
        marks: [{ type: 'highlight', attrs: { color: 'rgb(255, 250, 165)' } }],
      },
    ]);
    expect(blocks('<div><span style="background-color:#ffffff">w</span></div>')[0].content).toEqual(
      [t('w')],
    );
    expect(blocks('<div><span style="-evernote-highlight:true">h</span></div>')[0].content).toEqual(
      [t('h', 'highlight')],
    );
  });

  it('nests marks and merges adjacent text with equal marks', () => {
    expect(blocks('<div><b>a<i>b</i></b><b>c</b></div>')[0].content).toEqual([
      t('a', 'bold'),
      { type: 'text', text: 'b', marks: [{ type: 'bold' }, { type: 'italic' }] },
      t('c', 'bold'),
    ]);
  });

  it('keeps only the code mark on code spans', () => {
    expect(blocks('<div><b><code>x</code></b></div>')[0].content).toEqual([t('x', 'code')]);
  });

  it('makes links and drops unsafe hrefs', () => {
    expect(blocks('<div><a href="https://example.com/a?b=1">site</a></div>')[0].content).toEqual([
      {
        type: 'text',
        text: 'site',
        marks: [{ type: 'link', attrs: { href: 'https://example.com/a?b=1' } }],
      },
    ]);
    expect(blocks('<div><a href="javascript:alert(1)">bad</a></div>')[0].content).toEqual([
      t('bad'),
    ]);
    expect(blocks('<div><a name="anchor">plain</a></div>')[0].content).toEqual([t('plain')]);
  });

  it('allows evernote: links', () => {
    expect(
      blocks('<div><a href="evernote:///view/1/s2/abc/abc/">n</a></div>')[0].content?.[0].marks,
    ).toEqual([{ type: 'link', attrs: { href: 'evernote:///view/1/s2/abc/abc/' } }]);
  });

  it('unwraps unknown tags and keeps their children', () => {
    expect(blocks('<div><font color="red"><weird>kept</weird></font></div>')).toEqual([
      { type: 'paragraph', content: [t('kept')] },
    ]);
  });

  it('applies a style on a block to its children', () => {
    expect(blocks('<div style="font-weight:bold">all</div>')[0].content).toEqual([
      t('all', 'bold'),
    ]);
  });

  it('parseStyle ignores malformed declarations', () => {
    expect(parseStyle(undefined)).toEqual({});
    expect(parseStyle('a:B; junk; :x; --en-todo : true')).toEqual({ a: 'b', '--en-todo': 'true' });
  });
});

describe('lists', () => {
  it('maps ul/ol/li, with nesting', () => {
    expect(blocks('<ul><li>a</li><li><div>b</div><ul><li>c</li></ul></li></ul>')).toEqual([
      {
        type: 'bulletList',
        content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [t('a')] }] },
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [t('b')] },
              {
                type: 'bulletList',
                content: [
                  { type: 'listItem', content: [{ type: 'paragraph', content: [t('c')] }] },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it('records a start number on ordered lists', () => {
    const [list] = blocks('<ol start="3"><li>x</li></ol>');
    expect(list).toMatchObject({ type: 'orderedList', attrs: { start: 3 } });
    expect(blocks('<ol><li>x</li></ol>')[0].attrs).toBeUndefined();
  });

  it('tolerates a list nested directly in a list, stray content and empty items', () => {
    const [list] = blocks('<ul><li>a</li><ul><li>b</li></ul><div>stray</div><li></li></ul>');
    expect(list.content).toHaveLength(3);
    expect(list.content?.[0].content?.[1].type).toBe('bulletList');
    expect(list.content?.[2]).toEqual({ type: 'listItem', content: [{ type: 'paragraph' }] });
  });

  it('starts an item with an empty paragraph when it begins with a nested list', () => {
    const [list] = blocks('<ul><li><ul><li>deep</li></ul></li></ul>');
    expect(list.content?.[0].content?.[0]).toEqual({ type: 'paragraph' });
  });

  it('ignores an empty list', () => {
    expect(blocks('<ul></ul><div>x</div>')).toEqual([{ type: 'paragraph', content: [t('x')] }]);
  });

  it('flattens very deep list nesting instead of failing validation', () => {
    const open = '<ul><li>x'.repeat(30);
    const close = '</li></ul>'.repeat(30);
    const { doc } = convert(open + close);
    expect(validateDoc(doc)).toBeUndefined();
    expect(plainTextOf(doc)).toContain('x');
  });
});

describe('checklists', () => {
  it('groups old-style en-todo divs into one task list', () => {
    expect(
      blocks('<div><en-todo checked="true"/>done</div><div><en-todo/>todo</div><div>plain</div>'),
    ).toEqual([
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [t('done')] }],
          },
          {
            type: 'taskItem',
            attrs: { checked: false },
            content: [{ type: 'paragraph', content: [t('todo')] }],
          },
        ],
      },
      { type: 'paragraph', content: [t('plain')] },
    ]);
  });

  it('groups task divs that are each wrapped in another div', () => {
    const out = blocks('<div><div><en-todo/>a</div><div><en-todo/>b</div></div>');
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('taskList');
    expect(out[0].content).toHaveLength(2);
  });

  it('handles en-todo inside list items', () => {
    const [list] = blocks('<ul><li><en-todo checked="true"/>a</li><li>b</li></ul>');
    expect(list).toEqual({
      type: 'taskList',
      content: [
        {
          type: 'taskItem',
          attrs: { checked: true },
          content: [{ type: 'paragraph', content: [t('a')] }],
        },
        {
          type: 'taskItem',
          attrs: { checked: false },
          content: [{ type: 'paragraph', content: [t('b')] }],
        },
      ],
    });
  });

  it('handles the newer --en-todo list styles', () => {
    const [list] = blocks(
      '<ul style="--en-todo:true;"><li style="--en-checked:true;">a</li><li style="--en-checked:false;">b</li></ul>',
    );
    expect(list.type).toBe('taskList');
    expect(list.content?.map((i) => i.attrs?.checked)).toEqual([true, false]);
  });

  it('keeps an empty en-todo as an empty task item', () => {
    expect(blocks('<div><en-todo/></div>')).toEqual([
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph' }] },
        ],
      },
    ]);
  });
});

describe('code', () => {
  it('maps an --en-codeblock div with line divs to a codeBlock joined by newlines', () => {
    const out = blocks(
      '<div style="--en-codeblock:true;box-sizing: border-box;"><div>line 1</div><div><br/></div><div>  line 3</div>\n</div>',
    );
    expect(out).toEqual([{ type: 'codeBlock', content: [t('line 1\n\n  line 3')] }]);
  });

  it('maps pre, preserving whitespace', () => {
    expect(blocks('<pre>a\n  b</pre>')).toEqual([{ type: 'codeBlock', content: [t('a\n  b')] }]);
    expect(blocks('<pre>\nfirst<br/>second</pre>')).toEqual([
      { type: 'codeBlock', content: [t('first\nsecond')] },
    ]);
  });

  it('gives an empty code block no content', () => {
    expect(blocks('<pre></pre>')).toEqual([{ type: 'codeBlock' }]);
  });
});

describe('tables', () => {
  it('maps table, tr, td and th with paragraphs in every cell', () => {
    const [table] = blocks(
      '<table><thead><tr><th>H</th></tr></thead><tbody><tr><td><div>a</div><div>b</div></td><td colspan="2"></td></tr></tbody></table>',
    );
    expect(table).toEqual({
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [{ type: 'tableHeader', content: [{ type: 'paragraph', content: [t('H')] }] }],
        },
        {
          type: 'tableRow',
          content: [
            {
              type: 'tableCell',
              content: [
                { type: 'paragraph', content: [t('a')] },
                { type: 'paragraph', content: [t('b')] },
              ],
            },
            { type: 'tableCell', attrs: { colspan: 2 }, content: [{ type: 'paragraph' }] },
          ],
        },
      ],
    });
  });

  it('accepts rows directly under table and drops tables with no cells', () => {
    expect(blocks('<table><tr><td>x</td></tr></table>')[0].type).toBe('table');
    expect(blocks('<table></table><div>after</div>')).toEqual([
      { type: 'paragraph', content: [t('after')] },
    ]);
  });
});

describe('media', () => {
  const img = resource('image-bytes', 'image/png', { filename: 'pic.png', width: 20, height: 10 });
  const pdf = resource('pdf-bytes', 'application/pdf', { filename: 'doc.pdf' });

  it('maps en-media to an image node with size and filename', () => {
    expect(
      blocks(`<div>see <en-media hash="${img.md5}" type="image/png"/> here</div>`, [img]),
    ).toEqual([
      { type: 'paragraph', content: [t('see')] },
      {
        type: 'image',
        attrs: {
          src: `kn-attachment:${img.sha256}`,
          alt: 'pic.png',
          filename: 'pic.png',
          width: 20,
          height: 10,
        },
      },
      { type: 'paragraph', content: [t('here')] },
    ]);
  });

  it('lets en-media width/height override the resource size', () => {
    const [node] = blocks(`<en-media hash="${img.md5}" width="300" height="150px"/>`, [img]);
    expect(node.attrs).toMatchObject({ width: 300, height: 10 });
  });

  it('maps non-image mime types to fileAttachment', () => {
    expect(blocks(`<div><en-media hash="${pdf.md5}"/></div>`, [pdf])).toEqual([
      {
        type: 'fileAttachment',
        attrs: {
          src: `kn-attachment:${pdf.sha256}`,
          mime: 'application/pdf',
          size: pdf.bytes.length,
          filename: 'doc.pdf',
        },
      },
    ]);
  });

  it('records which resources were referenced', () => {
    const r = convert(`<en-media hash="${img.md5.toUpperCase()}"/>`, [img, pdf]);
    expect([...r.usedHashes]).toEqual([img.md5]);
  });

  it('warns about and replaces a missing resource', () => {
    const r = convert('<en-media hash="deadbeef"/>');
    expect(plainTextOf(r.doc)).toContain('Attachment missing');
    expect(r.warnings).toHaveLength(1);
  });

  it('keeps safe <img> tags and drops unsafe ones', () => {
    expect(blocks('<img src="https://example.com/a.png" alt="a" width="5"/>')).toEqual([
      { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'a', width: 5 } },
    ]);
    const r = convert('<img src="javascript:x"/>');
    expect(r.warnings).toHaveLength(1);
  });
});

describe('encryption and fallback', () => {
  it('replaces en-crypt with a placeholder paragraph and warns', () => {
    const r = convert(
      '<div>before</div><div><en-crypt hint="h" cipher="RC2">U0VDUkVU</en-crypt></div>',
    );
    expect(plainTextOf(r.doc)).toBe(`before\n${ENCRYPTED_PLACEHOLDER}`);
    expect(plainTextOf(r.doc)).not.toContain('U0VDUkVU');
    expect(r.warnings.some((w) => /Encrypted/.test(w))).toBe(true);
  });

  it('throws on absurdly deep nesting so the caller can fall back', () => {
    expect(() => enmlToDoc(wrap('<span>'.repeat(5000)))).toThrow(/nested too deeply/);
  });

  it('extracts plain text with line breaks and without encrypted text', () => {
    const text = enmlToPlainText(
      wrap(
        '<div>one &amp; two</div><div>three<br/>four</div><en-crypt>SECRET</en-crypt><style>x{}</style>',
      ),
    );
    expect(text).toBe('one & two\nthree\nfour');
  });

  it('plain-text extraction survives markup it cannot parse', () => {
    expect(enmlToPlainText('<<<>>> text')).toContain('text');
  });
});
