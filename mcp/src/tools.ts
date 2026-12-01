/**
 * The KittenNote MCP tools. Each handler takes a client and returns text; `runTool` turns anything
 * thrown (API errors, "not logged in") into an MCP error result the model can read and act on.
 */
import {
  ApiRequestError,
  docToMarkdown,
  type KittenNoteClient,
  markdownToDoc,
  type Note,
  type Notebook,
  type NoteSummary,
  newId,
} from '@kittennote/core';
import { z } from 'zod';

export type McpClient = Pick<
  KittenNoteClient,
  | 'search'
  | 'getNote'
  | 'listNotebooks'
  | 'listNotes'
  | 'createNote'
  | 'updateNote'
  | 'moveNote'
  | 'listTags'
>;

export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export class ToolError extends Error {}

const text = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });

export async function runTool(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return text(await fn());
  } catch (err) {
    let message: string;
    if (err instanceof ApiRequestError)
      message = `KittenNote API error (${err.status} ${err.code}): ${err.message}`;
    else message = err instanceof Error ? err.message : String(err);
    return { ...text(message), isError: true };
  }
}

/** Finds a notebook by id, or by name (case-insensitive), preferring ones the caller owns. */
export async function resolveNotebook(
  client: McpClient,
  ref: string,
  opts: { writable?: boolean } = {},
): Promise<Notebook> {
  const all = await client.listNotebooks();
  const pool = opts.writable ? all.filter((n) => n.role !== 'read') : all;
  const byId = pool.find((n) => n.id === ref);
  if (byId) return byId;
  const wanted = ref.trim().toLowerCase();
  const matches = pool.filter((n) => n.name.toLowerCase() === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const owned = matches.filter((n) => n.role === 'owner');
    if (owned.length === 1) return owned[0];
    throw new ToolError(
      `Several notebooks are called "${ref}"; use one of these ids: ${matches.map((n) => n.id).join(', ')}`,
    );
  }
  if (opts.writable && all.some((n) => n.id === ref || n.name.toLowerCase() === wanted)) {
    throw new ToolError(`Notebook "${ref}" is read-only for you`);
  }
  const names = pool.map((n) => n.name).join(', ') || '(none)';
  throw new ToolError(`No notebook "${ref}". Available: ${names}`);
}

const dateOf = (iso: string): string => iso.slice(0, 10);
const tagsOf = (tags: string[]): string => (tags.length > 0 ? ` [${tags.join(', ')}]` : '');

function summaryLine(n: NoteSummary, names: Map<string, string>, extra = ''): string {
  const nb = names.get(n.notebookId) ?? n.notebookId;
  return `- ${n.id}  ${n.title || '(untitled)'}  (${nb}, ${dateOf(n.updatedAt)})${tagsOf(n.tags)}${extra}`;
}

async function notebookNames(client: McpClient): Promise<Map<string, string>> {
  return new Map((await client.listNotebooks()).map((n) => [n.id, n.name]));
}

function noteReport(note: Note, notebookName: string | undefined): string {
  const lines = [
    `# ${note.title || '(untitled)'}`,
    '',
    `- id: ${note.id}`,
    `- notebook: ${notebookName ?? note.notebookId}`,
    `- tags: ${note.tags.length > 0 ? note.tags.join(', ') : '(none)'}`,
    `- version: ${note.version}`,
    `- created: ${note.createdAt}`,
    `- updated: ${note.updatedAt}`,
  ];
  if (note.sourceUrl) lines.push(`- source: ${note.sourceUrl}`);
  if (note.trashedAt) lines.push(`- trashed: ${note.trashedAt}`);
  lines.push('', '---', '', docToMarkdown(note.doc));
  return lines.join('\n');
}

function normaliseTags(tags: string[] | undefined): string[] {
  return [...new Set((tags ?? []).map((t) => t.trim()).filter(Boolean))];
}

function conflictNotice(copy: Note | undefined): string {
  return copy
    ? `\n\nConflict: the note changed since it was read, so the original was left untouched and your edit was saved as a conflict copy: ${copy.id} ("${copy.title}"). Review both and merge by hand.`
    : '';
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  shape: S;
  readOnly: boolean;
  handler: (args: z.infer<z.ZodObject<S>>, client: McpClient) => Promise<string>;
}

function def<S extends z.ZodRawShape>(d: ToolDef<S>): ToolDef<S> {
  return d;
}

const NOTEBOOK_HINT = 'Notebook name (case-insensitive) or id';

export const tools = [
  def({
    name: 'search_notes',
    description:
      'Full-text search across your notes (title, body and tags; all words must match). Returns note ids, titles and a highlighted snippet. Use get_note to read one.',
    readOnly: true,
    shape: {
      query: z.string().min(1).describe('Words to search for'),
      notebook: z.string().optional().describe(`Restrict to one notebook. ${NOTEBOOK_HINT}`),
      tag: z.string().optional().describe('Restrict to notes with this tag'),
      limit: z.number().int().min(1).max(200).optional().describe('Maximum results (default 20)'),
    },
    async handler({ query, notebook, tag, limit }, client) {
      const notebookId = notebook ? (await resolveNotebook(client, notebook)).id : undefined;
      const results = await client.search(query, { notebookId, tag, limit: limit ?? 20 });
      if (results.length === 0) return `No notes match "${query}".`;
      const names = await notebookNames(client);
      return [
        `${results.length} result${results.length === 1 ? '' : 's'}:`,
        ...results.map((r) =>
          summaryLine(r, names, r.highlight ? `\n    ${r.highlight.replace(/\s+/g, ' ')}` : ''),
        ),
      ].join('\n');
    },
  }),
  def({
    name: 'get_note',
    description:
      'Read one note as Markdown, with its metadata (id, notebook, tags, version). Images and files appear as kn-attachment: links.',
    readOnly: true,
    shape: { id: z.string().min(1).describe('Note id') },
    async handler({ id }, client) {
      const note = await client.getNote(id);
      const names = await notebookNames(client);
      return noteReport(note, names.get(note.notebookId));
    },
  }),
  def({
    name: 'list_notebooks',
    description: 'List the notebooks you own or have been shared, with note counts and your role.',
    readOnly: true,
    shape: {},
    async handler(_args, client) {
      const notebooks = await client.listNotebooks();
      if (notebooks.length === 0) return 'No notebooks.';
      return notebooks
        .map((n) => `- ${n.id}  ${n.name}  (${n.noteCount ?? '?'} notes, ${n.role})`)
        .join('\n');
    },
  }),
  def({
    name: 'list_notes',
    description: 'List the notes in a notebook, newest first, optionally only those with a tag.',
    readOnly: true,
    shape: {
      notebook: z.string().min(1).describe(NOTEBOOK_HINT),
      tag: z.string().optional().describe('Only notes with this tag'),
    },
    async handler({ notebook, tag }, client) {
      const nb = await resolveNotebook(client, notebook);
      const notes = await client.listNotes(nb.id, tag);
      if (notes.length === 0) return `No notes in "${nb.name}"${tag ? ` tagged "${tag}"` : ''}.`;
      const names = new Map([[nb.id, nb.name]]);
      return [
        `${notes.length} notes in "${nb.name}":`,
        ...notes.map((n) => summaryLine(n, names)),
      ].join('\n');
    },
  }),
  def({
    name: 'create_note',
    description:
      'Create a note from Markdown (headings, lists, - [ ] task lists, tables, code, links, emphasis; <u>, <sub>, <sup> and <mark> for underline, subscript, superscript and highlight).',
    readOnly: false,
    shape: {
      notebook: z.string().min(1).describe(NOTEBOOK_HINT),
      title: z.string().min(1).describe('Note title'),
      markdown: z.string().describe('Note body in Markdown'),
      tags: z.array(z.string()).optional().describe('Tags to apply'),
    },
    async handler({ notebook, title, markdown, tags }, client) {
      const nb = await resolveNotebook(client, notebook, { writable: true });
      const note = await client.createNote(nb.id, {
        id: newId(),
        title,
        doc: markdownToDoc(markdown),
        tags: normaliseTags(tags),
      });
      return `Created note ${note.id} "${note.title}" in "${nb.name}".`;
    },
  }),
  def({
    name: 'update_note',
    description:
      "Replace a note's body (markdown), title and/or tags. Omitted fields are left alone. If the note changed since it was read, the original is kept and your edit is saved as a conflict copy, which this reports. Attachments survive if their kn-attachment: links are kept in the Markdown.",
    readOnly: false,
    shape: {
      id: z.string().min(1).describe('Note id'),
      markdown: z.string().optional().describe('New body in Markdown (replaces the whole body)'),
      title: z.string().min(1).optional().describe('New title'),
      tags: z.array(z.string()).optional().describe('Replacement tag list (replaces all tags)'),
    },
    async handler({ id, markdown, title, tags }, client) {
      if (markdown === undefined && title === undefined && tags === undefined) {
        throw new ToolError('Nothing to update: give markdown, title and/or tags.');
      }
      const current = await client.getNote(id);
      const res = await client.updateNote(id, {
        baseVersion: current.version,
        ...(markdown !== undefined && { doc: markdownToDoc(markdown) }),
        ...(title !== undefined && { title }),
        ...(tags !== undefined && { tags: normaliseTags(tags) }),
      });
      return `Updated note ${res.note.id} "${res.note.title}" (version ${res.note.version}).${conflictNotice(res.conflictCopy)}`;
    },
  }),
  def({
    name: 'tag_note',
    description: 'Add and/or remove tags on a note without touching its body.',
    readOnly: false,
    shape: {
      id: z.string().min(1).describe('Note id'),
      add: z.array(z.string()).optional().describe('Tags to add'),
      remove: z.array(z.string()).optional().describe('Tags to remove (case-insensitive)'),
    },
    async handler({ id, add, remove }, client) {
      const toAdd = normaliseTags(add);
      const toRemove = new Set(normaliseTags(remove).map((t) => t.toLowerCase()));
      if (toAdd.length === 0 && toRemove.size === 0)
        throw new ToolError('Give tags to add and/or remove.');
      const current = await client.getNote(id);
      const kept = current.tags.filter((t) => !toRemove.has(t.toLowerCase()));
      const have = new Set(kept.map((t) => t.toLowerCase()));
      const next = [...kept, ...toAdd.filter((t) => !have.has(t.toLowerCase()))];
      if (next.length === current.tags.length && next.every((t, i) => t === current.tags[i])) {
        return `Tags unchanged on ${id}:${tagsOf(current.tags) || ' (none)'}`;
      }
      const res = await client.updateNote(id, { baseVersion: current.version, tags: next });
      return `Tags on ${id} are now:${tagsOf(res.note.tags) || ' (none)'}${conflictNotice(res.conflictCopy)}`;
    },
  }),
  def({
    name: 'move_note',
    description: 'Move a note to another notebook (the note keeps its id).',
    readOnly: false,
    shape: {
      id: z.string().min(1).describe('Note id'),
      notebook: z.string().min(1).describe(`Destination. ${NOTEBOOK_HINT}`),
    },
    async handler({ id, notebook }, client) {
      const nb = await resolveNotebook(client, notebook, { writable: true });
      const note = await client.moveNote(id, { notebookId: nb.id });
      return `Moved note ${note.id} "${note.title}" to "${nb.name}".`;
    },
  }),
  def({
    name: 'list_tags',
    description: 'List every tag in use across your notes, with counts.',
    readOnly: true,
    shape: {},
    async handler(_args, client) {
      const tags = await client.listTags();
      if (tags.length === 0) return 'No tags.';
      return tags.map((t) => `- ${t.name} (${t.count})`).join('\n');
    },
  }),
];
