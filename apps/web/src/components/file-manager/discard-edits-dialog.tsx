import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export function DiscardEditsDialog({
  open,
  dirtyPaths,
  onCancel,
  onDiscard,
}: {
  open: boolean;
  dirtyPaths?: string[];
  onCancel: () => void;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onCancel();
      }}
    >
      <DialogContent>
        <DialogHeader className="min-w-0">
          <DialogTitle>{t('files.discardTitle')}</DialogTitle>
          <DialogDescription>
            {t(dirtyPaths ? 'files.discardFilesHint' : 'files.discardHint')}
          </DialogDescription>
        </DialogHeader>
        {dirtyPaths && (
          <ScrollArea
            className="min-w-0 rounded-md border bg-muted/40"
            viewportProps={{ className: 'max-h-40 [&>div]:!block' }}
          >
            <ul className="space-y-1 p-3 font-mono text-xs break-all">
              {dirtyPaths.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          </ScrollArea>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {t('files.keepEditing')}
          </Button>
          <Button variant="destructive" onClick={onDiscard}>
            {t('files.discard')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
