import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ChatMessage, ChatThread, MOCK_CHATS } from '../data/mock';
import {
  DEFAULT_VOICE_LANGUAGE,
  loadGeminiApiKey,
  loadVoiceLanguage,
  saveGeminiApiKey,
  saveVoiceLanguage,
} from '../lib/apiKeyStore';
import { loadSavedChats, saveChats } from '../lib/chatStore';
import { sendTextMessage, warmUpTextModel } from '../lib/geminiText';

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
  isTyping: (chatId: string) => boolean;
  sendMessage: (chatId: string, text: string) => Promise<void>;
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
  const [chatsLoaded, setChatsLoaded] = useState<boolean>(false);
  const [typingChatIds, setTypingChatIds] = useState<Set<string>>(
    () => new Set()
  );
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(true);
  const [voiceLanguage, setVoiceLanguageState] = useState<string>(
    DEFAULT_VOICE_LANGUAGE
  );
  const [geminiApiKey, setGeminiApiKeyState] = useState<string>('');
  const [apiKeyLoaded, setApiKeyLoaded] = useState<boolean>(false);

  const chatsRef = useRef<ChatThread[]>(chats);
  chatsRef.current = chats;

  useEffect(() => {
    let mounted = true;
    void Promise.all([loadGeminiApiKey(), loadVoiceLanguage(), loadSavedChats()])
      .then(([key, lang, savedChats]) => {
        if (mounted) {
          setGeminiApiKeyState(key);
          setVoiceLanguageState(lang);
          if (savedChats !== null) {
            setChats(savedChats);
          }
          setChatsLoaded(true);
          setApiKeyLoaded(true);
        }
      })
      .catch(() => {
        if (mounted) {
          setChatsLoaded(true);
          setApiKeyLoaded(true);
        }
      });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (!chatsLoaded) return;
    void saveChats(chats);
  }, [chats, chatsLoaded]);

  useEffect(() => {
    if (!geminiApiKey.trim()) return;
    void warmUpTextModel(geminiApiKey);
  }, [geminiApiKey]);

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

  const isTyping = useCallback(
    (chatId: string) => typingChatIds.has(chatId),
    [typingChatIds]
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

  const appendAssistantMessage = useCallback(
    (chatId: string, replyText: string) => {
      const replyTime = formatCurrentTime();
      const assistantMsg: ChatMessage = {
        id: `m-${Date.now()}-a`,
        sender: 'assistant',
        text: replyText,
        timestamp: replyTime,
      };
      setChats((prev) =>
        prev.map((chat) => {
          if (chat.id !== chatId) return chat;
          return {
            ...chat,
            preview: replyText,
            time: replyTime,
            messages: [...chat.messages, assistantMsg],
          };
        })
      );
    },
    []
  );

  const sendMessage = useCallback(
    async (chatId: string, rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      const existingHistory =
        chatsRef.current.find((c) => c.id === chatId)?.messages ?? [];

      const timeLabel = formatCurrentTime();
      const userMsg: ChatMessage = {
        id: `m-${Date.now()}-u`,
        sender: 'user',
        text,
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
            preview: text,
            time: timeLabel,
            messages: [...chat.messages, userMsg],
          };
        })
      );

      if (!geminiApiKey.trim()) {
        appendAssistantMessage(
          chatId,
          'Add your Gemini API key in Settings to enable AI replies.'
        );
        return;
      }

      setTypingChatIds((prev) => {
        const next = new Set(prev);
        next.add(chatId);
        return next;
      });

      const assistantMsgId = `m-${Date.now()}-a`;
      let hasStreamedChunk = false;
      let latestPartialText = '';

      try {
        const finalReply = await sendTextMessage(
          geminiApiKey,
          existingHistory,
          text,
          (partialText) => {
            latestPartialText = partialText;
            const chunkTime = formatCurrentTime();

            if (!hasStreamedChunk) {
              hasStreamedChunk = true;
              setTypingChatIds((prev) => {
                if (!prev.has(chatId)) return prev;
                const next = new Set(prev);
                next.delete(chatId);
                return next;
              });

              const firstMsg: ChatMessage = {
                id: assistantMsgId,
                sender: 'assistant',
                text: partialText,
                timestamp: chunkTime,
              };
              setChats((prev) =>
                prev.map((chat) => {
                  if (chat.id !== chatId) return chat;
                  return {
                    ...chat,
                    messages: [...chat.messages, firstMsg],
                  };
                })
              );
              return;
            }

            setChats((prev) =>
              prev.map((chat) => {
                if (chat.id !== chatId) return chat;
                return {
                  ...chat,
                  messages: chat.messages.map((msg) =>
                    msg.id === assistantMsgId
                      ? { ...msg, text: partialText }
                      : msg
                  ),
                };
              })
            );
          }
        );

        const finalTime = formatCurrentTime();
        if (hasStreamedChunk) {
          setChats((prev) =>
            prev.map((chat) => {
              if (chat.id !== chatId) return chat;
              return {
                ...chat,
                preview: finalReply,
                time: finalTime,
                messages: chat.messages.map((msg) =>
                  msg.id === assistantMsgId
                    ? { ...msg, text: finalReply, timestamp: finalTime }
                    : msg
                ),
              };
            })
          );
        } else {
          appendAssistantMessage(chatId, finalReply);
        }
      } catch (err) {
        if (hasStreamedChunk) {
          const partialTime = formatCurrentTime();
          const finalPartial = latestPartialText.trim();
          if (finalPartial) {
            setChats((prev) =>
              prev.map((chat) => {
                if (chat.id !== chatId) return chat;
                return {
                  ...chat,
                  preview: finalPartial,
                  time: partialTime,
                };
              })
            );
          }
        } else {
          const errorText =
            err instanceof Error && err.message.trim()
              ? err.message
              : 'Could not reach Gemini. Check your API key in Settings and your connection.';
          appendAssistantMessage(chatId, errorText);
        }
      } finally {
        setTypingChatIds((prev) => {
          const next = new Set(prev);
          next.delete(chatId);
          return next;
        });
      }
    },
    [geminiApiKey, appendAssistantMessage]
  );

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
      isTyping,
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
      isTyping,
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
