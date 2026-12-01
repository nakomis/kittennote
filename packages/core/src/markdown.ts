/**
 * Doc ⇄ Markdown, for the MCP server (and anything else that wants a text view of a note).
 *
 * Dialect: CommonMark + GFM tables and task lists. Marks Markdown has no syntax for use inline
 * HTML: `<u>`, `<sub>`, `<sup>` and `<mark>` (highlight). Attachments are `![alt](kn-attachment:<sha>)`
 * for images and `[filename](kn-attachment:<sha>)` alone in a paragraph for files, so a note that is
 * read as Markdown and written back keeps its attachments. Soft line breaks in a paragraph are spaces
 * (as CommonMark says); a hard break is a trailing backslash.
 *
 * `markdownToDoc` always returns a doc that passes `validateDoc`, or throws.
 */
import { Lexer, type Token, type Tokens } from 'marked';
import {
  ATTACHMENT_SCHEME,
  type Doc,
  type DocNode,
  emptyDoc,
  isSafeUrl,
  type Mark,
  paragraph,
  validateDoc,
} from './doc';
import { addMarks, cleanMarks, marksKey } from './marks';

// ── Doc → Markdown ────────────────────────────────────────────────────────────

const isAlnum = (c: string | undefined): boolean => !!c && /[\p{L}\p{N}]/u.test(c);

function escapeText(value: string, lineStart: boolean, inTable: boolean): string {
  let s = value.replace(/[\\`*<~[\]]/g, '\\$&');
  s = s.replace(/_/g, (m, off: number, str: string) =>
    isAlnum(str[off - 1]) && isAlnum(str[off + 1]) ? m : '\\_',
  );
  s = s.replace(/&(?=#?\w+;)/g, '\\&');
  if (inTable) s = s.replace(/\|/g, '\\|');
  if (lineStart) s = s.replace(/^(\s*)([#>+\-=])/, '$1\\$2').replace(/^(\s*\d+)([.)])/, '$1\\$2');
  return s;
}

function encodeHref(href: string): string {
  return href.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/</g, '%3C');
}

function codeSpan(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

const WRAP_ORDER: [Mark['type'], string, string][] = [
  ['subscript', '<sub>', '</sub>'],
  ['superscript', '<sup>', '</sup>'],
  ['highlight', '<mark>', '</mark>'],
  ['underline', '<u>', '</u>'],
  ['strike', '~~', '~~'],
  ['italic', '*', '*'],
  ['bold', '**', '**'],
];

function renderRun(value: string, marks: Mark[], lineStart: boolean, inTable: boolean): string {
  const code = marks.some((m) => m.type === 'code');
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(value) as RegExpExecArray;
  const [, lead, core, trail] = m;
  if (!core) return escapeText(value, lineStart, inTable);
  let out = code ? codeSpan(core) : escapeText(core, lineStart && lead.length === 0, inTable);
  if (inTable && code) out = out.replace(/\|/g, '\\|');
  for (const [type, open, close] of WRAP_ORDER) {
    if (marks.some((mk) => mk.type === type)) out = `${open}${out}${close}`;
  }
  const link = marks.find((mk) => mk.type === 'link');
  if (link && typeof link.attrs?.href === 'string')
    out = `[${out}](${encodeHref(link.attrs.href)})`;
  return lead + out + trail;
}

function mediaMarkdown(node: DocNode): string {
  const src = String(node.attrs?.src ?? '');
  if (!src) return '';
  const label = String(node.attrs?.alt ?? node.attrs?.filename ?? '');
  const safeLabel = label.replace(/[\\[\]]/g, '\\$&');
  if (node.type === 'image') return `![${safeLabel}](${encodeHref(src)})`;
  return `[${safeLabel || 'attachment'}](${encodeHref(src)})`;
}

function inlineMd(nodes: DocNode[] | undefined, inTable = false): string {
  const parts: string[] = [];
  let lineStart = true;
  const merged: DocNode[] = [];
  for (const n of nodes ?? []) {
    const last = merged[merged.length - 1];
    if (n.type === 'text' && last?.type === 'text' && marksKey(last.marks) === marksKey(n.marks)) {
      merged[merged.length - 1] = { ...last, text: (last.text ?? '') + (n.text ?? '') };
    } else {
      merged.push(n);
    }
  }
  for (const n of merged) {
    if (n.type === 'text') {
      parts.push(renderRun(n.text ?? '', n.marks ?? [], lineStart, inTable));
      lineStart = false;
    } else if (n.type === 'hardBreak') {
      parts.push(inTable ? '<br>' : '\\\n');
      lineStart = true;
    } else if (n.type === 'image' || n.type === 'fileAttachment') {
      parts.push(mediaMarkdown(n));
      lineStart = false;
    } else if (n.content) {
      parts.push(inlineMd(n.content, inTable));
    }
  }
  return parts.join('');
}

function indent(textValue: string, prefix: string): string {
  return textValue
    .split('\n')
    .map((line, i) => (i === 0 || line === '' ? line : prefix + line))
    .join('\n');
}

function listMd(node: DocNode): string {
  const items = node.content ?? [];
  const start = typeof node.attrs?.start === 'number' ? node.attrs.start : 1;
  return items
    .map((item, i) => {
      let marker: string;
      if (node.type === 'orderedList') marker = `${start + i}.`;
      else marker = '-';
      const checkbox =
        node.type === 'taskList' || item.type === 'taskItem'
          ? item.attrs?.checked
            ? '[x] '
            : '[ ] '
          : '';
      const blocks = (item.content ?? []).map((b) => ({ type: b.type, md: blockMd(b) }));
      let body = '';
      blocks.forEach((b, j) => {
        if (j === 0) body = b.md;
        else
          body +=
            (b.type === 'bulletList' || b.type === 'orderedList' || b.type === 'taskList'
              ? '\n'
              : '\n\n') + b.md;
      });
      return `${marker} ${checkbox}${indent(body, ' '.repeat(marker.length + 1))}`.trimEnd();
    })
    .join('\n');
}

function tableMd(node: DocNode): string {
  const rows = (node.content ?? []).map((row) =>
    (row.content ?? []).map((cell) =>
      (cell.content ?? [])
        .map((b) => inlineMd(b.content ?? [], true).replace(/\\\n|\n/g, '<br>'))
        .filter((s) => s !== '')
        .join('<br>'),
    ),
  );
  const width = Math.max(1, ...rows.map((r) => r.length));
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
  if (rows.length === 0) return '';
  return [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n');
}

function blockMd(node: DocNode): string {
  switch (node.type) {
    case 'paragraph':
      return inlineMd(node.content);
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${'#'.repeat(level)} ${inlineMd(node.content).replace(/\\\n/g, ' ')}`;
    }
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return listMd(node);
    case 'blockquote': {
      const inner = blocksMd(node.content ?? []);
      return inner
        .split('\n')
        .map((l) => (l ? `> ${l}` : '>'))
        .join('\n');
    }
    case 'codeBlock': {
      const body = (node.content ?? []).map((c) => c.text ?? '').join('');
      const longest = Math.max(2, ...(body.match(/`{3,}/g) ?? []).map((m) => m.length));
      const fence = '`'.repeat(longest + 1);
      const lang = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      return `${fence}${lang}\n${body}\n${fence}`;
    }
    case 'horizontalRule':
      return '---';
    case 'image':
    case 'fileAttachment':
      return mediaMarkdown(node);
    case 'table':
      return tableMd(node);
    case 'text':
    case 'hardBreak':
      return inlineMd([node]);
    default:
      return blocksMd(node.content ?? []);
  }
}

function blocksMd(nodes: DocNode[]): string {
  return nodes
    .map(blockMd)
    .filter((s) => s.trim() !== '')
    .join('\n\n');
}

/** Renders a doc as Markdown (see the file header for the dialect). */
export function docToMarkdown(doc: DocNode): string {
  return blocksMd(doc.content ?? []);
}

// ── Markdown → Doc ────────────────────────────────────────────────────────────

const MAX_NESTING = 20;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1].toLowerCase() === 'x'
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const HTML_MARKS: Record<string, Mark['type']> = {
  u: 'underline',
  ins: 'underline',
  sub: 'subscript',
  sup: 'superscript',
  mark: 'highlight',
};

/** Splits inline tokens into runs of inline nodes, with images pulled out as blocks. */
class InlineBuilder {
  readonly out: DocNode[] = [];
  private run: DocNode[] = [];
  private htmlMarks: Mark[] = [];

  private readonly wrap: (content: DocNode[]) => DocNode;

  constructor(wrap: (content: DocNode[]) => DocNode) {
    this.wrap = wrap;
  }

  private push(value: string, marks: Mark[]): void {
    if (!value) return;
    const all = cleanMarks(addMarks(marks, this.htmlMarks));
    const last = this.run[this.run.length - 1];
    if (last?.type === 'text' && marksKey(last.marks) === marksKey(all)) {
      last.text += value;
    } else {
      this.run.push(
        all.length > 0 ? { type: 'text', text: value, marks: all } : { type: 'text', text: value },
      );
    }
  }

  flush(): void {
    const run = this.run;
    this.run = [];
    const first = run[0];
    if (first?.type === 'text') first.text = (first.text ?? '').replace(/^[ \t]+/, '');
    const last = run[run.length - 1];
    if (last?.type === 'text') last.text = (last.text ?? '').replace(/[ \t]+$/, '');
    while (run[run.length - 1]?.type === 'hardBreak') run.pop();
    const content = run.filter((n) => n.type !== 'text' || n.text);
    if (content.length > 0) this.out.push(this.wrap(content));
  }

  tokens(tokens: Token[] | undefined, marks: Mark[]): void {
    for (const t of tokens ?? []) this.token(t, marks);
  }

  private token(t: Token, marks: Mark[]): void {
    switch (t.type) {
      case 'text': {
        const tt = t as Tokens.Text;
        if (tt.tokens) this.tokens(tt.tokens, marks);
        else this.push(decodeEntities(tt.text).replace(/[ \t]*\n[ \t]*/g, ' '), marks);
        return;
      }
      case 'escape':
        this.push((t as Tokens.Escape).text, marks);
        return;
      case 'strong':
        this.tokens((t as Tokens.Strong).tokens, addMarks(marks, [{ type: 'bold' }]));
        return;
      case 'em':
        this.tokens((t as Tokens.Em).tokens, addMarks(marks, [{ type: 'italic' }]));
        return;
      case 'del':
        this.tokens((t as Tokens.Del).tokens, addMarks(marks, [{ type: 'strike' }]));
        return;
      case 'codespan':
        this.push(decodeEntities((t as Tokens.Codespan).text), addMarks(marks, [{ type: 'code' }]));
        return;
      case 'br':
        this.run.push({ type: 'hardBreak' });
        return;
      case 'link': {
        const link = t as Tokens.Link;
        const href = link.href.trim();
        this.tokens(
          link.tokens,
          isSafeUrl(href) ? addMarks(marks, [{ type: 'link', attrs: { href } }]) : marks,
        );
        return;
      }
      case 'image': {
        const img = t as Tokens.Image;
        this.flush();
        if (isSafeUrl(img.href, true)) {
          const attrs: Record<string, unknown> = { src: img.href };
          if (img.text) attrs.alt = decodeEntities(img.text);
          this.out.push({ type: 'image', attrs });
        } else if (img.text) {
          this.push(decodeEntities(img.text), marks);
        }
        return;
      }
      case 'html': {
        this.html((t as Tokens.HTML).text);
        return;
      }
      case 'checkbox':
        return;
      default: {
        const generic = t as Token & { tokens?: Token[]; text?: string };
        if (generic.tokens) this.tokens(generic.tokens, marks);
        else if (generic.text) this.push(decodeEntities(generic.text), marks);
      }
    }
  }

  private html(raw: string): void {
    const m = /^<\s*(\/)?\s*([a-z][a-z0-9]*)\b[^>]*?(\/)?\s*>$/i.exec(raw.trim());
    if (!m) return;
    const name = m[2].toLowerCase();
    if (name === 'br') {
      this.run.push({ type: 'hardBreak' });
      return;
    }
    const type = HTML_MARKS[name];
    if (!type) return;
    if (m[1]) this.htmlMarks = this.htmlMarks.filter((x) => x.type !== type);
    else if (!m[3]) this.htmlMarks = addMarks(this.htmlMarks, [{ type }]);
  }
}

function inlineBlocks(tokens: Token[] | undefined, wrap: (c: DocNode[]) => DocNode): DocNode[] {
  const b = new InlineBuilder(wrap);
  b.tokens(tokens, []);
  b.flush();
  return b.out;
}

const asParagraph = (content: DocNode[]): DocNode => paragraph(...content);

/** A paragraph that is just `[name](kn-attachment:…)` is a file attachment, not a link. */
function fileAttachmentOf(tokens: Token[] | undefined): DocNode | undefined {
  const meaningful = (tokens ?? []).filter(
    (t) => !(t.type === 'text' && !(t as Tokens.Text).text.trim()),
  );
  if (meaningful.length !== 1 || meaningful[0].type !== 'link') return undefined;
  const link = meaningful[0] as Tokens.Link;
  if (!link.href.startsWith(ATTACHMENT_SCHEME) || !isSafeUrl(link.href)) return undefined;
  const attrs: Record<string, unknown> = { src: link.href };
  const filename = decodeEntities(link.text).trim();
  if (filename && filename !== 'attachment') attrs.filename = filename;
  return { type: 'fileAttachment', attrs };
}

function plainFromHtml(raw: string): string {
  return decodeEntities(raw.replace(/<[^>]*>/g, '')).trim();
}

function blockTokens(tokens: Token[], depth: number): DocNode[] {
  if (depth > MAX_NESTING) throw new RangeError('Markdown is nested too deeply');
  const out: DocNode[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case 'heading': {
        const h = t as Tokens.Heading;
        out.push(
          ...inlineBlocks(h.tokens, (content) => ({
            type: 'heading',
            attrs: { level: Math.min(6, Math.max(1, h.depth)) },
            content,
          })),
        );
        break;
      }
      case 'paragraph':
      case 'text': {
        const tokensOf = (t as Tokens.Paragraph).tokens;
        const file = fileAttachmentOf(tokensOf);
        if (file) out.push(file);
        else if (tokensOf) out.push(...inlineBlocks(tokensOf, asParagraph));
        else {
          const value = decodeEntities((t as Tokens.Text).text);
          if (value.trim()) out.push(paragraph({ type: 'text', text: value.trim() }));
        }
        break;
      }
      case 'list':
        out.push(listNode(t as Tokens.List, depth));
        break;
      case 'code': {
        const c = t as Tokens.Code;
        const node: DocNode = c.text
          ? { type: 'codeBlock', content: [{ type: 'text', text: c.text }] }
          : { type: 'codeBlock' };
        const lang = c.lang?.trim().split(/\s+/)[0];
        if (lang) node.attrs = { language: lang };
        out.push(node);
        break;
      }
      case 'blockquote': {
        const inner = blockTokens((t as Tokens.Blockquote).tokens, depth + 1);
        out.push({ type: 'blockquote', content: inner.length > 0 ? inner : [paragraph()] });
        break;
      }
      case 'hr':
        out.push({ type: 'horizontalRule' });
        break;
      case 'table':
        out.push(tableNode(t as Tokens.Table));
        break;
      case 'html': {
        const value = plainFromHtml((t as Tokens.HTML).text);
        if (value) out.push(paragraph({ type: 'text', text: value }));
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function listNode(list: Tokens.List, depth: number): DocNode {
  const isTask = list.items.some((i) => i.task);
  const items = list.items.map((item) => {
    const inner = item.tokens.filter((t) => t.type !== 'checkbox');
    let content = blockTokens(inner, depth + 1);
    if (content.length === 0) content = [paragraph()];
    else if (content[0].type !== 'paragraph') content = [paragraph(), ...content];
    return isTask
      ? ({ type: 'taskItem', attrs: { checked: !!item.checked }, content } as DocNode)
      : ({ type: 'listItem', content } as DocNode);
  });
  if (isTask) return { type: 'taskList', content: items };
  const node: DocNode = { type: list.ordered ? 'orderedList' : 'bulletList', content: items };
  if (list.ordered && typeof list.start === 'number' && list.start !== 1)
    node.attrs = { start: list.start };
  return node;
}

function tableNode(table: Tokens.Table): DocNode {
  const cell = (c: Tokens.TableCell, type: 'tableHeader' | 'tableCell'): DocNode => {
    const content = inlineBlocks(c.tokens, asParagraph);
    return { type, content: content.length > 0 ? content : [paragraph()] };
  };
  return {
    type: 'table',
    content: [
      { type: 'tableRow', content: table.header.map((c) => cell(c, 'tableHeader')) },
      ...table.rows.map(
        (row) => ({ type: 'tableRow', content: row.map((c) => cell(c, 'tableCell')) }) as DocNode,
      ),
    ],
  };
}

/** Parses Markdown into a doc. Throws if the result cannot be made valid (e.g. absurd nesting). */
export function markdownToDoc(markdown: string): Doc {
  const tokens = Lexer.lex(markdown.replace(/\r\n?/g, '\n'), { gfm: true, breaks: false });
  const blocks = blockTokens(tokens, 0);
  const doc: Doc = blocks.length > 0 ? { type: 'doc', content: blocks } : emptyDoc();
  const problem = validateDoc(doc);
  if (problem) throw new RangeError(`Markdown produced an invalid doc: ${problem}`);
  return doc;
}
