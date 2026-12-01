import type {
  AttachmentUrlResponse,
  ConfirmAttachmentRequest,
  CreateNotebookRequest,
  CreateNoteRequest,
  MoveNoteRequest,
  Note,
  Notebook,
  NoteSummary,
  PutShareRequest,
  SearchResult,
  Share,
  SyncResponse,
  TagCount,
  UpdateNoteRequest,
  UpdateNoteResponse,
  UploadUrlRequest,
  UploadUrlResponse,
  User,
} from './types';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

export interface ClientOptions {
  /** e.g. https://api.kittennote.sandbox.nakomis.com */
  baseUrl: string;
  /** Returns a current Cognito ID token. Called before every request. */
  getToken: () => Promise<string> | string;
  fetch?: typeof fetch;
}

type Query = Record<string, string | number | undefined>;

/** Typed client for the KittenNote API (docs/api.md). Used by the web app, CLI and MCP. */
export class KittenNoteClient {
  private readonly baseUrl: string;
  private readonly getToken: ClientOptions['getToken'];
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.getToken = options.getToken;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async request<T>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.getToken()}`,
      accept: 'application/json',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      throw new ApiRequestError(
        res.status,
        json?.error ?? 'http_error',
        json?.message ?? `${method} ${path} failed with ${res.status}`,
      );
    }
    return json as T;
  }

  me = () => this.request<User>('GET', '/me');

  // Notebooks
  listNotebooks = async () =>
    (await this.request<{ items: Notebook[] }>('GET', '/notebooks')).items;
  createNotebook = (body: CreateNotebookRequest) =>
    this.request<Notebook>('POST', '/notebooks', body);
  renameNotebook = (id: string, name: string) =>
    this.request<Notebook>('PATCH', `/notebooks/${id}`, { name });
  deleteNotebook = (id: string) => this.request<void>('DELETE', `/notebooks/${id}`);

  // Notes
  listNotes = async (notebookId: string, tag?: string) =>
    (
      await this.request<{ items: NoteSummary[] }>(
        'GET',
        `/notebooks/${notebookId}/notes`,
        undefined,
        { tag },
      )
    ).items;
  createNote = (notebookId: string, body: CreateNoteRequest) =>
    this.request<Note>('POST', `/notebooks/${notebookId}/notes`, body);
  getNote = (id: string) => this.request<Note>('GET', `/notes/${id}`);
  updateNote = (id: string, body: UpdateNoteRequest) =>
    this.request<UpdateNoteResponse>('PUT', `/notes/${id}`, body);
  trashNote = (id: string) => this.request<Note>('DELETE', `/notes/${id}`);
  restoreNote = (id: string) => this.request<Note>('POST', `/notes/${id}/restore`);
  purgeNote = (id: string) =>
    this.request<void>('DELETE', `/notes/${id}`, undefined, { purge: 'true' });
  moveNote = (id: string, body: MoveNoteRequest) =>
    this.request<Note>('POST', `/notes/${id}/move`, body);
  listTrash = async () => (await this.request<{ items: NoteSummary[] }>('GET', '/trash')).items;

  // Tags
  listTags = async () => (await this.request<{ items: TagCount[] }>('GET', '/tags')).items;
  renameTag = (from: string, to: string) =>
    this.request<{ updated: number }>('POST', '/tags/rename', { from, to });

  // Attachments
  attachmentUploadUrl = (noteId: string, body: UploadUrlRequest) =>
    this.request<UploadUrlResponse>('POST', `/notes/${noteId}/attachments/upload-url`, body);
  confirmAttachment = (noteId: string, body: ConfirmAttachmentRequest) =>
    this.request<Note>('POST', `/notes/${noteId}/attachments`, body);
  attachmentUrl = async (noteId: string, sha256: string) =>
    (await this.request<AttachmentUrlResponse>('GET', `/notes/${noteId}/attachments/${sha256}`))
      .url;

  /**
   * Hash → presign → PUT (unless already stored) → confirm. Returns the updated note.
   * `bytes` must be the exact content; `sha256Hex` its lowercase hex SHA-256.
   */
  async uploadAttachment(
    noteId: string,
    bytes: Uint8Array | Blob,
    sha256Hex: string,
    meta: Omit<ConfirmAttachmentRequest, 'sha256'>,
  ): Promise<Note> {
    const size = bytes instanceof Blob ? bytes.size : bytes.byteLength;
    const presign = await this.attachmentUploadUrl(noteId, {
      sha256: sha256Hex,
      mime: meta.mime,
      size,
    });
    if (!presign.exists) {
      const res = await this.fetchImpl(presign.url, {
        method: 'PUT',
        headers: presign.headers,
        body: bytes as BodyInit,
      });
      if (!res.ok)
        throw new ApiRequestError(
          res.status,
          'upload_failed',
          `Attachment upload failed (${res.status})`,
        );
    }
    return this.confirmAttachment(noteId, { sha256: sha256Hex, ...meta });
  }

  // Sharing
  listShares = async (notebookId: string) =>
    (await this.request<{ items: Share[] }>('GET', `/notebooks/${notebookId}/shares`)).items;
  putShare = (notebookId: string, body: PutShareRequest) =>
    this.request<Share>('PUT', `/notebooks/${notebookId}/shares`, body);
  deleteShare = (notebookId: string, userId: string) =>
    this.request<void>('DELETE', `/notebooks/${notebookId}/shares/${userId}`);

  // Search & sync
  search = async (q: string, opts: { notebookId?: string; tag?: string; limit?: number } = {}) =>
    (await this.request<{ items: SearchResult[] }>('GET', '/search', undefined, { q, ...opts }))
      .items;
  sync = (cursor?: string, limit?: number) =>
    this.request<SyncResponse>('GET', '/sync', undefined, { cursor, limit });
}

/** Lowercase hex SHA-256 using WebCrypto (browsers and Node 20+). */
export async function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Base64 of a hex digest — the form S3's x-amz-checksum-sha256 header wants. */
export function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
