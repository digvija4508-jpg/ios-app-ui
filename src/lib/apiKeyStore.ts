import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const GEMINI_API_KEY_STORAGE_KEY = 'overwork_gemini_api_key';
const VOICE_LANGUAGE_STORAGE_KEY = 'overwork_voice_language';

export const DEFAULT_VOICE_LANGUAGE = 'bn-BD';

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
      if (saved) return saved;
      window.localStorage.setItem(
        VOICE_LANGUAGE_STORAGE_KEY,
        DEFAULT_VOICE_LANGUAGE
      );
      return DEFAULT_VOICE_LANGUAGE;
    } catch {
      return DEFAULT_VOICE_LANGUAGE;
    }
  }

  const saved = await SecureStore.getItemAsync(VOICE_LANGUAGE_STORAGE_KEY);
  if (saved) {
    return saved;
  }
  await SecureStore.setItemAsync(
    VOICE_LANGUAGE_STORAGE_KEY,
    DEFAULT_VOICE_LANGUAGE
  );
  return DEFAULT_VOICE_LANGUAGE;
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
