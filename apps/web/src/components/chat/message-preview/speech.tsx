import { Fragment, useMemo, useState } from 'react';
import { isToolUIPart } from 'ai';
import { AudioLines, ChevronDown, Copy, ScanText } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { getStatusBadge, ToolOutput } from '@/components/ai-elements/tool';
import { AudioClip } from '@/components/audio/audio-clip';
import { Badge } from '@/components/ui/badge';
import { WorkspaceFileLink } from '@/components/file-manager/workspace-file-link';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import type { TranslationKey } from '@/i18n/config';
import { parseSpeechOutput } from './speech-output';
import { useMessagePreview } from './context';
import type { PreviewPart } from './selection';

const settings: [string, TranslationKey][] = [
  ['voice', 'chat.speech.voiceId'],
  ['language', 'chat.speech.language'],
  ['speed', 'chat.speech.speed'],
  ['instructions', 'chat.speech.instruct'],
  ['reference_audio', 'chat.speech.referenceAudio'],
  ['reference_text', 'chat.speech.referenceText'],
];

export function SpeechPreview({
  part,
  threadId,
  inMessage = false,
}: {
  part: PreviewPart;
  threadId?: string;
  inMessage?: boolean;
}) {
  const { t } = useTranslation();
  const openPreview = useMessagePreview();
  const [expanded, setExpanded] = useState(!inMessage);
  const output = isToolUIPart(part) ? part.output : undefined;
  const result = useMemo(
    () => parseSpeechOutput(output, threadId),
    [output, threadId],
  );
  if (!isToolUIPart(part)) return null;
  const input =
    part.input && typeof part.input === 'object'
      ? (part.input as Record<string, unknown>)
      : {};
  const speechInput = input.input ?? input.text ?? result?.text;
  const text = typeof speechInput === 'string' ? speechInput.trim() : '';
  const queued = result?.queued;
  const path = queued
    ? undefined
    : (result?.path ??
      (typeof input.save_path === 'string' ? input.save_path : undefined));
  const parameters = settings.flatMap(([key, label]) => {
    // Keep historical tool calls readable after the parameter rename.
    const value =
      key === 'voice'
        ? (input.voice ?? input.voice_id)
        : key === 'instructions'
          ? (input.instructions ?? input.instruct)
          : key === 'reference_audio'
            ? (input.reference_audio ?? input.ref_audio)
            : key === 'reference_text'
              ? (input.reference_text ?? input.ref_text)
              : input[key];
    return (typeof value === 'string' && value.trim()) ||
      (typeof value === 'number' && Number.isFinite(value))
      ? [{ key, label, value: key === 'speed' ? `${value}×` : String(value) }]
      : [];
  });
  const pending =
    part.state === 'input-streaming' || part.state === 'input-available';
  const error =
    part.errorText ||
    (result?.failed ? result.message || t('chat.speech.failed') : undefined);

  const title = text || path?.split('/').at(-1) || t('tools.speech');
  const hasDetails = !!(text || result?.model || parameters.length || path);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      role="region"
      aria-label={t('tools.speech')}
      className={cn(
        'w-full min-w-0 rounded-xl border bg-card px-2.5 py-1.5 text-card-foreground',
        inMessage && 'max-w-md',
      )}
    >
      <div className="flex min-w-0 items-start gap-2 pl-1">
        <AudioLines
          className="mt-1.5 size-4 shrink-0 text-primary"
          aria-hidden="true"
        />
        <p
          className={cn(
            'min-w-0 flex-1 py-1 text-sm leading-5',
            expanded
              ? 'whitespace-pre-wrap [overflow-wrap:anywhere]'
              : 'truncate',
          )}
        >
          {title}
        </p>
        {hasDetails && (
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t(
                expanded ? 'chat.turns.collapse' : 'chat.turns.details',
              )}
              title={t(expanded ? 'chat.turns.collapse' : 'chat.turns.details')}
              className="mt-0.5 text-muted-foreground"
            >
              <ChevronDown
                className={cn('size-3.5', expanded && 'rotate-180')}
                aria-hidden="true"
              />
            </Button>
          </CollapsibleTrigger>
        )}
      </div>
      {result?.audio.map(
        (clip, index) =>
          clip.type === 'media' && (
            <AudioClip
              key={index}
              layout="speech"
              src={clip.source}
              filename={
                clip.filename?.split('/').at(-1) ||
                path?.split('/').at(-1) ||
                t('tools.speech')
              }
            />
          ),
      )}
      {(!result?.audio.length || error) && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 px-1 py-0.5"
        >
          {pending || queued ? (
            <Badge
              variant="secondary"
              title={queued ? t('chat.speech.queued') : undefined}
            >
              {t(queued ? 'chat.speech.queuedLabel' : 'chat.speech.generating')}
            </Badge>
          ) : (
            getStatusBadge(error ? 'output-error' : part.state, output)
          )}
        </div>
      )}
      {error && <ToolOutput output={undefined} errorText={error} />}
      {!result?.failed && result?.message && (
        <p className="whitespace-pre-wrap px-1 py-1 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {result.message}
        </p>
      )}
      {output !== undefined && !result && (
        <ToolOutput output={output} errorText={undefined} />
      )}
      {hasDetails && (
        <CollapsibleContent className="mt-1 border-t px-1 pb-1 pt-2">
          <div className="flex flex-wrap items-center gap-1">
            {text && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(text);
                    toast.success(t('chat.speech.textCopied'));
                  } catch {
                    toast.error(t('chat.preview.copyFailed'));
                  }
                }}
              >
                <Copy aria-hidden="true" />
                {t('chat.speech.copyText')}
              </Button>
            )}
            {inMessage && openPreview && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                onClick={() => openPreview(part)}
              >
                <ScanText aria-hidden="true" />
                {t('chat.preview.open')}
              </Button>
            )}
          </div>
          {(result?.model || parameters.length > 0 || result?.sampleRate) && (
            <dl
              aria-label={t('chat.speech.settings')}
              className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 py-2 text-xs leading-5"
            >
              {result?.model && (
                <>
                  <dt className="text-muted-foreground">
                    {t('chat.speech.model')}
                  </dt>
                  <dd className="[overflow-wrap:anywhere]">{result.model}</dd>
                </>
              )}
              {parameters.map(({ key, label, value }) => (
                <Fragment key={key}>
                  <dt className="text-muted-foreground">{t(label)}</dt>
                  <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {value}
                  </dd>
                </Fragment>
              ))}
              {result?.sampleRate && (
                <>
                  <dt className="text-muted-foreground">
                    {t('chat.speech.sampleRate')}
                  </dt>
                  <dd>{result.sampleRate / 1000} kHz</dd>
                </>
              )}
            </dl>
          )}
          {path && <WorkspaceFileLink path={path} />}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}
