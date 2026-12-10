import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoaderCircle, Play } from 'lucide-react';
import { toast } from 'sonner';
import type {
  ToolConfig,
  ToolTestDefinition,
  ToolTestResult,
} from '@aime/shared/tools';
import { stringifyLogJson } from '@aime/shared/log-json';
import { api } from '@/lib/rpc';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { LoadingState } from '@/components/loading-state';
import { toolTestErrorKey } from '../api';
import { ToolInputFields } from './tool-input-fields';
import { initialToolInput } from '../input-schema';

export function ToolTestDialog({
  tool,
  onClose,
  restoreFocus,
}: {
  tool: ToolConfig;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const { t } = useTranslation();
  const [definition, setDefinition] = useState<ToolTestDefinition>();
  const [input, setInput] = useState<Record<string, unknown>>({});
  const [loadError, setLoadError] =
    useState<ReturnType<typeof toolTestErrorKey>>();
  const [revision, setRevision] = useState(0);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ToolTestResult>();
  const [runError, setRunError] =
    useState<ReturnType<typeof toolTestErrorKey>>();
  const [cancelled, setCancelled] = useState(false);
  const active = useRef<AbortController | null>(null);
  const resultPanel = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api.tools
      .testDefinition(
        { params: { toolId: tool.id } },
        { signal: controller.signal },
      )
      .then(
        (data) => {
          if (controller.signal.aborted) return;
          setDefinition(data);
          setInput(initialToolInput(data.inputSchema));
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setLoadError(toolTestErrorKey(error));
        },
      );
    return () => {
      controller.abort();
      active.current?.abort();
    };
  }, [tool.id, revision]);

  useEffect(() => {
    if (result || runError)
      resultPanel.current?.scrollIntoView({ block: 'nearest' });
  }, [result, runError]);

  async function run() {
    if (!definition || definition.requiresChat || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    setRunError(undefined);
    setResult(undefined);
    setCancelled(false);
    try {
      const next = await api.tools.runTest(
        { params: { toolId: tool.id }, body: { input } },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setResult(next);
      if (!next.ok) toast.error(t('tools.testFailed'));
    } catch (cause) {
      if (!controller.signal.aborted) {
        const message = toolTestErrorKey(cause);
        setRunError(message);
        toast.error(t(message));
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setRunning(false);
      }
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="flex max-h-[88dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader className="border-b p-5 pr-12 text-left">
          <DialogTitle>{t('tools.runTest')}</DialogTitle>
          <DialogDescription className="break-all font-mono">
            {tool.id}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <ScrollArea
            className="min-h-0 overflow-hidden"
            viewportProps={{
              className:
                'max-h-[min(60dvh,calc(88dvh-10rem))] overscroll-contain [&>div]:block!',
            }}
          >
            <div className="space-y-5 p-5">
              {!definition ? (
                loadError ? (
                  <div
                    role="alert"
                    className="space-y-2 text-sm text-destructive"
                  >
                    <p>{t(loadError)}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setLoadError(undefined);
                        setRevision((v) => v + 1);
                      }}
                    >
                      {t('tools.retry')}
                    </Button>
                  </div>
                ) : (
                  <LoadingState />
                )
              ) : (
                <>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {definition.requiresChat
                      ? t('tools.testRequiresChat')
                      : t('tools.testHint')}
                  </p>
                  <fieldset
                    disabled={running || definition.requiresChat}
                    className="min-w-0 space-y-4"
                  >
                    <legend className="mb-3 text-sm font-semibold">
                      {t('tools.inputParameters')}
                    </legend>
                    <ToolInputFields
                      schema={definition.inputSchema}
                      value={input}
                      onChange={setInput}
                    />
                  </fieldset>
                </>
              )}
              {(result || runError) && (
                <section
                  ref={resultPanel}
                  aria-live="polite"
                  className="min-w-0 space-y-2 rounded-lg border bg-muted/30 p-3"
                >
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold">
                      {t('tools.testResult')}
                    </h3>
                    <Badge variant={result?.ok ? 'secondary' : 'destructive'}>
                      {t(result?.ok ? 'tools.testSuccess' : 'tools.testFailed')}
                    </Badge>
                    {result && (
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {result.durationMs} ms
                      </span>
                    )}
                  </div>
                  <pre className="text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {runError
                      ? t(runError)
                      : typeof result?.output === 'string'
                        ? result.output
                        : stringifyLogJson(result?.output, 2)}
                  </pre>
                </section>
              )}
              {cancelled && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t('tools.testCancelled')}
                </p>
              )}
            </div>
          </ScrollArea>
          <DialogFooter className="shrink-0 flex-row justify-end border-t p-4">
            {running && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  active.current?.abort();
                  setCancelled(true);
                }}
              >
                {t('tools.cancel')}
              </Button>
            )}
            <Button
              type="submit"
              disabled={!definition || definition.requiresChat || running}
            >
              {running ? <LoaderCircle className="animate-spin" /> : <Play />}
              {t(running ? 'tools.testRunning' : 'tools.runTest')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
