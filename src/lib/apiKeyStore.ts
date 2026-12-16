import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const GEMINI_API_KEY_STORAGE_KEY = 'overwork_gemini_api_key';
const VOICE_LANGUAGE_STORAGE_KEY = 'overwork_voice_language';

export interface VoiceLanguageOption {
  code: string;
  label: string;
}

export const DEFAULT_VOICE_LANGUAGE = 'auto';

export const VOICE_LANGUAGE_OPTIONS: VoiceLanguageOption[] = [
  { code: 'auto', label: 'Auto-detect' },
  { code: 'bn-BD', label: 'Bengali (বাংলা)' },
  { code: 'en-US', label: 'English' },
  { code: 'hi-IN', label: 'Hindi (हिन्दी)' },
  { code: 'ta-IN', label: 'Tamil (தமிழ்)' },
  { code: 'es-ES', label: 'Spanish' },
  { code: 'fr-FR', label: 'French' },
  { code: 'de-DE', label: 'German' },
  { code: 'ar-XA', label: 'Arabic' },
  { code: 'pt-BR', label: 'Portuguese' },
];

export function getVoiceLanguageLabel(code: string): string {
  const match = VOICE_LANGUAGE_OPTIONS.find((opt) => opt.code === code);
  return match ? match.label : 'Auto-detect';
}

export async function loadGeminiApiKey(): Promise<string> {
  if (Platform.OS === 'web') {
    try {
      return window.localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  }
  const value = await SecureStore.getItemAsync(GEMINI_API_KEY_STORAGE_KEY);
  return value ?? '';
}

export async function saveGeminiApiKey(apiKey: string): Promise<void> {
  const trimmed = apiKey.trim();
  if (Platform.OS === 'web') {
    try {
      if (!trimmed) {
        window.localStorage.removeItem(GEMINI_API_KEY_STORAGE_KEY);
      } else {
        window.localStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, trimmed);
      }
    } catch {
      // Ignore web storage errors
    }
    return;
  }

  if (!trimmed) {
    await SecureStore.deleteItemAsync(GEMINI_API_KEY_STORAGE_KEY);
  } else {
    await SecureStore.setItemAsync(GEMINI_API_KEY_STORAGE_KEY, trimmed);
  }
}

export async function loadVoiceLanguage(): Promise<string> {
  if (Platform.OS === 'web') {
    try {
      const saved = window.localStorage.getItem(VOICE_LANGUAGE_STORAGE_KEY);
      return saved || DEFAULT_VOICE_LANGUAGE;
    } catch {
      return DEFAULT_VOICE_LANGUAGE;
    }
  }

  const saved = await SecureStore.getItemAsync(VOICE_LANGUAGE_STORAGE_KEY);
  return saved || DEFAULT_VOICE_LANGUAGE;
}

export async function saveVoiceLanguage(languageCode: string): Promise<void> {
  const trimmed = languageCode.trim() || DEFAULT_VOICE_LANGUAGE;
  if (Platform.OS === 'web') {
    try {
      window.localStorage.setItem(VOICE_LANGUAGE_STORAGE_KEY, trimmed);
    } catch {
      // Ignore web storage errors
    }
    return;
  }
  await SecureStore.setItemAsync(VOICE_LANGUAGE_STORAGE_KEY, trimmed);
}
