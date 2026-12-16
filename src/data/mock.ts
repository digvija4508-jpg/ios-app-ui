// Placeholder UI data only — no backend connected. Replace with the real API when it exists.

export type MessageSender = 'user' | 'assistant';

export interface ChatMessage {
  id: string;
  sender: MessageSender;
  text: string;
  timestamp: string;
}

export interface ChatThread {
  id: string;
  title: string;
  preview: string;
  time: string;
  messages: ChatMessage[];
}

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  icon: 'globe-outline' | 'document-text-outline' | 'time-outline';
}

export const SUGGESTION_CHIPS: string[] = [
  'Plan my day',
  'Take a note',
  'What time is it?',
];

export const SKILLS_LIST: SkillItem[] = [
  {
    id: 'open_app_or_website',
    name: 'Open apps & websites',
    description: 'Open any app or website for you',
    icon: 'globe-outline',
  },
  {
    id: 'take_note',
    name: 'Take a note',
    description: 'Save quick notes',
    icon: 'document-text-outline',
  },
  {
    id: 'get_time_and_date',
    name: 'Date & time',
    description: 'Tell you the date and time',
    icon: 'time-outline',
  },
];

export const MOCK_CHATS: ChatThread[] = [
  {
    id: 'chat-1',
    title: 'Plan my day',
    preview: 'Here is a focused schedule for your morning and afternoon.',
    time: '9:41 AM',
    messages: [
      {
        id: 'm-101',
        sender: 'user',
        text: 'Plan my day — I have a product review at 11 AM and need 2 hours for UI polish.',
        timestamp: '9:39 AM',
      },
      {
        id: 'm-102',
        sender: 'assistant',
        text: 'Here is a focused schedule for your morning and afternoon:\n\n• 9:45 – 10:50 AM: Deep work on UI polish\n• 11:00 – 11:45 AM: Product review\n• 1:00 – 2:15 PM: Wrap up remaining UI polish',
        timestamp: '9:40 AM',
      },
      {
        id: 'm-103',
        sender: 'user',
        text: 'Looks great, thanks!',
        timestamp: '9:41 AM',
      },
      {
        id: 'm-104',
        sender: 'assistant',
        text: 'Anytime. Let me know if you want me to save this as a note.',
        timestamp: '9:41 AM',
      },
    ],
  },
  {
    id: 'chat-2',
    title: 'Summarise this article',
    preview: 'Three key takeaways from the design systems post.',
    time: '9:15 AM',
    messages: [
      {
        id: 'm-201',
        sender: 'user',
        text: 'Can you summarise the key points of that iOS typography article?',
        timestamp: '9:14 AM',
      },
      {
        id: 'm-202',
        sender: 'assistant',
        text: 'Three key takeaways from the post:\n1. Rely on Dynamic Type and system weights for hierarchy.\n2. Keep body copy high-contrast and generously spaced.\n3. Use large titles to anchor top-level navigation.',
        timestamp: '9:15 AM',
      },
    ],
  },
  {
    id: 'chat-3',
    title: 'Take a note for tomorrow',
    preview: 'Saved note: "Test iOS dark mode contrast on iPhone".',
    time: 'Yesterday',
    messages: [
      {
        id: 'm-301',
        sender: 'user',
        text: 'Take a note for tomorrow: Test iOS dark mode contrast on iPhone.',
        timestamp: 'Yesterday, 6:12 PM',
      },
      {
        id: 'm-302',
        sender: 'assistant',
        text: 'Saved note: "Test iOS dark mode contrast on iPhone".',
        timestamp: 'Yesterday, 6:12 PM',
      },
    ],
  },
  {
    id: 'chat-4',
    title: 'Open Figma and Linear',
    preview: 'Placeholder preview: ready to open apps when connected.',
    time: 'Yesterday',
    messages: [
      {
        id: 'm-401',
        sender: 'user',
        text: 'Open Figma and Linear for the sprint kickoff.',
        timestamp: 'Yesterday, 2:05 PM',
      },
      {
        id: 'm-402',
        sender: 'assistant',
        text: 'Placeholder preview: when connected to the Overwork backend, I can launch Figma and Linear for you.',
        timestamp: 'Yesterday, 2:05 PM',
      },
    ],
  },
  {
    id: 'chat-5',
    title: 'What time is it in Tokyo?',
    preview: 'Tokyo is 3 hours ahead of your local time.',
    time: 'Yesterday',
    messages: [
      {
        id: 'm-501',
        sender: 'user',
        text: 'What time is it in Tokyo right now?',
        timestamp: 'Yesterday, 10:30 AM',
      },
      {
        id: 'm-502',
        sender: 'assistant',
        text: 'Tokyo (JST, UTC+9) is 3 hours ahead of your local time.',
        timestamp: 'Yesterday, 10:30 AM',
      },
    ],
  },
  {
    id: 'chat-6',
    title: 'Draft message for team standup',
    preview: 'Short update covering navigation, theme, and voice UI.',
    time: 'Mon',
    messages: [
      {
        id: 'm-601',
        sender: 'user',
        text: 'Help me draft a quick standup update for the iOS UI.',
        timestamp: 'Mon, 9:02 AM',
      },
      {
        id: 'm-602',
        sender: 'assistant',
        text: 'Yesterday: Set up Expo Router tabs and theme tokens.\nToday: Polishing the chat composer and voice listening screen.\nBlockers: None.',
        timestamp: 'Mon, 9:02 AM',
      },
    ],
  },
  {
    id: 'chat-7',
    title: 'Quick grocery list',
    preview: 'Saved 5 items to your notes.',
    time: 'Sun',
    messages: [
      {
        id: 'm-701',
        sender: 'user',
        text: 'Take a note: coffee beans, oat milk, sourdough, avocados, berries.',
        timestamp: 'Sun, 4:40 PM',
      },
      {
        id: 'm-702',
        sender: 'assistant',
        text: 'Saved 5 items to your notes: coffee beans, oat milk, sourdough, avocados, and berries.',
        timestamp: 'Sun, 4:40 PM',
      },
    ],
  },
  {
    id: 'chat-8',
    title: 'Keyboard shortcuts recap',
    preview: 'Common shortcuts for faster desktop workflows.',
    time: 'Dec 11',
    messages: [
      {
        id: 'm-801',
        sender: 'user',
        text: 'Give me 3 shortcuts to speed up switching windows.',
        timestamp: 'Dec 11, 11:20 AM',
      },
      {
        id: 'm-802',
        sender: 'assistant',
        text: '• Cmd + Tab: Switch apps\n• Cmd + `: Cycle windows in the same app\n• Cmd + Space: Open Spotlight search',
        timestamp: 'Dec 11, 11:20 AM',
      },
    ],
  },
];

export function getPlaceholderReply(userText: string): string {
  const normalized = userText.toLowerCase();
  if (normalized.includes('plan')) {
    return 'Placeholder reply: Here is a quick 3-block plan for your day — morning focus, midday check-in, and afternoon wrap-up.';
  }
  if (normalized.includes('note')) {
    return 'Placeholder reply: Note preview captured. Connect the Overwork backend to persist notes.';
  }
  if (normalized.includes('time') || normalized.includes('date')) {
    const now = new Date();
    return `Placeholder reply: Your device clock shows ${now.toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    })} on ${now.toLocaleDateString([], {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    })}.`;
  }
  return 'Placeholder reply: This is a UI preview response. Connect the Overwork backend to enable live AI replies.';
}
