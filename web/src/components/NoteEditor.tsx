import type { Doc, Note, Notebook, Role } from '@kittennote/core';
import { EditorContent } from '@tiptap/react';
import { ArrowLeft, RotateCcw, Trash2 } from 'lucide-react';
import { type ChangeEvent, useMemo, useRef, useState } from 'react';
import { errorMessage, useClient } from '@/api/client';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PdfViewer } from '@/components/PdfViewer';
import { TagsEditor } from '@/components/TagsEditor';
import { Button } from '@/components/ui/button';
import { insertAttachment } from '@/editor/commands';
import type { FileAttrs } from '@/editor/FileAttachment';
import { Toolbar } from '@/editor/Toolbar';
import { useKittenEditor } from '@/editor/useKittenEditor';
import { type SaveStatus, useAutosave } from '@/hooks/useAutosave';
import { attachmentIdOf, CachingResolver } from '@/lib/attachments';
import { uploadFile } from '@/lib/upload';

interface Props {
  note: Note;
  access: Role;
  /** Notebooks the caller can write to (for "Move to"). */
  writableNotebooks: Notebook[];
  tagSuggestions: string[];
  onBack?: () => void;
  onOpenNote: (id: string) => void;
  /** The note changed (saved, moved, tags edited…): refresh lists. */
  onChanged: () => void;
  onTrashed: () => void;
}

const STATUS_TEXT: Record<SaveStatus, string> = {
  saved: 'Saved',
  unsaved: 'Unsaved changes',
  saving: 'Saving…',
  offline: 'Offline — retrying',
  error: 'Could not save',
};

/** Title, tags and rich-text body for one note, with debounced autosave. */
export function NoteEditor({
  note,
  access,
  writableNotebooks,
  tagSuggestions,
  onBack,
  onOpenNote,
  onChanged,
  onTrashed,
}: Props) {
  const client = useClient();
  const trashed = Boolean(note.trashedAt);
  const [title, setTitle] = useState(note.title);
  const [tags, setTags] = useState(note.tags);
  const [conflict, setConflict] = useState<Note>();
  const [uploadError, setUploadError] = useState<string>();
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [pdf, setPdf] = useState<{ url: string; filename: string }>();
  const fileInput = useRef<HTMLInputElement>(null);

  const readOnly = access === 'read' || trashed || conflict !== undefined;

  const { status, errorText, save, adoptVersion } = useAutosave({
    client,
    noteId: note.id,
    version: note.version,
    onSaved: onChanged,
    onConflict: setConflict,
  });

  const resolver = useMemo(
    () => new CachingResolver((id) => client.attachmentUrl(note.id, id)),
    [client, note.id],
  );

  const editorRef = useRef<ReturnType<typeof useKittenEditor>>(null);

  const attach = async (files: File[], pos?: number) => {
    setUploadError(undefined);
    for (const file of files) {
      try {
        const uploaded = await uploadFile(client, note.id, file);
        // Confirming only touches the attachment map; adopt its version so the next save isn't stale.
        adoptVersion(uploaded.note.version);
        if (editorRef.current) insertAttachment(editorRef.current, uploaded, pos);
      } catch (e) {
        setUploadError(`${file.name}: ${errorMessage(e)}`);
      }
    }
  };

  const openFile = async (attrs: FileAttrs) => {
    const id = attachmentIdOf(attrs.href);
    if (!id) return;
    try {
      const url = await resolver.resolve(id);
      if (attrs.mime === 'application/pdf') setPdf({ url, filename: attrs.filename });
      else window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      setUploadError(errorMessage(e));
    }
  };

  const editor = useKittenEditor({
    content: note.doc,
    editable: !readOnly,
    resolver,
    onOpenFile: openFile,
    onFiles: readOnly ? undefined : attach,
    onOpenLink: (href) => window.open(href, '_blank', 'noopener,noreferrer'),
    onUpdate: (e) => save({ doc: e.getJSON() as Doc }),
  });
  editorRef.current = editor;

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length) void attach(files);
  };

  const move = async (notebookId: string) => {
    try {
      await client.moveNote(note.id, { notebookId });
      onChanged();
      onTrashed(); // leaves the current list
    } catch (e) {
      setUploadError(errorMessage(e));
    }
  };

  const trash = async () => {
    try {
      await client.trashNote(note.id);
      onTrashed();
    } catch (e) {
      setUploadError(errorMessage(e));
    }
  };

  const restore = async () => {
    try {
      await client.restoreNote(note.id);
      onTrashed();
    } catch (e) {
      setUploadError(errorMessage(e));
    }
  };

  return (
    <div className="flex h-full min-h-0">
      <section aria-label="Note" className="flex min-w-0 flex-1 flex-col bg-paper">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          {onBack && (
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden"
              aria-label="Back to list"
              onClick={onBack}
            >
              <ArrowLeft size={18} />
            </Button>
          )}
          <span role="status" className="text-xs text-muted-foreground">
            {access === 'read' ? 'Read-only' : STATUS_TEXT[status]}
          </span>
          <div className="flex-1" />
          {access !== 'read' && !trashed && writableNotebooks.length > 1 && (
            <select
              aria-label="Move to notebook"
              className="max-w-40 rounded-md border border-border bg-transparent px-2 py-1 text-xs"
              value=""
              onChange={(e) => e.target.value && void move(e.target.value)}
            >
              <option value="">Move to…</option>
              {writableNotebooks
                .filter((n) => n.id !== note.notebookId)
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
            </select>
          )}
          {trashed ? (
            <>
              <Button size="sm" variant="outline" onClick={restore}>
                <RotateCcw size={14} /> Restore
              </Button>
              {access !== 'read' && (
                <Button size="sm" variant="destructive" onClick={() => setConfirmPurge(true)}>
                  Delete forever
                </Button>
              )}
            </>
          ) : (
            access !== 'read' && (
              <Button size="sm" variant="ghost" onClick={trash} aria-label="Move note to trash">
                <Trash2 size={14} /> Trash
              </Button>
            )
          )}
        </div>

        {conflict && (
          <div role="alert" className="border-b border-border bg-primary/15 px-4 py-2 text-sm">
            This note was changed elsewhere, so your edit was saved as a separate note.{' '}
            <button
              type="button"
              className="font-medium underline underline-offset-2"
              onClick={() => onOpenNote(conflict.id)}
            >
              Open “{conflict.title}”
            </button>
          </div>
        )}
        {status === 'error' && errorText && (
          <div role="alert" className="border-b border-border bg-destructive/15 px-4 py-2 text-sm">
            {errorText}
          </div>
        )}
        {uploadError && (
          <div role="alert" className="border-b border-border bg-destructive/15 px-4 py-2 text-sm">
            {uploadError}
          </div>
        )}

        {editor && !readOnly && (
          <Toolbar editor={editor} onPickAttachment={() => fileInput.current?.click()} />
        )}
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          aria-label="Attach files"
          onChange={onPick}
        />

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 md:px-10">
          <div className="mx-auto max-w-3xl">
            <input
              aria-label="Title"
              value={title}
              readOnly={readOnly}
              placeholder="Untitled"
              className="w-full bg-transparent text-3xl font-bold outline-none placeholder:text-muted-foreground"
              onChange={(e) => {
                setTitle(e.target.value);
                save({ title: e.target.value });
              }}
            />
            {note.sourceUrl && /^https?:\/\//i.test(note.sourceUrl) && (
              <a
                href={note.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block truncate text-xs text-secondary underline underline-offset-2"
              >
                {note.sourceUrl}
              </a>
            )}
            <div className="mt-2 mb-4">
              <TagsEditor
                tags={tags}
                suggestions={tagSuggestions}
                readOnly={readOnly}
                onChange={(next) => {
                  setTags(next);
                  save({ tags: next });
                }}
              />
            </div>
            <EditorContent editor={editor} />
          </div>
        </div>
      </section>
      <ConfirmDialog
        open={confirmPurge}
        title="Delete forever?"
        description={`“${note.title || 'Untitled'}” will be permanently deleted. This cannot be undone.`}
        confirmLabel="Delete forever"
        destructive
        onCancel={() => setConfirmPurge(false)}
        onConfirm={async () => {
          await client.purgeNote(note.id);
          setConfirmPurge(false);
          onTrashed();
        }}
      />
      {pdf && (
        <div className="fixed inset-0 z-40 md:static md:z-auto md:w-[45%] md:min-w-80">
          <PdfViewer url={pdf.url} filename={pdf.filename} onClose={() => setPdf(undefined)} />
        </div>
      )}
    </div>
  );
}
