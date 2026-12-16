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
  | 'calibrating'
  | 'waiting_for_speech'
  | 'user_speaking'
  | 'awaiting_reply'
  | 'ai_speaking';

const BAR_COUNT = 7;
const BAR_WEIGHTS = [0.5, 0.74, 0.92, 1.0, 0.92, 0.74, 0.5];

// Streaming chunk sizes:
// Input: ~100ms of 16kHz 16-bit mono PCM (3200 bytes) streamed live while speaking
const MIC_SEND_CHUNK_BYTES = 3200;
// Rolling pre-speech ring buffer (~650ms @ 16kHz Int16 mono = 20800 bytes) so first syllables are never clipped
const PRE_SPEECH_RING_MAX_BYTES = 20800;
// Output: start playback immediately on first ~0.30s (14.4KB @ 24kHz), queue ~0.75s segments gaplessly
const FIRST_PLAYBACK_BYTES = 14400;
const NEXT_PLAYBACK_BYTES = 36000;

// Calibrated ambient noise-floor & turn-taking thresholds:
const CALIBRATION_DURATION_MS = 950;
const MIN_NOISE_FLOOR = 0.004;
const MAX_NOISE_FLOOR = 0.12;
const NOISE_FLOOR_EMA_ALPHA = 0.04;

// Speech must exceed calibrated floor by at least 2.4x (and +0.018) for >= 500ms
const SPEECH_START_MULTIPLIER = 2.4;
const SPEECH_START_MARGIN = 0.018;
const SPEECH_START_MIN_ABS = 0.022;
const MIN_SPEECH_DURATION_MS = 500;
const CANDIDATE_DIP_GRACE_MS = 140;

// Silence is below calibrated floor * 1.55 (+0.009) held steadily for 1.15s
// Brief noise spikes (< 160ms) during silence do NOT reset the silence timer
const SILENCE_MULTIPLIER = 1.55;
const SILENCE_MARGIN = 0.009;
const SILENCE_MIN_ABS = 0.013;
const END_OF_SPEECH_SILENCE_MS = 1150;
const SILENCE_RESUME_MIN_MS = 160;

// Safety nets: never stay stuck on Listening, never re-trigger on speaker echo
const MAX_USER_TURN_MS = 30000;
const POST_SPEAK_COOLDOWN_MS = 350;
const REPLY_TIMEOUT_MS = 18000;

function computeCalibratedFloor(samples: number[]): number {
  if (samples.length === 0) return 0.012;
  const sorted = [...samples].sort((a, b) => a - b);
  // 40th percentile ignores transient clicks/speech during calibration while accurately capturing fan/room hum
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.4));
  return Math.max(MIN_NOISE_FLOOR, Math.min(MAX_NOISE_FLOOR, sorted[idx]));
}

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

  const turnPhaseRef = useRef<TurnPhase>('inactive');
  const sessionActiveRef = useRef(false);
  const mountedRef = useRef(true);

  const clientRef = useRef<GeminiLiveStreamingClient>(
    new GeminiLiveStreamingClient()
  );

  // Calibrated noise-floor & client-side VAD refs
  const calibrationStartedAtRef = useRef<number>(0);
  const calibrationSamplesRef = useRef<number[]>([]);
  const noiseFloorRef = useRef<number>(0.012);
  const activeSpeechRmsRef = useRef<number>(0.05);

  const preSpeechRingRef = useRef<Uint8Array[]>([]);
  const preSpeechRingBytesRef = useRef<number>(0);
  const micSendQueueRef = useRef<Uint8Array[]>([]);
  const micSendQueueBytesRef = useRef<number>(0);

  const candidateSpeechStartRef = useRef<number | null>(null);
  const candidateLastLoudRef = useRef<number>(0);
  const userTurnStartedAtRef = useRef<number>(0);
  const silenceStartedAtRef = useRef<number | null>(null);
  const resumeLoudStartRef = useRef<number | null>(null);
  const cooldownUntilRef = useRef<number>(0);
  const lastMeterUiUpdateRef = useRef<number>(0);
  const replyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Streaming audio output queue (plays immediately on first chunk, completes fully without interruption)
  const outPcmQueueRef = useRef<Uint8Array[]>([]);
  const outPcmBytesRef = useRef<number>(0);
  const outSampleRateRef = useRef<number>(24000);
  const segmentsQueuedInTurnRef = useRef<number>(0);
  const turnCompleteReceivedRef = useRef<boolean>(false);
  const segmentCleanupsRef = useRef<Array<() => void>>([]);

  const playlist = useAudioPlaylist({
    sources: [],
    loop: 'none',
    updateInterval: 100,
  });
  const playlistStatus = useAudioPlaylistStatus(playlist);

  const orbScale = useRef(new Animated.Value(1)).current;
  const bars = useRef(
    Array.from({ length: BAR_COUNT }, () => new Animated.Value(0.2))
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

  const resetVisuals = useCallback(() => {
    Animated.timing(orbScale, {
      toValue: 1,
      duration: 180,
      useNativeDriver: true,
    }).start();
    bars.forEach((bar) => {
      Animated.timing(bar, {
        toValue: 0.2,
        duration: 150,
        useNativeDriver: true,
      }).start();
    });
  }, [bars, orbScale]);

  const animateFromSpeechRms = useCallback(
    (rms: number, floor: number) => {
      const now = Date.now();
      if (now - lastMeterUiUpdateRef.current < 65) return;
      lastMeterUiUpdateRef.current = now;

      const aboveFloor = Math.max(0, rms - floor * 1.35);
      const level = Math.max(0, Math.min(1, aboveFloor * 7.0));

      Animated.timing(orbScale, {
        toValue: 1 + level * 0.14,
        duration: 80,
        useNativeDriver: true,
      }).start();

      bars.forEach((bar, idx) => {
        const target = Math.max(
          0.2,
          Math.min(1, 0.2 + level * 0.8 * BAR_WEIGHTS[idx])
        );
        Animated.timing(bar, {
          toValue: target,
          duration: 75,
          useNativeDriver: true,
        }).start();
      });
    },
    [bars, orbScale]
  );

  // Subtle breathing pulse while AI is speaking or thinking
  useEffect(() => {
    if (voiceState !== 'speaking' && voiceState !== 'thinking') {
      return;
    }
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(orbScale, {
          toValue: voiceState === 'speaking' ? 1.09 : 1.04,
          duration: voiceState === 'speaking' ? 520 : 750,
          useNativeDriver: true,
        }),
        Animated.timing(orbScale, {
          toValue: 0.97,
          duration: voiceState === 'speaking' ? 520 : 750,
          useNativeDriver: true,
        }),
      ])
    );
    pulse.start();
    return () => {
      pulse.stop();
    };
  }, [voiceState, orbScale]);

  const resetMicBuffers = useCallback(() => {
    preSpeechRingRef.current = [];
    preSpeechRingBytesRef.current = 0;
    micSendQueueRef.current = [];
    micSendQueueBytesRef.current = 0;
    candidateSpeechStartRef.current = null;
    candidateLastLoudRef.current = 0;
    userTurnStartedAtRef.current = 0;
    silenceStartedAtRef.current = null;
    resumeLoudStartRef.current = null;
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

    if (micSendQueueBytesRef.current > 0) {
      const merged = concatUint8Arrays(micSendQueueRef.current);
      micSendQueueRef.current = [];
      micSendQueueBytesRef.current = 0;
      clientRef.current.sendPcmChunk(merged);
    }

    resetMicBuffers();
    turnPhaseRef.current = 'awaiting_reply';
    resetVisuals();
    setUiState('thinking');

    clientRef.current.sendActivityEnd();

    clearReplyTimeout();
    replyTimeoutRef.current = setTimeout(() => {
      if (turnPhaseRef.current === 'awaiting_reply' && sessionActiveRef.current) {
        turnPhaseRef.current = 'waiting_for_speech';
        setUiState('listening');
        if (mountedRef.current) {
          setErrorMessage('No reply received from Gemini Live. Try speaking again.');
        }
      }
    }, REPLY_TIMEOUT_MS);
  }, [clearReplyTimeout, resetMicBuffers, resetVisuals, setUiState]);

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
    [clearReplyTimeout, playlist, setUiState]
  );

  // Real-time 16kHz mono PCM mic handler with calibrated ambient floor + 30s safety net
  const handleMicBuffer = useCallback(
    (buffer: AudioStreamBuffer) => {
      if (!sessionActiveRef.current || !clientRef.current.isReady()) return;

      const phase = turnPhaseRef.current;
      // Strict one-turn = one-reply lock: ignore all mic input while thinking or AI is speaking
      if (
        phase !== 'calibrating' &&
        phase !== 'waiting_for_speech' &&
        phase !== 'user_speaking'
      ) {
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

      // Helper to append to rolling 650ms pre-speech ring buffer
      const pushPreSpeech = () => {
        preSpeechRingRef.current.push(pcmBytes);
        preSpeechRingBytesRef.current += pcmBytes.length;
        while (
          preSpeechRingBytesRef.current > PRE_SPEECH_RING_MAX_BYTES &&
          preSpeechRingRef.current.length > 1
        ) {
          const dropped = preSpeechRingRef.current.shift()!;
          preSpeechRingBytesRef.current -= dropped.length;
        }
      };

      // Phase 1: ~950ms ambient noise-floor calibration at session start
      if (phase === 'calibrating') {
        calibrationSamplesRef.current.push(rms);
        pushPreSpeech();
        if (now - calibrationStartedAtRef.current >= CALIBRATION_DURATION_MS) {
          noiseFloorRef.current = computeCalibratedFloor(
            calibrationSamplesRef.current
          );
          calibrationSamplesRef.current = [];
          turnPhaseRef.current = 'waiting_for_speech';
        }
        return;
      }

      const floor = noiseFloorRef.current;
      const speechStartThreshold = Math.max(
        floor * SPEECH_START_MULTIPLIER,
        floor + SPEECH_START_MARGIN,
        SPEECH_START_MIN_ABS
      );
      const silenceThreshold = Math.max(
        floor * SILENCE_MULTIPLIER,
        floor + SILENCE_MARGIN,
        SILENCE_MIN_ABS
      );

      animateFromSpeechRms(rms, floor);

      // Phase 2: waiting for sustained real speech (>= 500ms clearly above calibrated floor)
      if (phase === 'waiting_for_speech') {
        pushPreSpeech();

        // Slowly adapt noise floor when ambient room noise changes (only below speech threshold)
        if (rms < speechStartThreshold && candidateSpeechStartRef.current === null) {
          noiseFloorRef.current = Math.max(
            MIN_NOISE_FLOOR,
            Math.min(
              MAX_NOISE_FLOOR,
              floor * (1 - NOISE_FLOOR_EMA_ALPHA) + rms * NOISE_FLOOR_EMA_ALPHA
            )
          );
        }

        if (rms >= speechStartThreshold) {
          if (candidateSpeechStartRef.current === null) {
            candidateSpeechStartRef.current = now;
          }
          candidateLastLoudRef.current = now;

          if (now - candidateSpeechStartRef.current >= MIN_SPEECH_DURATION_MS) {
            turnPhaseRef.current = 'user_speaking';
            userTurnStartedAtRef.current = now;
            activeSpeechRmsRef.current = rms;
            silenceStartedAtRef.current = null;
            resumeLoudStartRef.current = null;
            candidateSpeechStartRef.current = null;

            if (mountedRef.current) {
              setErrorMessage(null);
              setUserTranscript(null);
              setReplyTranscript(null);
            }

            // Open live Gemini turn and stream rolling pre-speech buffer so start is never clipped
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
          // Short tap, cough, or breath (< 500ms) -> ignored completely
          candidateSpeechStartRef.current = null;
        }
        return;
      }

      // Phase 3: user_speaking — stream 100ms 16kHz PCM chunks live while speaking
      micSendQueueRef.current.push(pcmBytes);
      micSendQueueBytesRef.current += pcmBytes.length;
      if (micSendQueueBytesRef.current >= MIC_SEND_CHUNK_BYTES) {
        const merged = concatUint8Arrays(micSendQueueRef.current);
        micSendQueueRef.current = [];
        micSendQueueBytesRef.current = 0;
        clientRef.current.sendPcmChunk(merged);
      }

      // 30-second safety net: never stay stuck on Listening indefinitely
      if (now - userTurnStartedAtRef.current >= MAX_USER_TURN_MS) {
        finishUserTurnAndRequestReply();
        return;
      }

      // Dynamic end-of-speech threshold anchored above calibrated ambient noise floor
      const effectiveSilenceThreshold = Math.max(
        silenceThreshold,
        Math.min(speechStartThreshold * 0.85, activeSpeechRmsRef.current * 0.35)
      );

      if (rms >= effectiveSilenceThreshold) {
        activeSpeechRmsRef.current =
          activeSpeechRmsRef.current * 0.9 + rms * 0.1;

        if (silenceStartedAtRef.current !== null) {
          // Require sustained voice (>= 160ms) to cancel an in-progress silence countdown
          // so a brief tap or click in the room does not reset end-of-speech!
          if (resumeLoudStartRef.current === null) {
            resumeLoudStartRef.current = now;
          } else if (now - resumeLoudStartRef.current >= SILENCE_RESUME_MIN_MS) {
            silenceStartedAtRef.current = null;
            resumeLoudStartRef.current = null;
          }
        }
      } else {
        resumeLoudStartRef.current = null;
        if (silenceStartedAtRef.current === null) {
          silenceStartedAtRef.current = now;
        } else if (now - silenceStartedAtRef.current >= END_OF_SPEECH_SILENCE_MS) {
          finishUserTurnAndRequestReply();
        }
      }
    },
    [animateFromSpeechRms, finishUserTurnAndRequestReply]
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
    calibrationSamplesRef.current = [];
    clearReplyTimeout();
    resetMicBuffers();

    try {
      stream.stop();
    } catch {
      // Ignore stop errors
    }

    clientRef.current.close();
    clearOutputPlayback();
    resetVisuals();
    setUiState('idle');
  }, [
    clearReplyTimeout,
    resetMicBuffers,
    stream,
    clearOutputPlayback,
    resetVisuals,
    setUiState,
  ]);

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

  // Let the single reply play completely before returning to Listening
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
      cooldownUntilRef.current = Date.now() + POST_SPEAK_COOLDOWN_MS;
      if (sessionActiveRef.current && clientRef.current.isReady()) {
        turnPhaseRef.current = 'waiting_for_speech';
        resetVisuals();
        setUiState('listening');
      } else {
        turnPhaseRef.current = 'inactive';
        resetVisuals();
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
    resetVisuals,
    setUiState,
  ]);

  const startLiveSession = useCallback(async () => {
    setErrorMessage(null);
    setUserTranscript(null);
    setReplyTranscript(null);

    if (!geminiApiKey.trim()) {
      setErrorMessage('Add your Gemini API key in Settings to enable live voice');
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
      calibrationSamplesRef.current = [];
      sessionActiveRef.current = true;
      turnPhaseRef.current = 'inactive';

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });

      setUiState('thinking');

      await clientRef.current.connect(geminiApiKey, voiceLanguage, {
        onReady: () => {},
        onAudioChunk: (pcmBytes, sampleRate) => {
          if (!sessionActiveRef.current) return;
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

      calibrationStartedAtRef.current = Date.now();
      calibrationSamplesRef.current = [];
      turnPhaseRef.current = 'calibrating';
      await stream.start();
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
    voiceLanguage,
    permissionStatus,
    clearOutputPlayback,
    resetMicBuffers,
    setUiState,
    flushOutputSegment,
    clearReplyTimeout,
    stopLiveSession,
    stream,
  ]);

  const handleOrbPress = () => {
    if (voiceState === 'idle') {
      void startLiveSession();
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

  const getStateLabel = (): string => {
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

  const liveTranscript =
    voiceState === 'speaking' || replyTranscript
      ? replyTranscript?.trim() || null
      : userTranscript?.trim() || null;

  const orbDisabled =
    isPermissionDenied || isMissingApiKey || voiceState !== 'idle';

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
    >
      <View style={styles.header}>
        <View style={styles.headerSpacer} />
        <Text style={[styles.headerTitle, { color: colors.text }]}>
          Overwork Live
        </Text>
        <Pressable
          onPress={handleOpenSettings}
          hitSlop={10}
          style={({ pressed }) => [
            styles.settingsButton,
            {
              backgroundColor: colors.card,
              opacity: pressed ? 0.7 : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Open Settings"
        >
          <Ionicons
            name="settings-outline"
            size={20}
            color={colors.textSecondary}
          />
        </Pressable>
      </View>

      <View style={styles.centerStage}>
        <Pressable
          onPress={handleOrbPress}
          disabled={orbDisabled}
          style={({ pressed }) => [
            styles.orbPressable,
            {
              opacity:
                isPermissionDenied || isMissingApiKey
                  ? 0.45
                  : pressed && voiceState === 'idle'
                  ? 0.85
                  : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel={getStateLabel()}
        >
          <Animated.View
            style={[
              styles.orbOuterGlow,
              {
                backgroundColor: colors.accentSoft,
                transform: [{ scale: orbScale }],
              },
            ]}
          >
            <View
              style={[
                styles.orbCore,
                {
                  backgroundColor: colors.accent,
                },
              ]}
            >
              {voiceState === 'idle' ? (
                <Ionicons
                  name="mic"
                  size={44}
                  color={colors.userBubbleText}
                />
              ) : (
                <View style={styles.waveformRow}>
                  {bars.map((scaleY, idx) => (
                    <Animated.View
                      key={idx}
                      style={[
                        styles.waveBar,
                        {
                          backgroundColor: colors.userBubbleText,
                          transform: [{ scaleY }],
                          opacity: voiceState === 'listening' ? 1 : 0.75,
                        },
                      ]}
                    />
                  ))}
                </View>
              )}
            </View>
          </Animated.View>
        </Pressable>

        <Text style={[styles.stateText, { color: colors.text }]}>
          {getStateLabel()}
        </Text>

        {isPermissionDenied && (
          <View style={styles.promptBlock}>
            <Text style={[styles.promptText, { color: colors.textSecondary }]}>
              Microphone is off — allow it in Settings to talk to Overwork
            </Text>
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
                style={[
                  styles.actionButtonText,
                  { color: colors.userBubbleText },
                ]}
              >
                Open Settings
              </Text>
            </Pressable>
          </View>
        )}

        {!isPermissionDenied && isMissingApiKey && (
          <View style={styles.promptBlock}>
            <Text style={[styles.promptText, { color: colors.textSecondary }]}>
              Add your Gemini API key in Settings to enable live voice
            </Text>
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
                style={[
                  styles.actionButtonText,
                  { color: colors.userBubbleText },
                ]}
              >
                Go to Settings
              </Text>
            </Pressable>
          </View>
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

        {liveTranscript && !errorMessage && !isPermissionDenied && !isMissingApiKey && (
          <Text
            numberOfLines={4}
            style={[styles.transcriptText, { color: colors.textSecondary }]}
          >
            {liveTranscript}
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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 10,
  },
  headerSpacer: {
    width: 38,
    height: 38,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  settingsButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerStage: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 24,
  },
  orbPressable: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbOuterGlow: {
    width: 176,
    height: 176,
    borderRadius: 88,
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbCore: {
    width: 128,
    height: 128,
    borderRadius: 64,
    alignItems: 'center',
    justifyContent: 'center',
  },
  waveformRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 52,
    gap: 6,
  },
  waveBar: {
    width: 5,
    height: 46,
    borderRadius: 2.5,
  },
  stateText: {
    fontSize: 24,
    fontWeight: '600',
  },
  promptBlock: {
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 12,
  },
  promptText: {
    fontSize: 15,
    textAlign: 'center',
  },
  actionButton: {
    paddingHorizontal: 22,
    paddingVertical: 11,
    borderRadius: 20,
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
    fontSize: 16,
    lineHeight: 23,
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
