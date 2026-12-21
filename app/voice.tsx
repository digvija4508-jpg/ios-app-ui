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
  AudioStatus,
  AudioStreamBuffer,
  PermissionStatus,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioStream,
} from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useTheme } from '../src/context/ThemeContext';
import { useApp } from '../src/context/AppContext';
import {
  normalizeInt16PcmTo16kMono,
  writeTurnWavFile,
} from '../src/lib/audioUtils';
import { GeminiLiveStreamingClient } from '../src/lib/geminiLiveMobile';

type VoiceState = 'idle' | 'listening' | 'speaking' | 'error';
type PlayerSlot = 'A' | 'B';

const otherSlot = (slot: PlayerSlot): PlayerSlot => (slot === 'A' ? 'B' : 'A');
const slotLabel = (slot: PlayerSlot): string =>
  slot === 'A' ? 'player A' : 'player B';

const BAR_COUNT = 7;
const BAR_WEIGHTS = [0.5, 0.74, 0.92, 1.0, 0.92, 0.74, 0.5];

// Fixed loud threshold ONLY for barge-in (interrupting assistant playback)
const BARGE_IN_RMS = 0.02;
// Progressive streaming segment durations (pre-buffer 1.5s first, then 2.0s segments)
const FIRST_SEGMENT_MIN_SEC = 1.5;
const SEGMENT_DURATION_SEC = 2.0;
// Safety-net timer (30s) so the screen can never stay stuck
const SAFETY_TIMEOUT_MS = 30000;
// Load fallback & playback watchdog timings
const LOAD_FALLBACK_MS = 1500;
const PLAYBACK_WATCHDOG_MS = 2000;

export default function VoiceScreen() {
  const { colors } = useTheme();
  const { geminiApiKey, apiKeyLoaded, voiceLanguage } = useApp();
  const router = useRouter();

  const [permissionStatus, setPermissionStatus] = useState<PermissionStatus>(
    PermissionStatus.UNDETERMINED
  );
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [lastEvent, setLastEvent] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [userTranscript, setUserTranscript] = useState<string | null>(null);
  const [replyTranscript, setReplyTranscript] = useState<string | null>(null);

  const stateRef = useRef<VoiceState>('idle');
  const isMutedRef = useRef<boolean>(false);
  const mountedRef = useRef(true);
  const clientRef = useRef(new GeminiLiveStreamingClient());

  // Progressive segmented reply playback refs for alternating player A / player B
  const replyChunksRef = useRef<Uint8Array[]>([]);
  const replyBufferedBytesRef = useRef<number>(0);
  const replySampleRateRef = useRef<number>(24000);
  const turnCompleteRef = useRef<boolean>(false);
  const segmentActiveRef = useRef<boolean>(false);
  const hasPlayedFirstSegmentRef = useRef<boolean>(false);
  const activeSlotRef = useRef<PlayerSlot>('A');
  const wavCleanupMapRef = useRef<Record<PlayerSlot, (() => void) | null>>({
    A: null,
    B: null,
  });
  const preloadedIdleRef = useRef<{
    slot: PlayerSlot;
    uri: string;
    isLoaded: boolean;
    statusAtReplace: AudioStatus;
  } | null>(null);

  // Load-aware playback, timing & watchdog refs
  const turnStartAtRef = useRef<number>(0);
  const lastMicSentAtRef = useRef<number>(0);
  const firstAudioChunkAtRef = useRef<number>(0);
  const loggedFirstPlayDelayRef = useRef<boolean>(false);
  const pendingPlayRef = useRef<{ uri: string; at: number } | null>(null);
  const playAttemptedRef = useRef<boolean>(false);
  const observedPlayingRef = useRef<boolean>(false);
  const statusAtReplaceRef = useRef<AudioStatus | null>(null);
  const statusAtPlayRef = useRef<AudioStatus | null>(null);
  const connectionLostHandledRef = useRef<boolean>(false);

  // Timers: 30s safety net, 1.5s load fallback, 2s playback watchdog
  const safetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const watchdogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMeterUpdateRef = useRef<number>(0);

  const playerA = useAudioPlayer(null, {
    updateInterval: 100,
    keepAudioSessionActive: true,
  });
  const playerB = useAudioPlayer(null, {
    updateInterval: 100,
    keepAudioSessionActive: true,
  });
  const statusA = useAudioPlayerStatus(playerA);
  const statusB = useAudioPlayerStatus(playerB);
  const statusMapRef = useRef<Record<PlayerSlot, AudioStatus>>({
    A: statusA,
    B: statusB,
  });
  statusMapRef.current = { A: statusA, B: statusB };

  const getPlayer = useCallback(
    (slot: PlayerSlot) => (slot === 'A' ? playerA : playerB),
    [playerA, playerB]
  );

  const orbScale = useRef(new Animated.Value(1)).current;
  const bars = useRef(
    Array.from({ length: BAR_COUNT }, () => new Animated.Value(0.2))
  ).current;

  const logTurnEvent = useCallback((event: string, slot?: PlayerSlot) => {
    const formatted = slot ? `${event} (${slotLabel(slot)})` : event;
    const elapsed =
      turnStartAtRef.current > 0 ? Date.now() - turnStartAtRef.current : 0;
    console.log(`[Voice +${elapsed}ms] ${formatted}`);
    if (mountedRef.current) {
      setLastEvent(formatted);
    }
  }, []);

  const setStateSynced = useCallback((next: VoiceState) => {
    stateRef.current = next;
    if (mountedRef.current) {
      setVoiceState(next);
    }
  }, []);

  const setMutedSynced = useCallback((next: boolean) => {
    isMutedRef.current = next;
    if (mountedRef.current) {
      setIsMuted(next);
    }
  }, []);

  const clearSafetyTimer = useCallback(() => {
    if (safetyTimerRef.current !== null) {
      clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
  }, []);

  const clearPlaybackTimers = useCallback((keepPreloaded = false) => {
    if (loadFallbackTimerRef.current !== null) {
      clearTimeout(loadFallbackTimerRef.current);
      loadFallbackTimerRef.current = null;
    }
    if (watchdogTimerRef.current !== null) {
      clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
    if (!keepPreloaded) {
      preloadedIdleRef.current = null;
    }
  }, []);

  const resetVisuals = useCallback(() => {
    Animated.timing(orbScale, {
      toValue: 1,
      duration: 160,
      useNativeDriver: true,
    }).start();
    bars.forEach((bar) => {
      Animated.timing(bar, {
        toValue: 0.2,
        duration: 140,
        useNativeDriver: true,
      }).start();
    });
  }, [bars, orbScale]);

  const animateBars = useCallback(
    (rms: number) => {
      const now = Date.now();
      if (now - lastMeterUpdateRef.current < 65) return;
      lastMeterUpdateRef.current = now;

      const level = Math.max(0, Math.min(1, rms * 6.5));
      Animated.timing(orbScale, {
        toValue: 1 + level * 0.14,
        duration: 75,
        useNativeDriver: true,
      }).start();
      bars.forEach((bar, idx) => {
        const target = Math.max(
          0.2,
          Math.min(1, 0.2 + level * 0.8 * BAR_WEIGHTS[idx])
        );
        Animated.timing(bar, {
          toValue: target,
          duration: 70,
          useNativeDriver: true,
        }).start();
      });
    },
    [bars, orbScale]
  );

  const clearReplyAudio = useCallback(() => {
    clearPlaybackTimers();
    replyChunksRef.current = [];
    replyBufferedBytesRef.current = 0;
    turnCompleteRef.current = false;
    segmentActiveRef.current = false;
    hasPlayedFirstSegmentRef.current = false;
    activeSlotRef.current = 'A';
    firstAudioChunkAtRef.current = 0;
    loggedFirstPlayDelayRef.current = false;
    pendingPlayRef.current = null;
    playAttemptedRef.current = false;
    observedPlayingRef.current = false;
    statusAtReplaceRef.current = null;
    statusAtPlayRef.current = null;
    try {
      playerA.pause();
    } catch {
      // Ignore pause errors
    }
    try {
      playerB.pause();
    } catch {
      // Ignore pause errors
    }
    if (wavCleanupMapRef.current.A) {
      wavCleanupMapRef.current.A();
      wavCleanupMapRef.current.A = null;
    }
    if (wavCleanupMapRef.current.B) {
      wavCleanupMapRef.current.B();
      wavCleanupMapRef.current.B = null;
    }
  }, [clearPlaybackTimers, playerA, playerB]);

  const stopSessionRef = useRef<(nextState?: VoiceState) => void>(() => {});

  const armSafetyTimer = useCallback(
    (mode: 'listening' | 'speaking') => {
      clearSafetyTimer();
      safetyTimerRef.current = setTimeout(() => {
        safetyTimerRef.current = null;
        if (!mountedRef.current) return;

        logTurnEvent(`safety timer fired (${mode})`);

        if (!clientRef.current.isReady()) {
          logTurnEvent('connection-lost error shown');
          setStatusNotice('Connection lost. Tap Retry.');
          stopSessionRef.current('error');
          return;
        }

        clearReplyAudio();
        resetVisuals();
        if (mode === 'listening') {
          setStatusNotice('No reply. Tap to try again.');
        }
        setStateSynced('listening');
      }, SAFETY_TIMEOUT_MS);
    },
    [
      clearReplyAudio,
      clearSafetyTimer,
      logTurnEvent,
      resetVisuals,
      setStateSynced,
    ]
  );

  const returnToListening = useCallback(() => {
    clearSafetyTimer();
    clearReplyAudio();
    resetVisuals();
    if (clientRef.current.isReady()) {
      setStateSynced('listening');
    } else {
      logTurnEvent('connection-lost error shown');
      setStatusNotice('Connection lost. Tap Retry.');
      stopSessionRef.current('error');
    }
  }, [
    clearReplyAudio,
    clearSafetyTimer,
    logTurnEvent,
    resetVisuals,
    setStateSynced,
  ]);

  const startPlaybackWatchdog = useCallback(
    (slot: PlayerSlot) => {
      if (watchdogTimerRef.current !== null) {
        clearTimeout(watchdogTimerRef.current);
      }
      const targetPlayer = getPlayer(slot);
      const scheduleRetry = () => {
        watchdogTimerRef.current = setTimeout(() => {
          watchdogTimerRef.current = null;
          if (
            !mountedRef.current ||
            stateRef.current !== 'speaking' ||
            !segmentActiveRef.current ||
            activeSlotRef.current !== slot ||
            observedPlayingRef.current ||
            targetPlayer.playing
          ) {
            return;
          }

          // Retry play every 2s while the turn is alive; never discard buffered audio
          // (only the 30s safety timer is allowed to end a stuck turn).
          try {
            statusAtPlayRef.current = statusMapRef.current[slot];
            targetPlayer.play();
            logTurnEvent('play called (watchdog retry)', slot);
          } catch {
            // Keep retrying until playing starts or 30s safety timer fires
          }

          scheduleRetry();
        }, PLAYBACK_WATCHDOG_MS);
      };
      scheduleRetry();
    },
    [getPlayer, logTurnEvent]
  );

  const triggerPendingPlay = useCallback(
    (source: 'isLoaded' | 'fallback' | 'preloaded') => {
      if (!pendingPlayRef.current || stateRef.current !== 'speaking') return;

      const slot = activeSlotRef.current;
      const activePlayer = getPlayer(slot);

      pendingPlayRef.current = null;
      if (loadFallbackTimerRef.current !== null) {
        clearTimeout(loadFallbackTimerRef.current);
        loadFallbackTimerRef.current = null;
      }

      try {
        playAttemptedRef.current = true;
        statusAtPlayRef.current = statusMapRef.current[slot];
        activePlayer.play();

        if (!loggedFirstPlayDelayRef.current) {
          loggedFirstPlayDelayRef.current = true;
          const firstPlayDelay =
            firstAudioChunkAtRef.current > 0
              ? Date.now() - firstAudioChunkAtRef.current
              : 0;
          logTurnEvent(
            source === 'fallback'
              ? `play called (1.5s fallback fired, firstChunk->firstPlay=${firstPlayDelay}ms)`
              : `play called (firstChunk->firstPlay=${firstPlayDelay}ms)`,
            slot
          );
        } else {
          logTurnEvent(
            source === 'fallback'
              ? 'play called (1.5s fallback fired)'
              : 'play called',
            slot
          );
        }

        startPlaybackWatchdog(slot);
      } catch (err) {
        setStatusNotice(
          err instanceof Error ? err.message : 'Audio playback failed.'
        );
        returnToListening();
      }
    },
    [getPlayer, logTurnEvent, returnToListening, startPlaybackWatchdog]
  );

  // Preload the next segment into the IDLE player while the active player is still playing,
  // so at the segment boundary we can call play() immediately with zero load wait.
  const preloadIdleSegmentIfReady = useCallback(
    (forcePartial = false) => {
      if (!mountedRef.current || stateRef.current !== 'speaking') return;
      if (!segmentActiveRef.current || !observedPlayingRef.current) return;
      if (preloadedIdleRef.current !== null) return;
      if (replyBufferedBytesRef.current === 0) return;

      const sampleRate = replySampleRateRef.current;
      const thresholdBytes = Math.round(sampleRate * 2 * SEGMENT_DURATION_SEC);
      if (!forcePartial && replyBufferedBytesRef.current < thresholdBytes) {
        return;
      }

      const chunks = replyChunksRef.current;
      replyChunksRef.current = [];
      replyBufferedBytesRef.current = 0;

      let segmentFile: { uri: string; cleanup: () => void };
      try {
        segmentFile = writeTurnWavFile(chunks, sampleRate);
      } catch {
        // Restore chunks so boundary fallback can still handle them
        replyChunksRef.current = chunks;
        replyBufferedBytesRef.current = chunks.reduce(
          (sum, c) => sum + c.length,
          0
        );
        return;
      }

      const idleSlot = otherSlot(activeSlotRef.current);
      const idlePlayer = getPlayer(idleSlot);
      const prevStatus = statusMapRef.current[idleSlot];
      const prevCleanup = wavCleanupMapRef.current[idleSlot];

      try {
        wavCleanupMapRef.current[idleSlot] = segmentFile.cleanup;
        preloadedIdleRef.current = {
          slot: idleSlot,
          uri: segmentFile.uri,
          isLoaded: false,
          statusAtReplace: prevStatus,
        };
        // Load into idle player ONLY; never call play() until active player finishes
        idlePlayer.replace({ uri: segmentFile.uri });
        if (prevCleanup) {
          prevCleanup();
        }
      } catch {
        wavCleanupMapRef.current[idleSlot] = prevCleanup;
        preloadedIdleRef.current = null;
        segmentFile.cleanup();
        replyChunksRef.current = chunks;
        replyBufferedBytesRef.current = chunks.reduce(
          (sum, c) => sum + c.length,
          0
        );
      }
    },
    [getPlayer]
  );

  // Progressive segmented playback alternating player A and player B:
  // pre-buffer 1.5s for first segment (player A), then 2s segments preloaded into the idle player,
  // flushing any remaining partial audio on turnComplete.
  const startNextSegmentIfReady = useCallback(
    (forcePartial: boolean) => {
      if (!mountedRef.current || stateRef.current !== 'speaking') return;
      if (segmentActiveRef.current) return;

      const targetSlot: PlayerSlot = hasPlayedFirstSegmentRef.current
        ? otherSlot(activeSlotRef.current)
        : 'A';

      // Fast path: the next segment is already preloaded into the idle player
      const preloaded = preloadedIdleRef.current;
      if (preloaded && preloaded.slot === targetSlot) {
        preloadedIdleRef.current = null;
        clearPlaybackTimers(true);

        activeSlotRef.current = targetSlot;
        hasPlayedFirstSegmentRef.current = true;
        segmentActiveRef.current = true;
        playAttemptedRef.current = false;
        observedPlayingRef.current = false;
        statusAtReplaceRef.current = preloaded.statusAtReplace;
        statusAtPlayRef.current = null;
        pendingPlayRef.current = { uri: preloaded.uri, at: Date.now() };
        armSafetyTimer('speaking');

        const liveStatus = statusMapRef.current[targetSlot];
        const isAlreadyLoaded =
          preloaded.isLoaded ||
          (liveStatus !== preloaded.statusAtReplace &&
            liveStatus.isLoaded &&
            !liveStatus.didJustFinish &&
            liveStatus.currentTime < 0.1);

        if (isAlreadyLoaded) {
          triggerPendingPlay('preloaded');
        } else {
          const uri = preloaded.uri;
          loadFallbackTimerRef.current = setTimeout(() => {
            loadFallbackTimerRef.current = null;
            if (pendingPlayRef.current?.uri === uri) {
              triggerPendingPlay('fallback');
            }
          }, LOAD_FALLBACK_MS);
        }
        return;
      }

      // Fallback path: first segment of a turn, or buffer was short at boundary
      if (replyBufferedBytesRef.current === 0) {
        if (
          turnCompleteRef.current &&
          preloadedIdleRef.current === null &&
          !segmentActiveRef.current
        ) {
          returnToListening();
        }
        return;
      }

      const sampleRate = replySampleRateRef.current;
      const minSec = hasPlayedFirstSegmentRef.current
        ? SEGMENT_DURATION_SEC
        : FIRST_SEGMENT_MIN_SEC;
      const thresholdBytes = Math.round(sampleRate * 2 * minSec);

      if (!forcePartial && replyBufferedBytesRef.current < thresholdBytes) {
        return;
      }

      const chunks = replyChunksRef.current;
      replyChunksRef.current = [];
      replyBufferedBytesRef.current = 0;

      let segmentFile: { uri: string; cleanup: () => void };
      try {
        segmentFile = writeTurnWavFile(chunks, sampleRate);
      } catch (err) {
        setStatusNotice(
          err instanceof Error ? err.message : 'Audio playback failed.'
        );
        returnToListening();
        return;
      }

      try {
        clearPlaybackTimers(true);
        const targetPlayer = getPlayer(targetSlot);
        const prevCleanup = wavCleanupMapRef.current[targetSlot];
        const { uri, cleanup } = segmentFile;
        wavCleanupMapRef.current[targetSlot] = cleanup;

        activeSlotRef.current = targetSlot;
        hasPlayedFirstSegmentRef.current = true;
        segmentActiveRef.current = true;
        playAttemptedRef.current = false;
        observedPlayingRef.current = false;
        statusAtReplaceRef.current = statusMapRef.current[targetSlot];
        statusAtPlayRef.current = null;
        pendingPlayRef.current = { uri, at: Date.now() };

        // Load-aware play: replace first, delete previous file for this slot after replace,
        // and play once isLoaded arrives (with 1.5s fallback).
        targetPlayer.replace({ uri });
        logTurnEvent('replace called', targetSlot);
        if (prevCleanup) {
          prevCleanup();
        }

        loadFallbackTimerRef.current = setTimeout(() => {
          loadFallbackTimerRef.current = null;
          if (pendingPlayRef.current?.uri === uri) {
            triggerPendingPlay('fallback');
          }
        }, LOAD_FALLBACK_MS);

        armSafetyTimer('speaking');
      } catch (err) {
        segmentFile.cleanup();
        setStatusNotice(
          err instanceof Error ? err.message : 'Audio playback failed.'
        );
        returnToListening();
      }
    },
    [
      armSafetyTimer,
      clearPlaybackTimers,
      getPlayer,
      logTurnEvent,
      returnToListening,
      triggerPendingPlay,
    ]
  );

  // Subtle breathing pulse while speaking
  useEffect(() => {
    if (voiceState !== 'speaking') return;
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(orbScale, {
          toValue: 1.09,
          duration: 520,
          useNativeDriver: true,
        }),
        Animated.timing(orbScale, {
          toValue: 0.97,
          duration: 520,
          useNativeDriver: true,
        }),
      ])
    );
    pulse.start();
    return () => {
      pulse.stop();
    };
  }, [voiceState, orbScale]);

  // Stream every mic buffer straight to Gemini Live; handle fixed-threshold barge-in while speaking
  const handleMicBuffer = useCallback(
    (buffer: AudioStreamBuffer) => {
      if (isMutedRef.current) return;

      const current = stateRef.current;
      if (current !== 'listening' && current !== 'speaking') return;

      if (!clientRef.current.isReady()) {
        if (!connectionLostHandledRef.current) {
          connectionLostHandledRef.current = true;
          logTurnEvent('connection-lost error shown');
          if (mountedRef.current) {
            setStatusNotice('Connection lost. Tap Retry.');
          }
          stopSessionRef.current('error');
        }
        return;
      }

      const { pcmBytes, rms } = normalizeInt16PcmTo16kMono(
        buffer.data,
        buffer.sampleRate,
        buffer.channels
      );
      if (pcmBytes.length === 0) return;

      if (current === 'speaking') {
        // Barge-in: fixed 0.02 RMS threshold interrupts playback and resumes streaming immediately
        if (rms > BARGE_IN_RMS) {
          clearSafetyTimer();
          clearReplyAudio();
          setReplyTranscript(null);
          setUserTranscript(null);
          setStatusNotice(null);
          turnStartAtRef.current = Date.now();
          setStateSynced('listening');
          lastMicSentAtRef.current = Date.now();
          clientRef.current.sendPcmChunk(pcmBytes);
          armSafetyTimer('listening');
        }
        return;
      }

      // Listening: stream every buffer immediately; server decides end-of-speech
      animateBars(rms);
      lastMicSentAtRef.current = Date.now();
      clientRef.current.sendPcmChunk(pcmBytes);

      // Arm 30s safety net only once speech is heard (so quiet silence stays peacefully on Listening)
      if (rms > BARGE_IN_RMS && safetyTimerRef.current === null) {
        turnStartAtRef.current = Date.now();
        setStatusNotice(null);
        armSafetyTimer('listening');
      }
    },
    [
      animateBars,
      armSafetyTimer,
      clearReplyAudio,
      clearSafetyTimer,
      logTurnEvent,
      setStateSynced,
    ]
  );

  const { stream } = useAudioStream({
    sampleRate: 16000,
    channels: 1,
    encoding: 'int16',
    onBuffer: handleMicBuffer,
  });

  const stopSession = useCallback(
    (nextState: VoiceState = 'idle') => {
      clearSafetyTimer();
      try {
        stream.stop();
      } catch {
        // Ignore stop errors
      }
      clientRef.current.close();
      clearReplyAudio();
      resetVisuals();
      setMutedSynced(false);
      setLastEvent(null);
      setStateSynced(nextState);
    },
    [
      clearReplyAudio,
      clearSafetyTimer,
      resetVisuals,
      setMutedSynced,
      setStateSynced,
      stream,
    ]
  );

  stopSessionRef.current = stopSession;

  useEffect(() => {
    mountedRef.current = true;
    void getRecordingPermissionsAsync().then((res) => {
      if (mountedRef.current) {
        setPermissionStatus(res.status);
      }
    });
    return () => {
      mountedRef.current = false;
      clearSafetyTimer();
      try {
        stream.stop();
      } catch {
        // Ignore
      }
      clientRef.current.close();
      clearReplyAudio();
    };
  }, [clearReplyAudio, clearSafetyTimer, stream]);

  // Monitor idle-player preload readiness, active-player load/playing observation,
  // and segment-chain completion across alternating player A and player B.
  useEffect(() => {
    if (voiceState !== 'speaking') return;

    // 1. Track load completion on the preloaded idle player (never plays until boundary)
    const preloaded = preloadedIdleRef.current;
    if (preloaded && !preloaded.isLoaded) {
      const idleStatus = statusMapRef.current[preloaded.slot];
      if (
        idleStatus !== preloaded.statusAtReplace &&
        idleStatus.isLoaded &&
        !idleStatus.didJustFinish &&
        idleStatus.currentTime < 0.1
      ) {
        preloaded.isLoaded = true;
      }
    }

    // 2. Monitor the currently active player
    const activeSlot = activeSlotRef.current;
    const activePlayer = getPlayer(activeSlot);
    const activeStatus = statusMapRef.current[activeSlot];

    if (activeStatus.error) {
      setStatusNotice(`Playback error: ${activeStatus.error}`);
      returnToListening();
      return;
    }

    // Ignore stale status object carried over from before activePlayer.replace()
    if (
      statusAtReplaceRef.current !== null &&
      activeStatus === statusAtReplaceRef.current
    ) {
      return;
    }

    // Load-aware playback: start once the replaced segment finishes loading
    if (
      pendingPlayRef.current &&
      activeStatus.isLoaded &&
      !activeStatus.didJustFinish &&
      activeStatus.currentTime < 0.1
    ) {
      logTurnEvent('isLoaded became true', activeSlot);
      triggerPendingPlay('isLoaded');
      return;
    }

    if (
      playAttemptedRef.current &&
      activeStatus.playing &&
      !observedPlayingRef.current
    ) {
      observedPlayingRef.current = true;
      logTurnEvent('playing observed', activeSlot);
      if (watchdogTimerRef.current !== null) {
        clearTimeout(watchdogTimerRef.current);
        watchdogTimerRef.current = null;
      }
      preloadIdleSegmentIfReady(turnCompleteRef.current);
    }

    // Segment finish detection: didJustFinish, position check, or backup signal
    // (playing was observed earlier and activePlayer.playing is now false).
    // Return to Listening only when turnComplete is true AND no audio is buffered/preloaded/active.
    if (
      segmentActiveRef.current &&
      playAttemptedRef.current &&
      activeStatus !== statusAtPlayRef.current
    ) {
      const reachedEndByPosition =
        activeStatus.duration > 0 &&
        activeStatus.currentTime >= activeStatus.duration - 0.02;
      const stoppedAfterPlaying =
        observedPlayingRef.current &&
        !activeStatus.playing &&
        !activePlayer.playing;

      if (
        activeStatus.didJustFinish ||
        reachedEndByPosition ||
        stoppedAfterPlaying
      ) {
        if (activePlayer.playing) {
          try {
            activePlayer.pause();
          } catch {
            // Ignore pause errors
          }
        }
        logTurnEvent('didJustFinish observed', activeSlot);
        clearPlaybackTimers(true);
        segmentActiveRef.current = false;
        playAttemptedRef.current = false;
        observedPlayingRef.current = false;
        pendingPlayRef.current = null;
        statusAtReplaceRef.current = null;
        statusAtPlayRef.current = null;

        if (
          turnCompleteRef.current &&
          replyBufferedBytesRef.current === 0 &&
          preloadedIdleRef.current === null &&
          !segmentActiveRef.current
        ) {
          returnToListening();
        } else {
          startNextSegmentIfReady(turnCompleteRef.current);
        }
      }
    }
  }, [
    voiceState,
    statusA,
    statusB,
    getPlayer,
    clearPlaybackTimers,
    logTurnEvent,
    preloadIdleSegmentIfReady,
    returnToListening,
    startNextSegmentIfReady,
    triggerPendingPlay,
  ]);

  const startSession = useCallback(async () => {
    setStatusNotice(null);
    setUserTranscript(null);
    setReplyTranscript(null);
    setLastEvent(null);
    setMutedSynced(false);
    connectionLostHandledRef.current = false;

    if (!geminiApiKey.trim()) {
      setStatusNotice('Add your Gemini API key in Settings to enable live voice');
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
      clearSafetyTimer();
      clearReplyAudio();

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });

      await clientRef.current.connect(geminiApiKey, voiceLanguage, {
        onReady: () => {},
        onAudioChunk: (pcmBytes, sampleRate) => {
          if (!mountedRef.current) return;
          replySampleRateRef.current = sampleRate;
          if (stateRef.current !== 'speaking') {
            const now = Date.now();
            if (turnStartAtRef.current === 0) {
              turnStartAtRef.current = now;
            }
            firstAudioChunkAtRef.current = now;
            loggedFirstPlayDelayRef.current = false;
            const micToFirstChunk =
              lastMicSentAtRef.current > 0 ? now - lastMicSentAtRef.current : 0;
            logTurnEvent(
              `first audio chunk received (lastMic->firstChunk=${micToFirstChunk}ms)`
            );

            clearPlaybackTimers();
            turnCompleteRef.current = false;
            segmentActiveRef.current = false;
            hasPlayedFirstSegmentRef.current = false;
            activeSlotRef.current = 'A';
            pendingPlayRef.current = null;
            playAttemptedRef.current = false;
            observedPlayingRef.current = false;
            statusAtReplaceRef.current = null;
            statusAtPlayRef.current = null;
            setStatusNotice(null);
            setUserTranscript(null);
            setReplyTranscript(null);
            setStateSynced('speaking');
            armSafetyTimer('speaking');
          }
          replyChunksRef.current.push(pcmBytes);
          replyBufferedBytesRef.current += pcmBytes.length;
          if (segmentActiveRef.current) {
            preloadIdleSegmentIfReady(turnCompleteRef.current);
          } else {
            startNextSegmentIfReady(turnCompleteRef.current);
          }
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
          if (!mountedRef.current) return;
          logTurnEvent('turnComplete received');
          turnCompleteRef.current = true;

          if (segmentActiveRef.current) {
            preloadIdleSegmentIfReady(true);
          } else if (
            replyBufferedBytesRef.current === 0 &&
            preloadedIdleRef.current === null
          ) {
            returnToListening();
          } else {
            startNextSegmentIfReady(true);
          }
        },
        onInterrupted: () => {
          if (stateRef.current === 'speaking') {
            returnToListening();
          }
        },
        onError: (msg) => {
          if (mountedRef.current) {
            logTurnEvent('connection-lost error shown');
            setStatusNotice(msg);
          }
          stopSession('error');
        },
        onClose: () => {
          if (stateRef.current !== 'idle' && stateRef.current !== 'error') {
            logTurnEvent('connection-lost error shown');
            setStatusNotice('Connection lost. Tap Retry.');
            stopSession('error');
          }
        },
      });

      await stream.start();
      setStateSynced('listening');
    } catch (err) {
      if (mountedRef.current) {
        setStatusNotice(
          err instanceof Error
            ? err.message
            : 'Could not start live voice session.'
        );
      }
      stopSession('error');
    }
  }, [
    geminiApiKey,
    voiceLanguage,
    permissionStatus,
    clearSafetyTimer,
    clearReplyAudio,
    clearPlaybackTimers,
    logTurnEvent,
    setMutedSynced,
    setStateSynced,
    armSafetyTimer,
    preloadIdleSegmentIfReady,
    startNextSegmentIfReady,
    returnToListening,
    stopSession,
    stream,
  ]);

  const handleOrbPress = () => {
    if (voiceState === 'idle' || voiceState === 'error') {
      void startSession();
    } else if (voiceState === 'listening' && statusNotice) {
      setStatusNotice(null);
      clearSafetyTimer();
    }
  };

  const handleToggleMute = () => {
    const nextMuted = !isMutedRef.current;
    setMutedSynced(nextMuted);
    if (nextMuted && stateRef.current === 'listening') {
      resetVisuals();
    }
  };

  const handleEnd = () => {
    stopSession('idle');
    router.back();
  };

  const handleOpenSettings = () => {
    stopSession('idle');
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
    if (
      (voiceState === 'listening' || voiceState === 'speaking') &&
      isMuted
    ) {
      return 'Muted - tap to unmute';
    }
    switch (voiceState) {
      case 'listening':
        return 'Listening...';
      case 'speaking':
        return 'Speaking...';
      case 'error':
        return 'Connection error';
      default:
        return 'Tap to talk';
    }
  };

  const liveTranscript =
    voiceState === 'speaking' || replyTranscript
      ? replyTranscript?.trim() || null
      : userTranscript?.trim() || null;

  const orbDisabled =
    isPermissionDenied ||
    isMissingApiKey ||
    (voiceState === 'speaking' || (voiceState === 'listening' && !statusNotice));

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
                  : pressed && !orbDisabled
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
              {voiceState === 'idle' || voiceState === 'error' ? (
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

        {(voiceState === 'listening' || voiceState === 'speaking') &&
          lastEvent && (
            <Text
              numberOfLines={1}
              style={[styles.lastEventText, { color: colors.textTertiary }]}
            >
              {`last: ${lastEvent}`}
            </Text>
          )}

        {(voiceState === 'listening' || voiceState === 'speaking') && (
          <Pressable
            onPress={handleToggleMute}
            style={({ pressed }) => [
              styles.muteButton,
              {
                backgroundColor: isMuted ? colors.destructive : colors.accent,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel={
              isMuted ? 'Unmute microphone' : 'Mute microphone'
            }
          >
            <Ionicons
              name={isMuted ? 'mic-off' : 'mic'}
              size={26}
              color={colors.userBubbleText}
            />
          </Pressable>
        )}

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

        {statusNotice && !isPermissionDenied && !isMissingApiKey && (
          <View style={styles.promptBlock}>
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
                {statusNotice}
              </Text>
            </View>
            {voiceState === 'error' && (
              <Pressable
                onPress={() => void startSession()}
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
                  Retry
                </Text>
              </Pressable>
            )}
          </View>
        )}

        {liveTranscript &&
          !statusNotice &&
          !isPermissionDenied &&
          !isMissingApiKey && (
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
  lastEventText: {
    fontSize: 12,
    textAlign: 'center',
  },
  muteButton: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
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
