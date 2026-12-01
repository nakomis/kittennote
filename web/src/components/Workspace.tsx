import { emptyDoc, type NoteSummary, newId, type SearchResult } from '@kittennote/core';
import { useMemo, useState } from 'react';
import { errorMessage, useClient } from '@/api/client';
import { Footer } from '@/components/Footer';
import { ImportPage } from '@/components/ImportPage';
import { NoteList } from '@/components/NoteList';
import { NotePane } from '@/components/NotePane';
import { ShareDialog } from '@/components/ShareDialog';
import { type Location, Sidebar, type View } from '@/components/Sidebar';
import { useAsync } from '@/hooks/useAsync';
import { cn } from '@/lib/utils';

/** Everything the URL says about what is on screen. */
export interface Nav {
  v?: View;
  id?: string;
  note?: string;
  q?: string;
  nb?: string;
  tag?: string;
}

interface Props {
  nav: Nav;
  onNav: (next: Nav) => void;
  userEmail?: string;
  onSignOut: () => void;
}

const byUpdated = (a: NoteSummary, b: NoteSummary) => b.updatedAt.localeCompare(a.updatedAt);

/** The three-pane layout: sidebar, note list, editor. On narrow screens only one pane shows. */
export function Workspace({ nav, onNav, userEmail, onSignOut }: Props) {
  const client = useClient();
  const view: View = nav.v ?? 'all';
  const notebooks = useAsync(() => client.listNotebooks(), [client]);
  const tags = useAsync(() => client.listTags(), [client]);
  const me = useAsync(() => client.me(), [client]);
  const [sharing, setSharing] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  const books = notebooks.data ?? [];
  const current: Location = { view, id: nav.id };

  const list = useAsync<(NoteSummary | SearchResult)[]>(async () => {
    switch (view) {
      case 'notebook':
        return nav.id ? client.listNotes(nav.id) : [];
      case 'trash':
        return client.listTrash();
      case 'search':
        return nav.q ? client.search(nav.q, { notebookId: nav.nb, tag: nav.tag }) : [];
      case 'import':
        return [];
      default: {
        const targets = view === 'shared' ? books.filter((n) => n.role !== 'owner') : books;
        const tag = view === 'tag' ? nav.id : undefined;
        const lists = await Promise.all(targets.map((n) => client.listNotes(n.id, tag)));
        return lists.flat().sort(byUpdated);
      }
    }
  }, [client, view, nav.id, nav.q, nav.nb, nav.tag, notebooks.data]);

  const refresh = () => {
    list.reload();
    notebooks.reload();
    tags.reload();
  };

  const heading = useMemo(() => {
    switch (view) {
      case 'notebook':
        return books.find((n) => n.id === nav.id)?.name ?? 'Notebook';
      case 'tag':
        return `Tag: ${nav.id}`;
      case 'shared':
        return 'Shared with me';
      case 'trash':
        return 'Trash';
      case 'search':
        return nav.q ? `Search: ${nav.q}` : 'Search';
      default:
        return 'All notes';
    }
  }, [view, nav.id, nav.q, books]);

  // The notebook a "New note" goes into.
  const newNoteTarget = useMemo(() => {
    const writable = books.filter((n) => n.role !== 'read');
    if (view === 'notebook') return writable.find((n) => n.id === nav.id);
    if (view === 'all' || view === 'tag')
      return writable.find((n) => n.role === 'owner') ?? writable[0];
    return undefined;
  }, [books, view, nav.id]);

  const createNote = async () => {
    if (!newNoteTarget) return;
    try {
      const note = await client.createNote(newNoteTarget.id, {
        id: newId(),
        title: '',
        doc: emptyDoc(),
      });
      refresh();
      onNav({ ...nav, v: view, note: note.id });
    } catch (e) {
      setActionError(errorMessage(e));
    }
  };

  const guard = async (fn: () => Promise<unknown>) => {
    setActionError(undefined);
    try {
      await fn();
    } catch (e) {
      setActionError(errorMessage(e));
      throw e;
    }
  };

  const showSidebar = !nav.v && !nav.note;
  const sharingNotebook = books.find((n) => n.id === sharing);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {actionError && (
        <div role="alert" className="bg-destructive/15 px-4 py-2 text-sm">
          {actionError}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            'min-h-0 w-full flex-col md:flex md:w-64 md:shrink-0',
            showSidebar ? 'flex' : 'hidden',
          )}
        >
          <div className="min-h-0 flex-1">
            <Sidebar
              notebooks={books}
              tags={tags.data ?? []}
              current={current}
              userEmail={userEmail}
              query={nav.q ?? ''}
              onNavigate={(to) => onNav({ v: to.view, id: to.id })}
              onSearch={(q) => onNav(q ? { v: 'search', q } : { v: 'all' })}
              onCreateNotebook={(name) =>
                guard(async () => {
                  const nb = await client.createNotebook({ name });
                  notebooks.reload();
                  onNav({ v: 'notebook', id: nb.id });
                })
              }
              onRenameNotebook={(id, name) =>
                guard(async () => {
                  await client.renameNotebook(id, name);
                  notebooks.reload();
                })
              }
              onDeleteNotebook={(id) =>
                guard(async () => {
                  await client.deleteNotebook(id);
                  notebooks.reload();
                  if (nav.id === id) onNav({ v: 'all' });
                })
              }
              onShare={(nb) => setSharing(nb.id)}
              onLeave={(nb) =>
                guard(async () => {
                  if (!me.data) throw new Error('Still loading your account — try again.');
                  await client.deleteShare(nb.id, me.data.id);
                  notebooks.reload();
                  if (nav.id === nb.id) onNav({ v: 'all' });
                })
              }
              onSignOut={onSignOut}
            />
          </div>
          <div className="bg-sidebar">
            <Footer />
          </div>
        </div>

        {view === 'import' ? (
          <div className={cn('min-w-0 flex-1', showSidebar ? 'hidden md:block' : 'block')}>
            <ImportPage
              notebooks={books}
              onBack={() => onNav({})}
              onImported={() => {
                notebooks.reload();
                tags.reload();
              }}
            />
          </div>
        ) : (
          <>
            <div
              className={cn(
                'min-h-0 w-full md:block md:w-80 md:shrink-0 md:border-r md:border-border',
                showSidebar || nav.note ? 'hidden' : 'block',
              )}
            >
              <NoteList
                heading={heading}
                items={list.data}
                loading={list.loading}
                error={list.error?.message}
                selectedId={nav.note}
                onSelect={(id) => onNav({ ...nav, note: id })}
                onNew={newNoteTarget ? createNote : undefined}
                onBack={() => onNav({})}
                emptyText={
                  view === 'search'
                    ? 'No notes match that search.'
                    : view === 'trash'
                      ? 'Trash is empty.'
                      : undefined
                }
              >
                {view === 'search' && (
                  <div className="flex gap-2 border-b border-border px-3 py-2 text-xs">
                    <select
                      aria-label="Filter by notebook"
                      value={nav.nb ?? ''}
                      onChange={(e) =>
                        onNav({ ...nav, nb: e.target.value || undefined, note: undefined })
                      }
                      className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1"
                    >
                      <option value="">All notebooks</option>
                      {books.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Filter by tag"
                      value={nav.tag ?? ''}
                      onChange={(e) =>
                        onNav({ ...nav, tag: e.target.value || undefined, note: undefined })
                      }
                      className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1"
                    >
                      <option value="">All tags</option>
                      {(tags.data ?? []).map((t) => (
                        <option key={t.name} value={t.name}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </NoteList>
            </div>
            <div className={cn('min-w-0 flex-1 bg-paper md:block', nav.note ? 'block' : 'hidden')}>
              {nav.note ? (
                <NotePane
                  noteId={nav.note}
                  notebooks={books}
                  tagSuggestions={(tags.data ?? []).map((t) => t.name)}
                  onBack={() => onNav({ ...nav, note: undefined })}
                  onOpenNote={(id) => {
                    refresh();
                    onNav({ ...nav, note: id });
                  }}
                  onChanged={() => {
                    list.reload();
                    tags.reload();
                  }}
                  onTrashed={() => {
                    refresh();
                    onNav({ ...nav, note: undefined });
                  }}
                />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
                  <img src="/logo-512.png" alt="" className="size-24 rounded-2xl opacity-80" />
                  <p>Select a note, or start a new one.</p>
                </div>
              )}
            </div>
          </>
        )}
      </div>
      {sharingNotebook && (
        <ShareDialog notebook={sharingNotebook} onClose={() => setSharing(undefined)} />
      )}
    </div>
  );
}
