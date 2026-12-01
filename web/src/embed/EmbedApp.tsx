import { type Doc, plainTextOf } from '@kittennote/core';
import type { Editor } from '@tiptap/react';
import { EditorContent } from '@tiptap/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type CommandName, insertAttachment, isCommandName, runCommand } from '@/editor/commands';
import { Toolbar } from '@/editor/Toolbar';
import { useKittenEditor } from '@/editor/useKittenEditor';
import { BridgeResolver, type KittenNoteHostApi, type Post, postToHost } from './bridge';

export const CHANGE_DEBOUNCE_MS = 300;

interface Props {
  post?: Post;
  /** Where to install `kittennote` (default: window). */
  target?: Window;
  /** Show the formatting toolbar (off by default: the host usually supplies its own). */
  toolbar?: boolean;
}

/** The title-less editor hosted inside the Apple apps' WKWebView. No auth, no API calls. */
export function EmbedApp({ post = postToHost, target = window, toolbar = false }: Props) {
  const [readOnly, setReadOnly] = useState(false);
  const resolver = useMemo(() => new BridgeResolver(post), [post]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const container = useRef<HTMLDivElement>(null);

  const sendChange = useCallback(
    (editor: Editor) => {
      const doc = editor.getJSON() as Doc;
      post({ type: 'change', doc, plainText: plainTextOf(doc) });
    },
    [post],
  );

  const editor = useKittenEditor({
    editable: !readOnly,
    resolver,
    onOpenFile: (attrs) => post({ type: 'openLink', href: attrs.href }),
    onOpenLink: (href) => post({ type: 'openLink', href }),
    onUpdate: (e) => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => sendChange(e), CHANGE_DEBOUNCE_MS);
    },
  });

  // Install window.kittennote, then tell the host we are ready.
  useEffect(() => {
    if (!editor) return;
    const api: KittenNoteHostApi = {
      setDoc(doc, options) {
        setReadOnly(Boolean(options?.readOnly));
        editor.setEditable(!options?.readOnly, false);
        editor.commands.setContent(doc, { emitUpdate: false });
      },
      setAttachmentUrl: (id, url) => resolver.setUrl(id, url),
      insertAttachment: (args) => {
        insertAttachment(editor, args);
      },
      focus: () => {
        editor.commands.focus();
      },
      exec(command) {
        const { name, arg } =
          typeof command === 'string' ? { name: command, arg: undefined } : command;
        if (isCommandName(name)) runCommand(editor, name as CommandName, arg);
      },
    };
    target.kittennote = api;
    const flush = () => {
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
        timer.current = undefined;
        sendChange(editor);
      }
    };
    editor.on('blur', flush);
    post({ type: 'ready' });
    return () => {
      editor.off('blur', flush);
      clearTimeout(timer.current);
      if (target.kittennote === api) delete target.kittennote;
    };
  }, [editor, resolver, target, post, sendChange]);

  // Report the content height so the host can size the web view.
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let last = -1;
    const report = () => {
      const height = Math.ceil(el.getBoundingClientRect().height || el.scrollHeight);
      if (height !== last) {
        last = height;
        post({ type: 'height', height });
      }
    };
    const observer = new ResizeObserver(report);
    observer.observe(el);
    report();
    return () => observer.disconnect();
  }, [post]);

  return (
    <div ref={container} className="kn-embed px-3 py-2">
      {toolbar && editor && !readOnly && (
        <Toolbar editor={editor} onPickAttachment={() => post({ type: 'pickAttachment' })} />
      )}
      <EditorContent editor={editor} />
    </div>
  );
}
