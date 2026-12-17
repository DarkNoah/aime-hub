import { useRef, type ReactNode } from 'react';
import { FolderTree } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';

export function FileTreeSheet({
  title,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetTrigger asChild>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={t('files.openTree')}
          title={t('files.openTree')}
        >
          <FolderTree className="size-4" />
        </Button>
      </SheetTrigger>
      <SheetContent
        side="left"
        className="w-[88vw] max-w-sm gap-0"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          // Browsing the tree should not bring up the mobile keyboard.
          event.preventDefault();
          heading.current?.focus();
        }}
      >
        <SheetTitle
          ref={heading}
          tabIndex={-1}
          className="flex h-16 shrink-0 items-center gap-2 border-b pr-14 pl-4 text-sm outline-none"
        >
          <FolderTree className="size-4 text-muted-foreground" />
          {title}
        </SheetTitle>
        {children}
      </SheetContent>
    </Sheet>
  );
}
