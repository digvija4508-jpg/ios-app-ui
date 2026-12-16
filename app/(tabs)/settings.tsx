import React, { useEffect, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../src/context/ThemeContext';
import { useApp } from '../../src/context/AppContext';
import { SKILLS_LIST } from '../../src/data/mock';
import {
  VOICE_LANGUAGE_OPTIONS,
  getVoiceLanguageLabel,
} from '../../src/lib/apiKeyStore';
import { ThemeMode } from '../../src/theme';

const THEME_OPTIONS: { label: string; value: ThemeMode }[] = [
  { label: 'Light', value: 'light' },
  { label: 'Dark', value: 'dark' },
  { label: 'System', value: 'system' },
];

export default function SettingsScreen() {
  const { colors, themeMode, setThemeMode } = useTheme();
  const {
    voiceEnabled,
    setVoiceEnabled,
    voiceLanguage,
    setVoiceLanguage,
    geminiApiKey,
    setGeminiApiKey,
  } = useApp();
  const [keyDraft, setKeyDraft] = useState(geminiApiKey);
  const [keyStatus, setKeyStatus] = useState<string | null>(null);
  const [languagePickerVisible, setLanguagePickerVisible] = useState(false);

  const voiceLanguageLabel = getVoiceLanguageLabel(voiceLanguage);

  const handleSelectLanguage = async (code: string) => {
    await setVoiceLanguage(code);
    setLanguagePickerVisible(false);
  };

  useEffect(() => {
    setKeyDraft(geminiApiKey);
  }, [geminiApiKey]);

  const handleSaveKey = async () => {
    await setGeminiApiKey(keyDraft);
    setKeyStatus(keyDraft.trim() ? 'Saved to Secure Store' : 'Removed');
    setTimeout(() => setKeyStatus(null), 2000);
  };

  const handleClearKey = async () => {
    setKeyDraft('');
    await setGeminiApiKey('');
    setKeyStatus('Removed');
    setTimeout(() => setKeyStatus(null), 2000);
  };

  return (
    <SafeAreaView
      edges={['top']}
      style={[styles.container, { backgroundColor: colors.groupedBackground }]}
    >
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Text style={[styles.largeTitle, { color: colors.text }]}>
          Settings
        </Text>

        {/* APPEARANCE */}
        <Text style={[styles.sectionHeader, { color: colors.textSecondary }]}>
          APPEARANCE
        </Text>
        <View
          style={[
            styles.card,
            {
              backgroundColor: colors.cardElevated,
              borderColor: colors.border,
            },
          ]}
        >
          <View style={styles.themeRow}>
            <Text style={[styles.rowLabel, { color: colors.text }]}>Theme</Text>
            <View
              style={[
                styles.segmentedControl,
                { backgroundColor: colors.segmentedBackground },
              ]}
            >
              {THEME_OPTIONS.map((option) => {
                const isSelected = themeMode === option.value;
                return (
                  <Pressable
                    key={option.value}
                    onPress={() => setThemeMode(option.value)}
                    style={[
                      styles.segment,
                      isSelected && {
                        backgroundColor: colors.segmentedActive,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        {
                          color: colors.text,
                          fontWeight: isSelected ? '600' : '400',
                        },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>

        {/* VOICE */}
        <Text style={[styles.sectionHeader, { color: colors.textSecondary }]}>
          VOICE
        </Text>
        <View
          style={[
            styles.card,
            {
              backgroundColor: colors.cardElevated,
              borderColor: colors.border,
            },
          ]}
        >
          <View
            style={[
              styles.row,
              {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: colors.border,
              },
            ]}
          >
            <Text style={[styles.rowLabel, { color: colors.text }]}>
              Voice conversations
            </Text>
            <Switch
              value={voiceEnabled}
              onValueChange={setVoiceEnabled}
              trackColor={{
                false: colors.switchTrackOff,
                true: colors.accent,
              }}
              thumbColor={colors.switchThumb}
            />
          </View>
          <View
            style={[
              styles.row,
              {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: colors.border,
              },
            ]}
          >
            <Text style={[styles.rowLabel, { color: colors.text }]}>
              Microphone input
            </Text>
            <Text style={[styles.rowValue, { color: colors.textSecondary }]}>
              System default
            </Text>
          </View>
          <Pressable
            onPress={() => setLanguagePickerVisible(true)}
            style={({ pressed }) => [
              styles.row,
              {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: colors.border,
                backgroundColor: pressed ? colors.card : colors.cardElevated,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Select voice language"
          >
            <Text style={[styles.rowLabel, { color: colors.text }]}>
              Voice language
            </Text>
            <View style={styles.pickerValueRow}>
              <Text style={[styles.rowValue, { color: colors.textSecondary }]}>
                {voiceLanguageLabel}
              </Text>
              <Ionicons
                name="chevron-forward"
                size={16}
                color={colors.textTertiary}
              />
            </View>
          </Pressable>
          <View style={styles.apiKeyBlock}>
            <View style={styles.apiKeyHeader}>
              <Text style={[styles.rowLabel, { color: colors.text }]}>
                Gemini API key
              </Text>
              <Text style={[styles.apiKeyStatus, { color: colors.textSecondary }]}>
                {keyStatus ?? (geminiApiKey ? 'Saved' : 'Not set')}
              </Text>
            </View>
            <View style={styles.apiKeyInputRow}>
              <TextInput
                value={keyDraft}
                onChangeText={setKeyDraft}
                placeholder="Paste Gemini API key"
                placeholderTextColor={colors.textSecondary}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.apiKeyInput,
                  {
                    color: colors.text,
                    backgroundColor: colors.inputBackground,
                    borderColor: colors.border,
                  },
                ]}
              />
              <Pressable
                onPress={() => void handleSaveKey()}
                style={({ pressed }) => [
                  styles.apiKeyButton,
                  {
                    backgroundColor: colors.accent,
                    opacity: pressed ? 0.75 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.apiKeyButtonText,
                    { color: colors.userBubbleText },
                  ]}
                >
                  Save
                </Text>
              </Pressable>
              {geminiApiKey.length > 0 && (
                <Pressable
                  onPress={() => void handleClearKey()}
                  style={({ pressed }) => [
                    styles.apiKeyClearButton,
                    {
                      backgroundColor: colors.destructiveSoft,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.apiKeyButtonText,
                      { color: colors.destructive },
                    ]}
                  >
                    Clear
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
        </View>

        {/* SKILLS */}
        <Text style={[styles.sectionHeader, { color: colors.textSecondary }]}>
          SKILLS
        </Text>
        <View
          style={[
            styles.card,
            {
              backgroundColor: colors.cardElevated,
              borderColor: colors.border,
            },
          ]}
        >
          {SKILLS_LIST.map((skill, index) => {
            const isLast = index === SKILLS_LIST.length - 1;
            return (
              <View
                key={skill.id}
                style={[
                  styles.skillRow,
                  !isLast && {
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: colors.border,
                  },
                ]}
              >
                <View
                  style={[
                    styles.skillIconBadge,
                    { backgroundColor: colors.accentSoft },
                  ]}
                >
                  <Ionicons
                    name={skill.icon}
                    size={18}
                    color={colors.accent}
                  />
                </View>
                <View style={styles.skillText}>
                  <Text style={[styles.rowLabel, { color: colors.text }]}>
                    {skill.name}
                  </Text>
                  <Text
                    style={[
                      styles.skillDescription,
                      { color: colors.textSecondary },
                    ]}
                  >
                    {skill.description}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>

        {/* ABOUT */}
        <Text style={[styles.sectionHeader, { color: colors.textSecondary }]}>
          ABOUT
        </Text>
        <View
          style={[
            styles.card,
            {
              backgroundColor: colors.cardElevated,
              borderColor: colors.border,
            },
          ]}
        >
          <View
            style={[
              styles.row,
              {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: colors.border,
              },
            ]}
          >
            <Text style={[styles.rowLabel, { color: colors.text }]}>
              Overwork AI
            </Text>
            <Text style={[styles.rowValue, { color: colors.textSecondary }]}>
              iOS UI
            </Text>
          </View>
          <View style={styles.row}>
            <Text style={[styles.rowLabel, { color: colors.text }]}>
              Version
            </Text>
            <Text style={[styles.rowValue, { color: colors.textSecondary }]}>
              0.1.0 (UI preview)
            </Text>
          </View>
        </View>

        <Text style={[styles.footerNote, { color: colors.textSecondary }]}>
          UI preview build — no backend connected
        </Text>
      </ScrollView>

      <Modal
        visible={languagePickerVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setLanguagePickerVisible(false)}
      >
        <SafeAreaView
          style={[
            styles.modalContainer,
            { backgroundColor: colors.groupedBackground },
          ]}
        >
          <View
            style={[
              styles.modalHeader,
              { borderBottomColor: colors.border },
            ]}
          >
            <Text style={[styles.modalTitle, { color: colors.text }]}>
              Voice language
            </Text>
            <Pressable
              onPress={() => setLanguagePickerVisible(false)}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Done"
            >
              <Text style={[styles.modalDone, { color: colors.accent }]}>
                Done
              </Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={styles.modalScrollContent}>
            <View
              style={[
                styles.card,
                {
                  backgroundColor: colors.cardElevated,
                  borderColor: colors.border,
                },
              ]}
            >
              {VOICE_LANGUAGE_OPTIONS.map((option, index) => {
                const isSelected = voiceLanguage === option.code;
                const isLast = index === VOICE_LANGUAGE_OPTIONS.length - 1;
                return (
                  <Pressable
                    key={option.code}
                    onPress={() => void handleSelectLanguage(option.code)}
                    style={({ pressed }) => [
                      styles.row,
                      !isLast && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: colors.border,
                      },
                      {
                        backgroundColor: pressed
                          ? colors.card
                          : colors.cardElevated,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                  >
                    <Text style={[styles.rowLabel, { color: colors.text }]}>
                      {option.label}
                    </Text>
                    {isSelected && (
                      <Ionicons
                        name="checkmark"
                        size={20}
                        color={colors.accent}
                      />
                    )}
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 36,
  },
  largeTitle: {
    fontSize: 34,
    fontWeight: '700',
    letterSpacing: -0.5,
    marginBottom: 18,
    paddingHorizontal: 4,
  },
  sectionHeader: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.6,
    marginTop: 18,
    marginBottom: 8,
    paddingHorizontal: 12,
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    minHeight: 50,
    paddingVertical: 12,
  },
  themeRow: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  rowLabel: {
    fontSize: 16,
    fontWeight: '400',
  },
  rowValue: {
    fontSize: 15,
  },
  pickerValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  modalContainer: {
    flex: 1,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  modalDone: {
    fontSize: 16,
    fontWeight: '600',
  },
  modalScrollContent: {
    paddingHorizontal: 16,
    paddingVertical: 20,
  },
  segmentedControl: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 3,
  },
  segment: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 7,
    borderRadius: 8,
  },
  segmentText: {
    fontSize: 14,
  },
  skillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  skillIconBadge: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  skillText: {
    flex: 1,
    gap: 2,
  },
  skillDescription: {
    fontSize: 13,
  },
  apiKeyBlock: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 10,
  },
  apiKeyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  apiKeyStatus: {
    fontSize: 13,
  },
  apiKeyInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  apiKeyInput: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  apiKeyButton: {
    height: 38,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  apiKeyClearButton: {
    height: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  apiKeyButtonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  footerNote: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 18,
  },
});
