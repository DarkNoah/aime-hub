import { randomUUID } from '@aime/shared/uuid';
import type { BrowserAction, BrowserFrame } from '@aime/shared/browser';

export type BrowserVideo = {
  stream: MediaStream;
  viewport: BrowserFrame['viewport'];
  playing: () => void;
  failed: () => void;
};

export function connectBrowserVideo(
  threadId: string,
  id: string,
  display: (video: BrowserVideo) => void,
  failed: () => void,
) {
  const attempt = randomUUID();
  const controller = new AbortController();
  const url =
    '/api/threads/' + encodeURIComponent(threadId) + '/browser/webrtc';
  let pc: RTCPeerConnection | undefined;
  let channel: RTCDataChannel | undefined;
  let stream: MediaStream | undefined;
  let viewport: BrowserFrame['viewport'] | undefined;
  let offered = false;
  let playing = false;
  let muted: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  const timeout = setTimeout(failed, 10000);
  // ICE and SCTP can stay connected when only the H.264 decoder stalls.
  // The sender repeats static frames, so decoded frames should still advance.
  function monitorPlayback() {
    let decoded = -1;
    let changedAt = performance.now();
    watchdog = setInterval(async () => {
      if (document.hidden) {
        changedAt = performance.now();
        return;
      }
      const stats = await pc?.getStats().catch(() => undefined);
      stats?.forEach((report) => {
        if (
          report.type !== 'inbound-rtp' ||
          report.kind !== 'video' ||
          typeof report.framesDecoded !== 'number'
        )
          return;
        if (report.framesDecoded !== decoded) {
          decoded = report.framesDecoded;
          changedAt = performance.now();
        } else if (performance.now() - changedAt >= 8000) failed();
      });
    }, 2000);
  }
  function signal(sdp?: string) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, attempt, sdp }),
      signal: sdp ? controller.signal : AbortSignal.timeout(3000),
    });
  }

  function show() {
    if (!stream || !viewport || controller.signal.aborted) return;
    display({
      stream,
      viewport,
      failed,
      playing() {
        if (playing || controller.signal.aborted) return;
        if (channel?.readyState !== 'open') return failed();
        try {
          channel.send('playing');
          playing = true;
          clearTimeout(timeout);
          monitorPlayback();
        } catch {
          failed();
        }
      },
    });
  }

  async function start() {
    if (controller.signal.aborted) return;
    const peer = (pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' }));
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs.filter(
      (codec) =>
        ['video/h264', 'video/rtx'].includes(codec.mimeType.toLowerCase()),
    );
    if (!codecs?.some((c) => c.mimeType.toLowerCase() === 'video/h264'))
      return failed();
    const receiver = peer.addTransceiver('video', { direction: 'recvonly' });
    receiver.setCodecPreferences(codecs);
    peer.ontrack = (event) => {
      stream = new MediaStream([event.track]);
      event.track.onended = failed;
      event.track.onmute = () => {
        muted ??= setTimeout(failed, 4000);
      };
      event.track.onunmute = () => {
        clearTimeout(muted);
        muted = undefined;
      };
      show();
    };
    peer.onconnectionstatechange = () => {
      if (['closed', 'failed', 'disconnected'].includes(peer.connectionState))
        failed();
    };
    channel = peer.createDataChannel('input', { ordered: true });
    channel.onclose = channel.onerror = failed;
    channel.onmessage = ({ data }) => {
      try {
        const size = JSON.parse(data);
        if (!(size.width > 0 && size.height > 0)) return failed();
        viewport = size;
        show();
      } catch {
        failed();
      }
    };
    await peer.setLocalDescription(await peer.createOffer());
    if (peer.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1200);
        peer.onicegatheringstatechange = () => {
          if (peer.iceGatheringState === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        };
      });
    }
    if (controller.signal.aborted) return;
    offered = true;
    const response = await signal(peer.localDescription!.sdp);
    if (!response.ok) return failed();
    const { sdp } = (await response.json()) as { sdp: string };
    if (!sdp.includes('H264/90000')) return failed();
    await peer.setRemoteDescription({ type: 'answer', sdp });
    // Same-machine development can have a VPN as its only advertised host
    // candidate. Also try the local UDP port without replacing other routes.
    if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      const host = sdp.match(
        /^a=(candidate:\S+ 1 udp \d+ )\S+( \d+ typ host.*)$/im,
      );
      if (host)
        await peer
          .addIceCandidate({
            candidate: host[1] + '127.0.0.1' + host[2],
            sdpMLineIndex: 0,
          })
          .catch(() => {});
    }
  }
  void Promise.resolve().then(start).catch(failed);

  return {
    attempt,
    send(action: BrowserAction) {
      if (!playing || channel?.readyState !== 'open') return false;
      if (channel.bufferedAmount > 128 * 1024) {
        failed();
        return false;
      }
      try {
        channel.send(JSON.stringify(action));
        return true;
      } catch {
        failed();
        return false;
      }
    },
    close(notify = true) {
      if (controller.signal.aborted) return;
      controller.abort();
      clearTimeout(timeout);
      clearTimeout(muted);
      clearInterval(watchdog);
      channel?.close();
      pc?.close();
      if (offered && notify) void signal().catch(() => {});
    },
  };
}
