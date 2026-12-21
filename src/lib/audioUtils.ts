import { createAudioPlayer, type AudioPlayer, type AudioStatus } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  const parts: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < len ? bytes[i + 1] : 0;
    const b3 = i + 2 < len ? bytes[i + 2] : 0;

    const triplet = (b1 << 16) | (b2 << 8) | b3;
    parts.push(
      BASE64_CHARS[(triplet >> 18) & 0x3f],
      BASE64_CHARS[(triplet >> 12) & 0x3f],
      i + 1 < len ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '=',
      i + 2 < len ? BASE64_CHARS[triplet & 0x3f] : '='
    );
  }
  return parts.join('');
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

/**
 * Applies a short linear fade-in / fade-out (default 3ms) to 16-bit LE mono PCM
 * so segment handoffs never click or pop.
 */
export function applySoftEdgesInt16(
  pcmBytes: Uint8Array,
  sampleRate: number,
  fadeMs = 3
): Uint8Array {
  const sampleCount = Math.floor(pcmBytes.length / 2);
  const fadeSamples = Math.min(
    Math.floor(sampleCount / 4),
    Math.max(8, Math.round((sampleRate * fadeMs) / 1000))
  );
  if (fadeSamples <= 0 || sampleCount < 16) {
    return pcmBytes;
  }

  const out = new Uint8Array(pcmBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    const startOffset = i * 2;
    const sStart = view.getInt16(startOffset, true);
    view.setInt16(startOffset, Math.round(sStart * gain), true);

    const endOffset = (sampleCount - 1 - i) * 2;
    const sEnd = view.getInt16(endOffset, true);
    view.setInt16(endOffset, Math.round(sEnd * gain), true);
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

export async function writeWavSegmentAsync(wavBytes: Uint8Array): Promise<{
  uri: string;
  cleanup: () => void;
}> {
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
  await outFile.write(wavBytes);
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

export interface DoubleBufferedPlaybackCallbacks {
  onFirstAudioStart: () => void;
  onSegmentHandoff?: (gapMs: number, segmentIndex: number, durationMs: number) => void;
  onAllFinished: () => void;
  onError: (message: string) => void;
}

interface LoadedSlot {
  slot: 0 | 1;
  durationMs: number;
  cleanup: () => void;
}

/**
 * Double-buffered streaming PCM player using two persistent expo-audio AudioPlayers.
 * - Keeps both players alive across turns (zero per-segment player creation)
 * - Plays first ~0.32s immediately for fast reply start
 * - Pre-loads the next coalesced segment into the standby player while the active player runs
 * - Hands off ~40ms early with 3ms soft edges so the ear hears one continuous smooth voice
 */
export class DoubleBufferedPcmPlayer {
  private players: [AudioPlayer, AudioPlayer];
  private subscriptions: Array<{ remove: () => void }> = [];
  private callbacks: DoubleBufferedPlaybackCallbacks;

  private pendingChunks: Uint8Array[] = [];
  private pendingBytes = 0;
  private sampleRate = 24000;
  private turnComplete = false;
  private generation = 0;

  private activeSlot: LoadedSlot | null = null;
  private standbySlot: LoadedSlot | null = null;
  private loadingStandby = false;
  private waitingForStandby = false;
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;
  private finishGuardTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCleanups: Array<() => void> = [];

  private segmentsStarted = 0;
  private activeExpectedEndMs = 0;
  private destroyed = false;

  constructor(callbacks: DoubleBufferedPlaybackCallbacks) {
    this.callbacks = callbacks;
    this.players = [
      createAudioPlayer(null, {
        updateInterval: 25,
        keepAudioSessionActive: true,
      }),
      createAudioPlayer(null, {
        updateInterval: 25,
        keepAudioSessionActive: true,
      }),
    ];

    ([0, 1] as const).forEach((slotIdx) => {
      const sub = this.players[slotIdx].addListener(
        'playbackStatusUpdate',
        (status: AudioStatus) => {
          this.handleStatusUpdate(slotIdx, status);
        }
      );
      this.subscriptions.push(sub);
    });
  }

  private clearHandoffTimer(): void {
    if (this.handoffTimer !== null) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = null;
    }
    if (this.finishGuardTimer !== null) {
      clearTimeout(this.finishGuardTimer);
      this.finishGuardTimer = null;
    }
  }

  private completeTurnPlayback(): void {
    this.clearHandoffTimer();
    this.waitingForStandby = false;
    const finished = this.activeSlot;
    this.activeSlot = null;
    if (finished) {
      this.scheduleCleanup(finished.cleanup, 80);
    }
    this.callbacks.onAllFinished();
  }

  private scheduleCleanup(fn: () => void, delayMs = 150): void {
    this.pendingCleanups.push(fn);
    setTimeout(() => {
      const idx = this.pendingCleanups.indexOf(fn);
      if (idx !== -1) {
        this.pendingCleanups.splice(idx, 1);
      }
      fn();
    }, delayMs);
  }

  reset(): void {
    this.generation += 1;
    this.clearHandoffTimer();
    this.pendingChunks = [];
    this.pendingBytes = 0;
    this.turnComplete = false;
    this.loadingStandby = false;
    this.waitingForStandby = false;
    this.segmentsStarted = 0;
    this.activeExpectedEndMs = 0;

    for (const player of this.players) {
      try {
        player.pause();
      } catch {
        // Ignore pause errors
      }
    }

    if (this.activeSlot) {
      this.activeSlot.cleanup();
      this.activeSlot = null;
    }
    if (this.standbySlot) {
      this.standbySlot.cleanup();
      this.standbySlot = null;
    }
    const leftovers = this.pendingCleanups;
    this.pendingCleanups = [];
    for (const fn of leftovers) {
      fn();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.reset();
    for (const sub of this.subscriptions) {
      sub.remove();
    }
    this.subscriptions = [];
    for (const player of this.players) {
      try {
        player.remove();
      } catch {
        // Ignore remove errors
      }
    }
  }

  pushPcm(pcmBytes: Uint8Array, sampleRate: number): void {
    if (this.destroyed || pcmBytes.length === 0) return;
    if (sampleRate > 0) {
      this.sampleRate = sampleRate;
    }
    this.pendingChunks.push(pcmBytes);
    this.pendingBytes += pcmBytes.length;
    this.tryAdvance();
  }

  markTurnComplete(): void {
    if (this.destroyed) return;
    this.turnComplete = true;
    this.tryAdvance();
    if (
      (this.activeSlot === null || this.waitingForStandby) &&
      this.standbySlot === null &&
      !this.loadingStandby &&
      this.pendingBytes === 0
    ) {
      this.completeTurnPlayback();
    }
  }

  private tryAdvance(): void {
    if (this.destroyed) return;

    // 1. Fast first-audio start (~0.32s of PCM @ server sample rate)
    if (this.activeSlot === null && this.segmentsStarted === 0) {
      const firstThreshold = Math.round(this.sampleRate * 2 * 0.32);
      if (
        this.pendingBytes < firstThreshold &&
        !(this.turnComplete && this.pendingBytes > 0)
      ) {
        return;
      }

      const raw = concatUint8Arrays(this.pendingChunks);
      this.pendingChunks = [];
      this.pendingBytes = 0;

      const smoothed = applySoftEdgesInt16(raw, this.sampleRate, 3);
      const wavBytes = wrapPcmInWavBytes([smoothed], this.sampleRate);
      const durationMs = Math.max(
        50,
        Math.round((smoothed.length / (this.sampleRate * 2)) * 1000)
      );

      try {
        const { uri, cleanup } = writeWavSegmentSync(wavBytes);
        this.players[0].replace({ uri });
        this.players[0].play();
        this.activeSlot = { slot: 0, durationMs, cleanup };
        this.segmentsStarted = 1;
        this.activeExpectedEndMs = Date.now() + durationMs;
        this.callbacks.onFirstAudioStart();
        this.scheduleEarlyHandoff(durationMs);
      } catch (err) {
        this.callbacks.onError(
          err instanceof Error ? err.message : 'Audio playback failed.'
        );
        return;
      }
    }

    // 2. Pre-load next coalesced segment into the standby player while active player plays
    if (
      this.activeSlot !== null &&
      this.standbySlot === null &&
      !this.loadingStandby
    ) {
      const nextThreshold = Math.round(this.sampleRate * 2 * 0.36);
      if (
        this.pendingBytes < nextThreshold &&
        !(this.turnComplete && this.pendingBytes > 0)
      ) {
        return;
      }

      const raw = concatUint8Arrays(this.pendingChunks);
      this.pendingChunks = [];
      this.pendingBytes = 0;

      const smoothed = applySoftEdgesInt16(raw, this.sampleRate, 3);
      const wavBytes = wrapPcmInWavBytes([smoothed], this.sampleRate);
      const durationMs = Math.max(
        50,
        Math.round((smoothed.length / (this.sampleRate * 2)) * 1000)
      );
      const nextSlotIdx: 0 | 1 = this.activeSlot.slot === 0 ? 1 : 0;
      const gen = this.generation;
      this.loadingStandby = true;

      void writeWavSegmentAsync(wavBytes)
        .then(({ uri, cleanup }) => {
          if (this.destroyed || this.generation !== gen) {
            cleanup();
            return;
          }
          this.loadingStandby = false;
          try {
            this.players[nextSlotIdx].replace({ uri });
            this.standbySlot = { slot: nextSlotIdx, durationMs, cleanup };
            if (this.waitingForStandby) {
              this.handoffToStandby();
            }
          } catch (err) {
            cleanup();
            this.callbacks.onError(
              err instanceof Error ? err.message : 'Failed to preload audio.'
            );
          }
        })
        .catch((err) => {
          if (this.generation !== gen) return;
          this.loadingStandby = false;
          this.callbacks.onError(
            err instanceof Error ? err.message : 'Failed to write audio buffer.'
          );
        });
    }
  }

  private scheduleEarlyHandoff(durationMs: number): void {
    this.clearHandoffTimer();
    const leadMs = Math.min(40, Math.floor(durationMs * 0.15));
    const delay = Math.max(20, durationMs - leadMs);
    const gen = this.generation;
    const expectedSlot = this.activeSlot;

    this.handoffTimer = setTimeout(() => {
      if (this.destroyed || this.generation !== gen) return;
      if (this.standbySlot !== null) {
        this.handoffToStandby();
      }
    }, delay);

    // Safety guard if native didJustFinish event is missed on the final segment
    this.finishGuardTimer = setTimeout(() => {
      if (
        this.destroyed ||
        this.generation !== gen ||
        this.activeSlot !== expectedSlot
      ) {
        return;
      }
      if (this.standbySlot !== null) {
        this.handoffToStandby();
      } else if (
        this.turnComplete &&
        !this.loadingStandby &&
        this.pendingBytes === 0 &&
        expectedSlot &&
        !this.players[expectedSlot.slot].playing
      ) {
        this.completeTurnPlayback();
      }
    }, durationMs + 500);
  }

  private handoffToStandby(): void {
    if (!this.standbySlot) return;

    this.clearHandoffTimer();
    const now = Date.now();
    const prev = this.activeSlot;
    const next = this.standbySlot;
    const gapMs =
      this.activeExpectedEndMs > 0 ? now - this.activeExpectedEndMs : 0;

    this.standbySlot = null;
    this.waitingForStandby = false;
    this.activeSlot = next;
    this.segmentsStarted += 1;
    this.activeExpectedEndMs = now + next.durationMs;

    try {
      this.players[next.slot].play();
      this.callbacks.onSegmentHandoff?.(
        gapMs,
        this.segmentsStarted,
        next.durationMs
      );
      this.scheduleEarlyHandoff(next.durationMs);
    } catch (err) {
      this.callbacks.onError(
        err instanceof Error ? err.message : 'Audio playback handoff failed.'
      );
    }

    if (prev) {
      // Allow the final ~30ms soft fade-out tail to finish cleanly before deleting temp file
      this.scheduleCleanup(prev.cleanup, 160);
    }

    // Immediately start pre-loading the next standby segment if more PCM arrived
    this.tryAdvance();
  }

  private handleStatusUpdate(slotIdx: 0 | 1, status: AudioStatus): void {
    if (this.destroyed) return;
    if (!this.activeSlot || this.activeSlot.slot !== slotIdx) return;

    if (status.error) {
      this.callbacks.onError(`Playback error: ${status.error}`);
      return;
    }

    // Trigger early handoff from live playback progress too (whichever fires first: timer or status)
    const remainingSec =
      status.duration > 0 ? status.duration - status.currentTime : 999;
    if (
      status.playing &&
      remainingSec <= 0.045 &&
      this.standbySlot !== null
    ) {
      this.handoffToStandby();
      return;
    }

    if (status.didJustFinish) {
      this.clearHandoffTimer();
      if (this.standbySlot !== null) {
        this.handoffToStandby();
        return;
      }

      if (this.pendingBytes > 0) {
        this.waitingForStandby = true;
        this.tryAdvance();
        return;
      }

      if (this.loadingStandby) {
        this.waitingForStandby = true;
        return;
      }

      if (this.turnComplete) {
        this.completeTurnPlayback();
      } else {
        this.waitingForStandby = true;
      }
    }
  }
}
