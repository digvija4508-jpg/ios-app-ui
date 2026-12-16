export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export interface ThemeColors {
  background: string;
  groupedBackground: string;
  card: string;
  cardElevated: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
  accent: string;
  accentSoft: string;
  userBubble: string;
  userBubbleText: string;
  assistantBubble: string;
  assistantBubbleText: string;
  border: string;
  inputBackground: string;
  tabBarBackground: string;
  tabBarInactive: string;
  destructive: string;
  destructiveSoft: string;
  segmentedBackground: string;
  segmentedActive: string;
  switchTrackOff: string;
  switchThumb: string;
  chipBackground: string;
  chipBorder: string;
}

export const lightTheme: ThemeColors = {
  background: '#FFFFFF',
  groupedBackground: '#F2F2F7',
  card: '#F2F2F7',
  cardElevated: '#FFFFFF',
  text: '#111111',
  textSecondary: '#6E6E73',
  textTertiary: '#AEAEB2',
  accent: '#007AFF',
  accentSoft: 'rgba(0, 122, 255, 0.12)',
  userBubble: '#007AFF',
  userBubbleText: '#FFFFFF',
  assistantBubble: '#E9E9EB',
  assistantBubbleText: '#111111',
  border: '#E5E5EA',
  inputBackground: '#F2F2F7',
  tabBarBackground: '#FFFFFF',
  tabBarInactive: '#8E8E93',
  destructive: '#FF3B30',
  destructiveSoft: 'rgba(255, 59, 48, 0.12)',
  segmentedBackground: '#E5E5EA',
  segmentedActive: '#FFFFFF',
  switchTrackOff: '#E5E5EA',
  switchThumb: '#FFFFFF',
  chipBackground: '#F2F2F7',
  chipBorder: '#E5E5EA',
};

export const darkTheme: ThemeColors = {
  background: '#000000',
  groupedBackground: '#000000',
  card: '#1C1C1E',
  cardElevated: '#1C1C1E',
  text: '#FFFFFF',
  textSecondary: '#8E8E93',
  textTertiary: '#636366',
  accent: '#007AFF',
  accentSoft: 'rgba(0, 122, 255, 0.22)',
  userBubble: '#007AFF',
  userBubbleText: '#FFFFFF',
  assistantBubble: '#262629',
  assistantBubbleText: '#FFFFFF',
  border: '#2C2C2E',
  inputBackground: '#1C1C1E',
  tabBarBackground: '#000000',
  tabBarInactive: '#8E8E93',
  destructive: '#FF453A',
  destructiveSoft: 'rgba(255, 69, 58, 0.18)',
  segmentedBackground: '#2C2C2E',
  segmentedActive: '#636366',
  switchTrackOff: '#39393D',
  switchThumb: '#FFFFFF',
  chipBackground: '#1C1C1E',
  chipBorder: '#2C2C2E',
};

export const themes: Record<ResolvedTheme, ThemeColors> = {
  light: lightTheme,
  dark: darkTheme,
};
