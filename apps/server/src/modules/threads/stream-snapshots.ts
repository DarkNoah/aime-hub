import { isDeepStrictEqual } from 'node:util';
import { AbstractChat, type UIMessage, type UIMessageChunk } from 'ai';

// Use the SDK's chunk reducer with our own snapshot policy. The transport
// only consumes the existing Mastra stream and never makes a model request.
class StreamReader extends AbstractChat<UIMessage> {}

export function consumeSnapshots(
  stream: ReadableStream<UIMessageChunk>,
  seed: UIMessage | undefined,
  onMessage: (message: UIMessage) => void,
  onError: (error: unknown) => void,
) {
  // The reducer mutates the draft and individual parts in place, but replaces
  // their nested fields (input, output, metadata, etc.) as a unit.
  const messages: UIMessage[] = seed
    ? [{ ...seed, parts: seed.parts.map((part) => ({ ...part })) }]
    : [];
  let previous = seed;
  const write = (draft: UIMessage) => {
    const snapshot = {
      ...draft,
      parts: draft.parts.map((part, index) => {
        const saved = previous?.parts[index];
        return saved && isDeepStrictEqual(saved, part) ? saved : { ...part };
      }),
    };
    previous = snapshot;
    messages[0] = snapshot;
    onMessage(snapshot);
  };

  const reader = new StreamReader({
    generateId: () => seed?.id ?? '',
    state: {
      status: 'ready',
      error: undefined,
      messages,
      snapshot: (value) => value, // The initial draft is already private.
      pushMessage: write,
      replaceMessage: (_, message) => write(message),
      popMessage: () => messages.pop(),
    },
    transport: {
      async sendMessages() {
        return stream.pipeThrough(
          new TransformStream<UIMessageChunk, UIMessageChunk>({
            transform(chunk, controller) {
              // readUIMessageStream reports error chunks without ending the stream.
              if (chunk.type === 'error') {
                onError(new Error(chunk.errorText));
                return;
              }
              // Take ownership once at ingress, never clone the accumulated reply.
              const textOnly =
                (chunk.type === 'text-delta' ||
                  chunk.type === 'reasoning-delta') &&
                !chunk.providerMetadata;
              controller.enqueue(textOnly ? chunk : structuredClone(chunk));
            },
          }),
        );
      },
      async reconnectToStream() {
        return null;
      },
    },
    onError,
  });
  return reader.sendMessage();
}
