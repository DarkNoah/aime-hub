import type { ThreadCommandOutput } from '@aime/shared/threads';
import { useEffect, useState } from 'react';
import { SharedEventSource } from '@/components/realtime/event-source';
import { useAuthSession } from '@/features/auth/session-context';

type Transcript = {
  output: string;
  truncated?: boolean;
  exitCode?: number;
  status?: 'reconnecting' | 'unavailable' | 'revoked';
};

/** The preview is keyed by selection. Closing it only detaches this observer. */
export function useCommandOutput(threadId: string, id?: number | string) {
  const sessionId = useAuthSession().data?.session.id;
  const [transcript, setTranscript] = useState<Transcript>({ output: '' });
  useEffect(() => {
    if (!sessionId || id === undefined) return;
    const kind = typeof id === 'number' ? 'session' : 'task';
    const source = new SharedEventSource(
      `/api/threads/${encodeURIComponent(threadId)}/command-output/${kind}/${encodeURIComponent(id)}`,
      sessionId,
    );
    source.addEventListener('output', (event) => {
      const frame = JSON.parse(
        (event as MessageEvent).data,
      ) as ThreadCommandOutput | null;
      if (!frame) {
        setTranscript((previous) => ({ ...previous, status: 'unavailable' }));
        source.close();
        return;
      }
      setTranscript((previous) => ({
        output:
          (frame.keep ? previous.output.slice(-frame.keep) : '') + frame.output,
        truncated: frame.truncated,
        exitCode: frame.exitCode,
      }));
      if (frame.exitCode !== undefined) source.close();
    });
    const revoke = () => {
      setTranscript({ output: '', status: 'revoked' });
      source.close();
    };
    source.addEventListener('expired', revoke);
    source.addEventListener('revoked', revoke);
    source.onerror = () =>
      setTranscript((previous) => ({ ...previous, status: 'reconnecting' }));
    return () => source.close();
  }, [threadId, id, sessionId]);
  return transcript;
}
