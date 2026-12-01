import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  type Attachment,
  type AttachmentUrlResponse,
  isSha256,
  type UploadUrlResponse,
} from '@kittennote/core/model';
import { resolveNote } from '../shared/access';
import { BUCKET, ddb, keys, lineage, nextSeq, nowIso, padSeq, s3, TABLE } from '../shared/db';
import { badRequest, isConditionFailure, notFound, tooLarge } from '../shared/errors';
import { type ApiRequest, type ApiResponse, ok } from '../shared/http';
import { loadDoc, type NoteItem, thumbnailOf, toNote } from '../shared/notes';
import * as v from '../shared/validate';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const URL_TTL_SECONDS = 15 * 60;

export const attachmentKey = (sha256: string): string => `attachments/${sha256}`;

function sha256Of(body: v.Body): string {
  if (!isSha256(body.sha256)) throw badRequest('sha256 must be 64 lowercase hex characters');
  return body.sha256;
}

function mimeOf(body: v.Body): string {
  const mime = v.requiredString(body, 'mime', 255).trim();
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw badRequest('mime must be a MIME type');
  return mime;
}

/** The stored object's size, or undefined when it isn't there. */
async function headSize(key: string): Promise<number | undefined> {
  try {
    const res = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return res.ContentLength ?? 0;
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return undefined;
    throw err;
  }
}

/**
 * POST /notes/{id}/attachments/upload-url — write. A presigned PUT whose signature covers the
 * `x-amz-checksum-sha256` header, so S3 itself refuses bytes that don't hash to the claimed id.
 */
export async function uploadUrl(req: ApiRequest): Promise<ApiResponse> {
  await resolveNote(req.caller, req.params.id, 'write');
  const body = v.asObject(req.body);
  const sha256 = sha256Of(body);
  const mime = mimeOf(body);
  const size = v.positiveInt(body.size, 'size');
  if (size > MAX_ATTACHMENT_BYTES) throw tooLarge('Attachments are limited to 100 MB');

  const key = attachmentKey(sha256);
  const exists = (await headSize(key)) !== undefined;
  const checksum = Buffer.from(sha256, 'hex').toString('base64');
  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ContentType: mime,
      ChecksumSHA256: checksum,
    }),
    {
      expiresIn: URL_TTL_SECONDS,
      // Keep the checksum a signed *header* (not a query parameter) so the uploader must send it
      // and S3 verifies the body against it.
      unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
      signableHeaders: new Set(['content-type', 'x-amz-checksum-sha256']),
    },
  );
  const response: UploadUrlResponse = {
    url,
    headers: { 'Content-Type': mime, 'x-amz-checksum-sha256': checksum },
    exists,
  };
  return ok(response);
}

/**
 * POST /notes/{id}/attachments — write. Confirms an uploaded object (HEAD; 400 if absent) and adds
 * it to the note's attachments map. Like any write it bumps the note's version and seq, so other
 * devices sync it; the returned Note carries the new version for the caller's next baseVersion.
 *
 * The doc is never checked against the map (in either direction): importers save a doc that
 * references `kn-attachment:` ids first and confirm the bytes afterwards. Access to bytes is
 * governed by the map alone (see getAttachment).
 */
export async function confirmAttachment(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id, 'write');
  const body = v.asObject(req.body);
  const sha256 = sha256Of(body);
  const mime = mimeOf(body);
  const filename = v.optionalString(body, 'filename', 255);
  const width = body.width === undefined ? undefined : v.positiveInt(body.width, 'width');
  const height = body.height === undefined ? undefined : v.positiveInt(body.height, 'height');

  const size = await headSize(attachmentKey(sha256));
  if (size === undefined) throw badRequest('The attachment has not been uploaded');

  const attachment: Attachment = { id: sha256, mime, size };
  if (filename) attachment.filename = filename;
  if (width) attachment.width = width;
  if (height) attachment.height = height;

  // Importers save the doc first and confirm its images afterwards, so the note's thumbnail can
  // only be worked out now that this image is on the attachments map.
  const thumbnailId =
    note.thumbnailId ??
    thumbnailOf(await loadDoc(note), { ...(note.attachments ?? {}), [sha256]: attachment });

  const seq = await nextSeq(note.notebookId);
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: keys.note(note.notebookId, note.id),
        UpdateExpression: `SET #attachments.#att = :att, #seq = :seq, #gsi2sk = :gsi2sk, #writtenAt = :now, #supersedes = :supersedes${thumbnailId ? ', #thumbnailId = :thumbnailId' : ''} ADD #version :one`,
        ConditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#deleted)',
        ExpressionAttributeNames: {
          '#attachments': 'attachments',
          '#att': sha256,
          '#seq': 'seq',
          '#gsi2sk': 'gsi2sk',
          '#version': 'version',
          '#writtenAt': 'writtenAt',
          '#supersedes': 'supersedes',
          '#pk': 'pk',
          '#deleted': 'deleted',
          ...(thumbnailId ? { '#thumbnailId': 'thumbnailId' } : {}),
        },
        ExpressionAttributeValues: {
          ':att': attachment,
          ...(thumbnailId ? { ':thumbnailId': thumbnailId } : {}),
          ':seq': seq,
          ':gsi2sk': padSeq(seq),
          ':one': 1,
          ':now': nowIso(),
          ':supersedes': lineage(note) ?? [],
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return ok(await toNote(res.Attributes as NoteItem));
  } catch (err) {
    if (isConditionFailure(err)) throw notFound('Note not found');
    throw err;
  }
}

/**
 * GET /notes/{id}/attachments/{sha256} — any role. Only for ids in the note's attachments map:
 * access to an attachment is always through a note the caller can see.
 */
export async function getAttachment(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id);
  const sha256 = req.params.sha256;
  const attachment = isSha256(sha256) ? note.attachments?.[sha256] : undefined;
  if (!attachment) throw notFound('Attachment not found');
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: attachmentKey(sha256),
      ResponseContentType: attachment.mime,
    }),
    { expiresIn: URL_TTL_SECONDS },
  );
  const response: AttachmentUrlResponse = { url };
  return ok(response);
}
