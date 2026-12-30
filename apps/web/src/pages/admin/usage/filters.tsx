import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ListFilter, X } from 'lucide-react';
import {
  usageQuerySchema,
  type UsageQuery,
  type UsageSummary,
} from '@aime/shared/usage';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select';
import { dateRange } from './format';
import { UsageUserFilter } from './user-filter';

const filterFields = ['projectId', 'providerId', 'model'] as const;

export function UsageFilters({
  query,
  data,
  onApply,
  onReset,
}: {
  query: UsageQuery;
  data?: UsageSummary;
  onApply: (query: UsageQuery) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState<Partial<UsageQuery>>({});
  const draft = { ...query, ...changes };
  const [invalid, setInvalid] = useState(false);
  const zones = [
    ...new Set([
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      'Asia/Shanghai',
      'UTC',
      'America/New_York',
      'Europe/London',
    ]),
  ];

  function apply(next: UsageQuery) {
    const parsed = usageQuerySchema.safeParse(next);
    setInvalid(!parsed.success);
    if (!parsed.success) return;
    close();
    onApply(parsed.data);
  }

  function close() {
    setOpen(false);
    setChanges({});
    setInvalid(false);
  }

  function choices(field: (typeof filterFields)[number]) {
    const groups = field === 'projectId' ? data?.projects : data?.models;
    const options = new Map<string, string>();
    for (const item of groups ?? []) {
      const id = field === 'providerId' ? item.providerId : item.id;
      const name = field === 'providerId' ? item.providerName : item.name;
      options.set(
        id ?? '__none__',
        name ??
          id ??
          t(field === 'projectId' ? 'usage.personal' : 'usage.unknown'),
      );
    }
    return options;
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <div className="flex flex-wrap items-center gap-3">
        <ButtonGroup
          aria-label={t('usage.dateRange')}
          className="w-full sm:w-fit"
        >
          {[7, 30, 90].map((days) => {
            const range = dateRange(days, draft.timezone);
            const active = query.from === range.from && query.to === range.to;
            return (
              <Button
                key={days}
                type="button"
                className="flex-1 px-1 text-xs sm:px-3 sm:text-sm"
                variant={active ? 'default' : 'outline'}
                aria-pressed={active}
                size="sm"
                onClick={() => apply({ ...draft, ...range })}
              >
                {t('usage.lastDays', { days })}
              </Button>
            );
          })}
        </ButtonGroup>
        <UsageUserFilter
          value={query.userId}
          name={data?.users.find((user) => user.id === query.userId)?.name}
          onChange={(userId) => onApply({ ...query, userId })}
        />
        <CollapsibleTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="aria-expanded:bg-accent"
          >
            <ListFilter />
            {t('usage.filters')}
          </Button>
        </CollapsibleTrigger>
        <span className="w-full text-xs text-muted-foreground tabular-nums sm:ml-auto sm:w-auto">
          {query.from} – {query.to} · {query.timezone}
        </span>
      </div>
      {filterFields.some((field) => query[field]) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {filterFields.map((field) => {
            const id = query[field];
            if (!id) return null;
            const label = choices(field).get(id) ?? id;
            return (
              <Button
                key={field}
                variant="secondary"
                size="xs"
                className="max-w-full"
                aria-label={
                  t('usage.clearFilter', { field: t(`usage.${field}`) }) +
                  ' ' +
                  label
                }
                onClick={() => apply({ ...query, [field]: undefined })}
              >
                <span className="truncate">
                  {t(`usage.${field}`)} · {label}
                </span>
                <X />
              </Button>
            );
          })}
        </div>
      )}
      <CollapsibleContent>
        <form
          className="mt-4 space-y-4 rounded-xl border bg-card p-4 sm:p-5"
          onSubmit={(event) => {
            event.preventDefault();
            apply(draft);
          }}
        >
          <div className="grid gap-4 sm:grid-cols-3">
            {(['from', 'to'] as const).map((field) => (
              <div className="min-w-0 space-y-2" key={field}>
                <Label htmlFor={`usage-${field}`}>{t(`usage.${field}`)}</Label>
                <Input
                  id={`usage-${field}`}
                  type="date"
                  required
                  value={draft[field]}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? 'usage-date-error' : undefined}
                  onChange={(event) =>
                    setChanges({ ...changes, [field]: event.target.value })
                  }
                />
              </div>
            ))}
            <div className="space-y-2">
              <Label htmlFor="usage-timezone">{t('usage.timezone')}</Label>
              <Select
                value={draft.timezone}
                onValueChange={(timezone) =>
                  setChanges({ ...changes, timezone })
                }
              >
                <SelectTrigger id="usage-timezone" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {zones.map((zone) => (
                    <SelectItem value={zone} key={zone}>
                      {zone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            {filterFields.map((field) => {
              const options = choices(field);
              return (
                <div key={field} className="min-w-0 space-y-2">
                  <Label htmlFor={`usage-${field}`}>
                    {t(`usage.${field}`)}
                  </Label>
                  <Input
                    id={`usage-${field}`}
                    list={`usage-${field}-options`}
                    value={draft[field] ?? ''}
                    maxLength={200}
                    placeholder={t('usage.filterHint')}
                    onChange={(event) =>
                      setChanges({ ...changes, [field]: event.target.value })
                    }
                  />
                  <datalist id={`usage-${field}-options`}>
                    {[...options].map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </datalist>
                </div>
              );
            })}
          </div>
          {invalid && (
            <p
              id="usage-date-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {t('usage.invalidDates')}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="submit">{t('usage.apply')}</Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                close();
                onReset();
              }}
            >
              {t('usage.reset')}
            </Button>
          </div>
        </form>
      </CollapsibleContent>
    </Collapsible>
  );
}
