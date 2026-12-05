import type { ReactNode } from 'react';
import type { PluginStatus } from '@app/plugin-sdk';
import { Link } from '@tanstack/react-router';
import { ChevronRight, FileText, Puzzle, MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RoomUnreadDot } from '@/pages/group-chats/components/room-unread-dot';
import { ThreadSidebar } from '@/components/chat/thread-sidebar';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';

export function PluginNavigation({
  plugin,
  admin = false,
  handle,
  onNavigate,
}: {
  plugin: PluginStatus;
  admin?: boolean;
  handle?: ReactNode;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const { pages, groupChat, chatThreads: chats } = plugin;
  return (
    <Collapsible defaultOpen>
      <div className="flex items-center">
        {handle}
        <CollapsibleTrigger
          title={plugin.name}
          className="group/plugin flex h-10 flex-1 min-w-0 items-center gap-3 rounded-lg px-3 text-left text-sm outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Puzzle aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-medium">
            {plugin.name}
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/plugin:rotate-90 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <div className="mt-1 mb-2 ml-4 space-y-1">
          {pages.map((page) => (
            <Link
              key={page.path}
              to={
                !admin && plugin.id === 'vibe-quant' && page.path === ''
                  ? '/vibe-quant'
                  : admin
                    ? '/admin/p/$pluginId/$'
                    : '/p/$pluginId/$'
              }
              params={{ pluginId: plugin.id, _splat: page.path }}
              activeOptions={{ exact: true, includeSearch: false }}
              title={page.title}
              className="sidebar-link flex h-9 min-w-0 items-center gap-3 rounded-lg px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              activeProps={{
                className: 'bg-accent font-semibold text-primary',
              }}
              inactiveProps={{
                className:
                  'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
              }}
              onClick={onNavigate}
            >
              <FileText aria-hidden="true" className="size-4 shrink-0" />
              <span className="truncate">{page.title}</span>
            </Link>
          ))}
          {groupChat && (
            <Link
              to="/group-chats/plugins/$pluginId"
              params={{ pluginId: plugin.id }}
              className="sidebar-link flex h-9 min-w-0 items-center gap-3 rounded-lg px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              activeProps={{
                className: 'bg-accent font-semibold text-primary',
              }}
              inactiveProps={{
                className:
                  'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
              }}
              onClick={onNavigate}
            >
              <MessagesSquare aria-hidden="true" className="size-4 shrink-0" />
              <span className="truncate">{t('groupChat.heading')}</span>
              <RoomUnreadDot pluginId={plugin.id} />
            </Link>
          )}
          {chats && (
            <ThreadSidebar
              plugin={plugin.id}
              agentId={chats.agentId}
              usePluginWorkspace={chats.usePluginWorkspace}
              label={t('plugins.threadList', { name: plugin.name })}
              newLabel={t('plugins.newThread', { name: plugin.name })}
              onNavigate={onNavigate}
            />
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
