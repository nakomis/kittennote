import { ApiRequestError, type Notebook } from '@kittennote/core';
import { useClient } from '@/api/client';
import { NoteEditor } from '@/components/NoteEditor';
import { useAsync } from '@/hooks/useAsync';

interface Props {
  noteId: string;
  notebooks: Notebook[];
  tagSuggestions: string[];
  onBack: () => void;
  onOpenNote: (id: string) => void;
  onChanged: () => void;
  onTrashed: () => void;
}

/** Loads a note by id and hands it to the editor. Remounts the editor when the note changes. */
export function NotePane({ noteId, notebooks, ...rest }: Props) {
  const client = useClient();
  const note = useAsync(() => client.getNote(noteId), [client, noteId]);

  if (note.loading && !note.data) {
    return <p className="p-6 text-sm text-muted-foreground">Loading note…</p>;
  }
  if (note.error || !note.data) {
    const missing = note.error instanceof ApiRequestError && note.error.status === 404;
    return (
      <p role="alert" className="p-6 text-sm text-muted-foreground">
        {missing
          ? 'This note no longer exists, or you no longer have access to it.'
          : note.error?.message}
      </p>
    );
  }
  const data = note.data;
  const role = notebooks.find((n) => n.id === data.notebookId)?.role ?? 'read';
  return (
    <NoteEditor
      key={data.id}
      note={data}
      access={role}
      writableNotebooks={notebooks.filter((n) => n.role !== 'read')}
      {...rest}
    />
  );
}
