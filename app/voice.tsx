import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  AudioStreamBuffer,
  PermissionStatus,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlaylist,
  useAudioPlaylistStatus,
  useAudioStream,
} from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useTheme } from '../src/context/ThemeContext';
import { useApp } from '../src/context/AppContext';
import {
  concatUint8Arrays,
  normalizeInt16PcmTo16kMono,
  wrapPcmInWavBytes,
  writeWavSegmentSync,
} from '../src/lib/audioUtils';
import { GeminiLiveStreamingClient } from '../src/lib/geminiLiveMobile';

type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking';

const BAR_COUNT = 7;
const BAR_WEIGHTS = [0.55, 0.78, 0.92, 1.0, 0.92, 0.78, 0.55];

// Streaming chunk sizing:
// Input: ~100ms of 16kHz 16-bit mono PCM (3200 bytes) for ultra-low latency
const MIC_SEND_CHUNK_BYTES = 3200;
// Output: start playback after just ~0.30s of 24kHz 16-bit mono PCM (~14.4KB)
// then queue subsequent ~0.75s segments gaplessly while Gemini keeps streaming
const FIRST_PLAYBACK_BYTES = 14400;
const NEXT_PLAYBACK_BYTES = 36000;

// Speech/pause detection for honest UI state ("Listening..." -> "Thinking...")
const SPEECH_RMS_THRESHOLD = 0.015;
const PAUSE_RMS_THRESHOLD = 0.01;
const PAUSE_TO_THINKING_MS = 380;

export default function VoiceScreen() {
  const { colors } = useTheme();
  const { geminiApiKey, apiKeyLoaded, voiceLanguage } = useApp();
  const router = useRouter();

  const [permissionStatus, setPermissionStatus] = useState<PermissionStatus>(
    PermissionStatus.UNDETERMINED
  );
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [userTranscript, setUserTranscript] = useState<string | null>(null);
  const [replyTranscript, setReplyTranscript] = useState<string | null>(null);

  const voiceStateRef = useRef<VoiceState>('idle');
  const sessionActiveRef = useRef(false);
  const mountedRef = useRef(true);

  const clientRef = useRef<GeminiLiveStreamingClient>(
    new GeminiLiveStreamingClient()
  );

  // Mic streaming accumulation & speech pause tracking
  const micQueueRef = useRef<Uint8Array[]>([]);
  const micQueueBytesRef = useRef(0);
  const lastMeterUiUpdateRef = useRef(0);
  const hasSpokenInTurnRef = useRef(false);
  const pauseStartedAtRef = useRef<number | null>(null);

  // Streaming audio output queue (plays first segment immediately while remaining chunks stream in)
  const outPcmQueueRef = useRef<Uint8Array[]>([]);
  const outPcmBytesRef = useRef(0);
  const outSampleRateRef = useRef(24000);
  const segmentsQueuedInTurnRef = useRef(0);
  const turnCompleteReceivedRef = useRef(false);
  const segmentCleanupsRef = useRef<Array<() => void>>([]);

  const playlist = useAudioPlaylist({
    sources: [],
    loop: 'none',
    updateInterval: 100,
  });
  const playlistStatus = useAudioPlaylistStatus(playlist);

  const bars = useRef(
    Array.from({ length: BAR_COUNT }, () => new Animated.Value(0.22))
  ).current;

  const setStateSynced = useCallback((next: VoiceState) => {
    voiceStateRef.current = next;
    if (mountedRef.current) {
      setVoiceState(next);
    }
  }, []);

  const resetBars = useCallback(() => {
    bars.forEach((bar) => {
      Animated.timing(bar, {
        toValue: 0.22,
        duration: 140,
        useNativeDriver: true,
      }).start();
    });
  }, [bars]);

  const animateBarsFromRms = useCallback(
    (rms: number) => {
      const now = Date.now();
      if (now - lastMeterUiUpdateRef.current < 65) return;
      lastMeterUiUpdateRef.current = now;

      // Map RMS (0..0.25+) to bar scale (0.18..1.0)
      const normalized = Math.max(0.18, Math.min(1, 0.18 + rms * 5.2));
      bars.forEach((bar, idx) => {
        const target = Math.max(
          0.18,
          Math.min(1, normalized * BAR_WEIGHTS[idx])
        );
        Animated.timing(bar, {
          toValue: target,
          duration: 70,
          useNativeDriver: true,
        }).start();
      });
    },
    [bars]
  );

  const clearOutputPlayback = useCallback(() => {
    outPcmQueueRef.current = [];
    outPcmBytesRef.current = 0;
    segmentsQueuedInTurnRef.current = 0;
    turnCompleteReceivedRef.current = false;

    try {
      playlist.pause();
      playlist.clear();
    } catch {
      // Ignore playlist cleanup errors
    }

    const cleanups = segmentCleanupsRef.current;
    segmentCleanupsRef.current = [];
    for (const fn of cleanups) {
      fn();
    }
  }, [playlist]);

  const flushOutputSegment = useCallback(
    (force: boolean) => {
      const bytesReady = outPcmBytesRef.current;
      if (bytesReady === 0) return;

      const threshold =
        segmentsQueuedInTurnRef.current === 0
          ? FIRST_PLAYBACK_BYTES
          : NEXT_PLAYBACK_BYTES;

      if (!force && bytesReady < threshold) {
        return;
      }

      const chunks = outPcmQueueRef.current;
      outPcmQueueRef.current = [];
      outPcmBytesRef.current = 0;

      const wavBytes = wrapPcmInWavBytes(chunks, outSampleRateRef.current);
      const { uri, cleanup } = writeWavSegmentSync(wavBytes);
      segmentCleanupsRef.current.push(cleanup);

      const newIndex = segmentsQueuedInTurnRef.current;
      segmentsQueuedInTurnRef.current += 1;

      const wasFirst = newIndex === 0;
      if (wasFirst) {
        // Echo guard: tell Gemini the user's audio stream paused while AI speaks
        clientRef.current.sendAudioStreamEnd();
        hasSpokenInTurnRef.current = false;
        pauseStartedAtRef.current = null;
        micQueueRef.current = [];
        micQueueBytesRef.current = 0;
        resetBars();
        setStateSynced('speaking');
      }

      try {
        playlist.add({ uri });
        if (wasFirst) {
          playlist.play();
        } else if (!playlist.playing) {
          playlist.skipTo(newIndex);
          playlist.play();
        }
      } catch (err) {
        if (mountedRef.current) {
          setErrorMessage(
            err instanceof Error
              ? `Playback error: ${err.message}`
              : 'Audio playback failed.'
          );
        }
      }
    },
    [playlist, resetBars, setStateSynced]
  );

  // Real-time microphone PCM buffer handler (fires continuously while speaking)
  const handleMicBuffer = useCallback(
    (buffer: AudioStreamBuffer) => {
      if (!sessionActiveRef.current) return;

      // Echo guard: mute mic forwarding while assistant voice is playing
      if (voiceStateRef.current === 'speaking') {
        return;
      }

      const { pcmBytes, rms } = normalizeInt16PcmTo16kMono(
        buffer.data,
        buffer.sampleRate,
        buffer.channels
      );
      if (pcmBytes.length === 0) return;

      if (voiceStateRef.current === 'listening') {
        animateBarsFromRms(rms);
      }

      // Track speech onset and brief pause so UI reflects Listening -> Thinking honestly
      const now = Date.now();
      if (rms >= SPEECH_RMS_THRESHOLD) {
        if (!hasSpokenInTurnRef.current) {
          hasSpokenInTurnRef.current = true;
          if (mountedRef.current) {
            setUserTranscript(null);
            setReplyTranscript(null);
          }
        }
        pauseStartedAtRef.current = null;
        if (voiceStateRef.current === 'thinking') {
          setStateSynced('listening');
        }
      } else if (hasSpokenInTurnRef.current && rms < PAUSE_RMS_THRESHOLD) {
        if (pauseStartedAtRef.current === null) {
          pauseStartedAtRef.current = now;
        } else if (
          now - pauseStartedAtRef.current >= PAUSE_TO_THINKING_MS &&
          voiceStateRef.current === 'listening'
        ) {
          setStateSynced('thinking');
          resetBars();
        }
      }

      if (!clientRef.current.isReady()) return;

      // Batch to ~100ms chunks (3200 bytes @ 16kHz Int16 mono) and stream immediately
      micQueueRef.current.push(pcmBytes);
      micQueueBytesRef.current += pcmBytes.length;

      if (micQueueBytesRef.current >= MIC_SEND_CHUNK_BYTES) {
        const merged = concatUint8Arrays(micQueueRef.current);
        micQueueRef.current = [];
        micQueueBytesRef.current = 0;
        clientRef.current.sendPcmChunk(merged);
      }
    },
    [animateBarsFromRms, resetBars, setStateSynced]
  );

  const { stream } = useAudioStream({
    sampleRate: 16000,
    channels: 1,
    encoding: 'int16',
    onBuffer: handleMicBuffer,
  });

  const stopLiveSession = useCallback(() => {
    sessionActiveRef.current = false;
    hasSpokenInTurnRef.current = false;
    pauseStartedAtRef.current = null;
    micQueueRef.current = [];
    micQueueBytesRef.current = 0;

    try {
      stream.stop();
    } catch {
      // Ignore stop errors
    }

    clientRef.current.close();
    clearOutputPlayback();
    resetBars();
    setStateSynced('idle');
  }, [stream, clearOutputPlayback, resetBars, setStateSynced]);

  useEffect(() => {
    mountedRef.current = true;
    void getRecordingPermissionsAsync().then((res) => {
      if (mountedRef.current) {
        setPermissionStatus(res.status);
      }
    });
    return () => {
      mountedRef.current = false;
      sessionActiveRef.current = false;
      try {
        stream.stop();
      } catch {
        // Ignore
      }
      clientRef.current.close();
      clearOutputPlayback();
    };
  }, [stream, clearOutputPlayback]);

  // Return cleanly from "Speaking..." -> "Listening..." once the final streamed segment finishes
  useEffect(() => {
    if (voiceState !== 'speaking') return;
    if (!turnCompleteReceivedRef.current) return;

    const totalQueued = segmentsQueuedInTurnRef.current;
    const finishedAll =
      totalQueued === 0 ||
      (playlistStatus.didJustFinish &&
        playlistStatus.currentIndex >= totalQueued - 1) ||
      (!playlistStatus.playing &&
        !playlistStatus.isBuffering &&
        playlistStatus.currentIndex >= totalQueued - 1 &&
        playlistStatus.currentTime > 0);

    if (finishedAll) {
      clearOutputPlayback();
      if (sessionActiveRef.current && clientRef.current.isReady()) {
        setStateSynced('listening');
      } else {
        setStateSynced('idle');
      }
    }
  }, [
    voiceState,
    playlistStatus.didJustFinish,
    playlistStatus.playing,
    playlistStatus.isBuffering,
    playlistStatus.currentIndex,
    playlistStatus.currentTime,
    clearOutputPlayback,
    setStateSynced,
  ]);

  const startLiveSession = useCallback(async () => {
    setErrorMessage(null);
    setUserTranscript(null);
    setReplyTranscript(null);

    if (!geminiApiKey.trim()) {
      setErrorMessage('Add your Gemini API key in Settings to enable live voice.');
      return;
    }

    let status = permissionStatus;
    if (status === PermissionStatus.UNDETERMINED) {
      const asked = await requestRecordingPermissionsAsync();
      status = asked.status;
      if (mountedRef.current) {
        setPermissionStatus(status);
      }
    }

    if (status !== PermissionStatus.GRANTED) {
      return;
    }

    try {
      clearOutputPlayback();
      sessionActiveRef.current = true;
      hasSpokenInTurnRef.current = false;
      pauseStartedAtRef.current = null;
      micQueueRef.current = [];
      micQueueBytesRef.current = 0;

      // Keep speaker output active alongside live mic capture
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });

      setStateSynced('thinking');

      // Connect Gemini Live WebSocket first so audio streams immediately on start
      await clientRef.current.connect(geminiApiKey, voiceLanguage, {
        onReady: () => {},
        onAudioChunk: (pcmBytes, sampleRate) => {
          if (!sessionActiveRef.current) return;
          outSampleRateRef.current = sampleRate;
          outPcmQueueRef.current.push(pcmBytes);
          outPcmBytesRef.current += pcmBytes.length;
          flushOutputSegment(false);
        },
        onUserTranscript: (chunk) => {
          if (!mountedRef.current) return;
          setUserTranscript((prev) =>
            prev ? `${prev}${chunk}` : chunk.trimStart()
          );
        },
        onModelTranscript: (chunk) => {
          if (!mountedRef.current) return;
          setReplyTranscript((prev) =>
            prev ? `${prev}${chunk}` : chunk.trimStart()
          );
        },
        onTurnComplete: () => {
          if (!sessionActiveRef.current) return;
          turnCompleteReceivedRef.current = true;
          flushOutputSegment(true);
          if (segmentsQueuedInTurnRef.current === 0) {
            setStateSynced('listening');
          }
        },
        onInterrupted: () => {
          clearOutputPlayback();
          if (sessionActiveRef.current) {
            setStateSynced('listening');
          }
        },
        onError: (msg) => {
          if (mountedRef.current) {
            setErrorMessage(msg);
          }
          stopLiveSession();
        },
        onClose: () => {
          if (sessionActiveRef.current) {
            stopLiveSession();
          }
        },
      });

      if (!sessionActiveRef.current) return;

      await stream.start();
      setStateSynced('listening');
    } catch (err) {
      stopLiveSession();
      if (mountedRef.current) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Could not start live voice session.'
        );
      }
    }
  }, [
    geminiApiKey,
    voiceLanguage,
    permissionStatus,
    clearOutputPlayback,
    flushOutputSegment,
    setStateSynced,
    stopLiveSession,
    stream,
  ]);

  const handleMicPress = () => {
    if (voiceState === 'idle') {
      void startLiveSession();
    } else if (voiceState === 'listening') {
      // Flush any buffered mic PCM and immediately trigger Gemini response
      if (micQueueBytesRef.current > 0) {
        const merged = concatUint8Arrays(micQueueRef.current);
        micQueueRef.current = [];
        micQueueBytesRef.current = 0;
        clientRef.current.sendPcmChunk(merged);
      }
      clientRef.current.sendAudioStreamEnd();
      hasSpokenInTurnRef.current = false;
      pauseStartedAtRef.current = null;
      setUserTranscript(null);
      setReplyTranscript(null);
      resetBars();
      setStateSynced('thinking');
    } else if (voiceState === 'speaking') {
      // Barge-in: stop AI playback immediately and resume listening
      clearOutputPlayback();
      setUserTranscript(null);
      setReplyTranscript(null);
      setStateSynced('listening');
    }
  };

  const handleEnd = () => {
    stopLiveSession();
    router.back();
  };

  const handleOpenSettings = () => {
    stopLiveSession();
    router.replace('/(tabs)/settings');
  };

  const isPermissionDenied = permissionStatus === PermissionStatus.DENIED;
  const isPermissionUndetermined =
    permissionStatus === PermissionStatus.UNDETERMINED;
  const isMissingApiKey = apiKeyLoaded && !geminiApiKey.trim();

  const getStatusHeadline = (): string => {
    if (isPermissionDenied) return 'Microphone is off';
    if (isMissingApiKey) return 'Gemini API key needed';
    if (isPermissionUndetermined && voiceState === 'idle') {
      return 'Tap the mic to start';
    }
    switch (voiceState) {
      case 'listening':
        return 'Listening...';
      case 'thinking':
        return 'Thinking...';
      case 'speaking':
        return 'Speaking...';
      default:
        return 'Tap to talk';
    }
  };

  const getStatusSubtext = (): string => {
    if (isPermissionDenied) {
      return 'Microphone is off — allow it in Settings to talk to Overwork';
    }
    if (isMissingApiKey) {
      return 'Add your Gemini API key in Settings to enable live voice';
    }
    if (isPermissionUndetermined && voiceState === 'idle') {
      return 'Overwork will ask for microphone permission when you tap the mic';
    }
    switch (voiceState) {
      case 'listening':
        return 'বাংলায় কথা বলুন — থামলেই উত্তর শুরু হবে';
      case 'thinking':
        return userTranscript
          ? `"${userTranscript.trim()}"`
          : 'Connecting to Gemini Live...';
      case 'speaking':
        return 'Tap the mic to interrupt';
      default:
        return 'Tap the mic to start a live Bengali conversation';
    }
  };

  const micDisabled =
    isPermissionDenied || isMissingApiKey || voiceState === 'thinking';

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
    >
      <View style={styles.topBar}>
        <Text style={[styles.topTitle, { color: colors.text }]}>
          Overwork Voice
        </Text>
        <View
          style={[
            styles.statusBadge,
            { backgroundColor: colors.card, borderColor: colors.border },
          ]}
        >
          <Text style={[styles.statusBadgeText, { color: colors.textSecondary }]}>
            Gemini Live • বাংলা
          </Text>
        </View>
      </View>

      <View style={styles.centerStage}>
        <View style={styles.waveformRow}>
          {bars.map((scaleY, idx) => (
            <Animated.View
              key={idx}
              style={[
                styles.waveBar,
                {
                  backgroundColor: colors.accent,
                  transform: [{ scaleY }],
                  opacity: voiceState === 'listening' ? 1 : 0.35,
                },
              ]}
            />
          ))}
        </View>

        <Pressable
          onPress={handleMicPress}
          disabled={micDisabled}
          style={({ pressed }) => [
            styles.micOuterRing,
            {
              backgroundColor: colors.accentSoft,
              opacity: micDisabled ? 0.45 : pressed ? 0.8 : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel={getStatusHeadline()}
        >
          <View
            style={[
              styles.micInnerCircle,
              {
                backgroundColor:
                  voiceState === 'listening'
                    ? colors.destructive
                    : colors.accent,
              },
            ]}
          >
            <Ionicons
              name={
                voiceState === 'listening'
                  ? 'mic'
                  : voiceState === 'thinking'
                  ? 'hourglass-outline'
                  : voiceState === 'speaking'
                  ? 'volume-high'
                  : 'mic'
              }
              size={44}
              color={colors.userBubbleText}
            />
          </View>
        </Pressable>

        <Text style={[styles.statusText, { color: colors.text }]}>
          {getStatusHeadline()}
        </Text>
        <Text style={[styles.hintText, { color: colors.textSecondary }]}>
          {getStatusSubtext()}
        </Text>

        {isPermissionDenied && (
          <Pressable
            onPress={() => void Linking.openSettings()}
            style={({ pressed }) => [
              styles.actionButton,
              {
                backgroundColor: colors.accent,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Text
              style={[styles.actionButtonText, { color: colors.userBubbleText }]}
            >
              Open Settings
            </Text>
          </Pressable>
        )}

        {!isPermissionDenied && isMissingApiKey && (
          <Pressable
            onPress={handleOpenSettings}
            style={({ pressed }) => [
              styles.actionButton,
              {
                backgroundColor: colors.accent,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Text
              style={[styles.actionButtonText, { color: colors.userBubbleText }]}
            >
              Go to Settings
            </Text>
          </Pressable>
        )}

        {errorMessage && !isPermissionDenied && !isMissingApiKey && (
          <View
            style={[
              styles.errorBanner,
              {
                backgroundColor: colors.destructiveSoft,
                borderColor: colors.destructive,
              },
            ]}
          >
            <Text style={[styles.errorText, { color: colors.destructive }]}>
              {errorMessage}
            </Text>
          </View>
        )}

        {replyTranscript && !errorMessage && (
          <Text
            numberOfLines={3}
            style={[styles.transcriptText, { color: colors.textSecondary }]}
          >
            {replyTranscript.trim()}
          </Text>
        )}
      </View>

      <View style={styles.footer}>
        <Pressable
          onPress={handleEnd}
          style={({ pressed }) => [
            styles.endButton,
            {
              backgroundColor: colors.destructiveSoft,
              opacity: pressed ? 0.75 : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="End voice session"
        >
          <Ionicons name="close" size={22} color={colors.destructive} />
          <Text style={[styles.endButtonText, { color: colors.destructive }]}>
            End
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'space-between',
    paddingHorizontal: 24,
  },
  topBar: {
    alignItems: 'center',
    paddingTop: 12,
    gap: 8,
  },
  topTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  statusBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusBadgeText: {
    fontSize: 12,
    fontWeight: '500',
  },
  centerStage: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 18,
  },
  waveformRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 64,
    gap: 8,
  },
  waveBar: {
    width: 6,
    height: 56,
    borderRadius: 3,
  },
  micOuterRing: {
    width: 148,
    height: 148,
    borderRadius: 74,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micInnerCircle: {
    width: 108,
    height: 108,
    borderRadius: 54,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusText: {
    fontSize: 24,
    fontWeight: '600',
  },
  hintText: {
    fontSize: 15,
    textAlign: 'center',
    paddingHorizontal: 12,
  },
  actionButton: {
    paddingHorizontal: 22,
    paddingVertical: 11,
    borderRadius: 20,
    marginTop: 4,
  },
  actionButtonText: {
    fontSize: 15,
    fontWeight: '600',
  },
  errorBanner: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: '100%',
  },
  errorText: {
    fontSize: 13,
    textAlign: 'center',
    fontWeight: '500',
  },
  transcriptText: {
    fontSize: 14,
    textAlign: 'center',
    paddingHorizontal: 16,
  },
  footer: {
    paddingBottom: 24,
    alignItems: 'center',
  },
  endButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 36,
    height: 54,
    borderRadius: 27,
    minWidth: 160,
  },
  endButtonText: {
    fontSize: 17,
    fontWeight: '600',
  },
});
