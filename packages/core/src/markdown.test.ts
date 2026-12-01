import { describe, expect, it } from 'vitest';
import { type DocNode, emptyDoc, plainTextOf, validateDoc } from './doc';
import { docToMarkdown, markdownToDoc } from './markdown';

const SHA = 'a'.repeat(64);
const t = (value: string, ...marks: string[]): DocNode =>
  marks.length > 0
    ? { type: 'text', text: value, marks: marks.map((type) => ({ type })) as DocNode['marks'] }
    : { type: 'text', text: value };
const p = (...content: DocNode[]): DocNode => ({ type: 'paragraph', content });
const doc = (...content: DocNode[]) => ({ type: 'doc' as const, content });

function parse(md: string) {
  const d = markdownToDoc(md);
  expect(validateDoc(d)).toBeUndefined();
  return d;
}

describe('docToMarkdown', () => {
  it('renders headings, paragraphs and marks', () => {
    const md = docToMarkdown(
      doc(
        { type: 'heading', attrs: { level: 2 }, content: [t('Title')] },
        p(
          t('plain '),
          t('bold', 'bold'),
          t(' '),
          t('it', 'italic'),
          t(' '),
          t('gone', 'strike'),
          t(' '),
          t('x', 'code'),
        ),
        p(t('u', 'underline'), t('s', 'subscript'), t('p', 'superscript'), t('h', 'highlight')),
      ),
    );
    expect(md).toBe(
      '## Title\n\nplain **bold** *it* ~~gone~~ `x`\n\n<u>u</u><sub>s</sub><sup>p</sup><mark>h</mark>',
    );
  });

  it('moves edge whitespace outside emphasis and merges equal-mark runs', () => {
    expect(docToMarkdown(doc(p(t('a ', 'bold'), t('b ', 'bold'), t('c'))))).toBe('**a b** c');
  });

  it('renders links, escaping awkward urls', () => {
    const link = (href: string) => ({
      type: 'text' as const,
      text: 'l',
      marks: [{ type: 'link' as const, attrs: { href } }],
    });
    expect(docToMarkdown(doc(p(link('https://x.com/a (b)'))))).toBe(
      '[l](https://x.com/a%20%28b%29)',
    );
  });

  it('escapes markdown syntax in text', () => {
    expect(docToMarkdown(doc(p(t('2 * 3 [x] snake_case _lead `tick` &amp; <b>'))))).toBe(
      '2 \\* 3 \\[x\\] snake_case \\_lead \\`tick\\` \\&amp; \\<b>',
    );
    expect(docToMarkdown(doc(p(t('# not heading'))))).toBe('\\# not heading');
    expect(docToMarkdown(doc(p(t('1. not list'))))).toBe('1\\. not list');
  });

  it('pads code spans that contain backticks', () => {
    expect(docToMarkdown(doc(p(t('a`b', 'code'))))).toBe('``a`b``');
    expect(docToMarkdown(doc(p(t('`a', 'code'))))).toBe('`` `a ``');
  });

  it('renders hard breaks, rules and blockquotes', () => {
    expect(
      docToMarkdown(doc(p(t('a'), { type: 'hardBreak' }, t('b')), { type: 'horizontalRule' })),
    ).toBe('a\\\nb\n\n---');
    expect(docToMarkdown(doc({ type: 'blockquote', content: [p(t('q1')), p(t('q2'))] }))).toBe(
      '> q1\n>\n> q2',
    );
  });

  it('renders nested bullet, ordered and task lists', () => {
    const md = docToMarkdown(
      doc(
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p(t('a')),
                {
                  type: 'orderedList',
                  attrs: { start: 3 },
                  content: [
                    { type: 'listItem', content: [p(t('three'))] },
                    { type: 'listItem', content: [p(t('four'))] },
                  ],
                },
              ],
            },
            { type: 'listItem', content: [p(t('b'))] },
          ],
        },
        {
          type: 'taskList',
          content: [
            { type: 'taskItem', attrs: { checked: true }, content: [p(t('done'))] },
            { type: 'taskItem', attrs: { checked: false }, content: [p(t('todo'))] },
          ],
        },
      ),
    );
    expect(md).toBe('- a\n  3. three\n  4. four\n- b\n\n- [x] done\n- [ ] todo');
  });

  it('renders code blocks with enough backticks and a language', () => {
    expect(
      docToMarkdown(
        doc({ type: 'codeBlock', attrs: { language: 'ts' }, content: [t('let a = 1;\n```\n')] }),
      ),
    ).toBe('````ts\nlet a = 1;\n```\n\n````');
    expect(docToMarkdown(doc({ type: 'codeBlock' }))).toBe('```\n\n```');
  });

  it('renders tables with a header row, pipes escaped and breaks flattened', () => {
    const cell = (type: string, ...c: DocNode[]): DocNode => ({
      type: type as DocNode['type'],
      content: c,
    });
    const md = docToMarkdown(
      doc({
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [cell('tableHeader', p(t('A'))), cell('tableHeader', p(t('B')))],
          },
          {
            type: 'tableRow',
            content: [
              cell('tableCell', p(t('a|b')), p(t('c'))),
              cell('tableCell', p(t('x'), { type: 'hardBreak' }, t('y'))),
            ],
          },
          { type: 'tableRow', content: [cell('tableCell', p(t('short')))] },
        ],
      }),
    );
    expect(md).toBe('| A | B |\n| --- | --- |\n| a\\|b<br>c | x<br>y |\n| short |  |');
  });

  it('renders images and file attachments', () => {
    expect(
      docToMarkdown(
        doc(
          { type: 'image', attrs: { src: `kn-attachment:${SHA}`, alt: 'cat [1]' } },
          { type: 'fileAttachment', attrs: { src: `kn-attachment:${SHA}`, filename: 'a.pdf' } },
          { type: 'image', attrs: {} },
        ),
      ),
    ).toBe(`![cat \\[1\\]](kn-attachment:${SHA})\n\n[a.pdf](kn-attachment:${SHA})`);
  });

  it('skips empty paragraphs and descends into unknown containers', () => {
    expect(
      docToMarkdown(doc({ type: 'paragraph' }, { type: 'tableCell', content: [p(t('x'))] })),
    ).toBe('x');
    expect(docToMarkdown(emptyDoc())).toBe('');
  });
});

describe('markdownToDoc', () => {
  it('parses headings, paragraphs and inline marks', () => {
    const d = parse(
      '# One\n\nHello **bold** and *it* and ~~gone~~ and `code` and [a link](https://example.com).',
    );
    expect(d.content[0]).toEqual({ type: 'heading', attrs: { level: 1 }, content: [t('One')] });
    expect(d.content[1].content).toEqual([
      t('Hello '),
      t('bold', 'bold'),
      t(' and '),
      t('it', 'italic'),
      t(' and '),
      t('gone', 'strike'),
      t(' and '),
      t('code', 'code'),
      t(' and '),
      {
        type: 'text',
        text: 'a link',
        marks: [{ type: 'link', attrs: { href: 'https://example.com' } }],
      },
      t('.'),
    ]);
  });

  it('parses inline html marks, line breaks and decodes entities', () => {
    const d = parse(
      '<u>under</u> <sub>s</sub><sup>p</sup> <mark>hi</mark> a &amp; b &#65; &lt;x&gt;<br>next  \nmore',
    );
    expect(
      d.content[0].content?.map((n) => [n.text ?? n.type, n.marks?.map((m) => m.type)]),
    ).toEqual([
      ['under', ['underline']],
      [' ', undefined],
      ['s', ['subscript']],
      ['p', ['superscript']],
      [' ', undefined],
      ['hi', ['highlight']],
      [' a & b A <x>', undefined],
      ['hardBreak', undefined],
      ['next', undefined],
      ['hardBreak', undefined],
      ['more', undefined],
    ]);
  });

  it('treats a soft line break as a space', () => {
    expect(plainTextOf(parse('one\ntwo'))).toBe('one two');
  });

  it('drops unsafe link hrefs but keeps the text', () => {
    const d = parse('[bad](javascript:alert(1)) and [ok](mailto:a@b.com)');
    expect(d.content[0].content?.[0]).toEqual(t('bad and '));
    expect(JSON.stringify(d)).not.toContain('javascript');
  });

  it('parses bullet, ordered and task lists, including nesting', () => {
    const d = parse('- a\n  - nested\n- b\n\n3. x\n4. y\n\n- [ ] todo\n- [x] done\n- plain');
    expect(d.content[0]).toMatchObject({ type: 'bulletList' });
    expect(d.content[0].content?.[0].content?.[1].type).toBe('bulletList');
    expect(d.content[1]).toMatchObject({ type: 'orderedList', attrs: { start: 3 } });
    expect(d.content[2].type).toBe('taskList');
    expect(d.content[2].content?.map((i) => [i.type, i.attrs?.checked])).toEqual([
      ['taskItem', false],
      ['taskItem', true],
      ['taskItem', false],
    ]);
  });

  it('parses loose list items containing several blocks', () => {
    const d = parse('- first\n\n  second\n\n  ```\n  code\n  ```\n');
    expect(d.content[0].content?.[0].content?.map((n) => n.type)).toEqual([
      'paragraph',
      'paragraph',
      'codeBlock',
    ]);
  });

  it('parses tables with paragraphs in every cell', () => {
    const d = parse('| A | B |\n| - | - |\n| 1 | x<br>y |\n|  | **z** |');
    const table = d.content[0];
    expect(table.type).toBe('table');
    expect(table.content?.map((r) => r.content?.map((c) => c.type))).toEqual([
      ['tableHeader', 'tableHeader'],
      ['tableCell', 'tableCell'],
      ['tableCell', 'tableCell'],
    ]);
    expect(table.content?.[1].content?.[1].content?.[0].content?.map((n) => n.type)).toEqual([
      'text',
      'hardBreak',
      'text',
    ]);
    expect(table.content?.[2].content?.[0].content).toEqual([{ type: 'paragraph' }]);
  });

  it('parses code blocks with and without a language', () => {
    const d = parse('```ts extra\nlet a = 1;\n```\n\n```\n```');
    expect(d.content[0]).toEqual({
      type: 'codeBlock',
      attrs: { language: 'ts' },
      content: [t('let a = 1;')],
    });
    expect(d.content[1]).toEqual({ type: 'codeBlock' });
  });

  it('parses blockquotes and rules', () => {
    const d = parse('> quoted\n\n---\n\n>');
    expect(d.content.map((n) => n.type)).toEqual(['blockquote', 'horizontalRule', 'blockquote']);
    expect(d.content[2].content).toEqual([{ type: 'paragraph' }]);
  });

  it('keeps attachments: images inline split the paragraph, a lone attachment link is a file', () => {
    const d = parse(
      `before ![pic](kn-attachment:${SHA}) after\n\n[report.pdf](kn-attachment:${SHA})\n\n![web](https://example.com/a.png)\n\n![evil](javascript:x)`,
    );
    expect(d.content.map((n) => n.type)).toEqual([
      'paragraph',
      'image',
      'paragraph',
      'fileAttachment',
      'image',
      'paragraph',
    ]);
    expect(d.content[1].attrs).toEqual({ src: `kn-attachment:${SHA}`, alt: 'pic' });
    expect(d.content[3].attrs).toEqual({ src: `kn-attachment:${SHA}`, filename: 'report.pdf' });
    expect(plainTextOf(d.content[5] as DocNode)).toBe('evil');
  });

  it('ignores attachment links with an invalid id', () => {
    const d = parse('[x](kn-attachment:nothex)');
    expect(d.content[0].content).toEqual([t('x')]);
  });

  it('turns block html into plain text and an empty document into an empty doc', () => {
    expect(plainTextOf(parse('<div>raw <b>html</b></div>'))).toBe('raw html');
    expect(parse('')).toEqual(emptyDoc());
    expect(parse('\n\n')).toEqual(emptyDoc());
  });

  it('refuses absurd nesting rather than returning an invalid doc', () => {
    expect(() => markdownToDoc(`${'> '.repeat(40)}deep`)).toThrow(RangeError);
  });

  it('handles windows line endings and bare urls', () => {
    const d = parse('a\r\n\r\nhttps://example.com/x');
    expect(d.content[1].content?.[0].marks?.[0].type).toBe('link');
  });
});

describe('round trips', () => {
  const cases: Record<string, string> = {
    headings: '# H1\n\n### H3',
    marks: 'a **b** *c* ~~d~~ `e` <u>f</u> <mark>g</mark> <sub>h</sub><sup>i</sup>',
    link: '[text](https://example.com/a)',
    lists: '- a\n  - b\n- c\n\n1. one\n2. two',
    tasks: '- [ ] a\n- [x] b',
    code: '```js\nconst x = 1;\n```',
    quote: '> one\n>\n> two',
    table: '| A | B |\n| --- | --- |\n| 1 | 2 |',
    escapes: 'a \\* b \\_c\\_ \\[d\\]\n\n\\# x\n\n1\\. y',
    image: `![pic](kn-attachment:${SHA})\n\n[f.pdf](kn-attachment:${SHA})`,
  };
  for (const [name, md] of Object.entries(cases)) {
    it(`is stable for ${name}`, () => {
      const first = parse(md);
      const rendered = docToMarkdown(first);
      expect(rendered).toBe(md);
      expect(parse(rendered)).toEqual(first);
    });
  }

  it('round-trips a doc with awkward text', () => {
    const original = doc(
      p(t('* not a bullet', 'bold')),
      p(t('- dash'), { type: 'hardBreak' }, t('1) paren')),
      p(t('a_b_c snake_case & more <tag> [x](y)')),
    );
    expect(plainTextOf(parse(docToMarkdown(original)))).toBe(plainTextOf(original));
  });
});
