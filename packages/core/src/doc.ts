/**
 * The canonical note body: a TipTap/ProseMirror JSON document.
 *
 * Node and mark names are TipTap's StarterKit names plus the extensions the
 * web editor enables (taskList/taskItem, table*, image, link, highlight,
 * underline). Anything that produces a Doc — the ENML importer, the MCP's
 * Markdown converter, the share extension — must stay within this vocabulary,
 * or the editor will drop the unknown nodes on the next save.
 *
 * Images and files point at attachments with `kn-attachment:<sha256>` URLs;
 * clients swap these for presigned URLs when rendering.
 */

export const ATTACHMENT_SCHEME = 'kn-attachment:';

export type MarkType =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strike'
  | 'code'
  | 'highlight'
  | 'link'
  | 'subscript'
  | 'superscript';

export interface Mark {
  type: MarkType;
  attrs?: Record<string, unknown>;
}

export type NodeType =
  | 'doc'
  | 'paragraph'
  | 'text'
  | 'heading'
  | 'bulletList'
  | 'orderedList'
  | 'listItem'
  | 'taskList'
  | 'taskItem'
  | 'blockquote'
  | 'codeBlock'
  | 'horizontalRule'
  | 'hardBreak'
  | 'image'
  | 'fileAttachment'
  | 'table'
  | 'tableRow'
  | 'tableHeader'
  | 'tableCell';

export interface DocNode {
  type: NodeType;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  marks?: Mark[];
  text?: string;
}

export interface Doc extends DocNode {
  type: 'doc';
  content: DocNode[];
}

export function emptyDoc(): Doc {
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}

export function text(value: string, marks?: Mark[]): DocNode {
  return marks && marks.length > 0
    ? { type: 'text', text: value, marks }
    : { type: 'text', text: value };
}

export function paragraph(...content: DocNode[]): DocNode {
  return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
}

/** A doc from plain text: one paragraph per line. */
export function docFromPlainText(value: string): Doc {
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  return {
    type: 'doc',
    content: lines.map((line) => (line.length > 0 ? paragraph(text(line)) : paragraph())),
  };
}

const BLOCK_TYPES = new Set<NodeType>([
  'paragraph',
  'heading',
  'listItem',
  'taskItem',
  'blockquote',
  'codeBlock',
  'tableRow',
  'horizontalRule',
]);

/**
 * Flattens a doc to plain text for search and snippets: blocks on their own
 * lines, table cells separated by tabs, image/file nodes by their filename.
 */
export function plainTextOf(doc: DocNode): string {
  const out: string[] = [];
  const walk = (node: DocNode): void => {
    switch (node.type) {
      case 'text':
        out.push(node.text ?? '');
        return;
      case 'hardBreak':
        out.push('\n');
        return;
      case 'image':
      case 'fileAttachment': {
        const name = (node.attrs?.filename ?? node.attrs?.alt ?? node.attrs?.title) as
          | string
          | undefined;
        if (name) out.push(name);
        return;
      }
      case 'tableCell':
      case 'tableHeader':
        for (const child of node.content ?? []) walk(child);
        out.push('\t');
        return;
      default:
        break;
    }
    if (node.type === 'taskItem') out.push(node.attrs?.checked ? '[x] ' : '[ ] ');
    for (const child of node.content ?? []) walk(child);
    if (BLOCK_TYPES.has(node.type)) out.push('\n');
  };
  walk(doc);
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function snippetOf(plain: string, length = 200): string {
  const flat = plain.replace(/\s+/g, ' ').trim();
  return flat.length <= length ? flat : `${flat.slice(0, length - 1).trimEnd()}…`;
}

/** Every attachment id a doc references, in document order, without duplicates. */
export function attachmentIdsOf(doc: DocNode): string[] {
  const ids: string[] = [];
  const walk = (node: DocNode): void => {
    const src = (node.attrs?.src ?? node.attrs?.href) as string | undefined;
    if (
      (node.type === 'image' || node.type === 'fileAttachment') &&
      src?.startsWith(ATTACHMENT_SCHEME)
    ) {
      const id = src.slice(ATTACHMENT_SCHEME.length);
      if (!ids.includes(id)) ids.push(id);
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return ids;
}

const ALLOWED_NODES = new Set<string>([
  'doc',
  'paragraph',
  'text',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'hardBreak',
  'image',
  'fileAttachment',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
]);

const ALLOWED_MARKS = new Set<string>([
  'bold',
  'italic',
  'underline',
  'strike',
  'code',
  'highlight',
  'link',
  'subscript',
  'superscript',
]);

/**
 * Structural validation for docs arriving at the API. Returns an error message,
 * or undefined when the doc is acceptable. Rejects unknown node/mark types and
 * `javascript:` links so nothing stored can script the web app.
 */
export function validateDoc(value: unknown, maxDepth = 64): string | undefined {
  if (!value || typeof value !== 'object') return 'doc must be an object';
  if ((value as DocNode).type !== 'doc') return 'doc.type must be "doc"';
  const check = (node: unknown, depth: number): string | undefined => {
    if (depth > maxDepth) return 'doc is nested too deeply';
    if (!node || typeof node !== 'object') return 'node must be an object';
    const n = node as DocNode;
    if (typeof n.type !== 'string' || !ALLOWED_NODES.has(n.type))
      return `unknown node type "${String(n.type)}"`;
    if (n.type === 'text' && typeof n.text !== 'string') return 'text node without text';
    for (const mark of n.marks ?? []) {
      if (!mark || !ALLOWED_MARKS.has(mark.type))
        return `unknown mark type "${String(mark?.type)}"`;
      if (mark.type === 'link' && !isSafeUrl(mark.attrs?.href)) return 'unsafe link href';
    }
    if (n.type === 'image' && !isSafeUrl(n.attrs?.src, true)) return 'unsafe image src';
    if (n.content !== undefined) {
      if (!Array.isArray(n.content)) return 'content must be an array';
      for (const child of n.content) {
        const err = check(child, depth + 1);
        if (err) return err;
      }
    }
    return undefined;
  };
  return check(value, 0);
}

export function isSafeUrl(value: unknown, allowData = false): boolean {
  if (typeof value !== 'string') return false;
  if (value.startsWith(ATTACHMENT_SCHEME)) return /^kn-attachment:[0-9a-f]{64}$/.test(value);
  if (allowData && value.startsWith('data:image/')) return true;
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:', 'tel:', 'evernote:'].includes(url.protocol);
  } catch {
    // Relative URLs and fragments are harmless.
    return !/^\s*[a-z][a-z0-9+.-]*:/i.test(value);
  }
}
