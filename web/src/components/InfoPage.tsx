import type { ReactNode } from 'react';

interface Props {
  title: string;
  children: ReactNode;
}

/** Shared shell for the public pages (privacy, support): readable prose on the cream paper. */
export function InfoPage({ title, children }: Props) {
  return (
    <div className="h-full overflow-y-auto bg-paper text-foreground">
      <main className="mx-auto max-w-[70ch] px-6 py-10 leading-relaxed">
        <header className="mb-8 flex items-center gap-4">
          <img src="/logo-512.png" alt="" className="size-14 rounded-2xl shadow-md" />
          <div>
            <p className="text-sm font-semibold tracking-tight text-muted-foreground">KittenNote</p>
            <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
          </div>
        </header>
        <div className="space-y-4 [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-semibold [&_a]:text-secondary [&_a]:underline [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-6">
          {children}
        </div>
        <nav
          aria-label="Site"
          className="mt-12 flex flex-wrap gap-4 border-t border-border pt-4 text-sm [&_a]:text-secondary [&_a]:underline"
        >
          <a href="/">Home</a>
          <a href="/privacy">Privacy</a>
          <a href="/support">Support</a>
        </nav>
      </main>
    </div>
  );
}
