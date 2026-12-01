import { isSafeUrl } from '@kittennote/core';
import Highlight from '@tiptap/extension-highlight';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import { TableKit } from '@tiptap/extension-table';
import Typography from '@tiptap/extension-typography';
import { Placeholder } from '@tiptap/extensions';
import StarterKit from '@tiptap/starter-kit';
import type { AttachmentResolver } from '@/lib/attachments';
import { AttachmentImage } from './AttachmentImage';
import { FileAttachment, type FileAttrs } from './FileAttachment';

export interface ExtensionOptions {
  resolver: AttachmentResolver;
  /** Called when a file chip is activated. */
  onOpenFile?: (attrs: FileAttrs) => void;
  placeholder?: string;
}

/**
 * The editor's schema. Node and mark names must stay within packages/core/src/doc.ts
 * (NodeType / MarkType); anything else would be rejected by the API's validateDoc.
 */
export function createExtensions(options: ExtensionOptions) {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: 'https',
        isAllowedUri: (url, ctx) => isSafeUrl(url) && ctx.defaultValidate(url),
      },
    }),
    Highlight,
    Subscript,
    Superscript,
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: false } }),
    AttachmentImage.configure({ resolver: options.resolver, allowBase64: false }),
    FileAttachment.configure({ onOpen: options.onOpenFile }),
    Typography,
    Placeholder.configure({ placeholder: options.placeholder ?? 'Start writing…' }),
  ];
}
