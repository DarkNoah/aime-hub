import {
  standardSchemaToJSONSchema,
  toStandardSchema,
} from '@mastra/core/schema';
import { isValidationError, noopObserve, type Tool } from '@mastra/core/tools';
import type { Workspace } from '@mastra/core/workspace';
import type { RequestContext } from '@mastra/core/request-context';
import type { ToolTestDefinition, ToolTestResult } from '@aime/shared/tools';
import { withAbortSignal } from '../../lib/abort.js';
import { SpeechGenerationError } from '../../mastra/tools/speech.js';
import { ProviderError } from '../providers/network.js';
import {
  isNonInteractiveTool,
  NON_INTERACTIVE_TOOLS_CONTEXT,
} from './non-interactive.js';
import type { RegisteredTool } from './types.js';
import { requiresBackgroundDispatch } from '../../mastra/tools/exec.js';

// These tools operate on state owned by an existing Agent or shell session.
const sessionTools = new Set([
  'task_write',
  'task_update',
  'task_complete',
  'task_check',
  'write_stdin',
]);

function needsChat(tool: RegisteredTool, input: unknown = {}) {
  return (
    sessionTools.has(tool.id) ||
    !('execute' in tool && tool.execute) ||
    !isNonInteractiveTool(tool) ||
    requiresBackgroundDispatch(tool as Tool, input)
  );
}

export function describeToolTest(tool: RegisteredTool): ToolTestDefinition {
  return {
    requiresChat: needsChat(tool),
    inputSchema:
      'inputSchema' in tool && tool.inputSchema
        ? standardSchemaToJSONSchema(toStandardSchema(tool.inputSchema), {
            io: 'input',
          })
        : { type: 'object', properties: {}, additionalProperties: false },
  };
}

export async function executeToolTest(
  registered: RegisteredTool,
  input: Record<string, unknown>,
  requestContext: RequestContext,
  signal: AbortSignal | undefined,
  createWorkspace: () => Promise<Workspace> | undefined,
): Promise<ToolTestResult> {
  const tool = registered as Tool;
  if (!tool.execute || needsChat(registered, input))
    throw new ProviderError('TOOL_TEST_REQUIRES_CHAT', 409);
  // Nested exec calls inherit the same non-interactive execution policy.
  requestContext.set(NON_INTERACTIVE_TOOLS_CONTEXT, true);
  signal?.throwIfAborted();
  const started = performance.now();
  const result = (ok: boolean, output: unknown): ToolTestResult => ({
    ok,
    output: output ?? null,
    durationMs: Math.round(performance.now() - started),
  });
  const workspace = await createWorkspace();
  try {
    signal?.throwIfAborted();
    // Mastra's executor validates input, applies defaults and validates output.
    const output = await withAbortSignal(signal, () =>
      tool.execute!(input, {
        requestContext,
        workspace,
        abortSignal: signal,
        observe: noopObserve,
      }),
    );
    signal?.throwIfAborted();
    const failed =
      isValidationError(output) ||
      (output !== null &&
        typeof output === 'object' &&
        (('isError' in output && output.isError === true) ||
          ('ok' in output && output.ok === false) ||
          ('error' in output && Boolean(output.error)) ||
          ('exit_code' in output &&
            typeof output.exit_code === 'number' &&
            output.exit_code !== 0)));
    return result(!failed, output);
  } catch (error) {
    if (signal?.aborted) return result(false, '用户中止了操作');
    if (error instanceof SpeechGenerationError)
      return result(false, error.message);
    throw error;
  } finally {
    await workspace?.destroy();
  }
}
