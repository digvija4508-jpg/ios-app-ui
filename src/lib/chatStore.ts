import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import type { ChatThread } from '../data/mock';

const CHATS_FILE_NAME = 'overwork-chats.json';
const WEB_CHATS_KEY = 'overwork_saved_chats';

export async function loadSavedChats(): Promise<ChatThread[] | null> {
  try {
    let raw: string | null = null;
    if (Platform.OS === 'web') {
      raw = window.localStorage.getItem(WEB_CHATS_KEY);
    } else {
      const file = new File(Paths.document, CHATS_FILE_NAME);
      if (!file.exists) return null;
      raw = await file.text();
    }
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChatThread[]) : null;
  } catch {
    return null;
  }
}

export async function saveChats(chats: ChatThread[]): Promise<void> {
  try {
    const serialized = JSON.stringify(chats);
    if (Platform.OS === 'web') {
      window.localStorage.setItem(WEB_CHATS_KEY, serialized);
      return;
    }
    const file = new File(Paths.document, CHATS_FILE_NAME);
    await file.write(serialized);
  } catch {
    // Ignore persistence errors so UI stays responsive
  }
}
