import type { EnexParseResult, Notebook } from '@kittennote/core';
import { ArrowLeft, FileUp } from 'lucide-react';
import { type DragEvent, useRef, useState } from 'react';
import { useClient } from '@/api/client';
import { Button } from '@/components/ui/button';
import { parseEnexFile } from '@/import/parse';
import { type ImportError, importNotes, notebookNameFromFile } from '@/import/runImport';

interface Props {
  notebooks: Notebook[];
  onBack?: () => void;
  /** Called after an import so the sidebar counts refresh. */
  onImported: (notebookId: string) => void;
}

interface Entry {
  key: string;
  file: File;
  state: 'parsing' | 'ready' | 'failed' | 'importing' | 'done';
  result?: EnexParseResult;
  message?: string;
  /** 'new' or an existing notebook id. */
  target: string;
  newName: string;
}

export function ImportPage({ notebooks, onBack, onImported }: Props) {
  const client = useClient();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [errors, setErrors] = useState<ImportError[]>([]);
  const [running, setRunning] = useState(false);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const writable = notebooks.filter((n) => n.role !== 'read');
  const patch = (key: string, change: Partial<Entry>) =>
    setEntries((all) => all.map((e) => (e.key === key ? { ...e, ...change } : e)));

  const addFiles = async (list: FileList | File[]) => {
    const files = Array.from(list).filter((f) => /\.enex$/i.test(f.name));
    const fresh: Entry[] = files.map((file, i) => ({
      key: `${file.name}-${file.size}-${Date.now()}-${i}`,
      file,
      state: 'parsing',
      target: 'new',
      newName: notebookNameFromFile(file.name),
    }));
    setEntries((all) => [...all, ...fresh]);
    await Promise.all(
      fresh.map(async (entry) => {
        try {
          patch(entry.key, { state: 'ready', result: await parseEnexFile(entry.file) });
        } catch (e) {
          patch(entry.key, {
            state: 'failed',
            message: e instanceof Error ? e.message : String(e),
          });
        }
      }),
    );
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(e.dataTransfer.files);
  };

  const ready = entries.filter((e) => e.state === 'ready' && e.result && e.result.notes.length > 0);
  const totalNotes = ready.reduce((n, e) => n + (e.result?.notes.length ?? 0), 0);

  const start = async () => {
    setRunning(true);
    setErrors([]);
    setProgress({ done: 0, total: totalNotes });
    let doneBefore = 0;
    const allErrors: ImportError[] = [];
    for (const entry of ready) {
      const notes = entry.result?.notes ?? [];
      patch(entry.key, { state: 'importing' });
      try {
        const { notebookId } = await importNotes(
          client,
          notes,
          entry.target === 'new'
            ? { kind: 'new', name: entry.newName.trim() || notebookNameFromFile(entry.file.name) }
            : { kind: 'existing', notebookId: entry.target },
          (p) => {
            setProgress({ done: doneBefore + p.done, total: totalNotes });
            setErrors([...allErrors, ...p.errors]);
          },
        );
        onImported(notebookId);
      } catch (e) {
        allErrors.push({
          title: entry.file.name,
          message: e instanceof Error ? e.message : String(e),
        });
        setErrors([...allErrors]);
      }
      doneBefore += notes.length;
      setProgress({ done: doneBefore, total: totalNotes });
      patch(entry.key, { state: 'done' });
    }
    setRunning(false);
  };

  const percent = progress.total === 0 ? 0 : Math.round((progress.done / progress.total) * 100);

  return (
    <section
      aria-label="Import from Evernote"
      className="h-full overflow-y-auto bg-paper p-5 md:p-10"
    >
      <div className="mx-auto max-w-2xl">
        <div className="flex items-center gap-2">
          {onBack && (
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden"
              aria-label="Back"
              onClick={onBack}
            >
              <ArrowLeft size={18} />
            </Button>
          )}
          <h2 className="text-2xl font-bold">Import from Evernote</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Export a notebook from Evernote as an .enex file, then drop it here. Notes keep their
          dates, tags and attachments.
        </p>

        <button
          type="button"
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          onClick={() => input.current?.click()}
          className={`mt-5 flex w-full flex-col items-center gap-2 rounded-xl border-2 border-dashed px-6 py-10 text-sm ${
            dragging ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/50'
          }`}
        >
          <FileUp aria-hidden />
          <span>Drop .enex files here, or click to choose</span>
        </button>
        <input
          ref={input}
          type="file"
          accept=".enex"
          multiple
          hidden
          aria-label="Choose ENEX files"
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files);
            e.target.value = '';
          }}
        />

        <ul className="mt-5 space-y-3">
          {entries.map((entry) => (
            <li key={entry.key} className="rounded-lg border border-border bg-card p-4">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate font-medium">{entry.file.name}</span>
                <span className="text-xs text-muted-foreground">
                  {entry.state === 'parsing' && 'Reading…'}
                  {entry.state === 'importing' && 'Importing…'}
                  {entry.state === 'done' && 'Imported'}
                </span>
              </div>
              {entry.state === 'failed' && (
                <p role="alert" className="mt-1 text-sm text-destructive">
                  Could not read this file: {entry.message}
                </p>
              )}
              {entry.result && (
                <>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {entry.result.notes.length} {entry.result.notes.length === 1 ? 'note' : 'notes'}
                    , {entry.result.notes.reduce((n, x) => n + x.resources.length, 0)} attachments
                    {entry.result.errors.length > 0 &&
                      `, ${entry.result.errors.length} could not be read`}
                    {entry.result.notes.some((n) => n.warnings.length > 0) &&
                      `, ${entry.result.notes.filter((n) => n.warnings.length > 0).length} with warnings`}
                  </p>
                  {entry.state === 'ready' && (
                    <div className="mt-3 space-y-2 text-sm">
                      <label className="flex items-center gap-2">
                        <span className="w-20 text-muted-foreground">Import into</span>
                        <select
                          aria-label={`Destination for ${entry.file.name}`}
                          value={entry.target}
                          onChange={(e) => patch(entry.key, { target: e.target.value })}
                          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5"
                        >
                          <option value="new">New notebook named after the file</option>
                          {writable.map((n) => (
                            <option key={n.id} value={n.id}>
                              {n.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      {entry.target === 'new' && (
                        <label className="flex items-center gap-2">
                          <span className="w-20 text-muted-foreground">Name</span>
                          <input
                            aria-label={`Notebook name for ${entry.file.name}`}
                            value={entry.newName}
                            onChange={(e) => patch(entry.key, { newName: e.target.value })}
                            className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5"
                          />
                        </label>
                      )}
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>

        {ready.length > 0 && !running && (
          <Button className="mt-5" onClick={start}>
            Import {totalNotes} {totalNotes === 1 ? 'note' : 'notes'}
          </Button>
        )}

        {progress.total > 0 && (
          <div className="mt-5">
            <div
              role="progressbar"
              aria-label="Import progress"
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-valuenow={progress.done}
              className="h-2.5 overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {progress.done} of {progress.total} notes
              {!running && progress.done === progress.total && ' — finished'}
            </p>
          </div>
        )}

        {errors.length > 0 && (
          <div className="mt-4">
            <h3 className="text-sm font-semibold text-destructive">Problems ({errors.length})</h3>
            <ul className="mt-1 space-y-1 text-sm" aria-label="Import errors">
              {errors.map((e, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: append-only list
                <li key={i}>
                  <strong>{e.title}</strong>: {e.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
