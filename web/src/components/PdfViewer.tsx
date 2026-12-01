import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface Props {
  url: string;
  filename: string;
  onClose: () => void;
}

/**
 * Shows a PDF from a presigned URL. The iframe is sandboxed WITHOUT allow-same-origin, so even a
 * hostile PDF/HTML payload cannot reach this app's storage, cookies or tokens.
 */
export function PdfViewer({ url, filename, onClose }: Props) {
  return (
    <aside
      aria-label={`Viewing ${filename}`}
      className="flex h-full min-h-0 flex-col border-l border-border bg-card"
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{filename}</span>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm text-secondary underline underline-offset-2"
        >
          Open in new tab
        </a>
        <Button variant="ghost" size="icon" aria-label="Close viewer" onClick={onClose}>
          <X size={16} />
        </Button>
      </div>
      <iframe
        title={filename}
        src={url}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 bg-white"
      />
    </aside>
  );
}
