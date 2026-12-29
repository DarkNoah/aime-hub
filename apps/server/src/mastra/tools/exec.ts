import { BuiltinTool, type ToolSettings } from '../../modules/tools/base.js';
import type {
  ToolDependencies,
  ToolDefaultConfigs,
  ToolRegistryOptions,
} from '../../modules/tools/types.js';
import { randomUUID } from 'node:crypto';
import { resolveBackgroundConfig } from '@mastra/core/background-tasks';
import { executionRequestContext } from '../processors/deferred-tool-context.js';
import type { RegisteredTool } from '../../modules/tools/types.js';
import {
  standardSchemaToJSONSchema,
  toStandardSchema,
} from '@mastra/core/schema';
import {
  createTool,
  isValidationError,
  validateToolInput,
  type Tool,
  type ToolExecutionContext,
  type NeedsApprovalFn,
  type ValidationError,
} from '@mastra/core/tools';
import { z } from 'zod';
import { ExecOutput, execOutputSchema } from './exec/output.js';
import { CommandSandbox } from './command/sandbox.js';
import { MAX_CONCURRENT_CALLS, runExec } from './exec/runtime.js';
import { createExecModules } from './exec/modules.js';
import { createExecBrowserModule } from './exec/browser.js';
import { execToolDescription } from './exec/declaration.js';

type Dependencies = {
  getTools: (context: ToolExecutionContext) => Promise<RegisteredTool[]>;
  disabledTools?: ReadonlySet<string>;
};

/** The catalog is built at invocation time and respects global and Agent exclusions. */
export function createExecTool({ getTools, disabledTools }: Dependencies) {
  return createTool({
    id: 'exec',
    background: {
      enabled: true,
      defaultDisposition: 'foreground',
      timeoutMs: 0,
      maxRetries: 0,
    },
    description: `Run JavaScript to orchestrate tools in a fresh isolated QuickJS/WASM runtime.
For long-running scripts, call exec directly with _background: { disposition: "deferred" }. Mastra returns a task acknowledgement and delivers the script's final output when it completes. By default exec blocks until the JavaScript finishes. It has no resumable shell session.
Pass JavaScript in code (no Markdown fences); top-level await, static import and await import() are supported.
ALL_TOOLS is an array of { name, description } for all currently available built-in, workspace and MCP tools. Each description includes an exec tool declaration with TypeScript input/output types and parameter comments. Tools without an input schema are declared without arguments; missing output schemas and unrepresentable schema types use unknown. Filter the catalog before emitting descriptions to stay within the output budget. Globally disabled tools and this Agent's excluded tools are unavailable. MCP names start with mcp__. OAuth MCP tools use the current user's credentials. If an MCP is unauthorized or absent, call request_authorization directly (outside exec), optionally passing its mcpId. After the user signs in, discover ALL_TOOLS again.
Call await tools.read_file({ path: 'README.md' }) or await tools.mcp__server__tool({...}). Inspect tools[name].inputSchema for its JSON Schema. Names are normalized JavaScript identifiers; use the exact name from ALL_TOOLS.
text(value) explicitly emits text (non-strings are JSON serialized). image(value) accepts a read_file result or its content array and emits all image blocks in order, skipping text. This requires read_file to include image data. It also accepts a base64 data URL, { image_url: dataURL }, an MCP image block, or a workspace media result. HTTP URLs are not accepted.
Only text() and image() output is returned. Return values, bare expressions, console output and nested tool results are not automatically emitted. Await all tool calls you need; unawaited work is cancelled when the script ends, but already-started external side effects cannot be rolled back.
In a browser-enabled chat thread or scheduled task, use import { browser } from 'browser'. This thread's tabs persist across exec calls. In chat they are shared with the live browser panel. Personal chats and tasks share their user's login data. Project chats and tasks share their project's login data. Start with await browser.goto(url); text(await browser.snapshot({ interactiveOnly: true })). Use CSS selectors or refs from the current snapshot with click(target), fill(target, value), type(target, text), hover(target), select(target, value), drag(source, target), and wait(target, state?, timeout?). Refresh refs after navigation or switching tabs. Other methods: press(key), scroll(direction, amount?), back(), forward(), reload(), dialog(target, 'accept'|'dismiss', text?), evaluate(script) for page JavaScript, screenshot({ fullPage? }?), tabs(), newTab(url?), switchTab(index), closeTab(index?), close(). Tab indices start at zero. Use image(await browser.screenshot()) to show the active page. closeTab() closes the current tab; close() closes your tabs in the current personal or project browser.
For previously captured HTTP traffic, call await browser.list() or await browser.read(id). Both work with the browser closed and across exec calls and recording sessions in this thread. list({ url, method, status, pattern, offset, limit }) accepts any combination and returns active, total and entries. url matches a substring. pattern searches the redacted URL, method, status, headers, saved bodies and errors using case-sensitive RE2 syntax. For example, await browser.list({ method: 'POST', pattern: '(?i)timeout|retry' }) ignores case. Filtering precedes pagination. Pattern results include entry.match.field and entry.match.snippet for the first match. read(id) returns request and response details. To record new traffic, call await browser.start() before navigating or clicking. Capture includes manual interactions. Call await browser.stop() to stop recording new requests. Records expire 15 minutes after each request starts. Looking them up does not extend the deadline. Sensitive fields are redacted and bodies may be limited or unavailable.
Available imports: node:fs (promises and callback APIs), node:fs/promises (readFile, stat, readdir, writeFile, appendFile, mkdir), node:path (join, resolve, normalize, dirname, basename, extname, relative, isAbsolute, parse, format, posix/win32); names without node: also work. These are limited compatibility modules, not full Node. File operations use the current workspace, including its path, read-only, enabled-tool and approval restrictions. readFile(path, 'utf8') returns text; without encoding it returns Uint8Array. stat(path) returns size, mtime, birthtime, mtimeMs, birthtimeMs and type checks. readdir(path) returns UTF-8 names. Use { withFileTypes: true } for entries with name and parentPath. Both support isFile(), isDirectory() and isSymbolicLink(). readdir accepts recursive: true (one call per directory, no symlink traversal). writeFile accepts text or typed arrays; flags w/wx/a and Node encodings are supported. mkdir requires the workspace mkdir tool to be enabled. Sync filesystem APIs, Buffer, process, require, other imports, network, console and timers are unavailable. path.resolve uses the workspace root. Runtime limits: 64 MiB memory, 1 second of synchronous CPU execution, at most ${MAX_CONCURRENT_CALLS} concurrent async tool/module calls with no cumulative call limit; file reads are capped at 8 MiB. In foreground calls yield_time_ms can set an optional execution deadline. Background scripts have no wall-clock deadline. max_output_tokens is an approximate text budget (4 UTF-8 bytes/token); image output has a separate 10 MiB budget.
Disabled tools remain unavailable. Calls that request native background execution (including _background.enabled=true or disposition=deferred/awaited), tools that default to background execution, approval tools and suspension tools must be called directly by the Agent; exec cannot dispatch native background tasks or resume interactions. Foreground calls can run inside exec and block until their result. exec itself is excluded from tools to prevent recursion.
Examples: import { writeFile } from 'node:fs/promises'; await writeFile('output.txt', 'hello', 'utf8'); text('saved'); const fs = await import('node:fs'); text(await fs.promises.readFile('output.txt', 'utf8')); text(ALL_TOOLS.filter(t => t.name.startsWith('mcp__'))); text(await tools.read_file({ path: 'document.pdf' })); image(await tools.read_file({ path: 'photo.png' }));`,
    inputSchema: z.object({
      code: z
        .string()
        .describe(
          'JavaScript source body; use text() or image() to emit results',
        ),
      yield_time_ms: z
        .number()
        .optional()
        .describe(
          'Optional foreground script deadline in milliseconds (1–3600000). By default the call waits for completion; background tasks ignore this field.',
        ),
      max_output_tokens: z
        .number()
        .default(10_000)
        .describe(
          'Approximate text output budget; defaults to and is capped at 10000 tokens',
        ),
    }),
    outputSchema: execOutputSchema,
    execute: async ({ code, yield_time_ms, max_output_tokens }, context) => {
      const background = context.agent?.isBackgroundTask;
      const timeoutMs =
        background || yield_time_ms === undefined
          ? Infinity
          : Math.max(1, Math.min(3_600_000, Math.floor(yield_time_ms)));
      max_output_tokens = Math.max(
        1,
        Math.min(10_000, Math.floor(max_output_tokens)),
      );
      const output = new ExecOutput(max_output_tokens);
      const preview =
        background &&
        context.background?.taskId &&
        context.workspace?.sandbox instanceof CommandSandbox
          ? context.workspace.sandbox.startScriptPreview(
              context.background.taskId,
            )
          : undefined;
      const controller = new AbortController();
      const signal = context.abortSignal
        ? AbortSignal.any([context.abortSignal, controller.signal])
        : controller.signal;
      const deadline = Date.now() + timeoutMs;
      const timer = Number.isFinite(timeoutMs)
        ? setTimeout(
            () => controller.abort(new Error('exec execution timed out')),
            timeoutMs,
          )
        : undefined;
      try {
        signal.throwIfAborted();
        if (code.length > 100_000)
          throw new Error(
            'JavaScript source exceeds 100000 characters. Split it into smaller calls.',
          );
        const requestContext = executionRequestContext(context);
        const execContext = { ...context, requestContext, abortSignal: signal };
        const browser = createExecBrowserModule(execContext, disabledTools);
        const tools = await abortable(getTools(execContext), signal);
        const catalog = new Map<string, Tool<unknown, unknown>>();
        for (const candidate of tools) {
          if (!candidate || typeof candidate !== 'object') continue;
          const { id } = candidate;
          if (id === 'exec' || !('execute' in candidate) || !candidate.execute)
            continue;
          const name = id
            .replace(/[^a-zA-Z0-9_$]/g, '_')
            .replace(/^(?=\d)/, '_');
          if (catalog.has(name))
            throw new Error(`Conflicting normalized tool name: ${name}`);
          catalog.set(name, candidate as Tool<unknown, unknown>);
        }
        await runExec({
          code,
          signal,
          deadline,
          modules: createExecModules(execContext, {
            availableTools: new Set(
              [...catalog.values()].map((tool) => tool.id),
            ),
            disabledTools,
            browser,
          }),
          catalog: [...catalog].map(([name, tool]) => {
            const inputSchema = tool.inputSchema
              ? standardSchemaToJSONSchema(toStandardSchema(tool.inputSchema), {
                  io: 'input',
                })
              : undefined;
            let outputSchema: unknown;
            try {
              outputSchema = tool.outputSchema
                ? standardSchemaToJSONSchema(
                    toStandardSchema(tool.outputSchema),
                    { io: 'output' },
                  )
                : undefined;
            } catch {
              // Discovery must still work for outputs that cannot be represented in JSON Schema.
            }
            return {
              name,
              description: execToolDescription(
                name,
                tool.background?.enabled
                  ? `${tool.description ?? ''}\nCall ${tool.id} directly through the Agent for native background execution. exec only supports foreground calls; it cannot dispatch native background tasks.`
                  : (tool.description ?? ''),
                inputSchema,
                outputSchema,
              ),
              inputSchema,
            };
          }),
          emit: (kind, value) => {
            if (kind === 'image') return output.image(value);
            const emitted = output.text(value);
            if (emitted !== undefined) preview?.text(emitted);
          },
          dispatch: async (name, input) => {
            signal.throwIfAborted();
            const tool = catalog.get(name);
            if (!tool?.execute) throw new Error(`Unknown tool: ${name}`);
            if (requiresBackgroundDispatch(tool, input))
              throw new Error(
                `${tool.id} requires a direct Agent call for native background execution; do not call it inside exec`,
              );
            const validated = validateToolInput(
              tool.inputSchema ? toStandardSchema(tool.inputSchema) : undefined,
              input,
              name,
            );
            if (validated.error) throw new Error(validated.error.message);
            const predicate =
              (tool as Tool & { needsApprovalFn?: NeedsApprovalFn })
                .needsApprovalFn ?? tool.requireApproval;
            const approval =
              typeof predicate === 'function'
                ? await predicate(validated.data, {
                    workspace: context.workspace,
                    requestContext: requestContext?.all,
                  })
                : predicate;
            if (approval || tool.suspendSchema)
              throw new Error(
                `${name} requires a direct Agent call for approval or suspension`,
              );
            const toolCallId = randomUUID();
            const suspend = async () => {
              throw new Error(
                `${name} cannot suspend inside exec; call it directly`,
              );
            };
            signal.throwIfAborted();
            const result = await tool.execute(input, {
              ...execContext,
              // Mastra dispatched the outer script. Each nested tool executes inline.
              background: undefined,
              suspend,
              resumeData: undefined,
              ...(context.agent
                ? {
                    agent: {
                      ...context.agent,
                      isBackgroundTask: undefined,
                      toolCallId,
                      suspend,
                      resumeData: undefined,
                    },
                  }
                : {}),
              ...(context.workflow
                ? {
                    workflow: {
                      ...context.workflow,
                      suspend,
                      resumeData: undefined,
                    },
                  }
                : {}),
            });
            if (isValidationError(result)) throw new Error(result.message);
            // Preserve lifecycle effects, including generated-asset registration.
            await tool.onOutput?.({
              output: result,
              toolName: name,
              toolCallId,
              abortSignal: signal,
            });
            return result;
          },
        });
      } catch (error) {
        if (background) throw error;
        output.error(context.abortSignal?.aborted ? '用户中止了操作' : error);
      } finally {
        preview?.close();
        clearTimeout(timer);
        controller.abort(new Error('exec execution finished'));
      }
      return output.result;
    },
    toModelOutput: (output: ExecOutput['result'] | ValidationError) => {
      // Native task acknowledgements and validation failures are JSON results.
      if (isValidationError(output) || !Array.isArray(output.content))
        return { type: 'json', value: output };
      return {
        type: 'content',
        value: output.content.map((part) =>
          part.type === 'image'
            ? { type: 'image-data', data: part.data, mediaType: part.mimeType }
            : part,
        ),
      };
    },
  });
}

export function requiresBackgroundDispatch(
  tool: Tool<unknown, unknown>,
  input: unknown,
) {
  const override =
    input && typeof input === 'object' && '_background' in input
      ? input._background
      : undefined;
  return resolveBackgroundConfig({
    toolName: tool.id,
    toolConfig: tool.background,
    llmBgOverrides:
      override && typeof override === 'object' && !Array.isArray(override)
        ? (override as Record<string, unknown>)
        : {},
  }).runInBackground;
}

async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

// The runtime builder supplies the current application and MCP catalogs.
export const exec = createExecTool({ getTools: async () => [] });

export class ExecTool extends BuiltinTool<'builtin'> {
  constructor() {
    super(exec, 'builtin');
  }

  protected override create(
    _config: ToolSettings<'builtin'>,
    dependencies: ToolDependencies,
    options: ToolRegistryOptions,
    defaults: ToolDefaultConfigs,
  ) {
    return createExecTool({
      disabledTools: new Set([
        ...(dependencies.disabledTools ?? []),
        ...(options.disabledTools ?? []),
        ...Object.keys(defaults).filter(
          (id) => defaults[id]?.enabled === false,
        ),
      ]),
      getTools: (context) => {
        if (!dependencies.getTools)
          throw new Error('Tool registry is unavailable');
        return dependencies.getTools(
          defaults,
          { ...dependencies, context },
          {
            ...options,
            ids: undefined,
            includeRuntimeTools: true,
            disabledTools: [...(options.disabledTools ?? []), 'exec'],
          },
        );
      },
    });
  }
}
