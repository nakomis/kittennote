import type { Notebook, TagCount } from '@kittennote/core';
import {
  BookOpen,
  FileUp,
  Library,
  LogOut,
  Moon,
  MoreHorizontal,
  Plus,
  Search,
  Sun,
  SunMoon,
  Tag,
  Trash2,
  Users,
} from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import { type FormEvent, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { getTheme, nextTheme, setTheme, type ThemeChoice } from '@/lib/theme';
import { cn } from '@/lib/utils';

export type View = 'all' | 'notebook' | 'tag' | 'shared' | 'trash' | 'search' | 'import';

export interface Location {
  view: View;
  id?: string;
}

interface Props {
  notebooks: Notebook[];
  tags: TagCount[];
  current: Location;
  userEmail?: string;
  query: string;
  onNavigate: (to: Location) => void;
  onSearch: (q: string) => void;
  onCreateNotebook: (name: string) => Promise<void>;
  onRenameNotebook: (id: string, name: string) => Promise<void>;
  onDeleteNotebook: (id: string) => Promise<void>;
  onShare: (notebook: Notebook) => void;
  onLeave: (notebook: Notebook) => Promise<void>;
  onSignOut: () => void;
}

const ROLE_LABEL = { owner: 'Owner', write: 'Can edit', read: 'Read only' } as const;

function NavButton({
  active,
  onClick,
  children,
}: {
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-sidebar-accent',
        active && 'bg-sidebar-accent font-semibold',
      )}
    >
      {children}
    </button>
  );
}

function SectionTitle({
  children,
  action,
}: {
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="mt-5 mb-1 flex items-center justify-between px-2.5 text-[11px] font-semibold tracking-wider text-sidebar-muted uppercase">
      <span>{children}</span>
      {action}
    </div>
  );
}

function NameDialog({
  title,
  initial,
  submitLabel,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await onSubmit(name.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={title}>
        <form onSubmit={submit} className="space-y-3">
          <input
            autoFocus
            aria-label="Notebook name"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>
              {submitLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type Modal =
  | { kind: 'create' }
  | { kind: 'rename'; notebook: Notebook }
  | { kind: 'delete'; notebook: Notebook }
  | { kind: 'leave'; notebook: Notebook };

export function Sidebar(props: Props) {
  const { notebooks, tags, current, userEmail, query, onNavigate } = props;
  const [modal, setModal] = useState<Modal>();
  const [theme, setThemeState] = useState<ThemeChoice>(getTheme);
  const [draftQuery, setDraftQuery] = useState(query);

  const owned = notebooks.filter((n) => n.role === 'owner');
  const shared = notebooks.filter((n) => n.role !== 'owner');
  const total = notebooks.reduce((sum, n) => sum + (n.noteCount ?? 0), 0);
  const ThemeIcon = theme === 'dark' ? Moon : theme === 'light' ? Sun : SunMoon;

  const notebookRow = (n: Notebook) => (
    <li key={n.id} className="group flex items-center">
      <div className="min-w-0 flex-1">
        <NavButton
          active={current.view === 'notebook' && current.id === n.id}
          onClick={() => onNavigate({ view: 'notebook', id: n.id })}
        >
          <BookOpen size={15} aria-hidden />
          <span className="min-w-0 flex-1 truncate">{n.name}</span>
          {n.role !== 'owner' && (
            <span className="rounded-full bg-sidebar-accent px-1.5 text-[10px] text-sidebar-muted">
              {ROLE_LABEL[n.role]}
            </span>
          )}
          <span className="text-xs text-sidebar-muted">{n.noteCount ?? 0}</span>
        </NavButton>
      </div>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            aria-label={`Actions for ${n.name}`}
            className="rounded-md p-1 text-sidebar-muted opacity-60 hover:bg-sidebar-accent hover:opacity-100 focus:opacity-100"
          >
            <MoreHorizontal size={15} />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-sm text-card-foreground shadow-lg"
          >
            {n.role === 'owner' ? (
              <>
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => setModal({ kind: 'rename', notebook: n })}
                >
                  Rename…
                </DropdownMenu.Item>
                <DropdownMenu.Item className="menu-item" onSelect={() => props.onShare(n)}>
                  Share…
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="menu-item"
                  disabled={(n.noteCount ?? 0) > 0}
                  onSelect={() => setModal({ kind: 'delete', notebook: n })}
                >
                  Delete…
                </DropdownMenu.Item>
                {(n.noteCount ?? 0) > 0 && (
                  <p className="px-2 py-1 text-xs text-muted-foreground">
                    Move or trash its notes before deleting the notebook.
                  </p>
                )}
              </>
            ) : (
              <DropdownMenu.Item
                className="menu-item"
                onSelect={() => setModal({ kind: 'leave', notebook: n })}
              >
                Leave notebook…
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </li>
  );

  return (
    <nav
      aria-label="Navigation"
      className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground"
    >
      <div className="flex items-center gap-2.5 px-4 pt-4 pb-3">
        <img src="/logo-512.png" alt="" className="size-8 rounded-lg" />
        <span className="text-lg font-bold tracking-tight">KittenNote</span>
      </div>
      <search>
        <form
          className="px-3 pb-2"
          onSubmit={(e) => {
            e.preventDefault();
            props.onSearch(draftQuery.trim());
          }}
        >
          <label className="flex items-center gap-2 rounded-md bg-sidebar-accent px-2.5 py-1.5">
            <Search size={14} aria-hidden className="text-sidebar-muted" />
            <input
              type="search"
              aria-label="Search notes"
              placeholder="Search"
              value={draftQuery}
              onChange={(e) => setDraftQuery(e.target.value)}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-sidebar-muted"
            />
          </label>
        </form>
      </search>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <NavButton active={current.view === 'all'} onClick={() => onNavigate({ view: 'all' })}>
          <Library size={15} aria-hidden />
          <span className="flex-1">All notes</span>
          <span className="text-xs text-sidebar-muted">{total}</span>
        </NavButton>

        <SectionTitle
          action={
            <button
              type="button"
              aria-label="New notebook"
              className="rounded p-0.5 hover:bg-sidebar-accent"
              onClick={() => setModal({ kind: 'create' })}
            >
              <Plus size={14} />
            </button>
          }
        >
          Notebooks
        </SectionTitle>
        <ul>{owned.map(notebookRow)}</ul>
        {owned.length === 0 && (
          <p className="px-2.5 text-xs text-sidebar-muted">No notebooks yet.</p>
        )}

        {shared.length > 0 && (
          <>
            <SectionTitle>Shared with me</SectionTitle>
            <NavButton
              active={current.view === 'shared'}
              onClick={() => onNavigate({ view: 'shared' })}
            >
              <Users size={15} aria-hidden />
              <span className="flex-1">All shared notes</span>
            </NavButton>
            <ul>{shared.map(notebookRow)}</ul>
          </>
        )}

        {tags.length > 0 && (
          <>
            <SectionTitle>Tags</SectionTitle>
            <ul>
              {tags.map((t) => (
                <li key={t.name}>
                  <NavButton
                    active={current.view === 'tag' && current.id === t.name}
                    onClick={() => onNavigate({ view: 'tag', id: t.name })}
                  >
                    <Tag size={14} aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{t.name}</span>
                    <span className="text-xs text-sidebar-muted">{t.count}</span>
                  </NavButton>
                </li>
              ))}
            </ul>
          </>
        )}

        <div className="mt-5 border-t border-sidebar-accent pt-3">
          <NavButton
            active={current.view === 'trash'}
            onClick={() => onNavigate({ view: 'trash' })}
          >
            <Trash2 size={15} aria-hidden /> Trash
          </NavButton>
          <NavButton
            active={current.view === 'import'}
            onClick={() => onNavigate({ view: 'import' })}
          >
            <FileUp size={15} aria-hidden /> Import from Evernote
          </NavButton>
        </div>
      </div>

      <div className="flex items-center gap-1 border-t border-sidebar-accent px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-xs text-sidebar-muted" title={userEmail}>
          {userEmail ?? 'Signed in'}
        </span>
        <button
          type="button"
          aria-label={`Theme: ${theme}`}
          title={`Theme: ${theme}`}
          className="rounded-md p-1.5 hover:bg-sidebar-accent"
          onClick={() => {
            const next = nextTheme(theme);
            setTheme(next);
            setThemeState(next);
          }}
        >
          <ThemeIcon size={15} />
        </button>
        <button
          type="button"
          aria-label="Sign out"
          title="Sign out"
          className="rounded-md p-1.5 hover:bg-sidebar-accent"
          onClick={props.onSignOut}
        >
          <LogOut size={15} />
        </button>
      </div>

      {modal?.kind === 'create' && (
        <NameDialog
          title="New notebook"
          initial=""
          submitLabel="Create"
          onSubmit={props.onCreateNotebook}
          onClose={() => setModal(undefined)}
        />
      )}
      {modal?.kind === 'rename' && (
        <NameDialog
          title="Rename notebook"
          initial={modal.notebook.name}
          submitLabel="Rename"
          onSubmit={(name) => props.onRenameNotebook(modal.notebook.id, name)}
          onClose={() => setModal(undefined)}
        />
      )}
      <ConfirmDialog
        open={modal?.kind === 'delete'}
        title="Delete notebook?"
        description={`“${modal?.kind === 'delete' ? modal.notebook.name : ''}” will be deleted. This cannot be undone.`}
        confirmLabel="Delete notebook"
        destructive
        onCancel={() => setModal(undefined)}
        onConfirm={async () => {
          if (modal?.kind === 'delete') await props.onDeleteNotebook(modal.notebook.id);
          setModal(undefined);
        }}
      />
      <ConfirmDialog
        open={modal?.kind === 'leave'}
        title="Leave notebook?"
        description={`You will lose access to “${modal?.kind === 'leave' ? modal.notebook.name : ''}” until the owner shares it again.`}
        confirmLabel="Leave"
        destructive
        onCancel={() => setModal(undefined)}
        onConfirm={async () => {
          if (modal?.kind === 'leave') await props.onLeave(modal.notebook);
          setModal(undefined);
        }}
      />
    </nav>
  );
}
