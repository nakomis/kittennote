/**
 * ENML (Evernote's XHTML dialect) → TipTap doc.
 *
 * Pure JS (htmlparser2), no DOM, so it runs in a Web Worker and in Node.
 *
 * The converter keeps two things per block container: the finished `blocks`, and the `run` of
 * inline nodes that has not yet become a paragraph. A block element flushes the run, converts
 * its own children into a fresh sink, then appends the result. That is what makes Evernote's
 * "every line is a <div>" and sloppy nested divs come out as flat paragraphs.
 *
 * Images are emitted as block-level nodes: an <en-media> in the middle of a line splits the line.
 */
import { Parser } from 'htmlparser2';
import {
  ATTACHMENT_SCHEME,
  type Doc,
  type DocNode,
  emptyDoc,
  isSafeUrl,
  type Mark,
  paragraph,
  text,
} from './doc';
import type { EnexResource } from './enex';
import { addMarks, cleanMarks, marksKey } from './marks';

export const ENCRYPTED_PLACEHOLDER = '[Encrypted content — not imported]';
const MISSING_PLACEHOLDER = '[Attachment missing from export]';

/** Hard cap on element nesting; beyond this the ENML is treated as unparseable (stack safety). */
const MAX_ELEMENT_DEPTH = 1000;
/** Containers (lists, quotes, table cells) nested deeper than this are flattened. */
const MAX_CONTAINER_DEPTH = 10;

interface El {
  kind: 'el';
  name: string;
  attrs: Record<string, string>;
  children: N[];
}
interface Tx {
  kind: 'text';
  text: string;
}
type N = El | Tx;

export interface EnmlResult {
  doc: Doc;
  warnings: string[];
  /** MD5 hashes of the resources an <en-media> actually referenced. */
  usedHashes: Set<string>;
}

function parseTree(enml: string): El {
  const root: El = { kind: 'el', name: '#root', attrs: {}, children: [] };
  const stack: El[] = [root];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (stack.length > MAX_ELEMENT_DEPTH) throw new Error('ENML is nested too deeply');
        const el: El = { kind: 'el', name, attrs: { ...attrs }, children: [] };
        stack[stack.length - 1].children.push(el);
        stack.push(el);
      },
      ontext(data) {
        const kids = stack[stack.length - 1].children;
        const last = kids[kids.length - 1];
        if (last?.kind === 'text') last.text += data;
        else kids.push({ kind: 'text', text: data });
      },
      onclosetag() {
        if (stack.length > 1) stack.pop();
      },
    },
    { xmlMode: false, recognizeSelfClosing: true, decodeEntities: true },
  );
  parser.write(enml);
  parser.end();
  return root;
}

export function parseStyle(style: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!style) return out;
  for (const decl of style.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const key = decl.slice(0, i).trim().toLowerCase();
    if (key)
      out[key] = decl
        .slice(i + 1)
        .trim()
        .toLowerCase();
  }
  return out;
}

const NO_HIGHLIGHT = new Set([
  '',
  'transparent',
  'inherit',
  'initial',
  'unset',
  'none',
  'white',
  '#fff',
  '#ffffff',
  'rgb(255, 255, 255)',
  'rgb(255,255,255)',
]);

function styleMarks(style: Record<string, string>): Mark[] {
  const marks: Mark[] = [];
  const weight = style['font-weight'];
  if (weight && (weight === 'bold' || weight === 'bolder' || Number.parseInt(weight, 10) >= 600))
    marks.push({ type: 'bold' });
  if (style['font-style'] === 'italic' || style['font-style'] === 'oblique')
    marks.push({ type: 'italic' });
  const deco = `${style['text-decoration'] ?? ''} ${style['text-decoration-line'] ?? ''}`;
  if (deco.includes('underline')) marks.push({ type: 'underline' });
  if (deco.includes('line-through')) marks.push({ type: 'strike' });
  const align = style['vertical-align'];
  if (align === 'sub') marks.push({ type: 'subscript' });
  if (align === 'super') marks.push({ type: 'superscript' });
  const bg = style['background-color'];
  if (style['-evernote-highlight'] === 'true' || (bg !== undefined && !NO_HIGHLIGHT.has(bg))) {
    marks.push(
      bg && !NO_HIGHLIGHT.has(bg)
        ? { type: 'highlight', attrs: { color: bg } }
        : { type: 'highlight' },
    );
  }
  return marks;
}

function tagMarks(el: El): Mark[] {
  switch (el.name) {
    case 'b':
    case 'strong':
      return [{ type: 'bold' }];
    case 'i':
    case 'em':
      return [{ type: 'italic' }];
    case 'u':
    case 'ins':
      return [{ type: 'underline' }];
    case 's':
    case 'strike':
    case 'del':
      return [{ type: 'strike' }];
    case 'code':
    case 'tt':
    case 'kbd':
    case 'samp':
      return [{ type: 'code' }];
    case 'sub':
      return [{ type: 'subscript' }];
    case 'sup':
      return [{ type: 'superscript' }];
    case 'mark':
      return [{ type: 'highlight' }];
    case 'a': {
      const href = el.attrs.href?.trim();
      return href && isSafeUrl(href) ? [{ type: 'link', attrs: { href } }] : [];
    }
    default:
      return [];
  }
}

const SKIPPED = new Set([
  'script',
  'style',
  'head',
  'title',
  'meta',
  'link',
  'noscript',
  'template',
]);
const GENERIC_BLOCKS = new Set([
  'p',
  'center',
  'section',
  'article',
  'header',
  'footer',
  'nav',
  'aside',
  'main',
  'figure',
  'figcaption',
  'address',
  'dl',
  'dt',
  'dd',
  'form',
  'fieldset',
  'details',
  'summary',
  'li',
  'caption',
]);

interface Ctx {
  marks: Mark[];
  depth: number;
}

/** Collects the blocks and pending inline run of one container. */
class Sink {
  blocks: DocNode[] = [];
  run: DocNode[] = [];
  pendingTodo: boolean | undefined;

  private readonly headingLevel?: number;

  constructor(headingLevel?: number) {
    this.headingLevel = headingLevel;
  }

  addText(value: string, marks: Mark[]): void {
    this.run.push(marks.length > 0 ? { type: 'text', text: value, marks } : text(value));
  }

  flush(): void {
    const run = this.run;
    const todo = this.pendingTodo;
    this.run = [];
    this.pendingTodo = undefined;
    const { content, blank } = normaliseRun(run);
    if (content.length === 0 && !blank && todo === undefined) return;
    if (todo !== undefined) {
      this.blocks.push({
        type: 'taskItem',
        attrs: { checked: todo },
        content: [content.length > 0 ? paragraph(...content) : paragraph()],
      });
    } else if (this.headingLevel !== undefined) {
      this.blocks.push(
        content.length > 0
          ? { type: 'heading', attrs: { level: this.headingLevel }, content }
          : { type: 'heading', attrs: { level: this.headingLevel } },
      );
    } else {
      this.blocks.push(content.length > 0 ? paragraph(...content) : paragraph());
    }
  }

  /** Flushes and returns the raw blocks (task items not yet grouped). */
  drain(): DocNode[] {
    this.flush();
    return this.blocks;
  }
}

const WS = /[ \t\r\n\f]+/g;

function trimEndSpace(out: DocNode[]): void {
  for (;;) {
    const last = out[out.length - 1];
    if (last?.type !== 'text' || !last.text?.endsWith(' ')) return;
    const trimmed = last.text.slice(0, -1);
    if (trimmed) {
      last.text = trimmed;
      return;
    }
    out.pop();
  }
}

/** Collapses HTML whitespace across adjacent text nodes, merges equal-mark runs, trims line ends. */
function normaliseRun(run: DocNode[]): { content: DocNode[]; blank: boolean } {
  const out: DocNode[] = [];
  let atLineStart = true;
  let sawBreak = false;
  for (const n of run) {
    if (n.type === 'hardBreak') {
      sawBreak = true;
      trimEndSpace(out);
      out.push(n);
      atLineStart = true;
      continue;
    }
    let v = (n.text ?? '').replace(WS, ' ');
    const last = out[out.length - 1];
    if (atLineStart || (last?.type === 'text' && last.text?.endsWith(' '))) v = v.replace(/^ /, '');
    if (!v) continue;
    atLineStart = false;
    if (last?.type === 'text' && marksKey(last.marks) === marksKey(n.marks)) {
      last.text += v;
    } else {
      const node: DocNode = { type: 'text', text: v };
      if (n.marks && n.marks.length > 0) node.marks = cleanMarks(n.marks);
      out.push(node);
    }
  }
  trimEndSpace(out);
  while (out[out.length - 1]?.type === 'hardBreak') {
    out.pop();
    trimEndSpace(out);
  }
  if (out.length > 0 && out.every((n) => n.type === 'text' && /^[\s ]*$/.test(n.text ?? ''))) {
    return { content: [], blank: true };
  }
  return { content: out, blank: out.length === 0 && sawBreak };
}

/** Merges consecutive bare taskItems (from <en-todo>) into taskLists. */
function groupTasks(blocks: DocNode[]): DocNode[] {
  const out: DocNode[] = [];
  let current: DocNode[] | undefined;
  for (const b of blocks) {
    if (b.type !== 'taskItem') {
      current = undefined;
      out.push(b);
      continue;
    }
    if (!current) {
      current = [];
      out.push({ type: 'taskList', content: current });
    }
    current.push(b);
  }
  return out;
}

function intAttr(value: string | undefined): number | undefined {
  return value && /^\d+$/.test(value.trim()) ? Number.parseInt(value, 10) : undefined;
}

/** The doc node for a resource: an image for image/* mime types, a file chip otherwise. */
export function resourceNode(
  res: Pick<EnexResource, 'sha256' | 'mime' | 'filename' | 'width' | 'height' | 'bytes'>,
  width?: number,
  height?: number,
): DocNode {
  const src = `${ATTACHMENT_SCHEME}${res.sha256}`;
  if (res.mime.toLowerCase().startsWith('image/')) {
    const attrs: Record<string, unknown> = { src };
    if (res.filename) {
      attrs.alt = res.filename;
      attrs.filename = res.filename;
    }
    const w = width ?? res.width;
    const h = height ?? res.height;
    if (w) attrs.width = w;
    if (h) attrs.height = h;
    return { type: 'image', attrs };
  }
  const attrs: Record<string, unknown> = { src, mime: res.mime, size: res.bytes.byteLength };
  if (res.filename) attrs.filename = res.filename;
  return { type: 'fileAttachment', attrs };
}

class Converter {
  readonly warnings: string[] = [];
  readonly usedHashes = new Set<string>();

  private readonly resources: ReadonlyMap<string, EnexResource>;

  constructor(resources: ReadonlyMap<string, EnexResource>) {
    this.resources = resources;
  }

  convert(root: El): Doc {
    let body: El = root;
    const find = (el: El): El | undefined => {
      for (const c of el.children) {
        if (c.kind !== 'el') continue;
        if (c.name === 'en-note') return c;
        const inner = find(c);
        if (inner) return inner;
      }
      return undefined;
    };
    const note = find(root);
    if (note) body = note;
    else if (root.children.some((c) => c.kind === 'el'))
      this.warnings.push('ENML has no <en-note> root; converted the whole document');
    const sink = new Sink();
    this.walkChildren(body, { marks: [], depth: 0 }, sink);
    const blocks = groupTasks(sink.drain());
    return blocks.length > 0 ? { type: 'doc', content: blocks } : emptyDoc();
  }

  private walkChildren(el: El, ctx: Ctx, sink: Sink): void {
    for (const child of el.children) this.walk(child, ctx, sink);
  }

  /** Converts a container's children to finished blocks (task items grouped). */
  private container(children: N[], ctx: Ctx, headingLevel?: number): DocNode[] {
    const sink = new Sink(headingLevel);
    for (const child of children) this.walk(child, ctx, sink);
    return groupTasks(sink.drain());
  }

  private walk(node: N, ctx: Ctx, sink: Sink): void {
    if (node.kind === 'text') {
      if (node.text) sink.addText(node.text, ctx.marks);
      return;
    }
    const el = node;
    const name = el.name;
    if (SKIPPED.has(name)) return;
    const style = parseStyle(el.attrs.style);

    switch (name) {
      case 'br':
        sink.run.push({ type: 'hardBreak' });
        return;
      case 'hr':
        sink.flush();
        sink.blocks.push({ type: 'horizontalRule' });
        return;
      case 'en-media':
        sink.flush();
        sink.blocks.push(this.media(el));
        return;
      case 'en-todo':
        sink.flush();
        sink.pendingTodo = el.attrs.checked === 'true';
        return;
      case 'en-crypt':
        sink.flush();
        sink.blocks.push(paragraph(text(ENCRYPTED_PLACEHOLDER)));
        this.warnings.push('Encrypted content (en-crypt) was not imported');
        return;
      case 'img': {
        sink.flush();
        const src = el.attrs.src?.trim();
        if (src && isSafeUrl(src, true)) {
          const attrs: Record<string, unknown> = { src };
          if (el.attrs.alt) attrs.alt = el.attrs.alt;
          const w = intAttr(el.attrs.width);
          const h = intAttr(el.attrs.height);
          if (w) attrs.width = w;
          if (h) attrs.height = h;
          sink.blocks.push({ type: 'image', attrs });
        } else {
          this.warnings.push('Dropped an <img> with an unsafe or missing src');
        }
        return;
      }
      default:
        break;
    }

    const marks = addMarks(ctx.marks, [...tagMarks(el), ...styleMarks(style)]);
    const inner: Ctx = { marks, depth: ctx.depth };
    const nest: Ctx = { marks, depth: ctx.depth + 1 };

    if (name === 'div' && style['--en-codeblock'] === 'true') {
      sink.flush();
      sink.blocks.push(codeBlock(codeText(el.children)));
      return;
    }
    if (name === 'pre') {
      sink.flush();
      sink.blocks.push(codeBlock(codeText(el.children).replace(/^\n/, '')));
      return;
    }
    if (/^h[1-6]$/.test(name)) {
      sink.flush();
      sink.blocks.push(...this.container(el.children, inner, Number.parseInt(name.slice(1), 10)));
      return;
    }
    if (name === 'div' || GENERIC_BLOCKS.has(name)) {
      sink.flush();
      sink.blocks.push(...this.blockChildren(el, inner));
      return;
    }
    if (name === 'ul' || name === 'ol') {
      if (ctx.depth >= MAX_CONTAINER_DEPTH) {
        this.walkChildren(el, inner, sink);
        return;
      }
      sink.flush();
      const list = this.list(el, nest, style);
      if (list) sink.blocks.push(list);
      return;
    }
    if (name === 'blockquote') {
      if (ctx.depth >= MAX_CONTAINER_DEPTH) {
        this.walkChildren(el, inner, sink);
        return;
      }
      sink.flush();
      const content = this.container(el.children, nest);
      sink.blocks.push({
        type: 'blockquote',
        content: content.length > 0 ? content : [paragraph()],
      });
      return;
    }
    if (name === 'table') {
      if (ctx.depth >= MAX_CONTAINER_DEPTH) {
        this.walkChildren(el, inner, sink);
        return;
      }
      sink.flush();
      const table = this.table(el, nest);
      if (table) sink.blocks.push(table);
      return;
    }
    // Inline element or unknown tag: unwrap, carrying any marks it implies.
    this.walkChildren(el, inner, sink);
  }

  /** A generic block: its children become paragraphs/blocks of their own. */
  private blockChildren(el: El, ctx: Ctx): DocNode[] {
    const sink = new Sink();
    this.walkChildren(el, ctx, sink);
    return sink.drain();
  }

  private media(el: El): DocNode {
    const hash = el.attrs.hash?.trim().toLowerCase() ?? '';
    const res = this.resources.get(hash);
    if (!res) {
      this.warnings.push('An <en-media> referenced a resource missing from the export');
      return paragraph(text(MISSING_PLACEHOLDER));
    }
    this.usedHashes.add(hash);
    return resourceNode(res, intAttr(el.attrs.width), intAttr(el.attrs.height));
  }

  private item(children: N[], ctx: Ctx): { todo: boolean; checked: boolean; content: DocNode[] } {
    const sink = new Sink();
    for (const child of children) this.walk(child, ctx, sink);
    const raw = sink.drain();
    let todo = false;
    let checked = false;
    let blocks: DocNode[];
    if (raw[0]?.type === 'taskItem' && raw.filter((b) => b.type === 'taskItem').length === 1) {
      todo = true;
      checked = raw[0].attrs?.checked === true;
      blocks = [...(raw[0].content ?? []), ...raw.slice(1)];
    } else {
      blocks = groupTasks(raw);
    }
    if (blocks.length === 0) blocks = [paragraph()];
    else if (blocks[0].type !== 'paragraph') blocks = [paragraph(), ...blocks];
    return { todo, checked, content: blocks };
  }

  private list(el: El, ctx: Ctx, style: Record<string, string>): DocNode | undefined {
    const ordered = el.name === 'ol';
    const items: { todo: boolean; checked: boolean; content: DocNode[] }[] = [];
    for (const child of el.children) {
      if (child.kind === 'text') {
        if (child.text.trim()) items.push(this.item([child], ctx));
        continue;
      }
      if (child.name === 'li') {
        const childStyle = parseStyle(child.attrs.style);
        const it = this.item(child.children, ctx);
        if (childStyle['--en-todo'] === 'true' || childStyle['--en-checked'] !== undefined)
          it.todo = true;
        if (childStyle['--en-checked'] === 'true') it.checked = true;
        items.push(it);
      } else if (child.name === 'ul' || child.name === 'ol') {
        // A list nested directly in a list: attach it to the previous item.
        const nested = this.list(
          child,
          { ...ctx, depth: ctx.depth + 1 },
          parseStyle(child.attrs.style),
        );
        if (!nested) continue;
        if (items.length === 0) items.push({ todo: false, checked: false, content: [paragraph()] });
        items[items.length - 1].content.push(nested);
      } else if (!SKIPPED.has(child.name)) {
        items.push(this.item([child], ctx));
      }
    }
    if (items.length === 0) return undefined;
    const isTask = style['--en-todo'] === 'true' || items.some((i) => i.todo);
    if (isTask) {
      return {
        type: 'taskList',
        content: items.map((i) => ({
          type: 'taskItem',
          attrs: { checked: i.checked },
          content: i.content,
        })),
      };
    }
    const list: DocNode = {
      type: ordered ? 'orderedList' : 'bulletList',
      content: items.map((i) => ({ type: 'listItem', content: i.content })),
    };
    const start = ordered ? intAttr(el.attrs.start) : undefined;
    if (start !== undefined && start !== 1) list.attrs = { start };
    return list;
  }

  private table(el: El, ctx: Ctx): DocNode | undefined {
    const rows: El[] = [];
    const collect = (parent: El): void => {
      for (const c of parent.children) {
        if (c.kind !== 'el') continue;
        if (c.name === 'tr') rows.push(c);
        else if (c.name === 'thead' || c.name === 'tbody' || c.name === 'tfoot') collect(c);
      }
    };
    collect(el);
    const rowNodes: DocNode[] = [];
    for (const tr of rows) {
      const cells: DocNode[] = [];
      for (const td of tr.children) {
        if (td.kind !== 'el' || (td.name !== 'td' && td.name !== 'th')) continue;
        const content = this.container(td.children, ctx);
        const cell: DocNode = {
          type: td.name === 'th' ? 'tableHeader' : 'tableCell',
          content: content.length > 0 ? content : [paragraph()],
        };
        const attrs: Record<string, unknown> = {};
        const colspan = intAttr(td.attrs.colspan);
        const rowspan = intAttr(td.attrs.rowspan);
        if (colspan && colspan > 1) attrs.colspan = colspan;
        if (rowspan && rowspan > 1) attrs.rowspan = rowspan;
        if (Object.keys(attrs).length > 0) cell.attrs = attrs;
        cells.push(cell);
      }
      if (cells.length > 0) rowNodes.push({ type: 'tableRow', content: cells });
    }
    return rowNodes.length > 0 ? { type: 'table', content: rowNodes } : undefined;
  }
}

function codeBlock(value: string): DocNode {
  return value ? { type: 'codeBlock', content: [text(value)] } : { type: 'codeBlock' };
}

/** Raw text of a code container: <br> and block children (the lines) become newlines. */
function codeText(nodes: N[]): string {
  const out: string[] = [];
  let atLineStart = true;
  const emit = (s: string): void => {
    if (!s) return;
    out.push(s);
    atLineStart = s.endsWith('\n');
  };
  const walkNodes = (list: N[]): void => {
    const hasBlockKids = list.some((c) => c.kind === 'el' && (c.name === 'div' || c.name === 'p'));
    for (const n of list) {
      if (n.kind === 'text') {
        if (hasBlockKids && !n.text.trim()) continue;
        emit(n.text.replace(/\r\n?/g, '\n').replace(/ /g, ' '));
      } else if (n.name === 'br') {
        emit('\n');
      } else if (SKIPPED.has(n.name)) {
      } else if (n.name === 'div' || n.name === 'p') {
        walkNodes(n.children);
        if (!atLineStart) emit('\n');
      } else {
        walkNodes(n.children);
      }
    }
  };
  walkNodes(nodes);
  return out.join('').replace(/\n+$/, '');
}

/** Converts ENML to a doc. Throws if the markup is unusable; callers fall back to plain text. */
export function enmlToDoc(
  enml: string,
  resourcesByMd5: ReadonlyMap<string, EnexResource> = new Map(),
): EnmlResult {
  const root = parseTree(enml);
  const converter = new Converter(resourcesByMd5);
  const doc = converter.convert(root);
  return { doc, warnings: converter.warnings, usedHashes: converter.usedHashes };
}

/** Text content of ENML with the markup stripped, one line per block. Never throws. */
export function enmlToPlainText(enml: string): string {
  const out: string[] = [];
  const BREAKING = new Set(['div', 'p', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  try {
    let skip = 0;
    const parser = new Parser(
      {
        onopentag(name) {
          if (SKIPPED.has(name) || name === 'en-crypt') skip++;
        },
        onclosetag(name) {
          if (SKIPPED.has(name) || name === 'en-crypt') skip = Math.max(0, skip - 1);
          if (BREAKING.has(name)) out.push('\n');
        },
        ontext(data) {
          if (skip === 0) out.push(data);
        },
      },
      { xmlMode: false, recognizeSelfClosing: true, decodeEntities: true },
    );
    parser.write(enml);
    parser.end();
  } catch {
    return enml.replace(/<[^>]*>/g, ' ').trim();
  }
  return out
    .join('')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
