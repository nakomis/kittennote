import { isSafeUrl } from '@kittennote/core';
import Image, { type ImageOptions } from '@tiptap/extension-image';
import { type NodeViewProps, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import { type AttachmentResolver, attachmentIdOf } from '@/lib/attachments';

/**
 * Renders an image node. `kn-attachment:<sha>` sources are resolved to presigned URLs through
 * the extension's resolver (cached; refreshed once if the image fails to load, e.g. on expiry).
 */
export function AttachmentImageView({ node, extension, selected }: NodeViewProps) {
  const src = node.attrs.src as string | null;
  const alt = (node.attrs.alt as string | null) ?? '';
  const resolver = extension.options.resolver as AttachmentResolver | undefined;
  const id = attachmentIdOf(src);
  const [url, setUrl] = useState<string | undefined>(() =>
    !id && src && isSafeUrl(src, true) ? src : undefined,
  );
  const [failed, setFailed] = useState(false);
  const retried = useRef(false);

  useEffect(() => {
    let cancelled = false;
    retried.current = false;
    setFailed(false);
    if (!id) {
      setUrl(src && isSafeUrl(src, true) ? src : undefined);
      return;
    }
    if (!resolver) return;
    resolver.resolve(id).then(
      (u) => !cancelled && setUrl(u),
      () => !cancelled && setFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [id, src, resolver]);

  const onError = () => {
    if (id && resolver && !retried.current) {
      retried.current = true;
      resolver.invalidate(id);
      resolver.resolve(id).then(setUrl, () => setFailed(true));
    } else {
      setFailed(true);
    }
  };

  return (
    <NodeViewWrapper className={`kn-image${selected ? ' is-selected' : ''}`} data-drag-handle>
      {failed ? (
        <span className="kn-image-missing">Image unavailable{alt ? `: ${alt}` : ''}</span>
      ) : url ? (
        <img src={url} alt={alt} onError={onError} draggable={false} />
      ) : (
        <span className="kn-image-loading" role="img" aria-label="Loading image" />
      )}
    </NodeViewWrapper>
  );
}

export interface AttachmentImageOptions extends ImageOptions {
  resolver?: AttachmentResolver;
}

export const AttachmentImage = Image.extend<AttachmentImageOptions>({
  addOptions() {
    return { ...(this.parent?.() as ImageOptions), resolver: undefined };
  },
  addNodeView() {
    return ReactNodeViewRenderer(AttachmentImageView);
  },
});
