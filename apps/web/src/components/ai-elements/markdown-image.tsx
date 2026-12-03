import { useContext, type ComponentProps } from 'react';
import type { ExtraProps } from 'streamdown';
import { fileMediaTypes } from '@aime/shared/files';
import { AudioClip } from '@/components/audio/audio-clip';
import { WorkspaceFileThreadContext } from '@/components/file-manager/context';
import { WorkspaceAttachment } from '@/components/file-manager/workspace-attachment';
import { PreviewImage } from '@/components/image-viewer/preview-image';
import { cn } from '@/lib/utils';
import {
  getMarkdownWebUrl,
  getWorkspaceFileTarget,
  isEncodedWorkspaceFileLink,
} from './markdown-file-link';

type MarkdownImageProps = ComponentProps<'img'> & ExtraProps;

export function MarkdownImage({
  src,
  alt = '',
  className,
  title,
}: MarkdownImageProps) {
  const threadId = useContext(WorkspaceFileThreadContext);
  if (typeof src !== 'string' || !src) return <span>{alt}</span>;
  if (!isEncodedWorkspaceFileLink(src)) {
    const url = getMarkdownWebUrl(src);
    const filename = url?.pathname.split('/').at(-1) ?? '';
    const extension = filename.match(/\.[^.]+$/)?.[0].toLowerCase();
    const media = extension && fileMediaTypes[extension];
    if (media && media[0] === 'audio') {
      return (
        <AudioClip
          inline
          src={src}
          filename={filename}
          label={alt || filename}
          mediaType={media[1]}
          className={cn('my-2', className)}
        />
      );
    }
    if (media && media[0] === 'video') {
      return (
        <video
          controls
          playsInline
          preload="none"
          src={src}
          aria-label={alt || filename}
          title={title}
          className={cn(
            'my-2 block max-h-[60vh] max-w-full rounded-lg',
            className,
          )}
        />
      );
    }
    return (
      <PreviewImage
        inline
        src={src}
        alt={alt}
        title={title}
        referrerPolicy="no-referrer"
        containerClassName="mx-0 my-2 grid"
        className={cn(
          'max-h-[60vh] max-w-full rounded-lg object-contain',
          className,
        )}
      />
    );
  }
  const target = getWorkspaceFileTarget(src);
  return target ? (
    <WorkspaceAttachment
      threadId={threadId}
      file={{
        path: target.path,
        name: target.path.split('/').at(-1) || target.path,
        label: alt,
      }}
      title={title}
      className={cn('my-2', className)}
    />
  ) : (
    <span>{alt}</span>
  );
}
