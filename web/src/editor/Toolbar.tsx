import { type Editor, useEditorState } from '@tiptap/react';
import {
  Bold,
  CheckSquare,
  Code,
  Code2,
  Highlighter,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  type LucideIcon,
  Minus,
  Paperclip,
  Quote,
  Redo2,
  Strikethrough,
  Table as TableIcon,
  Underline,
  Undo2,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { normaliseHref } from '@/lib/links';
import { cn } from '@/lib/utils';
import { type CommandName, runCommand } from './commands';

interface Props {
  editor: Editor;
  /** Opens the file picker (web) or asks the host app to (embed). */
  onPickAttachment?: () => void;
}

interface Item {
  command: CommandName;
  label: string;
  Icon?: LucideIcon;
  text?: string;
  active?: string | [string, Record<string, unknown>];
}

const GROUPS: Item[][] = [
  [
    { command: 'heading1', label: 'Heading 1', text: 'H1', active: ['heading', { level: 1 }] },
    { command: 'heading2', label: 'Heading 2', text: 'H2', active: ['heading', { level: 2 }] },
  ],
  [
    { command: 'bold', label: 'Bold', Icon: Bold, active: 'bold' },
    { command: 'italic', label: 'Italic', Icon: Italic, active: 'italic' },
    { command: 'underline', label: 'Underline', Icon: Underline, active: 'underline' },
    { command: 'strike', label: 'Strikethrough', Icon: Strikethrough, active: 'strike' },
    { command: 'highlight', label: 'Highlight', Icon: Highlighter, active: 'highlight' },
    { command: 'code', label: 'Inline code', Icon: Code, active: 'code' },
  ],
  [
    { command: 'bulletList', label: 'Bulleted list', Icon: List, active: 'bulletList' },
    { command: 'orderedList', label: 'Numbered list', Icon: ListOrdered, active: 'orderedList' },
    { command: 'taskList', label: 'Checklist', Icon: CheckSquare, active: 'taskList' },
    { command: 'blockquote', label: 'Quote', Icon: Quote, active: 'blockquote' },
    { command: 'codeBlock', label: 'Code block', Icon: Code2, active: 'codeBlock' },
    { command: 'horizontalRule', label: 'Divider', Icon: Minus },
  ],
];

function activeKey(item: Item): string {
  return typeof item.active === 'string' ? item.active : JSON.stringify(item.active);
}

export function Toolbar({ editor, onPickAttachment }: Props) {
  const [linkOpen, setLinkOpen] = useState(false);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      active: GROUPS.flat()
        .filter(
          (i) =>
            i.active &&
            (typeof i.active === 'string' ? e.isActive(i.active) : e.isActive(...i.active)),
        )
        .map(activeKey),
      link: e.isActive('link'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });

  const btn = (
    label: string,
    onClick: () => void,
    content: React.ReactNode,
    pressed = false,
    disabled = false,
  ) => (
    <Button
      key={label}
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      className={cn(pressed && 'bg-primary/20 text-foreground')}
      // Keep the editor selection: don't let the button steal focus on mousedown.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {content}
    </Button>
  );

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className="kn-toolbar flex flex-wrap items-center gap-0.5 border-b border-border px-2 py-1"
    >
      {btn('Undo', () => runCommand(editor, 'undo'), <Undo2 size={16} />, false, !state.canUndo)}
      {btn('Redo', () => runCommand(editor, 'redo'), <Redo2 size={16} />, false, !state.canRedo)}
      {GROUPS.map((group) => (
        <div
          key={group[0].command}
          className="flex items-center gap-0.5 border-l border-border pl-0.5"
        >
          {group.map((item) =>
            btn(
              item.label,
              () => runCommand(editor, item.command),
              item.Icon ? (
                <item.Icon size={16} />
              ) : (
                <span className="text-xs font-bold">{item.text}</span>
              ),
              state.active.includes(activeKey(item)),
            ),
          )}
        </div>
      ))}
      <div className="flex items-center gap-0.5 border-l border-border pl-0.5">
        {btn('Link', () => setLinkOpen(true), <LinkIcon size={16} />, state.link)}
        {btn(
          'Insert table',
          () => runCommand(editor, 'table'),
          <TableIcon size={16} />,
          state.table,
        )}
        {onPickAttachment && btn('Attach file or image', onPickAttachment, <Paperclip size={16} />)}
      </div>
      {state.table && (
        <div className="flex items-center gap-1 border-l border-border pl-1 text-xs">
          <Button size="sm" variant="ghost" onClick={() => runCommand(editor, 'addRowAfter')}>
            + Row
          </Button>
          <Button size="sm" variant="ghost" onClick={() => runCommand(editor, 'addColumnAfter')}>
            + Column
          </Button>
          <Button size="sm" variant="ghost" onClick={() => runCommand(editor, 'deleteRow')}>
            − Row
          </Button>
          <Button size="sm" variant="ghost" onClick={() => runCommand(editor, 'deleteColumn')}>
            − Column
          </Button>
          <Button size="sm" variant="ghost" onClick={() => runCommand(editor, 'deleteTable')}>
            Delete table
          </Button>
        </div>
      )}
      {linkOpen && (
        <LinkDialog
          open
          initial={(editor.getAttributes('link').href as string | undefined) ?? ''}
          onClose={() => setLinkOpen(false)}
          onSubmit={(href) => {
            setLinkOpen(false);
            if (href === '') runCommand(editor, 'unlink');
            else runCommand(editor, 'link', href);
          }}
        />
      )}
    </div>
  );
}

function LinkDialog({
  open,
  initial,
  onClose,
  onSubmit,
}: {
  open: boolean;
  initial: string;
  onClose: () => void;
  onSubmit: (href: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string>();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim() === '') return onSubmit('');
    const href = normaliseHref(value);
    if (!href) return setError('That address is not allowed. Use http, https, mailto or tel.');
    onSubmit(href);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="Link" description="Leave empty to remove the link.">
        <form onSubmit={submit} className="space-y-3">
          <input
            aria-label="Link address"
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(undefined);
            }}
            placeholder="https://…"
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
            <Button type="submit">Apply</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
