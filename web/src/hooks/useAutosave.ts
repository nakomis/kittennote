import {
  ApiRequestError,
  type KittenNoteClient,
  type Note,
  type UpdateNoteRequest,
} from '@kittennote/core';
import { useCallback, useEffect, useRef, useState } from 'react';

export type SaveStatus = 'saved' | 'unsaved' | 'saving' | 'offline' | 'error';
export type SavePatch = Omit<UpdateNoteRequest, 'baseVersion'>;

export const SAVE_DELAY_MS = 1000;
export const RETRY_DELAY_MS = 5000;

interface Options {
  client: KittenNoteClient;
  noteId: string;
  /** The version the editor was loaded from. */
  version: number;
  onSaved?: (note: Note) => void;
  /** The server kept our edit as a separate note because the base version was stale. */
  onConflict?: (copy: Note) => void;
}

/** True for failures worth retrying: no network, or a 5xx. */
function isTransient(e: unknown): boolean {
  return !(e instanceof ApiRequestError) || e.status >= 500 || e.status === 0;
}

/**
 * Debounced autosave. Edits are merged into one pending patch, sent with the `baseVersion`
 * the server last confirmed. One request at a time; transient failures retry every 5s.
 */
export function useAutosave({ client, noteId, version, onSaved, onConflict }: Options) {
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [errorText, setErrorText] = useState<string>();
  const versionRef = useRef(version);
  const pending = useRef<SavePatch | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inFlight = useRef(false);
  const fatal = useRef(false);
  const callbacks = useRef({ onSaved, onConflict });
  callbacks.current = { onSaved, onConflict };

  const schedule = useCallback((delay: number, run: () => void) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(run, delay);
  }, []);

  const flush = useCallback(async (): Promise<void> => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (inFlight.current || !pending.current) return;
    const patch = pending.current;
    pending.current = null;
    inFlight.current = true;
    setStatus('saving');
    try {
      const res = await client.updateNote(noteId, { baseVersion: versionRef.current, ...patch });
      versionRef.current = res.note.version;
      setStatus((pending.current as SavePatch | null) ? 'unsaved' : 'saved');
      setErrorText(undefined);
      callbacks.current.onSaved?.(res.note);
      if (res.conflictCopy) callbacks.current.onConflict?.(res.conflictCopy);
    } catch (e) {
      pending.current = { ...patch, ...(pending.current as SavePatch | null) };
      if (isTransient(e)) {
        setStatus('offline');
        schedule(RETRY_DELAY_MS, () => void flush());
      } else {
        fatal.current = true;
        setStatus('error');
        setErrorText(e instanceof Error ? e.message : 'Could not save.');
      }
    } finally {
      inFlight.current = false;
    }
    if ((pending.current as SavePatch | null) && timer.current === undefined && !fatal.current) {
      schedule(SAVE_DELAY_MS, () => void flush());
    }
  }, [client, noteId, schedule]);

  const save = useCallback(
    (patch: SavePatch) => {
      pending.current = { ...pending.current, ...patch };
      fatal.current = false;
      setStatus('unsaved');
      schedule(SAVE_DELAY_MS, () => void flush());
    },
    [flush, schedule],
  );

  /** Adopt a version the server gave us for a change that did not touch the content (attachments). */
  const adoptVersion = useCallback((v: number) => {
    versionRef.current = Math.max(versionRef.current, v);
  }, []);

  // Flush on unmount (switching notes) so nothing typed in the last second is lost.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (pending.current && !inFlight.current) void flush();
    },
    [flush],
  );

  return { status, errorText, save, flush, adoptVersion };
}
