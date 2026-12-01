import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { base64ToBytes, md5Hex } from './bytes';
import { attachmentIdsOf, plainTextOf, validateDoc } from './doc';
import { parseEnex, parseEvernoteDate } from './enex';

const header =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">\n';
const wrapEnml = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd"><en-note>${inner}</en-note>`;

interface NoteSpec {
  title?: string;
  created?: string;
  updated?: string;
  tags?: string[];
  content?: string;
  rawContent?: string;
  sourceUrl?: string;
  resources?: string[];
}

function noteXml(n: NoteSpec): string {
  return `<note>${n.title === undefined ? '' : `<title>${n.title}</title>`}${
    n.content !== undefined ? `<content><![CDATA[${wrapEnml(n.content)}]]></content>` : ''
  }${n.rawContent !== undefined ? `<content>${n.rawContent}</content>` : ''}${
    n.created ? `<created>${n.created}</created>` : ''
  }${n.updated ? `<updated>${n.updated}</updated>` : ''}${(n.tags ?? []).map((t) => `<tag>${t}</tag>`).join('')}${
    n.sourceUrl
      ? `<note-attributes><source-url>${n.sourceUrl}</source-url><author>x</author></note-attributes>`
      : ''
  }${(n.resources ?? []).join('')}</note>`;
}

const exportXml = (...notes: string[]) =>
  `${header}<en-export export-date="20240104T000000Z" application="Evernote" version="10.0">${notes.join('\n')}</en-export>`;

function resourceXml(
  content: string,
  mime: string,
  opts: { file?: string; w?: number; h?: number } = {},
): {
  xml: string;
  md5: string;
  sha256: string;
} {
  const bytes = Buffer.from(content);
  const b64 = bytes.toString('base64').replace(/(.{20})/g, '$1\n');
  return {
    xml: `<resource><data encoding="base64">${b64}</data><mime>${mime}</mime>${
      opts.w ? `<width>${opts.w}</width>` : ''
    }${opts.h ? `<height>${opts.h}</height>` : ''}<resource-attributes>${
      opts.file ? `<file-name>${opts.file}</file-name>` : ''
    }<attachment>true</attachment></resource-attributes></resource>`,
    md5: createHash('md5').update(bytes).digest('hex'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

describe('parseEvernoteDate', () => {
  it('converts the Evernote form to ISO', () => {
    expect(parseEvernoteDate('20240103T125308Z')).toBe('2024-01-03T12:53:08.000Z');
  });
  it('accepts ISO strings and rejects nonsense', () => {
    expect(parseEvernoteDate('2024-01-03T12:53:08Z')).toBe('2024-01-03T12:53:08.000Z');
    expect(parseEvernoteDate('20241303T125308Z')).toBeUndefined();
    expect(parseEvernoteDate('yesterday')).toBeUndefined();
    expect(parseEvernoteDate('')).toBeUndefined();
    expect(parseEvernoteDate(undefined)).toBeUndefined();
  });
});

describe('bytes', () => {
  it('decodes base64 with line breaks and padding', () => {
    expect(new TextDecoder().decode(base64ToBytes('aGVs\nbG8gd29y\r\nbGQ='))).toBe('hello world');
    expect(base64ToBytes('')).toHaveLength(0);
    expect(new TextDecoder().decode(base64ToBytes('YQ'))).toBe('a');
  });
  it('computes md5 of whole and sliced arrays', () => {
    const hello = new TextEncoder().encode('hello');
    expect(md5Hex(hello)).toBe('5d41402abc4b2a76b9719d911017c592');
    const sliced = new TextEncoder().encode('xxhelloyy').subarray(2, 7);
    expect(md5Hex(sliced)).toBe('5d41402abc4b2a76b9719d911017c592');
  });
});

describe('parseEnex envelope', () => {
  it('reads title, dates, tags, source url and content', async () => {
    const xml = exportXml(
      noteXml({
        title: 'Shopping &amp; errands',
        created: '20240103T125308Z',
        updated: '20240104T080000Z',
        tags: ['home', ' errands ', 'home', ''],
        sourceUrl: 'https://example.com/page',
        content: '<div>Milk</div><div>Eggs</div>',
      }),
    );
    const { notes, errors } = await parseEnex(xml);
    expect(errors).toEqual([]);
    expect(notes).toHaveLength(1);
    const n = notes[0];
    expect(n.title).toBe('Shopping & errands');
    expect(n.createdAt).toBe('2024-01-03T12:53:08.000Z');
    expect(n.updatedAt).toBe('2024-01-04T08:00:00.000Z');
    expect(n.tags).toEqual(['home', 'errands']);
    expect(n.sourceUrl).toBe('https://example.com/page');
    expect(plainTextOf(n.doc)).toBe('Milk\nEggs');
    expect(validateDoc(n.doc)).toBeUndefined();
    expect(n.warnings).toEqual([]);
  });

  it('handles CDATA and entity-escaped content equally', async () => {
    const escaped = wrapEnml('<div>a &amp; b</div>')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const { notes } = await parseEnex(
      exportXml(
        noteXml({ title: 'cdata', content: '<div>a &amp; b</div>' }),
        noteXml({ title: 'esc', rawContent: escaped }),
      ),
    );
    expect(plainTextOf(notes[0].doc)).toBe('a & b');
    expect(plainTextOf(notes[1].doc)).toBe('a & b');
  });

  it('defaults a missing title and tolerates a missing or empty content element', async () => {
    const { notes, errors } = await parseEnex(
      exportXml(
        noteXml({ content: '<div>x</div>' }),
        noteXml({ title: 'No content' }),
        noteXml({ title: 'Blank', content: '' }),
      ),
    );
    expect(errors).toEqual([]);
    expect(notes.map((n) => n.title)).toEqual(['Untitled', 'No content', 'Blank']);
    expect(notes[1].doc).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });

  it('warns about bad dates and unsafe source urls without failing', async () => {
    const { notes } = await parseEnex(
      exportXml(
        noteXml({
          title: 'x',
          created: 'garbage',
          sourceUrl: 'javascript:alert(1)',
          content: '<div>x</div>',
        }),
      ),
    );
    expect(notes[0].createdAt).toBeUndefined();
    expect(notes[0].sourceUrl).toBeUndefined();
    expect(notes[0].warnings).toHaveLength(2);
  });

  it('strips a byte order mark', async () => {
    const { notes } = await parseEnex(
      `﻿${exportXml(noteXml({ title: 'bom', content: '<div>x</div>' }))}`,
    );
    expect(notes).toHaveLength(1);
  });
});

describe('parseEnex resources', () => {
  it('decodes resources, hashes them and links en-media to them', async () => {
    const img = resourceXml('fake-png-bytes', 'image/png', { file: 'cat.png', w: 640, h: 480 });
    const pdf = resourceXml('fake-pdf-bytes', 'application/pdf', { file: 'invoice.pdf' });
    const xml = exportXml(
      noteXml({
        title: 'with files',
        content: `<div><en-media hash="${img.md5}" type="image/png"/></div><div><en-media hash="${pdf.md5}" type="application/pdf"/></div>`,
        resources: [img.xml, pdf.xml],
      }),
    );
    const { notes, errors } = await parseEnex(xml);
    expect(errors).toEqual([]);
    const n = notes[0];
    expect(
      n.resources.map((r) => [r.md5, r.sha256, r.mime, r.filename, r.width, r.height]),
    ).toEqual([
      [img.md5, img.sha256, 'image/png', 'cat.png', 640, 480],
      [pdf.md5, pdf.sha256, 'application/pdf', 'invoice.pdf', undefined, undefined],
    ]);
    expect(new TextDecoder().decode(n.resources[0].bytes)).toBe('fake-png-bytes');
    expect(n.doc.content.map((b) => b.type)).toEqual(['image', 'fileAttachment']);
    expect(attachmentIdsOf(n.doc)).toEqual([img.sha256, pdf.sha256]);
    expect(validateDoc(n.doc)).toBeUndefined();
    expect(n.warnings).toEqual([]);
  });

  it('appends resources that nothing references, once, and de-duplicates identical ones', async () => {
    const a = resourceXml('same', 'image/jpeg');
    const { notes } = await parseEnex(
      exportXml(
        noteXml({ title: 'orphan', content: '<div>text</div>', resources: [a.xml, a.xml] }),
      ),
    );
    expect(notes[0].resources).toHaveLength(1);
    expect(notes[0].doc.content.map((b) => b.type)).toEqual(['paragraph', 'image']);
  });

  it('replaces an empty placeholder paragraph when appending unreferenced resources', async () => {
    const a = resourceXml('only-image', 'image/png');
    const { notes } = await parseEnex(
      exportXml(noteXml({ title: 'img only', resources: [a.xml] })),
    );
    expect(notes[0].doc.content.map((b) => b.type)).toEqual(['image']);
  });

  it('skips empty resources and defaults a missing mime, with warnings', async () => {
    const empty = '<resource><data encoding="base64"></data><mime>image/png</mime></resource>';
    const nomime = '<resource><data encoding="base64">aGk=</data></resource>';
    const { notes } = await parseEnex(
      exportXml(noteXml({ title: 'odd', content: '<div>x</div>', resources: [empty, nomime] })),
    );
    expect(notes[0].resources).toHaveLength(1);
    expect(notes[0].resources[0].mime).toBe('application/octet-stream');
    expect(notes[0].warnings).toHaveLength(2);
  });

  it('warns when en-media points at a resource that is not in the note', async () => {
    const { notes } = await parseEnex(
      exportXml(noteXml({ title: 'dangling', content: '<en-media hash="00ff"/>' })),
    );
    expect(notes[0].warnings.length).toBeGreaterThan(0);
    expect(validateDoc(notes[0].doc)).toBeUndefined();
  });
});

describe('parseEnex tolerance', () => {
  it('reports a note with encrypted content and keeps the rest', async () => {
    const { notes } = await parseEnex(
      exportXml(
        noteXml({ title: 'vault', content: '<div><en-crypt hint="x">c2VjcmV0</en-crypt></div>' }),
      ),
    );
    expect(plainTextOf(notes[0].doc)).toContain('Encrypted content');
    expect(plainTextOf(notes[0].doc)).not.toContain('c2VjcmV0');
    expect(notes[0].warnings.some((w) => /Encrypted/.test(w))).toBe(true);
  });

  it('falls back to plain text when the ENML cannot be converted', async () => {
    const deep = '<span>'.repeat(3000);
    const { notes, errors } = await parseEnex(
      exportXml(
        noteXml({ title: 'deep', content: `<div>keep this text${deep}</div>` }),
        noteXml({ title: 'next', content: '<div>fine</div>' }),
      ),
    );
    expect(errors).toEqual([]);
    expect(plainTextOf(notes[0].doc)).toContain('keep this text');
    expect(notes[0].warnings[0]).toMatch(/plain text/);
    expect(plainTextOf(notes[1].doc)).toBe('fine');
  });

  it('keeps going after a truncated final note and reports it', async () => {
    const good = noteXml({ title: 'good', content: '<div>ok</div>' });
    const truncated = `${header}<en-export>${good}<note><title>cut off</title><content><![CDATA[<en-note><div>abc`;
    const { notes, errors } = await parseEnex(truncated);
    expect(notes.map((n) => n.title)).toEqual(['good']);
    expect(errors).toHaveLength(1);
    expect(errors[0].title).toBe('cut off');
  });

  it('survives stray and mismatched tags in the envelope', async () => {
    const xml = `${header}<en-export><note><title>a</title></bogus><content><![CDATA[${wrapEnml('<div>x</div>')}]]></content></note><note><title>b</title><content><![CDATA[${wrapEnml('<div>y</div>')}]]></content></note></en-export>`;
    const { notes } = await parseEnex(xml);
    expect(notes.map((n) => n.title)).toEqual(['a', 'b']);
  });

  it('reports input that is not an ENEX file', async () => {
    const { notes, errors } = await parseEnex('just some text');
    expect(notes).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('copes with an export that has no notes', async () => {
    const { notes, errors } = await parseEnex(exportXml());
    expect(notes).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe('parseEnex scale', () => {
  it('parses thousands of notes and a multi-megabyte resource in reasonable time', async () => {
    const big = resourceXml('x'.repeat(3_000_000), 'application/octet-stream');
    const many = Array.from({ length: 3000 }, (_, i) =>
      noteXml({ title: `n${i}`, content: `<div>line ${i}</div><div><b>bold</b> text</div>` }),
    );
    const xml = exportXml(
      ...many,
      noteXml({ title: 'big', content: '<div>b</div>', resources: [big.xml] }),
    );
    const started = Date.now();
    const { notes, errors } = await parseEnex(xml);
    expect(errors).toEqual([]);
    expect(notes).toHaveLength(3001);
    expect(notes[3000].resources[0].bytes.byteLength).toBe(3_000_000);
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});
