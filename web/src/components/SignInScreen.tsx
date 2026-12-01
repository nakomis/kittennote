import { Button } from '@/components/ui/button';

interface Props {
  error?: string;
  onSignIn: () => void;
}

export function SignInScreen({ error, onSignIn }: Props) {
  return (
    <main className="flex h-full flex-col items-center justify-center gap-5 bg-paper p-8 text-center">
      <img src="/logo-512.png" alt="" className="size-32 rounded-3xl shadow-md" />
      <h1 className="text-3xl font-bold tracking-tight">KittenNote</h1>
      <p className="max-w-sm text-muted-foreground">
        Your notes, curled up somewhere warm. Sign in to carry on.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button onClick={onSignIn}>Sign in</Button>
      <p className="text-xs text-muted-foreground">
        <a href="/privacy" className="underline">
          Privacy
        </a>{' '}
        &middot;{' '}
        <a href="/support" className="underline">
          Support
        </a>
      </p>
    </main>
  );
}
