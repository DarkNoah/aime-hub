import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  CopyX,
  File,
  ListX,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DiscardEditsDialog } from './discard-edits-dialog';
import type { FileManagerState } from './use-file-manager';

export function FileTabs({ state }: { state: FileManagerState }) {
  const { t } = useTranslation();
  const { tabs, selected, edits, closeTabs } = state;
  const paths = tabs.map((tab) => tab.path);
  const activeTabRef = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState<string[] | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [selected, tabs.length]);

  function requestClose(targets: string[]) {
    if (targets.some(edits.isDirty)) setClosing(targets);
    else closeTabs(targets);
  }
  return (
    <>
      <ScrollArea className="w-full shrink-0 border-b bg-muted/30">
        <TabsList
          variant="line"
          aria-label={t('files.openFiles')}
          className="h-10 justify-start gap-0 p-0"
        >
          {paths.map((path, index) => (
            <ContextMenu key={path}>
              <ContextMenuTrigger asChild>
                <div
                  ref={path === selected ? activeTabRef : undefined}
                  className="flex h-full max-w-56 items-center border-r data-[state=open]:bg-muted"
                >
                  <TabsTrigger
                    value={path}
                    title={path}
                    className="h-full min-w-0 rounded-none px-3 text-xs after:bottom-0"
                  >
                    <File className="size-3.5" />
                    <span className="truncate">{path.split('/').at(-1)}</span>
                    {edits.isDirty(path) && (
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-primary"
                        aria-label={t('files.unsaved')}
                      />
                    )}
                  </TabsTrigger>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="mr-1 size-6 shrink-0"
                    aria-label={t('files.closeFile', { name: path })}
                    disabled={edits.get(path)?.saving}
                    onClick={() => requestClose([path])}
                  >
                    <X className="size-3" />
                  </Button>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <FileTabMenuItems
                  paths={paths}
                  index={index}
                  edits={edits}
                  onClose={requestClose}
                />
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </TabsList>
        <ScrollBar orientation="horizontal" />
      </ScrollArea>
      <DiscardEditsDialog
        open={closing !== null}
        dirtyPaths={closing?.filter(edits.isDirty)}
        onCancel={() => setClosing(null)}
        onDiscard={() => {
          if (closing) closeTabs(closing);
          setClosing(null);
        }}
      />
    </>
  );
}

function FileTabMenuItems({
  paths,
  index,
  edits,
  onClose,
}: {
  paths: string[];
  index: number;
  edits: FileManagerState['edits'];
  onClose: (targets: string[]) => void;
}) {
  const { t } = useTranslation();
  const actions = [
    { label: t('files.closeTab'), icon: X, targets: [paths[index]] },
    {
      label: t('files.closeOtherTabs'),
      icon: CopyX,
      targets: paths.filter((_, i) => i !== index),
    },
    {
      label: t('files.closeTabsToLeft'),
      icon: ArrowLeftToLine,
      targets: paths.slice(0, index),
    },
    {
      label: t('files.closeTabsToRight'),
      icon: ArrowRightToLine,
      targets: paths.slice(index + 1),
    },
    { label: t('files.closeAllTabs'), icon: ListX, targets: paths },
  ];
  return actions.map(({ label, icon: Icon, targets }) => (
    <ContextMenuItem
      key={label}
      disabled={
        !targets.length || targets.some((path) => edits.get(path)?.saving)
      }
      onSelect={() => onClose(targets)}
    >
      <Icon />
      {label}
    </ContextMenuItem>
  ));
}
