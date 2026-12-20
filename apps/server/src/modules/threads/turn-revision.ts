import { createHash } from 'node:crypto';
import { isToolUIPart, type UIMessage } from 'ai';

const partRevisions = new WeakMap<UIMessage['parts'][number], string>();

/** Streaming replaces changed parts; unchanged large tool results keep their digest. */
export function partRevision(part: UIMessage['parts'][number]) {
  let revision = partRevisions.get(part);
  if (!revision) {
    // Mastra adds provider metadata (e.g. token estimates) after the result.
    // Hash only the tool's display fields, once for both the turn and the call.
    const content = isToolUIPart(part)
      ? {
          type: part.type,
          toolName: part.type === 'dynamic-tool' ? part.toolName : undefined,
          toolCallId: part.toolCallId,
          title: part.title,
          state: part.state,
          input: part.input,
          rawInput: 'rawInput' in part ? part.rawInput : undefined,
          output: part.output,
          errorText: part.errorText,
          approval: part.approval,
          preliminary: 'preliminary' in part ? part.preliminary : undefined,
        }
      : part;
    revision = createHash('sha256')
      .update(JSON.stringify(content))
      .digest('hex');
    partRevisions.set(part, revision);
  }
  return revision;
}

const messageRevisions = new WeakMap<UIMessage, string>();

export function messageRevision(message: UIMessage) {
  let revision = messageRevisions.get(message);
  if (!revision) {
    revision = createHash('sha256')
      .update(
        JSON.stringify([
          message.id,
          message.role,
          message.metadata,
          message.parts.map(partRevision),
        ]),
      )
      .digest('hex');
    messageRevisions.set(message, revision);
  }
  return revision;
}
