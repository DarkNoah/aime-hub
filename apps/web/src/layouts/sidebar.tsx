import { PluginNavigation } from '@/features/plugins/navigation';
import { navigationPlugins } from '@/features/plugins/navigation-plugins';
import { usePlugins } from '@/features/plugins/context';
import { SidebarSortList } from '@/components/sidebar-sort-list';
import { useSidebarOrder } from '@/components/sidebar-order';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useState, type ReactNode } from 'react';
import { nanoid } from 'nanoid';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  ChevronsUpDown,
  Home,
  LoaderCircle,
  LogOut,
  MessagesSquare,
  Settings2,
  SquarePen,
} from 'lucide-react';
import { Brand } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { UserAvatar } from '@/components/user-avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Item } from '@/components/ui/item';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useAuthSession } from '@/features/auth/session-context';
import { authClient, isAdmin } from '@/features/auth/client';
import { authErrorKey } from '@/features/auth/errors';
import { ThreadSearchDialog } from '@/components/chat/thread-search-dialog';
import { ThreadSidebar } from '@/components/chat/thread-sidebar';
import { ProjectSidebar } from '@/pages/projects/components/project-sidebar';
import { RoomUnreadDot } from '@/pages/group-chats/components/room-unread-dot';
import { adminNavigation, workspaceNavigation } from './navigation';
import { useAppBranding } from '@/features/settings/app-branding-context';

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation();
  const { appName, appLogo } = useAppBranding();
  const { data, refetch } = useAuthSession();
  const navigate = useNavigate();
  const { plugins } = usePlugins();
  const sectionOrder = useSidebarOrder(data?.user.id ?? '', 'sections');
  const [pending, setPending] = useState(false);
  if (!data) return null;
  const admin = isAdmin(data.user.role);
  const displayName = data.user.name || data.user.username || data.user.email;
  const sections = [
    ...navigationPlugins(plugins).map((plugin) => ({
      id: `plugin:${plugin.id}`,
      name: plugin.name,
      render: (handle: ReactNode) => (
        <PluginNavigation
          plugin={plugin}
          handle={handle}
          onNavigate={onNavigate}
        />
      ),
    })),
    {
      id: 'projects',
      name: t('nav.projects'),
      render: (handle: ReactNode) => (
        <ProjectSidebar
          userId={data.user.id}
          handle={handle}
          onNavigate={onNavigate}
        />
      ),
    },
    {
      id: 'personal',
      name: t('chat.personal'),
      render: (handle: ReactNode) => (
        <ThreadSidebar
          title={t('chat.personal')}
          handle={handle}
          onNavigate={onNavigate}
        />
      ),
    },
  ];

  async function signOut() {
    if (pending) return;
    setPending(true);
    try {
      const result = await authClient.signOut();
      if (result.error) {
        toast.error(t(authErrorKey(result.error, 'errors.signOut')));
        return;
      }
      await refetch();
      void navigate({ to: '/login', replace: true });
    } catch (cause) {
      toast.error(t(authErrorKey(cause, 'errors.signOutCheck')));
    } finally {
      setPending(false);
    }
  }

  const linkClass =
    'sidebar-link flex h-9 items-center gap-3 rounded-lg px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const activeProps = {
    className: 'bg-accent font-semibold text-primary',
  };
  const inactiveProps = {
    className: 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-5 pt-6 pb-6">
        <Brand appName={appName} appLogo={appLogo} />
      </div>
      <ScrollArea
        className="min-h-0 flex-1"
        viewportProps={{ className: '[&>div]:block!' }}
      >
        <nav aria-label={t('nav.main')} className="space-y-6 px-3 pb-3">
          <div className="flex items-center gap-2">
            <Item
              asChild
              variant="ghost"
              className="sidebar-new-chat h-10 min-w-0 flex-1 gap-3 border-primary/15 bg-card px-3 py-0 text-primary"
            >
              <button
                type="button"
                onClick={() => {
                  void navigate({
                    to: '/threads',
                    search: { draft: nanoid() },
                  });
                  onNavigate?.();
                }}
              >
                <SquarePen className="size-4" />
                <span className="font-medium">{t('chat.new')}</span>
              </button>
            </Item>
            <ThreadSearchDialog
              className="size-10 shrink-0 text-primary"
              onNavigate={onNavigate}
            />
          </div>
          <div className="space-y-1">
            <p className="px-3 pb-2 text-xs font-medium text-muted-foreground">
              {t('common.workspace')}
            </p>
            <Link
              to="/"
              activeOptions={{ exact: true }}
              className={linkClass}
              activeProps={activeProps}
              inactiveProps={inactiveProps}
              onClick={onNavigate}
            >
              <Home className="size-4" />
              {t('nav.home')}
            </Link>
            <Link
              to="/group-chats"
              className={linkClass}
              activeProps={activeProps}
              inactiveProps={inactiveProps}
              onClick={onNavigate}
            >
              <MessagesSquare className="size-4" />
              {t('groupChat.heading')}
              <RoomUnreadDot className="ml-auto" />
            </Link>
            <SidebarSortList
              preference={sectionOrder}
              items={sections}
            >
              {(section, handle) => section.render(handle)}
            </SidebarSortList>
          </div>
          {admin && (
            <div className="space-y-1">
              <p className="px-3 pb-2 text-xs font-medium text-muted-foreground">
                {t('nav.admin')}
              </p>
              {adminNavigation.map(({ to, label, icon: Icon }) => (
                <Link
                  key={to}
                  to={to}
                  activeOptions={{ exact: true }}
                  className={linkClass}
                  activeProps={activeProps}
                  inactiveProps={inactiveProps}
                  onClick={onNavigate}
                >
                  <Icon className="size-4" />
                  {t(label)}
                </Link>
              ))}
              {navigationPlugins(plugins, true).map((plugin) => (
                <PluginNavigation
                  key={plugin.id}
                  plugin={plugin}
                  admin
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          )}
        </nav>
      </ScrollArea>
      <div className="m-3 mt-3 shrink-0 border-t pt-2">
        <TooltipProvider delayDuration={250}>
          <nav
            aria-label={t('common.workspace')}
            className="mb-2 flex items-center gap-1"
          >
            {workspaceNavigation.map(({ to, label, icon: Icon }) => (
              <Tooltip key={to}>
                <TooltipTrigger asChild>
                  <Button
                    asChild
                    variant="ghost"
                    size="icon"
                    className="h-11 min-w-0 flex-1 rounded-lg md:h-9"
                  >
                    <Link
                      to={to}
                      aria-label={t(label)}
                      activeProps={activeProps}
                      inactiveProps={inactiveProps}
                      onClick={onNavigate}
                    >
                      <Icon aria-hidden="true" className="size-4" />
                    </Link>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={8}>
                  {t(label)}
                </TooltipContent>
              </Tooltip>
            ))}
          </nav>
        </TooltipProvider>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-2 text-left outline-none transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 data-[state=open]:bg-accent/70"
              aria-label={t('nav.accountMenu')}
              disabled={pending}
            >
              <UserAvatar
                name={displayName}
                image={data.user.image}
                className="size-9"
              />
              <span className="min-w-0 flex-1">
                <span
                  className="block truncate text-sm font-medium"
                  title={displayName}
                >
                  {displayName}
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {admin ? t('nav.adminRole') : t('nav.personalRole')}
                </span>
              </span>
              {pending ? (
                <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" />
              ) : (
                <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
              )}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="end"
            sideOffset={8}
            className="w-(--radix-dropdown-menu-trigger-width) min-w-48"
          >
            <DropdownMenuItem asChild>
              <Link to="/settings" onClick={onNavigate}>
                <Settings2 />
                {t('nav.personalSettings')}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={pending}
              onSelect={() => void signOut()}
            >
              <LogOut />
              {pending ? t('nav.signingOut') : t('nav.signOut')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
