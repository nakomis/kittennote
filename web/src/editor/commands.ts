import type { Editor } from '@tiptap/react';
import { normaliseHref } from '@/lib/links';

export const COMMAND_NAMES = [
  'bold',
  'italic',
  'underline',
  'strike',
  'code',
  'highlight',
  'subscript',
  'superscript',
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'bulletList',
  'orderedList',
  'taskList',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'indent',
  'outdent',
  'table',
  'addRowAfter',
  'addColumnAfter',
  'deleteRow',
  'deleteColumn',
  'deleteTable',
  'link',
  'unlink',
  'undo',
  'redo',
] as const;

export type CommandName = (typeof COMMAND_NAMES)[number];

export function isCommandName(value: string): value is CommandName {
  return (COMMAND_NAMES as readonly string[]).includes(value);
}

/** Runs a named editor command. `arg` is the href for `link`. Returns whether it was applied. */
export function runCommand(editor: Editor, name: CommandName, arg?: string): boolean {
  const chain = editor.chain().focus();
  switch (name) {
    case 'bold':
      return chain.toggleBold().run();
    case 'italic':
      return chain.toggleItalic().run();
    case 'underline':
      return chain.toggleUnderline().run();
    case 'strike':
      return chain.toggleStrike().run();
    case 'code':
      return chain.toggleCode().run();
    case 'highlight':
      return chain.toggleHighlight().run();
    case 'subscript':
      return chain.toggleSubscript().run();
    case 'superscript':
      return chain.toggleSuperscript().run();
    case 'paragraph':
      return chain.setParagraph().run();
    case 'heading1':
      return chain.toggleHeading({ level: 1 }).run();
    case 'heading2':
      return chain.toggleHeading({ level: 2 }).run();
    case 'heading3':
      return chain.toggleHeading({ level: 3 }).run();
    case 'bulletList':
      return chain.toggleBulletList().run();
    case 'orderedList':
      return chain.toggleOrderedList().run();
    case 'taskList':
      return chain.toggleTaskList().run();
    case 'blockquote':
      return chain.toggleBlockquote().run();
    case 'codeBlock':
      return chain.toggleCodeBlock().run();
    case 'horizontalRule':
      return chain.setHorizontalRule().run();
    case 'indent':
      return editor.isActive('taskItem')
        ? chain.sinkListItem('taskItem').run()
        : chain.sinkListItem('listItem').run();
    case 'outdent':
      return editor.isActive('taskItem')
        ? chain.liftListItem('taskItem').run()
        : chain.liftListItem('listItem').run();
    case 'table':
      return chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    case 'addRowAfter':
      return chain.addRowAfter().run();
    case 'addColumnAfter':
      return chain.addColumnAfter().run();
    case 'deleteRow':
      return chain.deleteRow().run();
    case 'deleteColumn':
      return chain.deleteColumn().run();
    case 'deleteTable':
      return chain.deleteTable().run();
    case 'link': {
      const href = normaliseHref(arg ?? '');
      if (!href) return false;
      return chain.extendMarkRange('link').setLink({ href }).run();
    }
    case 'unlink':
      return chain.extendMarkRange('link').unsetLink().run();
    case 'undo':
      return chain.undo().run();
    case 'redo':
      return chain.redo().run();
  }
}

export interface AttachmentInsert {
  id: string;
  mime: string;
  filename: string;
  size?: number;
  width?: number;
  height?: number;
}

/** Inserts an image or file chip pointing at `kn-attachment:<id>`. */
export function insertAttachment(editor: Editor, a: AttachmentInsert, pos?: number): boolean {
  const href = `kn-attachment:${a.id}`;
  const node = a.mime.startsWith('image/')
    ? {
        type: 'image',
        attrs: {
          src: href,
          alt: a.filename,
          ...(a.width ? { width: a.width } : {}),
          ...(a.height ? { height: a.height } : {}),
        },
      }
    : {
        type: 'fileAttachment',
        attrs: { href, filename: a.filename, mime: a.mime, size: a.size ?? 0 },
      };
  // A trailing paragraph leaves the cursor after the new block, so the next insert doesn't replace it.
  const content = [node, { type: 'paragraph' }];
  const chain = editor.chain().focus();
  return (
    pos === undefined ? chain.insertContent(content) : chain.insertContentAt(pos, content)
  ).run();
}
