import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let output = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < len ? bytes[i + 1] : 0;
    const b3 = i + 2 < len ? bytes[i + 2] : 0;

    const triplet = (b1 << 16) | (b2 << 8) | b3;
    output += BASE64_CHARS[(triplet >> 18) & 0x3f];
    output += BASE64_CHARS[(triplet >> 12) & 0x3f];
    output += i + 1 < len ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '=';
    output += i + 2 < len ? BASE64_CHARS[triplet & 0x3f] : '=';
  }
  return output;
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const len = clean.length;
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;

  const byteLength = (len * 3) / 4 - padding;
  const bytes = new Uint8Array(byteLength);

  let byteIdx = 0;
  for (let i = 0; i < len; i += 4) {
    const c1 = BASE64_CHARS.indexOf(clean[i]);
    const c2 = BASE64_CHARS.indexOf(clean[i + 1]);
    const c3 = clean[i + 2] === '=' ? 0 : BASE64_CHARS.indexOf(clean[i + 2]);
    const c4 = clean[i + 3] === '=' ? 0 : BASE64_CHARS.indexOf(clean[i + 3]);

    const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
    if (byteIdx < byteLength) bytes[byteIdx++] = (triplet >> 16) & 0xff;
    if (byteIdx < byteLength) bytes[byteIdx++] = (triplet >> 8) & 0xff;
    if (byteIdx < byteLength) bytes[byteIdx++] = triplet & 0xff;
  }

  return bytes;
}

export function utf8BytesToString(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      // Fallback to manual UTF-8 decoder below
    }
  }

  let out = '';
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const c = bytes[i++];
    if (c < 0x80) {
      out += String.fromCharCode(c);
    } else if (c >= 0xc0 && c < 0xe0 && i < len) {
      const c2 = bytes[i++];
      out += String.fromCharCode(((c & 0x1f) << 6) | (c2 & 0x3f));
    } else if (c >= 0xe0 && c < 0xf0 && i + 1 < len) {
      const c2 = bytes[i++];
      const c3 = bytes[i++];
      out += String.fromCharCode(
        ((c & 0x0f) << 12) | ((c2 & 0x3f) << 6) | (c3 & 0x3f)
      );
    } else if (c >= 0xf0 && i + 2 < len) {
      const c2 = bytes[i++];
      const c3 = bytes[i++];
      const c4 = bytes[i++];
      const cp =
        ((c & 0x07) << 18) |
        ((c2 & 0x3f) << 12) |
        ((c3 & 0x3f) << 6) |
        (c4 & 0x3f);
      const offset = cp - 0x10000;
      out += String.fromCharCode(
        0xd800 + (offset >> 10),
        0xdc00 + (offset & 0x3ff)
      );
    }
  }
  return out;
}

/**
 * Downsamples raw Int16 PCM from any hardware sampleRate/channels to 16kHz mono Int16 LE,
 * and computes normalized RMS energy (0.0 - 1.0) for real-time metering & speech detection.
 */
export function normalizeInt16PcmTo16kMono(
  data: ArrayBuffer,
  sampleRate: number,
  channels: number
): { pcmBytes: Uint8Array; rms: number } {
  const safeChannels = Math.max(1, channels || 1);
  const safeRate = sampleRate > 0 ? sampleRate : 16000;
  const input = new Int16Array(data);
  const frameCount = Math.floor(input.length / safeChannels);

  if (frameCount === 0) {
    return { pcmBytes: new Uint8Array(0), rms: 0 };
  }

  if (safeRate === 16000 && safeChannels === 1) {
    let sumSq = 0;
    for (let i = 0; i < input.length; i++) {
      const s = input[i] / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / input.length);
    return {
      pcmBytes: new Uint8Array(data, 0, input.length * 2),
      rms,
    };
  }

  const ratio = safeRate / 16000;
  const outLength = Math.max(1, Math.floor(frameCount / ratio));
  const outSamples = new Int16Array(outLength);

  let sumSq = 0;
  for (let outIdx = 0; outIdx < outLength; outIdx++) {
    const startFrame = Math.floor(outIdx * ratio);
    const endFrame = Math.min(
      frameCount,
      Math.max(startFrame + 1, Math.floor((outIdx + 1) * ratio))
    );

    let acc = 0;
    let count = 0;
    for (let f = startFrame; f < endFrame; f++) {
      let frameSum = 0;
      const base = f * safeChannels;
      for (let ch = 0; ch < safeChannels; ch++) {
        frameSum += input[base + ch];
      }
      acc += frameSum / safeChannels;
      count++;
    }

    const sample = Math.max(-32768, Math.min(32767, Math.round(acc / count)));
    outSamples[outIdx] = sample;
    const norm = sample / 32768;
    sumSq += norm * norm;
  }

  const rms = Math.sqrt(sumSq / outLength);
  return {
    pcmBytes: new Uint8Array(outSamples.buffer),
    rms,
  };
}

export function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function wrapPcmInWavBytes(
  pcmChunks: Uint8Array[],
  sampleRate = 24000,
  numChannels = 1,
  bitsPerSample = 16
): Uint8Array {
  const totalDataLength = pcmChunks.reduce((sum, c) => sum + c.length, 0);
  const wavBuffer = new Uint8Array(44 + totalDataLength);
  const view = new DataView(wavBuffer.buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      wavBuffer[offset + i] = str.charCodeAt(i);
    }
  };

  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + totalDataLength, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeString(36, 'data');
  view.setUint32(40, totalDataLength, true);

  let writeOffset = 44;
  for (const chunk of pcmChunks) {
    wavBuffer.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }

  return wavBuffer;
}

let segmentCounter = 0;

export function writeWavSegmentSync(wavBytes: Uint8Array): {
  uri: string;
  cleanup: () => void;
} {
  if (Platform.OS === 'web') {
    return {
      uri: `data:audio/wav;base64,${uint8ArrayToBase64(wavBytes)}`,
      cleanup: () => {},
    };
  }
  segmentCounter += 1;
  const outFile = new File(
    Paths.cache,
    `overwork-stream-${Date.now()}-${segmentCounter}.wav`
  );
  outFile.writeSync(wavBytes);
  return {
    uri: outFile.uri,
    cleanup: () => {
      try {
        if (outFile.exists) {
          outFile.delete();
        }
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}

export function parseSampleRateFromMimeType(mimeType?: string): number {
  if (!mimeType) return 24000;
  const match = /rate=(\d+)/i.exec(mimeType);
  if (match && match[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 24000;
}
