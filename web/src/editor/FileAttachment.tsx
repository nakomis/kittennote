import { mergeAttributes, Node } from '@tiptap/core';
import { type NodeViewProps, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { FileText, Paperclip } from 'lucide-react';
import { formatBytes } from '@/lib/format';

export interface FileAttrs {
  /** `kn-attachment:<sha256>` */
  href: string;
  filename: string;
  mime: string;
  size: number;
}

export interface FileAttachmentOptions {
  onOpen?: (attrs: FileAttrs) => void;
}

export function FileChipView({ node, extension }: NodeViewProps) {
  const attrs = node.attrs as FileAttrs;
  const onOpen = (extension.options as FileAttachmentOptions).onOpen;
  const Icon = attrs.mime === 'application/pdf' ? FileText : Paperclip;
  return (
    <NodeViewWrapper className="kn-file" data-drag-handle>
      <button
        type="button"
        className="kn-file-chip"
        contentEditable={false}
        onClick={() => onOpen?.(attrs)}
        title={attrs.filename}
      >
        <Icon aria-hidden size={16} />
        <span className="kn-file-name">{attrs.filename || 'Attachment'}</span>
        {attrs.size > 0 && <span className="kn-file-size">{formatBytes(attrs.size)}</span>}
      </button>
    </NodeViewWrapper>
  );
}

/** A file attached to the note: shown as a chip, content-addressed via `kn-attachment:<sha>`. */
export const FileAttachment = Node.create<FileAttachmentOptions>({
  name: 'fileAttachment',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addOptions() {
    return { onOpen: undefined };
  },

  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-href'),
        renderHTML: (attrs) => ({ 'data-href': attrs.href as string }),
      },
      filename: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-filename') ?? '',
        renderHTML: (attrs) => ({ 'data-filename': attrs.filename as string }),
      },
      mime: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-mime') ?? '',
        renderHTML: (attrs) => ({ 'data-mime': attrs.mime as string }),
      },
      size: {
        default: 0,
        parseHTML: (el) => Number(el.getAttribute('data-size') ?? 0),
        renderHTML: (attrs) => ({ 'data-size': String(attrs.size) }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-file-attachment]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes({ 'data-file-attachment': '' }, HTMLAttributes),
      String(node.attrs.filename ?? ''),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(FileChipView);
  },
});
