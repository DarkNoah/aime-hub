import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Link, useParams, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Folder, MessagesSquare, Pin, Plus } from 'lucide-react';
import type { ProjectSummary } from '@aime/shared/projects';
import type { ThreadSummary } from '@aime/shared/threads';
import { Button } from '@/components/ui/button';
import {
  ThreadActivityTitle,
  RunningThreadCount,
} from '@/components/chat/thread-activity';
import { useProjectRunningCount } from '@/components/chat/thread-navigation-context';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { SidebarPageList } from '@/components/sidebar-page-list';
import { SidebarSortList } from '@/components/sidebar-sort-list';
import { useSidebarOrder } from '@/components/sidebar-order';
import { ThreadListItems } from '@/components/chat/thread-list-items';
import { ThreadDialog } from '@/components/chat/thread-dialogs';
import { useAuthSession } from '@/features/auth/session-context';
import { cn } from '@/lib/utils';
import { useProjectNavigation } from '../use-project-navigation';
import { ProjectDialog } from './project-dialog';
import { ProjectActions } from './project-actions';
import { Badge } from '@/components/ui/badge';
import { RoomUnreadDot } from '@/pages/group-chats/components/room-unread-dot';

export function ProjectSidebar({
  userId,
  handle,
  onNavigate,
}: {
  userId: string;
  handle: ReactNode;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const activeProjectId = useParams({ strict: false }).projectId;
  const navigation = useProjectNavigation();
  const { projects } = navigation;
  const list = useSyncExternalStore(
    projects.subscribe,
    projects.getCatalogSnapshot,
    projects.getCatalogSnapshot,
  );
  const [limit, setLimit] = useState(5);
  const preference = useSidebarOrder(userId, 'projects');
  const { order } = preference;
  useEffect(() => {
    // When the live catalog is unavailable, restore previously loaded HTTP pages
    // if one of the leading projects in the saved order is still missing.
    if (list.loading || list.error || !list.hasMore || list.page < 0) return;
    if (list.projects.length < limit) {
      void projects.loadMore();
      return;
    }
    if (list.projects.length < order.length) {
      const loaded = new Set(list.projects.map((item) => item.id));
      if (order.slice(0, limit).some((id) => !loaded.has(id)))
        void projects.loadMore();
    }
  }, [limit, list, order, projects]);
  const [open, setOpen] = useState(true);
  const [creating, setCreating] = useState(false);
  // Remember expansion between route changes. The current project opens on entry.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const isExpanded = (id: string) => expanded[id] ?? id === activeProjectId;
  return (
    <>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex h-10 items-center rounded-lg">
          {handle}
          <CollapsibleTrigger className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Folder className="size-4 shrink-0" />
            <span className="font-medium">{t('nav.projects')}</span>
            <ChevronRight
              aria-hidden
              className={cn(
                'ml-auto size-3.5 text-muted-foreground transition-transform',
                open && 'rotate-90',
              )}
            />
          </CollapsibleTrigger>
          <Button
            variant="ghost"
            size="icon-sm"
            className="mr-1 shrink-0"
            aria-label={t('projects.create')}
            onClick={() => setCreating(true)}
          >
            <Plus className="size-4" />
          </Button>
        </div>
        <CollapsibleContent forceMount hidden={!open}>
          <div className="mt-1 mb-2">
            <SidebarPageList
              {...list}
              hasMore={list.hasMore || list.projects.length > limit}
              label={t('projects.list')}
              moreLabel={t('projects.loadMore')}
              loadMore={async () => {
                if (list.error) await projects.loadMore();
                else setLimit((count) => count + 5);
              }}
            >
              {!list.loading && !list.error && !list.projects.length && (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  {t('projects.empty')}
                </p>
              )}
              <SidebarSortList
                preference={preference}
                items={list.projects}
                limit={limit}
              >
                {(project, handle) => (
                  <ProjectItem
                    project={project}
                    handle={handle}
                    open={isExpanded(project.id)}
                    onOpenChange={(value) =>
                      setExpanded((current) => ({
                        ...current,
                        [project.id]: value,
                      }))
                    }
                    onNavigate={onNavigate}
                  />
                )}
              </SidebarSortList>
            </SidebarPageList>
          </div>
        </CollapsibleContent>
      </Collapsible>
      {creating && (
        <ProjectDialog
          onClose={() => setCreating(false)}
          onSaved={(project) => {
            navigation.updateProject(project);
            setExpanded((current) => ({ ...current, [project.id]: true }));
            setOpen(true);
            void navigate({
              to: '/projects/$projectId',
              params: { projectId: project.id },
            });
            onNavigate?.();
          }}
        />
      )}
    </>
  );
}

function ProjectItem({
  project,
  handle,
  open,
  onOpenChange,
  onNavigate,
}: {
  project: ProjectSummary;
  handle: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data } = useAuthSession();
  const params = useParams({ strict: false });
  const activeProjectId = useParams({ strict: false }).projectId;
  const selectedId =
    params.projectId === project.id ? params.threadId : undefined;
  const navigation = useProjectNavigation();
  const runningCount = useProjectRunningCount(project.id);
  const botsLabel = `${project.name} · ${t('groupChat.heading')}`;
  const resource = navigation.threads(project.id);
  const list = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot,
  );
  const [action, setAction] = useState<{
    thread: ThreadSummary;
    mode: 'rename' | 'delete';
  } | null>(null);
  useEffect(() => {
    if (open && resource.getSnapshot().page < 0) void resource.loadMore();
  }, [open, resource]);
  const select = (id?: string) => {
    if (id)
      void navigate({
        to: '/projects/$projectId/threads/$threadId',
        params: { projectId: project.id, threadId: id },
      });
    else
      void navigate({
        to: '/projects/$projectId/threads',
        params: { projectId: project.id },
      });
    onNavigate?.();
  };
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <div
        className={cn(
          'group flex h-9 items-center rounded-md hover:bg-accent/60',
          activeProjectId === project.id && 'bg-accent/50 text-primary',
        )}
      >
        {handle}
        <CollapsibleTrigger
          title={project.name}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight
            aria-hidden
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform',
              open && 'rotate-90',
            )}
          />
          {runningCount > 0 && (
            <RunningThreadCount
              count={runningCount}
              className="shrink-0 px-1.5 py-0 text-[10px] tabular-nums"
            />
          )}
          <ThreadActivityTitle active={runningCount > 0}>
            {project.name}
          </ThreadActivityTitle>
          {!open && (
            <RoomUnreadDot projectId={project.id} className="ml-auto" />
          )}
          {project.pinned && (
            <Badge
              variant="secondary"
              className="shrink-0 px-1"
              title={t('projects.pinned')}
            >
              <Pin aria-hidden="true" className="size-3" />
              <span className="sr-only">{t('projects.pinned')}</span>
            </Badge>
          )}
        </CollapsibleTrigger>
        <Button
          asChild
          variant="ghost"
          size="icon-sm"
          className="size-7 shrink-0"
        >
          <Link
            to="/projects/$projectId/group-chats"
            params={{ projectId: project.id }}
            activeOptions={{ includeSearch: false }}
            activeProps={{ className: 'bg-card text-primary' }}
            title={botsLabel}
            aria-label={botsLabel}
            onClick={onNavigate}
          >
            <MessagesSquare aria-hidden="true" className="size-3.5" />
          </Link>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7 shrink-0"
          title={t('projects.newChatNamed', { name: project.name })}
          aria-label={t('projects.newChatNamed', { name: project.name })}
          onClick={() => select()}
        >
          <Plus className="size-3.5" />
        </Button>
        <ProjectActions
          project={project}
          showOpen
          onNavigate={onNavigate}
          className="size-7 shrink-0"
        />
      </div>
      <CollapsibleContent forceMount hidden={!open}>
        <div className="ml-3">
          <Link
            to="/projects/$projectId/group-chats"
            params={{ projectId: project.id }}
            activeOptions={{ includeSearch: false }}
            onClick={onNavigate}
            title={botsLabel}
            className="sidebar-link mb-1 flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
            activeProps={{ className: 'bg-card font-semibold text-primary' }}
            inactiveProps={{
              className:
                'text-muted-foreground hover:bg-card/60 hover:text-foreground',
            }}
          >
            <MessagesSquare
              aria-hidden="true"
              className="size-3.5 shrink-0 text-primary"
            />
            <span>{t('groupChat.heading')}</span>
            <RoomUnreadDot projectId={project.id} className="ml-auto" />
          </Link>
          <SidebarPageList
            {...list}
            label={t('projects.threadList', { name: project.name })}
            moreLabel={t('chat.moreThreads')}
            loadMore={resource.loadMore}
          >
            {!list.loading && !list.error && !list.threads.length && (
              <p className="px-3 py-3 text-xs text-muted-foreground">
                {t('chat.emptyList')}
              </p>
            )}
            <ThreadListItems
              threads={list.threads}
              selectedId={selectedId}
              onSelect={select}
              onAction={(thread, mode) => setAction({ thread, mode })}
              canManage={(thread) =>
                project.role !== 'member' || thread.createdBy === data?.user.id
              }
            />
          </SidebarPageList>
        </div>
      </CollapsibleContent>
      {action && (
        <ThreadDialog
          {...action}
          onClose={() => setAction(null)}
          onSaved={resource.update}
          onDeleted={() => {
            resource.remove(action.thread.id);
            if (selectedId === action.thread.id) select();
          }}
        />
      )}
    </Collapsible>
  );
}
