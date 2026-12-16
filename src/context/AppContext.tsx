import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  ChatMessage,
  ChatThread,
  MOCK_CHATS,
  getPlaceholderReply,
} from '../data/mock';
import {
  DEFAULT_VOICE_LANGUAGE,
  loadGeminiApiKey,
  loadVoiceLanguage,
  saveGeminiApiKey,
  saveVoiceLanguage,
} from '../lib/apiKeyStore';

interface AppContextValue {
  chats: ChatThread[];
  voiceEnabled: boolean;
  setVoiceEnabled: (enabled: boolean) => void;
  voiceLanguage: string;
  setVoiceLanguage: (lang: string) => Promise<void>;
  geminiApiKey: string;
  apiKeyLoaded: boolean;
  setGeminiApiKey: (key: string) => Promise<void>;
  getChat: (id: string) => ChatThread | undefined;
  createChat: () => string;
  sendMessage: (chatId: string, text: string) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

function formatCurrentTime(): string {
  return new Date().toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [chats, setChats] = useState<ChatThread[]>(MOCK_CHATS);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(true);
  const [voiceLanguage, setVoiceLanguageState] = useState<string>(
    DEFAULT_VOICE_LANGUAGE
  );
  const [geminiApiKey, setGeminiApiKeyState] = useState<string>('');
  const [apiKeyLoaded, setApiKeyLoaded] = useState<boolean>(false);

  useEffect(() => {
    let mounted = true;
    void Promise.all([loadGeminiApiKey(), loadVoiceLanguage()])
      .then(([key, lang]) => {
        if (mounted) {
          setGeminiApiKeyState(key);
          setVoiceLanguageState(lang);
          setApiKeyLoaded(true);
        }
      })
      .catch(() => {
        if (mounted) {
          setApiKeyLoaded(true);
        }
      });
    return () => {
      mounted = false;
    };
  }, []);

  const setGeminiApiKey = useCallback(async (key: string) => {
    const trimmed = key.trim();
    await saveGeminiApiKey(trimmed);
    setGeminiApiKeyState(trimmed);
  }, []);

  const setVoiceLanguage = useCallback(async (lang: string) => {
    const normalized = lang.trim() || DEFAULT_VOICE_LANGUAGE;
    await saveVoiceLanguage(normalized);
    setVoiceLanguageState(normalized);
  }, []);

  const getChat = useCallback(
    (id: string) => chats.find((chat) => chat.id === id),
    [chats]
  );

  const createChat = useCallback((): string => {
    const newId = `chat-${Date.now()}`;
    const newThread: ChatThread = {
      id: newId,
      title: 'New chat',
      preview: 'Ask Overwork anything...',
      time: formatCurrentTime(),
      messages: [],
    };
    setChats((prev) => [newThread, ...prev]);
    return newId;
  }, []);

  const sendMessage = useCallback((chatId: string, rawText: string) => {
    const text = rawText.trim();
    if (!text) return;

    const timeLabel = formatCurrentTime();
    const userMsg: ChatMessage = {
      id: `m-${Date.now()}-u`,
      sender: 'user',
      text,
      timestamp: timeLabel,
    };

    const replyText = getPlaceholderReply(text);
    const assistantMsg: ChatMessage = {
      id: `m-${Date.now()}-a`,
      sender: 'assistant',
      text: replyText,
      timestamp: timeLabel,
    };

    setChats((prev) =>
      prev.map((chat) => {
        if (chat.id !== chatId) return chat;
        const isFirstMessage = chat.messages.length === 0;
        const nextTitle =
          isFirstMessage && chat.title === 'New chat'
            ? text.length > 36
              ? `${text.slice(0, 36)}…`
              : text
            : chat.title;
        return {
          ...chat,
          title: nextTitle,
          preview: replyText,
          time: timeLabel,
          messages: [...chat.messages, userMsg, assistantMsg],
        };
      })
    );
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      chats,
      voiceEnabled,
      setVoiceEnabled,
      voiceLanguage,
      setVoiceLanguage,
      geminiApiKey,
      apiKeyLoaded,
      setGeminiApiKey,
      getChat,
      createChat,
      sendMessage,
    }),
    [
      chats,
      voiceEnabled,
      voiceLanguage,
      setVoiceLanguage,
      geminiApiKey,
      apiKeyLoaded,
      setGeminiApiKey,
      getChat,
      createChat,
      sendMessage,
    ]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return ctx;
}
