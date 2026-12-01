import { type KittenNoteClient, type Note, sha256Hex } from '@kittennote/core';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

export interface UploadedAttachment {
  id: string;
  mime: string;
  filename: string;
  size: number;
  width?: number;
  height?: number;
  /** The note as returned by the confirm call. */
  note: Note;
}

/** Natural size of an image file, or undefined when it cannot be decoded here. */
export async function imageSize(
  file: Blob,
): Promise<{ width: number; height: number } | undefined> {
  if (typeof createImageBitmap !== 'function') return undefined;
  try {
    const bitmap = await createImageBitmap(file);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return undefined;
  }
}

/** Hash → presign → PUT → confirm. The returned id is what the doc references as `kn-attachment:<id>`. */
export async function uploadFile(
  client: KittenNoteClient,
  noteId: string,
  file: File,
): Promise<UploadedAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`${file.name} is larger than 100 MB.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = await sha256Hex(bytes);
  const mime = file.type || 'application/octet-stream';
  const dims = mime.startsWith('image/') ? await imageSize(file) : undefined;
  const note = await client.uploadAttachment(noteId, bytes, id, {
    mime,
    filename: file.name,
    ...dims,
  });
  return { id, mime, filename: file.name, size: file.size, ...dims, note };
}
