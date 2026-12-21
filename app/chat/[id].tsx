import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useTheme } from '../../src/context/ThemeContext';
import { useApp } from '../../src/context/AppContext';
import { ChatMessage, SUGGESTION_CHIPS } from '../../src/data/mock';

function TypingIndicator() {
  const { colors } = useTheme();
  const dot1 = useRef(new Animated.Value(0.3)).current;
  const dot2 = useRef(new Animated.Value(0.3)).current;
  const dot3 = useRef(new Animated.Value(0.3)).current;

  useEffect(() => {
    const animateDot = (dot: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(dot, {
            toValue: 1,
            duration: 300,
            useNativeDriver: true,
          }),
          Animated.timing(dot, {
            toValue: 0.3,
            duration: 300,
            useNativeDriver: true,
          }),
          Animated.delay(300 - delay),
        ])
      );

    const a1 = animateDot(dot1, 0);
    const a2 = animateDot(dot2, 150);
    const a3 = animateDot(dot3, 300);
    a1.start();
    a2.start();
    a3.start();

    return () => {
      a1.stop();
      a2.stop();
      a3.stop();
    };
  }, [dot1, dot2, dot3]);

  return (
    <View style={styles.typingRow}>
      <View
        style={[
          styles.typingBubble,
          { backgroundColor: colors.assistantBubble },
        ]}
      >
        {[dot1, dot2, dot3].map((opacity, idx) => (
          <Animated.View
            key={idx}
            style={[
              styles.typingDot,
              { backgroundColor: colors.textSecondary, opacity },
            ]}
          />
        ))}
      </View>
    </View>
  );
}

export default function ChatScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors } = useTheme();
  const { getChat, sendMessage, isTyping } = useApp();
  const router = useRouter();

  const chat = id ? getChat(id) : undefined;
  const [draft, setDraft] = useState('');
  const listRef = useRef<FlatList<ChatMessage>>(null);

  const messages = chat?.messages ?? [];
  const typing = chat ? isTyping(chat.id) : false;

  useEffect(() => {
    if (messages.length === 0 && !typing) return;
    const timer = setTimeout(() => {
      listRef.current?.scrollToEnd({ animated: true });
    }, 60);
    return () => clearTimeout(timer);
  }, [messages.length, typing]);

  const handleSend = (textToSend?: string) => {
    const value = (textToSend ?? draft).trim();
    if (!value || !chat) return;
    void sendMessage(chat.id, value);
    if (!textToSend) {
      setDraft('');
    }
    setTimeout(() => {
      listRef.current?.scrollToEnd({ animated: true });
    }, 60);
  };

  const renderMessage = ({
    item,
    index,
  }: {
    item: ChatMessage;
    index: number;
  }) => {
    const isUser = item.sender === 'user';
    const nextMsg = messages[index + 1];
    const isEndOfGroup = !nextMsg || nextMsg.sender !== item.sender;

    return (
      <View
        style={[
          styles.messageGroup,
          isUser ? styles.alignRight : styles.alignLeft,
        ]}
      >
        <View
          style={[
            styles.bubble,
            isUser
              ? { backgroundColor: colors.userBubble }
              : { backgroundColor: colors.assistantBubble },
            isUser ? styles.userBubbleRadius : styles.assistantBubbleRadius,
          ]}
        >
          <Text
            style={[
              styles.bubbleText,
              {
                color: isUser
                  ? colors.userBubbleText
                  : colors.assistantBubbleText,
              },
            ]}
          >
            {item.text}
          </Text>
        </View>
        {isEndOfGroup && (
          <Text style={[styles.timestamp, { color: colors.textSecondary }]}>
            {item.timestamp}
          </Text>
        )}
      </View>
    );
  };

  const canSend = draft.trim().length > 0;

  return (
    <SafeAreaView
      edges={['bottom']}
      style={[styles.container, { backgroundColor: colors.background }]}
    >
      <Stack.Screen options={{ title: chat?.title ?? 'Chat' }} />

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 92 : 0}
      >
        {!chat ? (
          <View style={styles.emptyContainer}>
            <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
              Conversation not found.
            </Text>
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            contentContainerStyle={
              messages.length === 0
                ? styles.newChatContent
                : styles.messagesContent
            }
            ListEmptyComponent={
              <View style={styles.newChatPlaceholder}>
                <View
                  style={[
                    styles.heroBadge,
                    { backgroundColor: colors.accentSoft },
                  ]}
                >
                  <Ionicons name="sparkles" size={28} color={colors.accent} />
                </View>
                <Text style={[styles.heroTitle, { color: colors.text }]}>
                  How can Overwork help?
                </Text>
                <Text
                  style={[
                    styles.heroSubtitle,
                    { color: colors.textSecondary },
                  ]}
                >
                  Ask anything or pick a suggestion below.
                </Text>
              </View>
            }
            ListFooterComponent={typing ? <TypingIndicator /> : undefined}
          />
        )}

        {chat && messages.length === 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipsRow}
            style={styles.chipsContainer}
          >
            {SUGGESTION_CHIPS.map((chip) => (
              <Pressable
                key={chip}
                onPress={() => handleSend(chip)}
                style={({ pressed }) => [
                  styles.chip,
                  {
                    backgroundColor: colors.chipBackground,
                    borderColor: colors.chipBorder,
                    opacity: pressed ? 0.7 : 1,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: colors.text }]}>
                  {chip}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        )}

        <View
          style={[
            styles.composerBar,
            {
              borderTopColor: colors.border,
              backgroundColor: colors.background,
            },
          ]}
        >
          <View
            style={[
              styles.inputWrapper,
              { backgroundColor: colors.inputBackground },
            ]}
          >
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="Ask Overwork anything..."
              placeholderTextColor={colors.textSecondary}
              style={[styles.input, { color: colors.text }]}
              multiline
              maxLength={1000}
            />
            <Pressable
              onPress={() => router.push('/voice')}
              hitSlop={8}
              style={styles.micButton}
              accessibilityRole="button"
              accessibilityLabel="Open voice mode"
            >
              <Ionicons
                name="mic-outline"
                size={21}
                color={colors.textSecondary}
              />
            </Pressable>
            <Pressable
              onPress={() => handleSend()}
              disabled={!canSend}
              style={[
                styles.sendButton,
                {
                  backgroundColor: canSend ? colors.accent : colors.border,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Send message"
            >
              <Ionicons
                name="arrow-up"
                size={18}
                color={canSend ? colors.userBubbleText : colors.textSecondary}
              />
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  messagesContent: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 16,
  },
  newChatContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  newChatPlaceholder: {
    alignItems: 'center',
    gap: 10,
  },
  heroBadge: {
    width: 60,
    height: 60,
    borderRadius: 30,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  heroTitle: {
    fontSize: 22,
    fontWeight: '600',
  },
  heroSubtitle: {
    fontSize: 15,
    textAlign: 'center',
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 16,
  },
  messageGroup: {
    marginBottom: 12,
    maxWidth: '82%',
  },
  alignRight: {
    alignSelf: 'flex-end',
    alignItems: 'flex-end',
  },
  alignLeft: {
    alignSelf: 'flex-start',
    alignItems: 'flex-start',
  },
  bubble: {
    paddingHorizontal: 15,
    paddingVertical: 10,
    borderRadius: 20,
  },
  userBubbleRadius: {
    borderBottomRightRadius: 6,
  },
  assistantBubbleRadius: {
    borderBottomLeftRadius: 6,
  },
  bubbleText: {
    fontSize: 16,
    lineHeight: 22,
  },
  timestamp: {
    fontSize: 11,
    marginTop: 4,
    marginHorizontal: 4,
  },
  typingRow: {
    alignSelf: 'flex-start',
    marginTop: 4,
    marginBottom: 8,
  },
  typingBubble: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 18,
    borderBottomLeftRadius: 6,
  },
  typingDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  chipsContainer: {
    maxHeight: 46,
    marginBottom: 6,
  },
  chipsRow: {
    paddingHorizontal: 16,
    gap: 8,
    alignItems: 'center',
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 14,
    fontWeight: '500',
  },
  composerBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  inputWrapper: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    borderRadius: 24,
    paddingLeft: 16,
    paddingRight: 6,
    paddingVertical: 6,
    minHeight: 46,
  },
  input: {
    flex: 1,
    fontSize: 16,
    maxHeight: 110,
    paddingTop: Platform.OS === 'ios' ? 6 : 4,
    paddingBottom: Platform.OS === 'ios' ? 6 : 4,
  },
  micButton: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 4,
  },
  sendButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
