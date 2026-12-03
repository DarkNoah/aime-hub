import { memo, type ComponentProps } from 'react';
import type { ExtraProps } from 'streamdown';
import { BrowserLink } from '@/components/browser/browser-link';
import { useWorkspaceFile } from '@/components/file-manager/context';
import { cn } from '@/lib/utils';
import {
  getMarkdownWebUrl,
  getWorkspaceFileTarget,
  isEncodedWorkspaceFileLink,
  isWorkspaceDirectoryLink,
} from './markdown-file-link';

type MarkdownLinkProps = ComponentProps<'a'> & ExtraProps;

export const MarkdownLink = memo(
  ({
    children,
    className,
    href,
    onAuxClick,
    onClick,
    ...props
  }: MarkdownLinkProps) => {
    // Streamdown's syntax node is renderer metadata, not an anchor attribute.
    delete props.node;
    const openFile = useWorkspaceFile();
    const linkClassName = cn(
      'font-medium text-primary underline underline-offset-4',
      className,
    );

    if (isEncodedWorkspaceFileLink(href)) {
      const file = getWorkspaceFileTarget(href);
      if (!file || !openFile) return <span>{children}</span>;
      const directory = isWorkspaceDirectoryLink(href);

      return (
        <a
          {...props}
          className={linkClassName}
          href="#"
          title={
            props.title ?? `${file.path}${file.line ? `:${file.line}` : ''}`
          }
          onAuxClick={(event) => {
            onAuxClick?.(event);
            if (!event.defaultPrevented && event.button === 1)
              event.preventDefault();
          }}
          onClick={(event) => {
            onClick?.(event);
            if (event.defaultPrevented) return;
            event.preventDefault();
            openFile(file.path, directory ? 'directory' : 'file', file.line);
          }}
        >
          {children}
        </a>
      );
    }

    if (href?.toLowerCase() === 'streamdown:incomplete-link') {
      return (
        <span className={className} data-incomplete="true">
          {children}
        </span>
      );
    }

    if (href && /^https?:/i.test(href)) {
      const url = getMarkdownWebUrl(href);
      if (!url) return <span>{children}</span>;
      return (
        <BrowserLink
          {...props}
          className={linkClassName}
          href={url.href}
          onAuxClick={onAuxClick}
          onClick={onClick}
          rel="noopener noreferrer"
          target="_blank"
          title={props.title ?? url.href}
        >
          {children}
        </BrowserLink>
      );
    }

    return (
      <a
        {...props}
        className={linkClassName}
        href={href}
        onAuxClick={onAuxClick}
        onClick={onClick}
      >
        {children}
      </a>
    );
  },
);

MarkdownLink.displayName = 'MarkdownLink';
