import versionData from '@/version.json';

export function Footer() {
  return (
    <footer className="border-t border-sidebar-accent px-4 py-2 text-center text-[11px] text-sidebar-muted">
      v{versionData.version} · KittenNote ·{' '}
      <a href="/privacy" className="underline">
        Privacy
      </a>{' '}
      &middot;{' '}
      <a href="/support" className="underline">
        Support
      </a>
    </footer>
  );
}
