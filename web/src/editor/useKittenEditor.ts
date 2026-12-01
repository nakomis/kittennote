import type { Doc } from '@kittennote/core';
import { type Editor, useEditor } from '@tiptap/react';
import { useEffect, useMemo, useRef } from 'react';
import type { AttachmentResolver } from '@/lib/attachments';
import { createExtensions } from './extensions';
import type { FileAttrs } from './FileAttachment';

export interface UseKittenEditorOptions {
  content?: Doc | null;
  editable: boolean;
  resolver: AttachmentResolver;
  placeholder?: string;
  onOpenFile?: (attrs: FileAttrs) => void;
  /** Files pasted or dropped into the editor. `pos` is the drop position, if any. */
  onFiles?: (files: File[], pos?: number) => void;
  /** Fired for user edits only (not for programmatic setContent). */
  onUpdate?: (editor: Editor) => void;
  onOpenLink?: (href: string) => void;
}

/** The one TipTap editor, shared by the web app and the embeddable bundle. */
export function useKittenEditor(options: UseKittenEditorOptions): Editor | null {
  const latest = useRef(options);
  latest.current = options;

  const extensions = useMemo(
    () =>
      createExtensions({
        resolver: options.resolver,
        placeholder: options.placeholder,
        onOpenFile: (attrs) => latest.current.onOpenFile?.(attrs),
      }),
    [options.resolver, options.placeholder],
  );

  const editor = useEditor(
    {
      extensions,
      content: options.content ?? undefined,
      editable: options.editable,
      editorProps: {
        attributes: { class: 'kn-prose', 'aria-label': 'Note body', role: 'textbox' },
        handlePaste: (_view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (files.length === 0 || !latest.current.onFiles) return false;
          event.preventDefault();
          latest.current.onFiles(files);
          return true;
        },
        handleDrop: (view, event, _slice, moved) => {
          const files = Array.from(event.dataTransfer?.files ?? []);
          if (moved || files.length === 0 || !latest.current.onFiles) return false;
          event.preventDefault();
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          latest.current.onFiles(files, pos);
          return true;
        },
        handleClick: (_view, _pos, event) => {
          const anchor = (event.target as HTMLElement | null)?.closest?.('a[href]');
          const href = anchor?.getAttribute('href');
          if (href && latest.current.onOpenLink) {
            event.preventDefault();
            latest.current.onOpenLink(href);
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor: e }) => latest.current.onUpdate?.(e),
    },
    [extensions],
  );

  // Keep editability in step without rebuilding the editor.
  const { editable } = options;
  useEffect(() => {
    if (editor && editor.isEditable !== editable) editor.setEditable(editable, false);
  }, [editor, editable]);
  return editor;
}
