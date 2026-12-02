import { lazy, Suspense } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Cable } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope } from '@aime/shared/channels';
import { Button } from '@/components/ui/button';
import { LoadingState } from '@/components/loading-state';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';

const ChannelsManager = lazy(() =>
  import('@/components/channels/manager').then((m) => ({
    default: m.ChannelsManager,
  })),
);

export function ChannelsSettingsSheet({ projectId, pluginId }: ChannelScope) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const open = useSearch({
    strict: false,
    select: (search) => search.channels === true,
  });
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        void navigate({
          to: '.',
          search: (prev: Record<string, unknown>) => ({
            ...prev,
            channels: next || undefined,
          }),
          replace: true,
          resetScroll: false,
        });
      }}
    >
      {!pluginId && (
        <SheetTrigger asChild>
          <Button variant="outline">
            <Cable />
            {t('channels.heading')}
          </Button>
        </SheetTrigger>
      )}
      <SheetContent
        side="right"
        className="w-full gap-0 sm:max-w-lg"
        aria-describedby={undefined}
      >
        <SheetHeader className="shrink-0 border-b py-5 pl-5">
          <SheetTitle>{t('channels.heading')}</SheetTitle>
        </SheetHeader>
        <ScrollArea
          className="min-h-0 flex-1"
          viewportProps={{ className: '[&>div]:block!' }}
        >
          <div className="p-4">
            <Suspense fallback={<LoadingState />}>
              <ChannelsManager projectId={projectId} pluginId={pluginId} />
            </Suspense>
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
