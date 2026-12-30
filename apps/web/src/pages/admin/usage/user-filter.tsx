import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Users,
  X,
} from 'lucide-react';
import type { UsageUserOption } from '@aime/shared/usage';
import { api } from '@/lib/rpc';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';

function UserMenu({
  value,
  onSelect,
}: {
  value?: string;
  onSelect: (user?: UsageUserOption) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState({ search: '', page: 0 });
  const [result, setResult] = useState<{
    query: typeof query;
    users: UsageUserOption[];
    hasMore: boolean;
    error?: boolean;
  }>();
  const loading = result?.query !== query;
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        void api.usage
          .searchUsers({ query }, { signal: controller.signal })
          .then(
            (data) => {
              if (!controller.signal.aborted) setResult({ query, ...data });
            },
            () => {
              if (!controller.signal.aborted)
                setResult({ query, users: [], hasMore: false, error: true });
            },
          );
      },
      query.search && !query.page ? 200 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  return (
    <Command shouldFilter={false} label={t('usage.user')}>
      <CommandInput
        value={query.search}
        onValueChange={(search) => setQuery({ search, page: 0 })}
        maxLength={200}
        placeholder={t('usage.searchUsers')}
        aria-label={t('usage.searchUsers')}
      />
      <CommandList className="max-h-none overflow-hidden" aria-busy={loading}>
        <ScrollArea
          viewportProps={{
            className:
              'max-h-[min(18rem,calc(var(--radix-popover-content-available-height)-6rem))] [&>div]:block!',
          }}
        >
          <div className="p-1">
            {!query.search.trim() && (
              <CommandItem value="all" onSelect={() => onSelect()}>
                {t('usage.allUsers')}
                {!value && <Check className="ml-auto" />}
              </CommandItem>
            )}
            {loading ? (
              <p
                role="status"
                className="p-4 text-center text-sm text-muted-foreground"
              >
                {t('common.loading')}
              </p>
            ) : result.error ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 p-2 text-sm"
              >
                {t('usage.userSearchFailed')}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setQuery({ ...query })}
                >
                  {t('requestLogs.retry')}
                </Button>
              </div>
            ) : !result.users.length ? (
              <p
                role="status"
                className="p-4 text-center text-sm text-muted-foreground"
              >
                {t('usage.noUsers')}
              </p>
            ) : (
              result.users.map((user) => (
                <CommandItem
                  key={user.id}
                  value={`user-${user.id}`}
                  onSelect={() => onSelect(user)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {user.name || user.username || user.id}
                      {user.username &&
                        user.username !== user.name &&
                        user.name && (
                          <span className="ml-2 font-normal text-muted-foreground">
                            @{user.username}
                          </span>
                        )}
                    </span>
                    {(user.name || user.username) && (
                      <span
                        className="block truncate text-xs text-muted-foreground"
                        title={user.id}
                      >
                        {user.id}
                      </span>
                    )}
                  </span>
                  {user.id === value && <Check />}
                </CommandItem>
              ))
            )}
          </div>
        </ScrollArea>
      </CommandList>
      {(query.page > 0 || (!loading && result.hasMore)) && (
        <div className="flex items-center justify-between border-t px-2 py-1 text-xs text-muted-foreground">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('usage.previous')}
            disabled={loading || !query.page}
            onClick={() => setQuery({ ...query, page: query.page - 1 })}
          >
            <ChevronLeft />
          </Button>
          {t('usage.page', { page: query.page + 1 })}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('usage.next')}
            disabled={loading || !result.hasMore}
            onClick={() => setQuery({ ...query, page: query.page + 1 })}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
    </Command>
  );
}

export function UsageUserFilter({
  value,
  name,
  onChange,
}: {
  value?: string;
  name?: string | null;
  onChange: (id?: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<UsageUserOption>();
  const label =
    name ||
    (picked?.id === value && (picked?.name || picked?.username)) ||
    value ||
    t('usage.allUsers');
  return (
    <ButtonGroup className="min-w-40 flex-1 sm:max-w-48">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-w-0 flex-1 justify-start font-normal"
            title={value}
            aria-label={`${t('usage.user')} · ${label}`}
          >
            <Users className="text-muted-foreground" />
            <span className="truncate">{label}</span>
            <ChevronDown className="ml-auto text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="w-80 max-w-[calc(100vw-2rem)] p-0"
          align="start"
          collisionPadding={12}
        >
          <UserMenu
            value={value}
            onSelect={(user) => {
              setOpen(false);
              setPicked(user);
              onChange(user?.id);
            }}
          />
        </PopoverContent>
      </Popover>
      {value && (
        <Button
          size="icon-sm"
          variant="outline"
          aria-label={t('usage.clearFilter', { field: t('usage.user') })}
          onClick={() => onChange()}
        >
          <X />
        </Button>
      )}
    </ButtonGroup>
  );
}
