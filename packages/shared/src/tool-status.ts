import type { ToolUIPart } from 'ai';

/** A read-only poll reports the command's exit code, not a failure to read. */
export function isStdinPoll(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { chars, terminate } = input as Record<string, unknown>;
  return terminate !== true && (chars === undefined || chars === '');
}

/** Derive the visible result state without changing the original tool part. */
export function getToolDisplayState(
  state: ToolUIPart['state'],
  output?: unknown,
  name?: string,
  input?: unknown,
): ToolUIPart['state'] {
  if (state !== 'output-available') return state;
  let result = output;
  if (typeof result === 'string') {
    // Keep summary updates cheap when legacy results contain large JSON/text.
    if (result.length > 16_384) return state;
    try {
      result = JSON.parse(result) as unknown;
    } catch {
      return state;
    }
  }
  if (!result || typeof result !== 'object' || Array.isArray(result))
    return state;
  const record = result as Record<string, unknown>;
  if (name === 'exec_command' || name === 'write_stdin') {
    const polling = name === 'write_stdin' && isStdinPoll(input);
    if (
      record.status === 'failed' ||
      record.status === 'timed_out' ||
      (!polling &&
        typeof record.exit_code === 'number' &&
        record.exit_code !== 0)
    )
      return 'output-error';
  }
  return record.isError === true || record.ok === false
    ? 'output-error'
    : state;
}
