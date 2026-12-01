/**
 * Evernote ENEX import — STUB. Implemented under KNOTE-6; the signatures here
 * are the contract the web upload page and the CLI build against.
 */
import type { Doc } from './doc';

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

/** Parses an ENEX export. Must tolerate malformed notes (skip + report) rather than fail the file. */
export async function parseEnex(_xml: string): Promise<EnexParseResult> {
  throw new Error('parseEnex is not implemented yet (KNOTE-6)');
}
