/**
 * Evernote ENEX import. The signatures here are the contract the web upload page and the CLI
 * build against.
 *
 * The envelope is read with htmlparser2 in XML mode (streaming callbacks, so tens of megabytes
 * are linear time); each note's ENML is then converted by enml.ts. Pure JS plus WebCrypto, so it
 * runs in a Web Worker as well as Node.
 */
import { Parser } from 'htmlparser2';
import { base64ToBytes, md5Hex } from './bytes';
import { sha256Hex } from './client';
import { type Doc, docFromPlainText, emptyDoc, isSafeUrl, validateDoc } from './doc';
import { enmlToDoc, enmlToPlainText, resourceNode } from './enml';

export interface EnexResource {
  /** Lowercase hex MD5 of the bytes — what <en-media hash="…"> refers to. */
  md5: string;
  /** Lowercase hex SHA-256 of the bytes — the KittenNote attachment id. */
  sha256: string;
  mime: string;
  filename?: string;
  width?: number;
  height?: number;
  bytes: Uint8Array;
}

export interface EnexNote {
  title: string;
  /** TipTap doc, with en-media replaced by `kn-attachment:<sha256>` image/fileAttachment nodes. */
  doc: Doc;
  tags: string[];
  createdAt?: string;
  updatedAt?: string;
  sourceUrl?: string;
  resources: EnexResource[];
  /** Non-fatal problems (e.g. unparseable ENML fell back to plain text). */
  warnings: string[];
}

export interface EnexParseResult {
  notes: EnexNote[];
  /** Notes that could not be parsed at all, by title where known. */
  errors: { title?: string; message: string }[];
}

interface RawResource {
  data: string[];
  mime: string[];
  width: string[];
  height: string[];
  filename: string[];
}

interface RawNote {
  title: string[];
  created: string[];
  updated: string[];
  tags: string[];
  content: string[];
  sourceUrl: string[];
  resources: RawResource[];
}

const LEAF_KEYS: Record<string, string> = {
  'note/title': 'title',
  'note/created': 'created',
  'note/updated': 'updated',
  'note/tag': 'tag',
  'note/content': 'content',
  'note-attributes/source-url': 'source-url',
  'resource/data': 'data',
  'resource/mime': 'mime',
  'resource/width': 'width',
  'resource/height': 'height',
  'resource-attributes/file-name': 'file-name',
};

/** `20240103T125308Z` (or an ISO string) → ISO-8601 UTC, or undefined if it is not a real date. */
export function parseEvernoteDate(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v);
  let ms = Number.NaN;
  if (m) ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  else if (/^\d{4}-\d{2}-\d{2}/.test(v)) ms = Date.parse(v);
  if (Number.isNaN(ms)) return undefined;
  const iso = new Date(ms).toISOString();
  // Reject overflowed fields such as month 13 that Date.UTC silently rolled over.
  if (m && iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) !== `${m[1]}${m[2]}${m[3]}`)
    return undefined;
  return iso;
}

interface Envelope {
  notes: RawNote[];
  errors: { title?: string; message: string }[];
  sawExport: boolean;
}

/** Streams the ENEX envelope into raw notes. Never throws on malformed XML. */
function readEnvelope(xml: string): Envelope {
  const env: Envelope = { notes: [], errors: [], sawExport: false };
  const path: string[] = [];
  let note: RawNote | undefined;
  let res: RawResource | undefined;
  let key: string | undefined;
  let buf: string[] = [];

  const parser = new Parser(
    {
      onopentag(name) {
        const parent = path[path.length - 1];
        path.push(name);
        if (name === 'en-export') env.sawExport = true;
        else if (name === 'note' && !note) {
          note = {
            title: [],
            created: [],
            updated: [],
            tags: [],
            content: [],
            sourceUrl: [],
            resources: [],
          };
        } else if (name === 'resource' && note) {
          res = { data: [], mime: [], width: [], height: [], filename: [] };
        }
        const leaf = note ? LEAF_KEYS[`${parent}/${name}`] : undefined;
        if (leaf && (parent !== 'resource' || res)) {
          key = leaf;
          buf = [];
        } else {
          key = undefined;
        }
      },
      ontext(data) {
        if (key !== undefined) buf.push(data);
      },
      onclosetag(name, isImplied) {
        path.pop();
        if (key !== undefined && note) {
          const value = buf.join('');
          buf = [];
          switch (key) {
            case 'title':
              note.title.push(value);
              break;
            case 'created':
              note.created.push(value);
              break;
            case 'updated':
              note.updated.push(value);
              break;
            case 'tag':
              note.tags.push(value);
              break;
            case 'content':
              note.content.push(value);
              break;
            case 'source-url':
              note.sourceUrl.push(value);
              break;
            case 'data':
              res?.data.push(value);
              break;
            case 'mime':
              res?.mime.push(value);
              break;
            case 'width':
              res?.width.push(value);
              break;
            case 'height':
              res?.height.push(value);
              break;
            case 'file-name':
              res?.filename.push(value);
              break;
          }
          key = undefined;
        }
        if (name === 'resource' && res && note) {
          note.resources.push(res);
          res = undefined;
        } else if (name === 'note' && note) {
          if (isImplied) {
            env.errors.push({
              title: note.title.join('').trim() || undefined,
              message: 'Note is not terminated (the file looks truncated)',
            });
          } else {
            env.notes.push(note);
          }
          note = undefined;
          res = undefined;
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml);
  parser.end();
  return env;
}

function positiveInt(parts: string[]): number | undefined {
  const v = parts.join('').trim();
  return /^\d+$/.test(v) && Number.parseInt(v, 10) > 0 ? Number.parseInt(v, 10) : undefined;
}

async function buildNote(raw: RawNote): Promise<EnexNote> {
  const warnings: string[] = [];
  const title = raw.title.join('').trim() || 'Untitled';

  const createdRaw = raw.created.join('').trim();
  const updatedRaw = raw.updated.join('').trim();
  const createdAt = parseEvernoteDate(createdRaw);
  const updatedAt = parseEvernoteDate(updatedRaw);
  if (createdRaw && !createdAt) warnings.push('Unparseable created date ignored');
  if (updatedRaw && !updatedAt) warnings.push('Unparseable updated date ignored');

  const tags = [...new Set(raw.tags.map((t) => t.trim()).filter(Boolean))];
  const sourceRaw = raw.sourceUrl.join('').trim();
  const sourceUrl = sourceRaw && isSafeUrl(sourceRaw) ? sourceRaw : undefined;
  if (sourceRaw && !sourceUrl) warnings.push('Unsafe source-url dropped');

  const resources: EnexResource[] = [];
  const byMd5 = new Map<string, EnexResource>();
  for (const r of raw.resources) {
    const bytes = base64ToBytes(r.data.join(''));
    if (bytes.byteLength === 0) {
      warnings.push('Skipped an empty resource');
      continue;
    }
    const md5 = md5Hex(bytes);
    if (byMd5.has(md5)) continue;
    const mime = r.mime.join('').trim().toLowerCase();
    if (!mime) warnings.push('A resource has no mime type; treated as application/octet-stream');
    const filename = r.filename.join('').trim();
    const resource: EnexResource = {
      md5,
      sha256: await sha256Hex(bytes),
      mime: mime || 'application/octet-stream',
      bytes,
    };
    if (filename) resource.filename = filename;
    const width = positiveInt(r.width);
    const height = positiveInt(r.height);
    if (width) resource.width = width;
    if (height) resource.height = height;
    byMd5.set(md5, resource);
    resources.push(resource);
  }

  const enml = raw.content.join('');
  let doc: Doc = emptyDoc();
  let used = new Set<string>();
  if (enml.trim()) {
    try {
      const converted = enmlToDoc(enml, byMd5);
      const invalid = validateDoc(converted.doc);
      if (invalid) throw new Error(`converted doc failed validation: ${invalid}`);
      doc = converted.doc;
      used = converted.usedHashes;
      warnings.push(...converted.warnings);
    } catch (err) {
      warnings.push(
        `ENML could not be converted (${err instanceof Error ? err.message : String(err)}); imported as plain text`,
      );
      const plain = enmlToPlainText(enml);
      doc = plain ? docFromPlainText(plain) : emptyDoc();
    }
  }

  // Resources no <en-media> pointed at would be unreachable; keep them at the end of the note.
  const unreferenced = resources.filter((r) => !used.has(r.md5));
  if (unreferenced.length > 0) {
    const first = doc.content;
    const onlyEmpty = first.length === 1 && first[0].type === 'paragraph' && !first[0].content;
    doc = {
      type: 'doc',
      content: [...(onlyEmpty ? [] : first), ...unreferenced.map((r) => resourceNode(r))],
    };
  }

  const note: EnexNote = { title, doc, tags, resources, warnings };
  if (createdAt) note.createdAt = createdAt;
  if (updatedAt) note.updatedAt = updatedAt;
  if (sourceUrl) note.sourceUrl = sourceUrl;
  return note;
}

/**
 * Parses an ENEX export. A malformed note is skipped and reported in `errors` rather than
 * failing the file; ENML that cannot be converted falls back to plain text with a warning.
 */
export async function parseEnex(xml: string): Promise<EnexParseResult> {
  const env = readEnvelope(xml);
  const result: EnexParseResult = { notes: [], errors: [...env.errors] };
  if (!env.sawExport && env.notes.length === 0) {
    result.errors.push({
      message: 'No <en-export> element found; this does not look like an ENEX file',
    });
  }
  for (const raw of env.notes) {
    try {
      result.notes.push(await buildNote(raw));
    } catch (err) {
      result.errors.push({
        title: raw.title.join('').trim() || undefined,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}
