import type { ChatMessage } from '../data/mock';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const SYSTEM_INSTRUCTION =
  'You are Overwork AI, a helpful assistant inside the Overwork app. Reply in the same language the user wrote in. Keep replies short and useful unless the user asks for detail.';

const INVALID_KEY_ERROR = 'Invalid Gemini API key. Check your key in Settings.';
const QUOTA_ERROR = 'Gemini API quota exceeded. Please try again later.';
const MODEL_UNAVAILABLE_ERROR =
  'No text model is available for this API key right now. Check the key in Settings or create a new key in Google AI Studio.';

type HistoryItem = Pick<ChatMessage, 'sender' | 'text'>;

interface ListedModel {
  name?: string;
  supportedGenerationMethods?: string[];
}

interface ListModelsResponse {
  models?: ListedModel[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
}

let cachedModelName = '';
let cachedForApiKey = '';

function mapHttpError(status: number): Error {
  if (status === 401 || status === 403) {
    return new Error(INVALID_KEY_ERROR);
  }
  if (status === 429) {
    return new Error(QUOTA_ERROR);
  }
  return new Error(MODEL_UNAVAILABLE_ERROR);
}

function extractVersionScore(name: string): number {
  const match = /(\d+(?:\.\d+)?)/.exec(name);
  return match ? Number(match[1]) : 0;
}

function isSpecializedNonChatModel(lowerName: string): boolean {
  return (
    lowerName.includes('image') ||
    lowerName.includes('tts') ||
    lowerName.includes('audio') ||
    lowerName.includes('embedding') ||
    lowerName.includes('robotics') ||
    lowerName.includes('computer-use')
  );
}

async function discoverTextModel(
  apiKey: string,
  excludeModel = ''
): Promise<string> {
  if (cachedModelName && cachedForApiKey === apiKey && !excludeModel) {
    return cachedModelName;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}?key=${encodeURIComponent(apiKey)}`);
  } catch {
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  }

  if (!response.ok) {
    throw mapHttpError(response.status);
  }

  let data: ListModelsResponse = {};
  try {
    data = (await response.json()) as ListModelsResponse;
  } catch {
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  }

  const eligible = (data.models ?? [])
    .filter((m) =>
      Array.isArray(m.supportedGenerationMethods) &&
      m.supportedGenerationMethods.includes('generateContent') &&
      typeof m.name === 'string' &&
      m.name.trim().length > 0
    )
    .map((m) => m.name!.trim().replace(/^models\//, ''))
    .filter((name) => name !== excludeModel);

  if (eligible.length === 0) {
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  }

  // Prefer general-purpose flash models (newest version first), then any flash model, then first eligible
  const flashChatModels = eligible
    .filter((name) => {
      const lower = name.toLowerCase();
      return lower.includes('flash') && !isSpecializedNonChatModel(lower);
    })
    .sort((a, b) => extractVersionScore(b) - extractVersionScore(a));

  const anyFlashModel = eligible.find((name) =>
    name.toLowerCase().includes('flash')
  );

  const chosen = flashChatModels[0] ?? anyFlashModel ?? eligible[0];
  cachedModelName = chosen;
  cachedForApiKey = apiKey;
  return chosen;
}

async function callGenerateContent(
  model: string,
  apiKey: string,
  body: string
): Promise<Response> {
  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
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

  let model = await discoverTextModel(trimmedKey);
  let response: Response;

  try {
    response = await callGenerateContent(model, trimmedKey, body);
    if (response.status === 404) {
      cachedModelName = '';
      model = await discoverTextModel(trimmedKey, model);
      response = await callGenerateContent(model, trimmedKey, body);
    }
  } catch (err) {
    if (err instanceof Error && err.message === INVALID_KEY_ERROR) throw err;
    if (err instanceof Error && err.message === QUOTA_ERROR) throw err;
    if (err instanceof Error && err.message === MODEL_UNAVAILABLE_ERROR) {
      throw err;
    }
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  }

  if (!response.ok) {
    throw mapHttpError(response.status);
  }

  let data: GeminiResponse = {};
  try {
    data = (await response.json()) as GeminiResponse;
  } catch {
    throw new Error(MODEL_UNAVAILABLE_ERROR);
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
