import { fetch as expoFetch } from 'expo/fetch';
import type { ChatMessage } from '../data/mock';
import { utf8BytesToString } from './audioUtils';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const SYSTEM_INSTRUCTION =
  'You are Overwork AI, a helpful assistant inside the Overwork app. Reply in the same language the user wrote in. Keep replies short and useful unless the user asks for detail.';

const LIST_MODELS_TIMEOUT_MS = 15000;
const GENERATE_TIMEOUT_MS = 45000;

const INVALID_KEY_ERROR = 'Invalid Gemini API key. Check your key in Settings.';
const QUOTA_ERROR = 'Gemini API quota exceeded. Please try again later.';
const TIMEOUT_ERROR =
  'Reply is taking too long. Check your connection and try again.';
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

function isKnownFriendlyError(err: unknown): err is Error {
  if (!(err instanceof Error)) return false;
  return (
    err.message === INVALID_KEY_ERROR ||
    err.message === QUOTA_ERROR ||
    err.message === TIMEOUT_ERROR ||
    err.message === MODEL_UNAVAILABLE_ERROR
  );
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

function createTimeoutController(timeoutMs: number): {
  controller: AbortController;
  didTimeout: () => boolean;
  clear: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    controller,
    didTimeout: () => timedOut,
    clear: () => clearTimeout(timer),
  };
}

async function discoverTextModel(
  apiKey: string,
  excludeModel = ''
): Promise<string> {
  if (cachedModelName && cachedForApiKey === apiKey && !excludeModel) {
    return cachedModelName;
  }

  const timeout = createTimeoutController(LIST_MODELS_TIMEOUT_MS);
  let response: Awaited<ReturnType<typeof expoFetch>>;
  try {
    response = await expoFetch(`${API_BASE}?key=${encodeURIComponent(apiKey)}`, {
      signal: timeout.controller.signal,
    });
  } catch {
    timeout.clear();
    if (timeout.didTimeout()) {
      throw new Error(TIMEOUT_ERROR);
    }
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  }

  if (!response.ok) {
    timeout.clear();
    throw mapHttpError(response.status);
  }

  let data: ListModelsResponse = {};
  try {
    data = (await response.json()) as ListModelsResponse;
  } catch {
    timeout.clear();
    if (timeout.didTimeout()) {
      throw new Error(TIMEOUT_ERROR);
    }
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  }
  timeout.clear();

  const eligible = (data.models ?? [])
    .filter(
      (m) =>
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

  const chatEligible = eligible.filter(
    (name) => !isSpecializedNonChatModel(name.toLowerCase())
  );
  const byNewest = (a: string, b: string) =>
    extractVersionScore(b) - extractVersionScore(a);

  // Speed-first order: lite models -> flash models -> any other eligible model (newest first in each group)
  const liteModels = chatEligible
    .filter((name) => name.toLowerCase().includes('lite'))
    .sort(byNewest);
  const flashModels = chatEligible
    .filter((name) => name.toLowerCase().includes('flash'))
    .sort(byNewest);
  const otherChatModels = [...chatEligible].sort(byNewest);
  const fallbackModels = [...eligible].sort(byNewest);

  const chosen =
    liteModels[0] ?? flashModels[0] ?? otherChatModels[0] ?? fallbackModels[0];

  cachedModelName = chosen;
  cachedForApiKey = apiKey;
  return chosen;
}

export async function warmUpTextModel(apiKey: string): Promise<void> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) return;
  try {
    await discoverTextModel(trimmedKey);
  } catch {
    // Silent warm-up: never surface errors at startup
  }
}

function buildRequestBody(
  model: string,
  history: HistoryItem[],
  userText: string,
  includeThinkingConfig: boolean
): string {
  const recentHistory = history.slice(-20).map((msg) => ({
    role: msg.sender === 'user' ? 'user' : 'model',
    parts: [{ text: msg.text }],
  }));

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: 1024,
  };
  if (includeThinkingConfig && model.toLowerCase().includes('flash')) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  return JSON.stringify({
    systemInstruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }],
    },
    contents: [
      ...recentHistory,
      { role: 'user', parts: [{ text: userText }] },
    ],
    generationConfig,
  });
}

function extractTextFromResponse(data: GeminiResponse): string {
  return (data.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text ?? '')
    .join('');
}

async function postGenerate(
  model: string,
  apiKey: string,
  body: string,
  streaming: boolean,
  signal: AbortSignal
): Promise<Awaited<ReturnType<typeof expoFetch>>> {
  const endpoint = streaming
    ? `${API_BASE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`
    : `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  return expoFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal,
  });
}

async function consumeSseStream(
  response: Awaited<ReturnType<typeof expoFetch>>,
  onChunk?: (partialText: string) => void
): Promise<string> {
  let accumulated = '';
  let lineBuffer = '';

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    try {
      const parsed = JSON.parse(payload) as GeminiResponse;
      const piece = extractTextFromResponse(parsed);
      if (piece) {
        accumulated += piece;
        onChunk?.(accumulated);
      }
    } catch {
      // Ignore malformed SSE fragments
    }
  };

  const reader = response.body?.getReader?.();
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          lineBuffer += utf8BytesToString(value);
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop() ?? '';
          for (const line of lines) {
            processLine(line);
          }
        }
      }
      if (lineBuffer.trim()) {
        processLine(lineBuffer);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors
      }
    }
    return accumulated.trim();
  }

  // Fallback if body reader is unavailable on the platform
  const fullText = await response.text();
  for (const line of fullText.split('\n')) {
    processLine(line);
  }
  return accumulated.trim();
}

export async function sendTextMessage(
  apiKey: string,
  history: HistoryItem[],
  userText: string,
  onChunk?: (partialText: string) => void
): Promise<string> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error('Add your Gemini API key in Settings to enable AI replies.');
  }

  let model = await discoverTextModel(trimmedKey);
  const timeout = createTimeoutController(GENERATE_TIMEOUT_MS);

  try {
    let useThinkingConfig = model.toLowerCase().includes('flash');
    let body = buildRequestBody(model, history, userText, useThinkingConfig);

    // 1. Try streaming endpoint first
    let streaming = true;
    let response = await postGenerate(
      model,
      trimmedKey,
      body,
      true,
      timeout.controller.signal
    );

    // Retry once without thinkingConfig if 400
    if (response.status === 400 && useThinkingConfig) {
      useThinkingConfig = false;
      body = buildRequestBody(model, history, userText, false);
      response = await postGenerate(
        model,
        trimmedKey,
        body,
        true,
        timeout.controller.signal
      );
    }

    // Re-discover once if model returned 404
    if (response.status === 404) {
      cachedModelName = '';
      model = await discoverTextModel(trimmedKey, model);
      useThinkingConfig = model.toLowerCase().includes('flash');
      body = buildRequestBody(model, history, userText, useThinkingConfig);
      response = await postGenerate(
        model,
        trimmedKey,
        body,
        true,
        timeout.controller.signal
      );

      if (response.status === 400 && useThinkingConfig) {
        useThinkingConfig = false;
        body = buildRequestBody(model, history, userText, false);
        response = await postGenerate(
          model,
          trimmedKey,
          body,
          true,
          timeout.controller.signal
        );
      }
    }

    // Fall back once to non-streaming :generateContent if stream endpoint returned 404 or 400
    if (response.status === 404 || response.status === 400) {
      streaming = false;
      response = await postGenerate(
        model,
        trimmedKey,
        body,
        false,
        timeout.controller.signal
      );
      if (response.status === 400 && useThinkingConfig) {
        useThinkingConfig = false;
        body = buildRequestBody(model, history, userText, false);
        response = await postGenerate(
          model,
          trimmedKey,
          body,
          false,
          timeout.controller.signal
        );
      }
    }

    if (!response.ok) {
      throw mapHttpError(response.status);
    }

    let replyText = '';
    if (streaming) {
      replyText = await consumeSseStream(response, onChunk);
    } else {
      const data = (await response.json()) as GeminiResponse;
      replyText = extractTextFromResponse(data).trim();
      if (replyText) {
        onChunk?.(replyText);
      }
    }

    if (!replyText) {
      throw new Error('Gemini returned an empty reply. Please try again.');
    }

    return replyText;
  } catch (err) {
    if (timeout.didTimeout()) {
      throw new Error(TIMEOUT_ERROR);
    }
    if (
      isKnownFriendlyError(err) ||
      (err instanceof Error &&
        err.message === 'Gemini returned an empty reply. Please try again.')
    ) {
      throw err;
    }
    throw new Error(MODEL_UNAVAILABLE_ERROR);
  } finally {
    timeout.clear();
  }
}
