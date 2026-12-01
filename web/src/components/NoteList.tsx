import type { NoteSummary, SearchResult } from '@kittennote/core';
import { ArrowLeft, Plus } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useClient } from '@/api/client';
import { Button } from '@/components/ui/button';
import { CachingResolver } from '@/lib/attachments';
import { displayTitle, formatListDate, renderHighlight } from '@/lib/format';
import { cn } from '@/lib/utils';

interface Props {
  heading: string;
  items: (NoteSummary | SearchResult)[] | undefined;
  loading: boolean;
  error?: string;
  selectedId?: string;
  onSelect: (id: string) => void;
  onNew?: () => void;
  onBack?: () => void;
  /** Extra controls (search filters) under the heading. */
  children?: ReactNode;
  emptyText?: string;
}

function Thumbnail({ note, resolver }: { note: NoteSummary; resolver: CachingResolver }) {
  const [url, setUrl] = useState<string>();
  const thumb = note.thumbnailId;
  useEffect(() => {
    if (!thumb) return;
    let cancelled = false;
    resolver.resolve(`${note.id}/${thumb}`).then(
      (u) => !cancelled && setUrl(u),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [note.id, thumb, resolver]);
  if (!thumb || !url) return null;
  return (
    <img src={url} alt="" className="size-14 shrink-0 rounded-md object-cover" loading="lazy" />
  );
}

export function NoteList({
  heading,
  items,
  loading,
  error,
  selectedId,
  onSelect,
  onNew,
  onBack,
  children,
  emptyText = 'No notes here yet.',
}: Props) {
  const client = useClient();
  const resolver = useMemo(
    () =>
      new CachingResolver((key) => {
        const [noteId, sha] = key.split('/');
        return client.attachmentUrl(noteId, sha);
      }),
    [client],
  );

  return (
    <section aria-label="Notes" className="flex h-full min-h-0 flex-col bg-list">
      <header className="flex items-center gap-2 border-b border-border px-3 py-2.5">
        {onBack && (
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label="Back to notebooks"
            onClick={onBack}
          >
            <ArrowLeft size={18} />
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold">{heading}</h2>
          <p className="text-xs text-muted-foreground">
            {items ? `${items.length} ${items.length === 1 ? 'note' : 'notes'}` : ' '}
          </p>
        </div>
        {onNew && (
          <Button size="sm" onClick={onNew}>
            <Plus size={14} /> New note
          </Button>
        )}
      </header>
      {children}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {error && (
          <p role="alert" className="p-4 text-sm text-destructive">
            {error}
          </p>
        )}
        {loading && !items && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
        {items?.length === 0 && !loading && (
          <p className="p-4 text-sm text-muted-foreground">{emptyText}</p>
        )}
        <ul>
          {items?.map((n) => (
            <li key={n.id}>
              <button
                type="button"
                onClick={() => onSelect(n.id)}
                aria-current={n.id === selectedId ? 'true' : undefined}
                className={cn(
                  'flex w-full items-start gap-3 border-b border-border px-3 py-3 text-left hover:bg-muted/60',
                  n.id === selectedId && 'bg-muted',
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">
                    {displayTitle(n.title)}
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                    {'highlight' in n && n.highlight ? renderHighlight(n.highlight) : n.snippet}
                  </span>
                  <span className="mt-1 block text-[11px] text-muted-foreground">
                    {formatListDate(n.updatedAt)}
                    {n.tags.length > 0 && ` · ${n.tags.join(', ')}`}
                  </span>
                </span>
                <Thumbnail note={n} resolver={resolver} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
