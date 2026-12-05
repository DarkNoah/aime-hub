import type { Bar } from '../shared';

export interface ChartBarBatch {
  bars: Bar[];
  daily: Bar[];
}

/** A new connection supplies a fresh snapshot, including uncommitted collector rows.
 * Keep the existing HTTP reader working on a standby replica or while SSE recovers. */
export function followMarketBars(
  url: string,
  read: () => Promise<ChartBarBatch>,
  snapshot: (batch: ChartBarBatch) => void,
  update: (batch: ChartBarBatch) => void,
  failed: () => void,
) {
  let stopped = false,
    streaming = false,
    reading = false,
    revision = 0;
  let source: EventSource | undefined;
  let pollTimer: ReturnType<typeof setTimeout>;
  let retryTimer: ReturnType<typeof setTimeout>;
  let frame: number | undefined;
  const bars = new Map<number, Bar>();
  const days = new Map<number, Bar>();
  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (bars.size || days.size) {
      update({ bars: [...bars.values()], daily: [...days.values()] });
      bars.clear();
      days.clear();
    }
  }
  async function poll() {
    if (reading || streaming || stopped) return;
    reading = true;
    const current = revision;
    try {
      const batch = await read();
      if (!stopped && current === revision) snapshot(batch);
    } catch {
      if (!stopped && current === revision) failed();
    } finally {
      reading = false;
      if (!stopped && !streaming) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, document.hidden ? 10000 : 3000);
      }
    }
  }
  function connect() {
    if (stopped) return;
    if (typeof EventSource === 'undefined') {
      void poll();
      return;
    }
    const connection = new EventSource(url);
    source = connection;
    connection.addEventListener('snapshot', (event) => {
      if (stopped || connection !== source) return;
      revision++;
      streaming = true;
      clearTimeout(pollTimer);
      flush();
      snapshot(JSON.parse(event.data) as ChartBarBatch);
    });
    connection.addEventListener('bars', (event) => {
      if (stopped || connection !== source) return;
      if (!streaming) {
        revision++;
        streaming = true;
        clearTimeout(pollTimer);
      }
      const batch = JSON.parse(event.data) as ChartBarBatch;
      for (const row of batch.bars) bars.set(row.time, row);
      for (const row of batch.daily) days.set(row.time, row);
      // Background tabs can suspend animation frames for minutes.
      if (document.hidden) flush();
      else if (frame === undefined) frame = requestAnimationFrame(flush);
    });
    connection.onerror = () => {
      if (stopped || connection !== source) return;
      connection.close();
      source = undefined;
      flush();
      streaming = false;
      void poll();
      retryTimer = setTimeout(connect, 15000);
    };
  }
  connect();
  return () => {
    stopped = true;
    source?.close();
    clearTimeout(retryTimer);
    clearTimeout(pollTimer);
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
