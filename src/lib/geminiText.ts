import type { ChatMessage } from '../data/mock';

const PRIMARY_MODEL = 'gemini-2.0-flash';
const FALLBACK_MODEL = 'gemini-1.5-flash';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const SYSTEM_INSTRUCTION =
  'You are Overwork AI, a helpful assistant inside the Overwork app. Reply in the same language the user wrote in. Keep replies short and useful unless the user asks for detail.';

type HistoryItem = Pick<ChatMessage, 'sender' | 'text'>;

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  error?: {
    message?: string;
  };
}

async function callModel(
  model: string,
  apiKey: string,
  body: string
): Promise<Response> {
  const url = `${API_BASE}/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

export async function sendTextMessage(
  apiKey: string,
  history: HistoryItem[],
  userText: string
): Promise<string> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error('Add your Gemini API key in Settings to enable AI replies.');
  }

  const recentHistory = history.slice(-20).map((msg) => ({
    role: msg.sender === 'user' ? 'user' : 'model',
    parts: [{ text: msg.text }],
  }));

  const body = JSON.stringify({
    systemInstruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }],
    },
    contents: [
      ...recentHistory,
      { role: 'user', parts: [{ text: userText }] },
    ],
  });

  let response: Response;
  try {
    response = await callModel(PRIMARY_MODEL, trimmedKey, body);
    if (response.status === 404) {
      response = await callModel(FALLBACK_MODEL, trimmedKey, body);
    }
  } catch {
    throw new Error(
      'Could not reach Gemini. Check your API key in Settings and your connection.'
    );
  }

  let data: GeminiResponse = {};
  try {
    data = (await response.json()) as GeminiResponse;
  } catch {
    // Non-JSON error body handled below
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Invalid Gemini API key. Check your key in Settings.');
    }
    if (response.status === 429) {
      throw new Error('Gemini API quota exceeded. Please try again later.');
    }
    const apiMsg = data.error?.message?.trim();
    throw new Error(
      apiMsg ||
        'Could not reach Gemini. Check your API key in Settings and your connection.'
    );
  }

  const replyText = (data.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text ?? '')
    .join('')
    .trim();

  if (!replyText) {
    throw new Error('Gemini returned an empty reply. Please try again.');
  }

  return replyText;
}
