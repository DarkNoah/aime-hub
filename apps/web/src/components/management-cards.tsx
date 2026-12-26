import type { ComponentProps, ReactNode } from 'react';
import { ChevronRight, RefreshCw, Search, type LucideIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';

type SearchProps = {
  search: string;
  onSearch: (value: string) => void;
  placeholder: string;
};

export function ManagementSearch({
  search,
  onSearch,
  placeholder,
}: SearchProps) {
  return (
    <div className="relative min-w-0 flex-1">
      <Search
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <Input
        className="pl-9"
        value={search}
        onChange={(event) => onSearch(event.target.value)}
        aria-label={placeholder}
        placeholder={placeholder}
      />
    </div>
  );
}

export function ManagementToolbar({
  search,
  onSearch,
  placeholder,
  count,
  refreshLabel,
  onRefresh,
  loading,
  disabled,
}: SearchProps & {
  count: string;
  refreshLabel: string;
  onRefresh: () => void;
  loading: boolean;
  disabled: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="w-full sm:min-w-48 sm:flex-1 sm:max-w-sm">
        <ManagementSearch
          search={search}
          onSearch={onSearch}
          placeholder={placeholder}
        />
      </div>
      <Badge variant="secondary">{count}</Badge>
      <Button
        variant="outline"
        size="icon"
        className="ml-auto"
        disabled={disabled}
        onClick={onRefresh}
        aria-label={refreshLabel}
        title={refreshLabel}
      >
        <RefreshCw
          className={
            loading ? 'animate-spin motion-reduce:animate-none' : undefined
          }
        />
      </Button>
    </div>
  );
}

export function ManagementCardGrid({
  loading,
  children,
}: {
  loading: boolean;
  children: ReactNode;
}) {
  return (
    <ScrollArea
      viewportProps={{
        'aria-busy': loading,
        className: 'md:max-h-[min(65dvh,48rem)] [&>div]:block!',
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4 pb-1 md:pr-2.5">
        {children}
      </div>
    </ScrollArea>
  );
}

export function ManagementCardsLoading({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label}>
      <ManagementCardGrid loading>
        {[0, 1, 2].map((key) => (
          <Skeleton key={key} className="h-44 rounded-xl" />
        ))}
      </ManagementCardGrid>
    </div>
  );
}

export function ManagementCard({
  icon: Icon,
  title,
  status,
  children,
  trigger,
  actions,
}: {
  icon: LucideIcon;
  title: string;
  status?: ReactNode;
  children: ReactNode;
  trigger?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Card
      role="region"
      aria-label={title}
      className="relative isolate min-w-0 gap-3 py-4"
    >
      <div className="flex items-center gap-3 px-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent text-primary">
          <Icon className="size-5" aria-hidden />
        </span>
        <h2 className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">
          {title}
        </h2>
        {status}
      </div>
      <CardContent className="flex-1 space-y-2 px-4">{children}</CardContent>
      {(trigger || actions) && (
        <CardFooter className="flex-wrap gap-2 border-t px-4 [.border-t]:pt-3">
          {trigger}
          <div className="relative z-10 ml-auto flex flex-wrap items-center justify-end gap-1 text-muted-foreground">
            {actions}
          </div>
        </CardFooter>
      )}
    </Card>
  );
}

/** Stretch only the primary button over the card, leaving sibling controls independent. */
export function ManagementCardTrigger({
  children,
  ...props
}: ComponentProps<'button'>) {
  return (
    <button
      type="button"
      className="inline-flex min-h-8 items-center gap-1 text-sm font-medium text-primary outline-none after:absolute after:inset-0 after:rounded-xl after:transition-colors hover:after:bg-primary/5 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring disabled:opacity-50 disabled:after:hidden motion-reduce:after:transition-none"
      {...props}
    >
      {children}
      <ChevronRight className="size-4" aria-hidden />
    </button>
  );
}
