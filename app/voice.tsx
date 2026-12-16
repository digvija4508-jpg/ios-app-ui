import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  AudioQuality,
  IOSOutputFormat,
  PermissionStatus,
  RecordingOptions,
  RecordingPresets,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useTheme } from '../src/context/ThemeContext';
import { useApp } from '../src/context/AppContext';
import {
  extractPcmFromWav,
  readUriAsUint8Array,
  writeWavToPlayableUri,
} from '../src/lib/audioUtils';
import { GeminiLiveVoiceSession } from '../src/lib/geminiLiveMobile';

type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking';

const BAR_COUNT = 7;
const BAR_WEIGHTS = [0.55, 0.78, 0.92, 1.0, 0.92, 0.78, 0.55];

// Auto-silence detection thresholds (dBFS, like Gemini Live hands-free turns)
const SPEECH_START_DB = -36;
const SILENCE_DB = -42;
const SILENCE_DURATION_MS = 1300;
const MIN_RECORDING_MS = 600;

const RECORDING_OPTIONS: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  isMeteringEnabled: true,
  extension: Platform.OS === 'ios' ? '.wav' : '.m4a',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 128000,
  android: {
    ...RecordingPresets.HIGH_QUALITY.android,
    extension: '.m4a',
    sampleRate: 16000,
  },
  ios: {
    extension: '.wav',
    outputFormat: IOSOutputFormat.LINEARPCM,
    audioQuality: AudioQuality.HIGH,
    sampleRate: 16000,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
};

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

  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const recorderState = useAudioRecorderState(recorder, 80);
  const player = useAudioPlayer(null);
  const playerStatus = useAudioPlayerStatus(player);

  const sessionRef = useRef<GeminiLiveVoiceSession>(new GeminiLiveVoiceSession());
  const mountedRef = useRef(true);
  const liveConversationActiveRef = useRef(false);
  const playbackStartedRef = useRef(false);
  const processingTurnRef = useRef(false);

  // Hands-free VAD tracking refs
  const recordingStartedAtRef = useRef(0);
  const hasDetectedSpeechRef = useRef(false);
  const silenceStartedAtRef = useRef<number | null>(null);

  const bars = useRef(
    Array.from({ length: BAR_COUNT }, () => new Animated.Value(0.22))
  ).current;

  useEffect(() => {
    mountedRef.current = true;
    void getRecordingPermissionsAsync().then((res) => {
      if (mountedRef.current) {
        setPermissionStatus(res.status);
      }
    });
    return () => {
      mountedRef.current = false;
      liveConversationActiveRef.current = false;
      sessionRef.current.close();
    };
  }, []);

  const resetBars = useCallback(() => {
    bars.forEach((bar) => {
      Animated.timing(bar, {
        toValue: 0.22,
        duration: 180,
        useNativeDriver: true,
      }).start();
    });
  }, [bars]);

  const stopPlayback = useCallback(() => {
    try {
      player.pause();
    } catch {
      // Ignore pause errors
    }
    playbackStartedRef.current = false;
  }, [player]);

  const stopRecordingOnly = useCallback(async (): Promise<string | null> => {
    if (!recorder.isRecording) {
      return recorder.uri ?? recorder.getStatus().url;
    }
    try {
      await recorder.stop();
      return recorder.uri ?? recorder.getStatus().url;
    } catch {
      return null;
    }
  }, [recorder]);

  const cleanupAll = useCallback(async () => {
    liveConversationActiveRef.current = false;
    processingTurnRef.current = false;
    sessionRef.current.close();
    await stopRecordingOnly();
    stopPlayback();
    resetBars();
  }, [stopRecordingOnly, stopPlayback, resetBars]);

  const playReplyAudio = useCallback(
    async (fileUri: string) => {
      stopPlayback();
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
      });

      playbackStartedRef.current = false;
      player.replace({ uri: fileUri });
      player.play();
      if (mountedRef.current) {
        setVoiceState('speaking');
      }
    },
    [player, stopPlayback]
  );

  const startListening = useCallback(async () => {
    if (processingTurnRef.current) return;
    setErrorMessage(null);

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
      stopPlayback();
      liveConversationActiveRef.current = true;

      // Pre-warm the persistent Gemini Live WebSocket in parallel while user speaks
      void sessionRef.current
        .ensureConnected(geminiApiKey, voiceLanguage)
        .catch(() => {
          // Any connection error will surface cleanly when sending the turn
        });

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
      });

      await recorder.prepareToRecordAsync();
      recordingStartedAtRef.current = Date.now();
      hasDetectedSpeechRef.current = false;
      silenceStartedAtRef.current = null;
      recorder.record();

      if (mountedRef.current) {
        setVoiceState('listening');
      }
    } catch (err) {
      liveConversationActiveRef.current = false;
      resetBars();
      if (mountedRef.current) {
        setVoiceState('idle');
        setErrorMessage(
          err instanceof Error
            ? `Could not start microphone: ${err.message}`
            : 'Could not start microphone.'
        );
      }
    }
  }, [
    geminiApiKey,
    voiceLanguage,
    permissionStatus,
    recorder,
    stopPlayback,
    resetBars,
  ]);

  const stopListeningAndSend = useCallback(async () => {
    if (processingTurnRef.current) return;
    processingTurnRef.current = true;
    resetBars();

    const uri = await stopRecordingOnly();
    if (!uri) {
      processingTurnRef.current = false;
      if (mountedRef.current) {
        setVoiceState('idle');
        setErrorMessage('No audio was captured. Tap the mic and try again.');
      }
      return;
    }

    if (mountedRef.current) {
      setVoiceState('thinking');
      setUserTranscript(null);
      setReplyTranscript(null);
    }

    try {
      const fileBytes = await readUriAsUint8Array(uri);
      if (fileBytes.length === 0) {
        throw new Error('Recorded audio file was empty. Try speaking a bit longer.');
      }
      const { isWav, pcmBytes } = extractPcmFromWav(fileBytes);
      const mimeType = isWav ? 'audio/pcm;rate=16000' : 'audio/mp4';

      const result = await sessionRef.current.sendAudioTurn(
        geminiApiKey,
        pcmBytes,
        mimeType,
        isWav,
        voiceLanguage,
        (heardText) => {
          if (mountedRef.current) {
            setUserTranscript(heardText);
          }
        }
      );

      if (!mountedRef.current || !liveConversationActiveRef.current) {
        processingTurnRef.current = false;
        return;
      }

      if (result.emptySpeech) {
        processingTurnRef.current = false;
        // Nothing clear heard — resume listening seamlessly in live mode
        void startListening();
        return;
      }

      if (result.userTranscript) {
        setUserTranscript(result.userTranscript);
      }
      if (result.transcript) {
        setReplyTranscript(result.transcript);
      }

      if (result.wavBytes) {
        const playableUri = await writeWavToPlayableUri(result.wavBytes);
        processingTurnRef.current = false;
        await playReplyAudio(playableUri);
      } else {
        processingTurnRef.current = false;
        if (result.transcript && liveConversationActiveRef.current) {
          void startListening();
        } else {
          setVoiceState('idle');
          setErrorMessage('Gemini returned an empty audio reply. Try speaking again.');
        }
      }
    } catch (err) {
      processingTurnRef.current = false;
      liveConversationActiveRef.current = false;
      if (mountedRef.current) {
        setVoiceState('idle');
        setErrorMessage(
          err instanceof Error ? err.message : 'Voice session failed.'
        );
      }
    }
  }, [
    geminiApiKey,
    voiceLanguage,
    playReplyAudio,
    resetBars,
    startListening,
    stopRecordingOnly,
  ]);

  // Animate waveform bars from real microphone metering + auto-detect end of speech
  useEffect(() => {
    if (voiceState !== 'listening') {
      resetBars();
      return;
    }

    const meteringDb = recorderState.metering;
    const normalized =
      typeof meteringDb === 'number'
        ? Math.max(0.18, Math.min(1, (meteringDb + 55) / 55))
        : 0.22;

    bars.forEach((bar, index) => {
      const target = Math.max(0.18, Math.min(1, normalized * BAR_WEIGHTS[index]));
      Animated.timing(bar, {
        toValue: target,
        duration: 85,
        useNativeDriver: true,
      }).start();
    });

    if (typeof meteringDb !== 'number' || processingTurnRef.current) {
      return;
    }

    const now = Date.now();
    const elapsed = now - recordingStartedAtRef.current;

    if (meteringDb > SPEECH_START_DB) {
      hasDetectedSpeechRef.current = true;
      silenceStartedAtRef.current = null;
    } else if (
      hasDetectedSpeechRef.current &&
      elapsed >= MIN_RECORDING_MS &&
      meteringDb < SILENCE_DB
    ) {
      if (silenceStartedAtRef.current === null) {
        silenceStartedAtRef.current = now;
      } else if (now - silenceStartedAtRef.current >= SILENCE_DURATION_MS) {
        silenceStartedAtRef.current = null;
        void stopListeningAndSend();
      }
    }
  }, [voiceState, recorderState.metering, bars, resetBars, stopListeningAndSend]);

  // Monitor playback completion and errors; auto-resume listening like Gemini Live
  useEffect(() => {
    if (voiceState !== 'speaking') {
      playbackStartedRef.current = false;
      return;
    }

    if (playerStatus.error) {
      liveConversationActiveRef.current = false;
      setErrorMessage(`Playback error: ${playerStatus.error}`);
      setVoiceState('idle');
      return;
    }

    if (playerStatus.playing && !playerStatus.didJustFinish) {
      playbackStartedRef.current = true;
    }

    if (playbackStartedRef.current && playerStatus.didJustFinish) {
      playbackStartedRef.current = false;
      if (liveConversationActiveRef.current) {
        void startListening();
      } else {
        setVoiceState('idle');
      }
    }
  }, [
    voiceState,
    playerStatus.playing,
    playerStatus.didJustFinish,
    playerStatus.error,
    startListening,
  ]);

  const handleMicPress = () => {
    if (voiceState === 'idle') {
      void startListening();
    } else if (voiceState === 'listening') {
      void stopListeningAndSend();
    } else if (voiceState === 'speaking') {
      // Interrupt Gemini and start listening immediately (barge-in)
      stopPlayback();
      void startListening();
    }
  };

  const handleEnd = async () => {
    await cleanupAll();
    router.back();
  };

  const handleOpenSettings = () => {
    void cleanupAll().then(() => {
      router.replace('/(tabs)/settings');
    });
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
        return 'Speak naturally — pause or tap to send';
      case 'thinking':
        return userTranscript
          ? `"${userTranscript}"`
          : 'Waiting for Gemini Live...';
      case 'speaking':
        return 'Tap the mic to interrupt';
      default:
        return 'Tap the mic to start a live conversation';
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
            Gemini Live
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
                  ? 'stop'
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
            {replyTranscript}
          </Text>
        )}
      </View>

      <View style={styles.footer}>
        <Pressable
          onPress={() => void handleEnd()}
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
