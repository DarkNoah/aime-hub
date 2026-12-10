import { useTranslation } from 'react-i18next';
import {
  AudioLines,
  FileJson,
  FileScan,
  Globe,
  ImagePlus,
  Play,
  Settings2,
  Wrench,
} from 'lucide-react';
import type { ToolConfig } from '@aime/shared/tools';
import type { ProviderSummary } from '@aime/shared/providers';
import type { TranslationKey } from '@/i18n/config';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
} from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { toolDefinitions } from '../definitions';

const icons = {
  builtin: Wrench,
  speech: AudioLines,
  transcriptions: AudioLines,
  image_gen: ImagePlus,
  extract: FileJson,
  read_file: FileScan,
  web_search: Globe,
  web_fetch: Globe,
};

export function ToolCard({
  tool,
  providers,
  busy,
  onToggle,
  onConfigure,
  onTest,
}: {
  tool: ToolConfig;
  providers: ProviderSummary[];
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onConfigure: (trigger: HTMLButtonElement) => void;
  onTest: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const definition =
    tool.kind === 'builtin' ? undefined : toolDefinitions[tool.kind];
  const title = definition
    ? t(definition.title)
    : t(
        `agents.tool.${tool.id}` as Extract<
          TranslationKey,
          `agents.tool.${string}`
        >,
        { defaultValue: tool.id },
      );
  const Icon = icons[tool.kind];
  const description = definition ? t(definition.description) : tool.description;
  const provider =
    tool.kind === 'web_search' || tool.kind === 'web_fetch'
      ? providers.find((item) => item.id === tool.config.providerId)
      : undefined;
  return (
    <Card role="listitem" className="min-w-0 gap-3 py-4">
      <CardHeader className="flex items-start justify-between gap-3 px-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
            <Icon className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold leading-5 [overflow-wrap:anywhere]">
              {title}
            </h3>
            {title !== tool.id && (
              <code className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tool.id}
              </code>
            )}
          </div>
        </div>
        <Switch
          checked={tool.config.enabled}
          disabled={busy}
          aria-label={t('tools.toggle', { name: title })}
          onCheckedChange={onToggle}
        />
      </CardHeader>
      <CardContent className="flex-1 space-y-2 px-4">
        <p
          className="line-clamp-3 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]"
          title={description}
        >
          {description}
        </p>
        {tool.kind === 'image_gen' ||
        tool.kind === 'extract' ||
        tool.kind === 'read_file' ||
        tool.kind === 'speech' ||
        tool.kind === 'transcriptions' ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {tool.config.model ??
              t(
                tool.kind === 'extract'
                  ? 'tools.defaultExtractModel'
                  : tool.kind === 'read_file'
                    ? 'tools.selectOcrModel'
                    : tool.kind === 'transcriptions'
                      ? 'tools.defaultTranscriptionsModel'
                      : tool.kind === 'speech'
                        ? 'tools.defaultSpeechModel'
                        : 'tools.defaultImageModel',
              )}
            {tool.kind !== 'speech' && (
              <>
                {' '}
                ·{' '}
                {t('tools.imageSummary', {
                  seconds: tool.config.timeoutMs / 1000,
                })}
              </>
            )}
          </p>
        ) : tool.kind === 'web_search' || tool.kind === 'web_fetch' ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {provider?.name ??
              t(
                tool.config.providerId
                  ? toolDefinitions[tool.kind].missingProvider
                  : toolDefinitions[tool.kind].localLabel,
              )}{' '}
            ·{' '}
            {t(
              tool.kind === 'web_search'
                ? 'tools.summary'
                : 'tools.fetchSummary',
              {
                count:
                  tool.kind === 'web_search'
                    ? tool.config.numResults
                    : tool.config.maxChars,
                seconds: tool.config.timeoutMs / 1000,
              },
            )}
          </p>
        ) : null}
      </CardContent>
      <CardFooter className="flex-wrap gap-2 border-t px-4 [.border-t]:pt-3">
        <Badge
          variant={tool.config.enabled ? 'secondary' : 'outline'}
          className="mr-auto"
        >
          {t(tool.config.enabled ? 'tools.enabled' : 'tools.disabled')}
        </Badge>
        {definition && (
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={busy}
            title={t(definition.configure)}
            aria-label={t(definition.configure)}
            onClick={(e) => onConfigure(e.currentTarget)}
          >
            <Settings2 />
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !tool.config.enabled}
          onClick={(e) => onTest(e.currentTarget)}
        >
          <Play />
          {t('tools.runTest')}
        </Button>
      </CardFooter>
    </Card>
  );
}
