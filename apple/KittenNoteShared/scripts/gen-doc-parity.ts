// Regenerates Tests/KittenNoteSharedTests/Fixtures/doc-parity.json from the canonical TypeScript
// doc helpers, so the Swift port (DocModel) is tested against what packages/core actually produces.
//
//   cd apple/KittenNoteShared && node scripts/gen-doc-parity.ts > Tests/KittenNoteSharedTests/Fixtures/doc-parity.json
//
// Needs Node 23+ (runs TypeScript by stripping types).
import { attachmentIdsOf, docFromPlainText, plainTextOf, snippetOf } from '../../../packages/core/src/doc.ts';

const sha1 = 'a'.repeat(64);
const sha2 = 'b'.repeat(64);

const docs: unknown[] = [
  {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2, textAlign: 'left' }, content: [{ type: 'text', text: 'Shopping  ' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Buy ' },
          {
            type: 'text',
            text: 'Dreamies',
            marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com', target: '_blank' } }],
          },
          { type: 'hardBreak' },
          { type: 'text', text: 'for Chi & Kappa' },
        ],
      },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Feed Mu' }] }] },
          { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Brush Tau' }] }] },
        ],
      },
      { type: 'paragraph' },
      { type: 'paragraph' },
      { type: 'paragraph' },
      { type: 'image', attrs: { src: `kn-attachment:${sha1}`, alt: 'boots.jpg', width: 640, height: 480 } },
      { type: 'fileAttachment', attrs: { href: `kn-attachment:${sha2}`, filename: 'vet.pdf', mime: 'application/pdf', size: 1234 } },
      { type: 'image', attrs: { src: `kn-attachment:${sha1}` } },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cat' }] }] },
              {
                type: 'tableCell',
                attrs: { colspan: 1, rowspan: 1, colwidth: null },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Boots' }] }],
              },
            ],
          },
        ],
      },
      { type: 'codeBlock', attrs: { language: 'swift' }, content: [{ type: 'text', text: 'let x = 1' }] },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Quoted ', marks: [{ type: 'italic' }] }] }] },
      { type: 'horizontalRule' },
      // Not in today's vocabulary: must survive a Swift round trip untouched.
      {
        type: 'futureNode',
        attrs: { anything: [1, 2.5, 'x', { nested: true }] },
        someNewKey: 'kept',
        content: [{ type: 'text', text: 'unknown' }],
      },
    ],
  },
  docFromPlainText('Line one\r\nLine two\n\nLine four'),
  { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'word '.repeat(80) }] }] },
];

const cases = docs.map((doc) => {
  // biome-ignore lint/suspicious/noExplicitAny: fixture input
  const plain = plainTextOf(doc as any);
  // biome-ignore lint/suspicious/noExplicitAny: fixture input
  return { doc, plainText: plain, snippet: snippetOf(plain), attachmentIds: attachmentIdsOf(doc as any) };
});

console.log(JSON.stringify({ docFromPlainText: docFromPlainText('Line one\r\nLine two\n\nLine four'), cases }, null, 2));
