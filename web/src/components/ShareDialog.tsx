import { ApiRequestError, type Notebook, type Share, type ShareRole } from '@kittennote/core';
import { type FormEvent, useState } from 'react';
import { errorMessage, useClient } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { useAsync } from '@/hooks/useAsync';

interface Props {
  notebook: Notebook;
  onClose: () => void;
}

export const UNKNOWN_USER_MESSAGE =
  'No one with that email is registered yet. They need to sign in to KittenNote once first.';

/** Owner-only: list, add, re-role and revoke a notebook's shares. */
export function ShareDialog({ notebook, onClose }: Props) {
  const client = useClient();
  const shares = useAsync(() => client.listShares(notebook.id), [client, notebook.id]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<ShareRole>('read');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const put = async (target: string, newRole: ShareRole) => {
    setBusy(true);
    setError(undefined);
    try {
      await client.putShare(notebook.id, { email: target, role: newRole });
      shares.reload();
      return true;
    } catch (e) {
      setError(
        e instanceof ApiRequestError && e.status === 404 && e.code === 'unknown_user'
          ? UNKNOWN_USER_MESSAGE
          : errorMessage(e),
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    if (await put(email.trim(), role)) setEmail('');
  };

  const revoke = async (share: Share) => {
    setError(undefined);
    try {
      await client.deleteShare(notebook.id, share.userId);
      shares.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={`Share “${notebook.name}”`}
        description="People you share with see this notebook under “Shared with me”."
      >
        <form onSubmit={add} className="flex flex-wrap gap-2">
          <input
            type="email"
            aria-label="Email address"
            placeholder="name@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm"
          />
          <select
            aria-label="Role for new share"
            value={role}
            onChange={(e) => setRole(e.target.value as ShareRole)}
            className="rounded-md border border-border bg-background px-2 text-sm"
          >
            <option value="read">Can read</option>
            <option value="write">Can edit</option>
          </select>
          <Button type="submit" disabled={busy || !email.trim()}>
            Share
          </Button>
        </form>
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
        <ul className="mt-4 divide-y divide-border" aria-label="Current shares">
          {shares.loading && <li className="py-2 text-sm text-muted-foreground">Loading…</li>}
          {shares.data?.length === 0 && (
            <li className="py-2 text-sm text-muted-foreground">Not shared with anyone yet.</li>
          )}
          {shares.data?.map((s) => (
            <li key={s.userId} className="flex items-center gap-2 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{s.email}</span>
              <select
                aria-label={`Role for ${s.email}`}
                value={s.role}
                onChange={(e) => void put(s.email, e.target.value as ShareRole)}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs"
              >
                <option value="read">Can read</option>
                <option value="write">Can edit</option>
              </select>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => revoke(s)}
                aria-label={`Revoke ${s.email}`}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex justify-end">
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
