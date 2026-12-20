import { chromium, type Browser, type Page } from 'playwright-core';
import type { BrowserFrame } from '@aime/shared/browser';
import { browserOperation } from './operation.js';

// Never put a peer, ICE credentials, or an exposed binding in a user-controlled
// tab. Chromium supplies the H.264 encoder, congestion controller and RTP stack.
let processBrowser: Promise<Browser> | undefined;
let viewers = 0;

async function openSenderPage() {
  const launch = (processBrowser ??= chromium.launch({
    executablePath: chromium.executablePath(),
    headless: true,
    // A server host candidate must be routable outside its mDNS domain.
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
    timeout: 8000,
  }));
  viewers++;
  try {
    const browser = await launch;
    return await browser.newPage();
  } catch (error) {
    if (
      processBrowser === launch &&
      !(await launch.catch(() => null))?.isConnected()
    )
      processBrowser = undefined;
    throw error;
  }
}

async function releaseSenderPage(page?: Page) {
  await page?.close().catch(() => {});
  if (!--viewers) {
    const browser = processBrowser;
    processBrowser = undefined;
    await browser?.then((b) => b.close()).catch(() => {});
  }
}

type SenderConfig = { sdp: string; iceServers: RTCIceServer[] };
type Bridge = { notifyVideo: (message: string) => Promise<void> };

// Executed only in an isolated blank page. One complete offer/answer exchange,
// with gathered candidates, keeps signaling on the authenticated HTTP route.
async function answerOffer({ sdp, iceServers }: SenderConfig) {
  const bridge = globalThis as unknown as Bridge;
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const media = canvas.captureStream(25);
  const track = media.getVideoTracks()[0];
  track.contentHint = 'motion';
  let latestImage: HTMLImageElement | undefined;
  const sender = pc.addTrack(track, media);
  const video = pc.getTransceivers().find((t) => t.sender === sender)!;
  video.direction = 'sendonly';
  const codecs = RTCRtpSender.getCapabilities('video')?.codecs.filter((codec) =>
    ['video/h264', 'video/rtx'].includes(codec.mimeType.toLowerCase()),
  );
  if (!codecs?.some((c) => c.mimeType.toLowerCase() === 'video/h264'))
    throw new Error('H264 unavailable');
  video.setCodecPreferences(codecs);
  let channel: RTCDataChannel | undefined;
  let viewport = '';
  let lastPaint = 0;
  const close = bridge.notifyVideo.bind(bridge, 'closed');
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState))
      close();
  };
  pc.ondatachannel = ({ channel: input }) => {
    if (
      channel ||
      input.label !== 'input' ||
      !input.ordered ||
      input.maxRetransmits !== null ||
      input.maxPacketLifeTime !== null
    ) {
      input.close();
      return;
    }
    channel = input;
    input.onclose = input.onerror = close;
    input.onmessage = ({ data }) => {
      if (typeof data !== 'string' || data.length > 64000) return close();
      void bridge.notifyVideo('input:' + data);
    };
    if (input.readyState === 'open') void bridge.notifyVideo('open');
    else input.onopen = () => void bridge.notifyVideo('open');
  };
  await pc.setRemoteDescription({ type: 'offer', sdp });
  await pc.setLocalDescription(await pc.createAnswer());
  if (
    !pc.localDescription?.sdp.includes('H264/90000') ||
    !pc.localDescription.sdp.includes('a=sendonly')
  )
    throw new Error('H264 negotiation failed');
  const parameters = sender.getParameters();
  for (const encoding of parameters.encodings) {
    encoding.maxBitrate = 4_000_000;
    encoding.maxFramerate = 25;
  }
  await sender.setParameters(parameters);
  if (pc.iceGatheringState !== 'complete') {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2500);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(timer);
          resolve();
        }
      };
    });
  }
  // Canvas capture and the encoder can each drop a single, isolated update.
  // Repeat the last image briefly, then keep still streams alive at 1 fps
  // without asking the remote tab to paint or take more screenshots.
  let lastRepeat = 0;
  setInterval(() => {
    if (!latestImage || channel?.readyState !== 'open') return;
    const now = performance.now();
    if (
      now - lastPaint < 90 ||
      (now - lastPaint > 1000 && now - lastRepeat < 1000)
    )
      return;
    ctx.drawImage(latestImage, 0, 0, canvas.width, canvas.height);
    lastRepeat = now;
  }, 100);
  return {
    sdp: pc.localDescription!.sdp,
    async paint(frame: BrowserFrame) {
      if (channel?.readyState !== 'open') return;
      const image = new Image();
      image.src = 'data:image/jpeg;base64,' + frame.data;
      await image.decode();
      const scale = Math.min(1, 1280 / image.width, 720 / image.height);
      const width = Math.max(2, Math.round((image.width * scale) / 2) * 2);
      const height = Math.max(2, Math.round((image.height * scale) / 2) * 2);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.drawImage(image, 0, 0, width, height);
      latestImage = image;
      lastPaint = performance.now();
      const size = JSON.stringify({
        width: frame.viewport.width,
        height: frame.viewport.height,
      });
      if (viewport !== size) {
        channel.send(size);
        viewport = size;
      }
    },
  };
}

export function createVideoSender(
  sdp: string,
  notify: (message: string) => void,
  failed: () => void,
) {
  let page: Page | undefined;
  let closed = false;
  let pending: BrowserFrame | undefined;
  let busy = false;
  let paint: ((frame: BrowserFrame) => Promise<void>) | undefined;
  function close() {
    if (closed) return;
    closed = true;
    pending = undefined;
    if (page) void releaseSenderPage(page);
  }
  function flush() {
    if (closed || busy || !pending || !paint) return;
    const frame = pending;
    pending = undefined;
    busy = true;
    void browserOperation('send browser video', paint(frame), 3000)
      .then(() => {
        busy = false;
        flush();
      })
      .catch(failed);
  }
  async function start() {
    try {
      page = await openSenderPage();
    } catch (error) {
      void releaseSenderPage();
      throw error;
    }
    if (closed) {
      void releaseSenderPage(page);
      throw new Error('Video closed');
    }
    page.on('close', () => {
      if (!closed) failed();
    });
    page.on('crash', failed);
    await page.exposeFunction('notifyVideo', (message: string) => {
      if (!closed) notify(message);
    });
    const iceServers = JSON.parse(
      process.env.CHAT_BROWSER_ICE_SERVERS || '[]',
    ) as RTCIceServer[];
    const sender = await page.evaluateHandle(answerOffer, { sdp, iceServers });
    paint = (frame) =>
      sender.evaluate((peer, frame) => peer.paint(frame), frame);
    flush();
    return sender.evaluate((peer) => peer.sdp);
  }
  return {
    start,
    close,
    frame(frame: BrowserFrame) {
      pending = frame;
      flush();
    },
  };
}
