import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { basename } from 'node:path';
import {
  type MessageItem,
  type WeixinProtocolClient,
} from 'chat-adapter-weixin';
import {
  decode,
  encode,
  getDuration,
  getWavFileInfo,
  isSilk,
  isWav,
} from 'silk-wasm';
import { fileContentFormat } from '../../modules/files/content/formats.js';
import {
  inspectImageFile,
  maxBinaryFileBytes,
} from '../../modules/files/binary-file.js';
import { normalizeWeixinVoice } from '../../modules/audio/convert.js';

const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c/';
const uploadType = { image: 1, video: 2, file: 3, voice: 4 };
type Kind = keyof typeof uploadType;

export class UnavailableWeixinMedia extends Error {}

function cdnUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnavailableWeixinMedia('微信媒体地址无效');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !['.weixin.qq.com', '.qpic.cn'].some((suffix) =>
      url.hostname.endsWith(suffix),
    )
  )
    throw new UnavailableWeixinMedia('微信媒体地址无效');
  return url;
}

export function hasWeixinMedia(item: MessageItem) {
  return !!(
    item.image_item?.media ||
    item.image_item?.url ||
    item.image_item?.thumb_media ||
    item.video_item?.media ||
    item.voice_item?.media ||
    item.file_item?.media
  );
}

async function readMedia(url: URL, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if ([400, 401, 403, 404, 410].includes(response.status))
      throw new UnavailableWeixinMedia('微信媒体已失效');
    throw new Error('微信媒体下载失败');
  }
  const max = maxBinaryFileBytes + 16;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > max)
      throw new UnavailableWeixinMedia('附件超过大小限制');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new UnavailableWeixinMedia('附件超过大小限制');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function mediaKey(item: MessageItem, encoded?: string) {
  const hex = item.image_item?.aeskey;
  if (hex && /^[a-f\d]{32}$/i.test(hex)) return Buffer.from(hex, 'hex');
  if (!encoded) return undefined;
  const key = Buffer.from(encoded, 'base64');
  if (key.length === 16) return key;
  if (key.length === 32 && /^[a-f\d]{32}$/i.test(key.toString('ascii')))
    return Buffer.from(key.toString('ascii'), 'hex');
  throw new UnavailableWeixinMedia('微信附件密钥无效');
}

export async function downloadWeixinMedia(
  item: MessageItem,
  signal: AbortSignal,
) {
  const media =
    item.image_item?.media ??
    item.video_item?.media ??
    item.voice_item?.media ??
    item.file_item?.media ??
    item.image_item?.thumb_media;
  const url = new URL('download', cdn);
  if (media?.encrypt_query_param)
    url.searchParams.set('encrypted_query_param', media.encrypt_query_param);
  const direct =
    media?.full_url ||
    (media?.encrypt_query_param?.startsWith('https://') &&
      media.encrypt_query_param) ||
    (!media?.encrypt_query_param && item.image_item?.url);
  if (!direct && !media?.encrypt_query_param)
    throw new UnavailableWeixinMedia('微信未提供下载地址');
  const key = mediaKey(item, media?.aes_key);
  if (!key && !item.image_item)
    throw new UnavailableWeixinMedia('微信未提供附件密钥');
  let data = await readMedia(cdnUrl(direct || url.href), signal);
  if (key) {
    try {
      const decipher = createDecipheriv('aes-128-ecb', key, null);
      data = Buffer.concat([decipher.update(data), decipher.final()]);
    } catch {
      throw new UnavailableWeixinMedia('微信附件解密失败');
    }
  }
  if (data.byteLength > maxBinaryFileBytes)
    throw new UnavailableWeixinMedia('附件超过大小限制');
  let name = item.file_item?.file_name || 'file.bin';
  if (item.image_item) {
    try {
      name = inspectImageFile(data, 'image').fileName;
    } catch {
      name = 'image.bin';
    }
  } else if (item.video_item) name = 'video.mp4';
  else if (item.voice_item) {
    name = isWav(data) ? 'voice.wav' : 'voice.bin';
    if (isSilk(data)) {
      name = 'voice.silk';
      // Keep the original SILK if decoding is unavailable or the recording is malformed.
      try {
        if (getDuration(data) * 48 > maxBinaryFileBytes - 44)
          throw new Error('WAV too large');
        const { data: pcm } = await decode(data, 24000);
        data = pcmWav(pcm);
        name = 'voice.wav';
      } catch {
        /* Preserve playable source bytes for a later conversion. */
      }
    }
  }
  return { name, data };
}

function pcmWav(pcm: Uint8Array) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

export async function uploadWeixinAttachment(
  client: WeixinProtocolClient,
  recipient: string,
  name: string,
  source: Buffer,
  as: 'file' | 'voice' | undefined,
  signal: AbortSignal,
): Promise<MessageItem> {
  const format = fileContentFormat(name)?.kind;
  const kind: Kind =
    as ?? (format === 'image' || format === 'video' ? format : 'file');
  let data: Buffer = source;
  let duration = 0;
  if (kind === 'voice') {
    if (isSilk(source)) duration = getDuration(source);
    else {
      const fmt = isWav(source) ? getWavFileInfo(source).fmt : undefined;
      const wav =
        fmt?.formatCode === 1 &&
        fmt.bitsPerSample === 16 &&
        fmt.numberOfChannels === 1 &&
        fmt.sampleRate === 24000
          ? source
          : await normalizeWeixinVoice(source, signal);
      const result = await encode(wav, 0);
      data = Buffer.from(result.data);
      duration = result.duration;
    }
    if (!(duration > 0)) throw new Error('微信语音编码失败');
  }
  signal.throwIfAborted();
  const key = randomBytes(16);
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const filekey = randomBytes(16).toString('hex');
  const upload = await client.getUploadUrl({
    filekey,
    media_type: uploadType[kind],
    to_user_id: recipient,
    rawsize: data.length,
    rawfilemd5: createHash('md5').update(data).digest('hex'),
    filesize: encrypted.length,
    no_need_thumb: true,
    aeskey: key.toString('hex'),
  });
  const url = new URL('upload', cdn);
  if (!upload.upload_full_url && !upload.upload_param)
    throw new Error('微信未返回上传地址');
  url.searchParams.set('encrypted_query_param', upload.upload_param ?? '');
  url.searchParams.set('filekey', filekey);
  const response = await fetch(cdnUrl(upload.upload_full_url || url.href), {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Uint8Array(encrypted),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  const param = response.headers.get('x-encrypted-param')?.trim();
  await response.body?.cancel();
  if (!response.ok || !param) throw new Error('微信附件上传失败');
  const media = {
    encrypt_query_param: param,
    aes_key: Buffer.from(key.toString('hex')).toString('base64'),
    encrypt_type: 1,
  };
  switch (kind) {
    case 'image':
      return { type: 2, image_item: { media, mid_size: encrypted.length } };
    case 'voice':
      return {
        type: 3,
        voice_item: {
          media,
          encode_type: 6,
          bits_per_sample: 16,
          sample_rate: 24000,
          playtime: duration,
        },
      };
    case 'video':
      return { type: 5, video_item: { media, video_size: encrypted.length } };
    case 'file':
      return {
        type: 4,
        file_item: {
          media,
          file_name: basename(name),
          len: String(data.length),
        },
      };
  }
}
