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

// Strict single-turn state machine: one finished user sentence = exactly one reply
type TurnPhase =
  | 'inactive'
  | 'waiting_for_speech'
  | 'user_speaking'
  | 'awaiting_reply'
  | 'ai_speaking';

const BAR_COUNT = 7;
const BAR_WEIGHTS = [0.55, 0.78, 0.92, 1.0, 0.92, 0.78, 0.55];

// Streaming chunk sizes:
// Input: ~100ms of 16kHz 16-bit mono PCM (3200 bytes) streamed live while speaking
const MIC_SEND_CHUNK_BYTES = 3200;
// Pre-speech rolling ring buffer (~600ms @ 16kHz Int16 mono = 19200 bytes) so first syllables are never clipped
const PRE_SPEECH_RING_MAX_BYTES = 19200;
// Output: start playback as soon as first ~0.30s (14.4KB @ 24kHz) arrives, then queue ~0.75s segments gaplessly
const FIRST_PLAYBACK_BYTES = 14400;
const NEXT_PLAYBACK_BYTES = 36000;

// Turn-taking thresholds (Noise gate + balanced end-of-speech):
// - Noise gate ignores background noise, taps, coughs, and breaths
// - Requires >= 500ms of sustained real speech before opening a turn
// - Requires 1150ms (1.15s) of continuous silence before ending the turn
const SPEECH_START_RMS = 0.032;
const SILENCE_RMS = 0.02;
const MIN_SPEECH_DURATION_MS = 500;
const CANDIDATE_DIP_GRACE_MS = 140;
const END_OF_SPEECH_SILENCE_MS = 1150;
const POST_SPEAK_COOLDOWN_MS = 350;
const REPLY_TIMEOUT_MS = 18000;

export default function VoiceScreen() {
  const { colors } = useTheme();
  const { geminiApiKey, apiKeyLoaded } = useApp();
  const router = useRouter();

  const [permissionStatus, setPermissionStatus] = useState<PermissionStatus>(
    PermissionStatus.UNDETERMINED
  );
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [userTranscript, setUserTranscript] = useState<string | null>(null);
  const [replyTranscript, setReplyTranscript] = useState<string | null>(null);

  const turnPhaseRef = useRef<TurnPhase>('inactive');
  const sessionActiveRef = useRef(false);
  const mountedRef = useRef(true);

  const clientRef = useRef<GeminiLiveStreamingClient>(
    new GeminiLiveStreamingClient()
  );

  // Client-side VAD + noise gate + rolling pre-speech buffer refs
  const preSpeechRingRef = useRef<Uint8Array[]>([]);
  const preSpeechRingBytesRef = useRef(0);
  const micSendQueueRef = useRef<Uint8Array[]>([]);
  const micSendQueueBytesRef = useRef(0);
  const candidateSpeechStartRef = useRef<number | null>(null);
  const candidateLastLoudRef = useRef<number>(0);
  const silenceStartedAtRef = useRef<number | null>(null);
  const cooldownUntilRef = useRef<number>(0);
  const lastMeterUiUpdateRef = useRef<number>(0);
  const replyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Streaming audio output queue (plays immediately on first chunk, never interrupted mid-reply)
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

  const setUiState = useCallback((next: VoiceState) => {
    if (mountedRef.current) {
      setVoiceState(next);
    }
  }, []);

  const clearReplyTimeout = useCallback(() => {
    if (replyTimeoutRef.current !== null) {
      clearTimeout(replyTimeoutRef.current);
      replyTimeoutRef.current = null;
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

      // Apply noise gate visually too so quiet room noise stays calm
      const gated = rms < SILENCE_RMS ? 0 : rms - SILENCE_RMS;
      const normalized = Math.max(0.18, Math.min(1, 0.18 + gated * 5.8));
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

  const resetMicBuffers = useCallback(() => {
    preSpeechRingRef.current = [];
    preSpeechRingBytesRef.current = 0;
    micSendQueueRef.current = [];
    micSendQueueBytesRef.current = 0;
    candidateSpeechStartRef.current = null;
    candidateLastLoudRef.current = 0;
    silenceStartedAtRef.current = null;
  }, []);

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

  const finishUserTurnAndRequestReply = useCallback(() => {
    if (turnPhaseRef.current !== 'user_speaking') return;

    // Flush any remaining PCM bytes before signaling activityEnd
    if (micSendQueueBytesRef.current > 0) {
      const merged = concatUint8Arrays(micSendQueueRef.current);
      micSendQueueRef.current = [];
      micSendQueueBytesRef.current = 0;
      clientRef.current.sendPcmChunk(merged);
    }

    resetMicBuffers();
    turnPhaseRef.current = 'awaiting_reply';
    resetBars();
    setUiState('thinking');

    clientRef.current.sendActivityEnd();

    // Safety guard so we never get stuck in "Thinking..." if network drops
    clearReplyTimeout();
    replyTimeoutRef.current = setTimeout(() => {
      if (turnPhaseRef.current === 'awaiting_reply' && sessionActiveRef.current) {
        turnPhaseRef.current = 'waiting_for_speech';
        setUiState('listening');
        if (mountedRef.current) {
          setErrorMessage('No reply received from Gemini Live. Please speak again.');
        }
      }
    }, REPLY_TIMEOUT_MS);
  }, [clearReplyTimeout, resetBars, resetMicBuffers, setUiState]);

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
        clearReplyTimeout();
        turnPhaseRef.current = 'ai_speaking';
        resetBars();
        setUiState('speaking');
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
    [clearReplyTimeout, playlist, resetBars, setUiState]
  );

  // Real-time 16kHz mono PCM mic handler with strict noise gate & 1.15s end-of-speech window
  const handleMicBuffer = useCallback(
    (buffer: AudioStreamBuffer) => {
      if (!sessionActiveRef.current || !clientRef.current.isReady()) return;

      const phase = turnPhaseRef.current;
      // Strict one-turn = one-reply lock: ignore ALL mic audio while thinking or AI is speaking
      if (phase !== 'waiting_for_speech' && phase !== 'user_speaking') {
        return;
      }

      const now = Date.now();
      if (now < cooldownUntilRef.current) {
        return;
      }

      const { pcmBytes, rms } = normalizeInt16PcmTo16kMono(
        buffer.data,
        buffer.sampleRate,
        buffer.channels
      );
      if (pcmBytes.length === 0) return;

      animateBarsFromRms(rms);

      if (phase === 'waiting_for_speech') {
        // Maintain rolling 600ms pre-speech ring buffer locally (nothing sent to Gemini yet)
        preSpeechRingRef.current.push(pcmBytes);
        preSpeechRingBytesRef.current += pcmBytes.length;
        while (
          preSpeechRingBytesRef.current > PRE_SPEECH_RING_MAX_BYTES &&
          preSpeechRingRef.current.length > 1
        ) {
          const dropped = preSpeechRingRef.current.shift()!;
          preSpeechRingBytesRef.current -= dropped.length;
        }

        if (rms >= SPEECH_START_RMS) {
          if (candidateSpeechStartRef.current === null) {
            candidateSpeechStartRef.current = now;
          }
          candidateLastLoudRef.current = now;

          // Only open a real turn once sustained speech exceeds 500ms
          if (now - candidateSpeechStartRef.current >= MIN_SPEECH_DURATION_MS) {
            turnPhaseRef.current = 'user_speaking';
            silenceStartedAtRef.current = null;
            candidateSpeechStartRef.current = null;

            if (mountedRef.current) {
              setErrorMessage(null);
              setUserTranscript(null);
              setReplyTranscript(null);
            }

            // Signal activityStart + flush pre-speech buffer so start of sentence is intact
            clientRef.current.sendActivityStart();
            if (preSpeechRingBytesRef.current > 0) {
              const preAudio = concatUint8Arrays(preSpeechRingRef.current);
              preSpeechRingRef.current = [];
              preSpeechRingBytesRef.current = 0;
              for (
                let offset = 0;
                offset < preAudio.length;
                offset += MIC_SEND_CHUNK_BYTES
              ) {
                clientRef.current.sendPcmChunk(
                  preAudio.subarray(
                    offset,
                    Math.min(offset + MIC_SEND_CHUNK_BYTES, preAudio.length)
                  )
                );
              }
            }
          }
        } else if (
          candidateSpeechStartRef.current !== null &&
          now - candidateLastLoudRef.current > CANDIDATE_DIP_GRACE_MS
        ) {
          // Short tap, cough, or breath under 500ms -> completely ignored
          candidateSpeechStartRef.current = null;
        }
        return;
      }

      // phase === 'user_speaking': stream 100ms 16kHz PCM chunks live while user speaks
      micSendQueueRef.current.push(pcmBytes);
      micSendQueueBytesRef.current += pcmBytes.length;
      if (micSendQueueBytesRef.current >= MIC_SEND_CHUNK_BYTES) {
        const merged = concatUint8Arrays(micSendQueueRef.current);
        micSendQueueRef.current = [];
        micSendQueueBytesRef.current = 0;
        clientRef.current.sendPcmChunk(merged);
      }

      // Balanced end-of-speech: require 1.15s of continuous silence so mid-sentence pauses never cut off
      if (rms >= SILENCE_RMS) {
        silenceStartedAtRef.current = null;
      } else {
        if (silenceStartedAtRef.current === null) {
          silenceStartedAtRef.current = now;
        } else if (now - silenceStartedAtRef.current >= END_OF_SPEECH_SILENCE_MS) {
          finishUserTurnAndRequestReply();
        }
      }
    },
    [animateBarsFromRms, finishUserTurnAndRequestReply]
  );

  const { stream } = useAudioStream({
    sampleRate: 16000,
    channels: 1,
    encoding: 'int16',
    onBuffer: handleMicBuffer,
  });

  const stopLiveSession = useCallback(() => {
    sessionActiveRef.current = false;
    turnPhaseRef.current = 'inactive';
    clearReplyTimeout();
    resetMicBuffers();

    try {
      stream.stop();
    } catch {
      // Ignore stop errors
    }

    clientRef.current.close();
    clearOutputPlayback();
    resetBars();
    setUiState('idle');
  }, [clearReplyTimeout, resetMicBuffers, stream, clearOutputPlayback, resetBars, setUiState]);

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
      turnPhaseRef.current = 'inactive';
      clearReplyTimeout();
      try {
        stream.stop();
      } catch {
        // Ignore
      }
      clientRef.current.close();
      clearOutputPlayback();
    };
  }, [clearReplyTimeout, stream, clearOutputPlayback]);

  // Let the single reply finish playing fully before listening for the next sentence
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
      resetMicBuffers();
      // Brief cooldown so residual speaker echo never triggers a false speech start
      cooldownUntilRef.current = Date.now() + POST_SPEAK_COOLDOWN_MS;
      if (sessionActiveRef.current && clientRef.current.isReady()) {
        turnPhaseRef.current = 'waiting_for_speech';
        setUiState('listening');
      } else {
        turnPhaseRef.current = 'inactive';
        setUiState('idle');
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
    resetMicBuffers,
    setUiState,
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
      resetMicBuffers();
      sessionActiveRef.current = true;
      turnPhaseRef.current = 'inactive';

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });

      setUiState('thinking');

      await clientRef.current.connect(geminiApiKey, {
        onReady: () => {},
        onAudioChunk: (pcmBytes, sampleRate) => {
          if (!sessionActiveRef.current) return;
          // Accept audio strictly for the current active reply turn
          if (
            turnPhaseRef.current !== 'awaiting_reply' &&
            turnPhaseRef.current !== 'ai_speaking'
          ) {
            return;
          }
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
          clearReplyTimeout();
          if (
            turnPhaseRef.current !== 'awaiting_reply' &&
            turnPhaseRef.current !== 'ai_speaking'
          ) {
            return;
          }
          turnCompleteReceivedRef.current = true;
          flushOutputSegment(true);
          if (segmentsQueuedInTurnRef.current === 0) {
            // Model finished with no audio payload; return cleanly to listening
            resetMicBuffers();
            turnPhaseRef.current = 'waiting_for_speech';
            setUiState('listening');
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
      turnPhaseRef.current = 'waiting_for_speech';
      setUiState('listening');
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
    permissionStatus,
    clearOutputPlayback,
    resetMicBuffers,
    setUiState,
    flushOutputSegment,
    clearReplyTimeout,
    stopLiveSession,
    stream,
  ]);

  const handleMicPress = () => {
    if (voiceState === 'idle') {
      void startLiveSession();
    } else if (
      voiceState === 'listening' &&
      turnPhaseRef.current === 'user_speaking'
    ) {
      // Allow user to tap manually to send right away after speaking
      finishUserTurnAndRequestReply();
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
        return 'বাংলায় কথা বলুন — বলা শেষ হলে ~১ সেকেন্ড থামুন';
      case 'thinking':
        return userTranscript
          ? `"${userTranscript.trim()}"`
          : 'Waiting for Gemini Live...';
      case 'speaking':
        return 'Listening resumes automatically when reply finishes';
      default:
        return 'Tap the mic to start a live Bengali conversation';
    }
  };

  const micDisabled =
    isPermissionDenied ||
    isMissingApiKey ||
    voiceState === 'thinking' ||
    voiceState === 'speaking';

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
              opacity: micDisabled ? 0.55 : pressed ? 0.8 : 1,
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
                voiceState === 'thinking'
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
