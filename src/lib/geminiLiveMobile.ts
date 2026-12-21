import { File, Paths } from 'expo-file-system';
import { Linking, Platform } from 'react-native';
import {
  DEFAULT_VOICE_LANGUAGE,
  getVoiceLanguageLabel,
} from './apiKeyStore';
import {
  base64ToUint8Array,
  parseSampleRateFromMimeType,
  uint8ArrayToBase64,
  utf8BytesToString,
} from './audioUtils';

// Mirrored from nahiyandev/Conversation (src/lib/geminiLive.ts & src/lib/tools.ts)
export const LIVE_MODEL = 'models/gemini-4-live';
const FALLBACK_LIVE_MODEL = 'models/gemini-3.8-live';

// Clear multilingual Gemini Live voice
export const GEMINI_VOICE_NAME = 'Aoede';

const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent';

const CONNECT_TIMEOUT_MS = 12000;

function buildSystemInstruction(languageCode: string): string {
  const isSpecificLanguage =
    Boolean(languageCode) && languageCode !== DEFAULT_VOICE_LANGUAGE;
  const languageHint = isSpecificLanguage
    ? ` The user selected ${getVoiceLanguageLabel(languageCode)} (${languageCode}) in Settings — prioritize understanding and replying in that language.`
    : '';

  return [
    'You are Overwork AI, a helpful real-time voice assistant.',
    'The user can speak any language — Bengali, English, Hindi, Tamil, Spanish, or any other. Always reply in exactly the same language the user just spoke. Never reply in a different language than the one the user spoke. If you are unsure of a word, ask in the user\'s language.' +
      languageHint,
    'Answer spoken questions immediately with voice, without calling any tool first.',
    'Call open_app_or_website, take_note, or get_time_and_date ONLY when the user asks to open an app or website, save a note, or check the time or date.',
    'Use open_app_or_website when the user asks to open a website or application, and confirm what was opened in the user\'s language.',
    'Use take_note when the user asks to take or save a note, and confirm that the note was saved in the user\'s language.',
    'Use get_time_and_date when the user asks for the current time or date, and say the result in the user\'s language.',
    'Keep spoken replies short: 1-3 sentences unless the user asks for detail.',
  ].join(' ');
}

const MOBILE_FUNCTION_DECLARATIONS = [
  {
    name: 'open_app_or_website',
    description:
      'Open a website URL or app link when the user asks (for example "open YouTube" or "open example.com").',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: {
          type: 'STRING',
          description: 'The website URL, domain, or app name to open.',
        },
      },
      required: ['target'],
    },
  },
  {
    name: 'take_note',
    description:
      'Save a spoken note with a timestamp when the user asks to take or save a note.',
    parameters: {
      type: 'OBJECT',
      properties: {
        content: {
          type: 'STRING',
          description: 'The text content of the note to save.',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'get_time_and_date',
    description:
      'Return the current local time, date, weekday, and timezone when the user asks what time or date it is.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
];

export interface GeminiLiveStreamCallbacks {
  onReady: (model: string) => void;
  onAudioChunk: (pcmBytes: Uint8Array, sampleRate: number) => void;
  onUserTranscript: (text: string) => void;
  onModelTranscript: (text: string) => void;
  onTurnComplete: () => void;
  onInterrupted: () => void;
  onError: (message: string) => void;
  onClose: () => void;
}

interface ToolCallItem {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

async function decodeWsData(data: unknown): Promise<string> {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return utf8BytesToString(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return utf8BytesToString(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
  }
  if (data && typeof data === 'object') {
    const maybeBlob = data as {
      text?: () => Promise<string>;
      arrayBuffer?: () => Promise<ArrayBuffer>;
    };
    if (typeof maybeBlob.text === 'function') {
      return await maybeBlob.text();
    }
    if (typeof maybeBlob.arrayBuffer === 'function') {
      const buf = await maybeBlob.arrayBuffer();
      return utf8BytesToString(new Uint8Array(buf));
    }
    if (typeof FileReader !== 'undefined') {
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () =>
          resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () =>
          reject(new Error('Failed to read binary WebSocket message.'));
        reader.readAsText(data as Blob);
      });
    }
  }
  return '';
}

async function executeMobileTool(
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (name === 'get_time_and_date') {
    const now = new Date();
    return {
      status: 'ok',
      time: now.toLocaleTimeString(),
      date: now.toLocaleDateString(),
      weekday: now.toLocaleDateString([], { weekday: 'long' }),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  if (name === 'take_note') {
    const content = typeof args.content === 'string' ? args.content : '';
    const savedAt = new Date().toISOString();
    const entry = { content, savedAt };

    try {
      if (Platform.OS === 'web') {
        const raw = window.localStorage.getItem('overwork_saved_notes');
        let notes: Array<{ content: string; savedAt: string }> = [];
        if (raw) {
          try {
            const parsed: unknown = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              notes = parsed as Array<{ content: string; savedAt: string }>;
            }
          } catch {
            notes = [];
          }
        }
        notes.push(entry);
        window.localStorage.setItem('overwork_saved_notes', JSON.stringify(notes));
      } else {
        const notesFile = new File(Paths.document, 'overwork-notes.json');
        let notes: Array<{ content: string; savedAt: string }> = [];
        if (notesFile.exists) {
          try {
            const parsed: unknown = JSON.parse(await notesFile.text());
            if (Array.isArray(parsed)) {
              notes = parsed as Array<{ content: string; savedAt: string }>;
            }
          } catch {
            notes = [];
          }
        }
        notes.push(entry);
        await notesFile.write(JSON.stringify(notes));
      }
    } catch {
      // Ignore file errors so the voice turn still completes cleanly
    }

    return {
      status: 'saved',
      content,
      savedAt,
    };
  }

  if (name === 'open_app_or_website') {
    const rawTarget =
      typeof args.target === 'string' ? args.target.trim() : '';
    if (!rawTarget) {
      return { status: 'error', error: 'No target provided' };
    }
    const url = /^https?:\/\//i.test(rawTarget)
      ? rawTarget
      : rawTarget.includes('.')
      ? `https://${rawTarget}`
      : `https://www.google.com/search?q=${encodeURIComponent(rawTarget)}`;

    try {
      const canOpen = await Linking.canOpenURL(url);
      if (canOpen) {
        await Linking.openURL(url);
        return { status: 'opened', target: url };
      }
      return { status: 'error', error: `Cannot open ${url}` };
    } catch (err) {
      return {
        status: 'error',
        error: err instanceof Error ? err.message : 'Failed to open URL',
      };
    }
  }

  return { status: 'error', error: `Unknown tool: ${name}` };
}

function formatLiveError(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes('api key') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('permission denied')
  ) {
    return 'Invalid or unauthorized Gemini API key. Check your key in Settings.';
  }
  if (lower.includes('quota') || lower.includes('429')) {
    return 'Gemini API quota exceeded. Please try again later.';
  }
  return raw || 'Gemini Live connection error.';
}

export class GeminiLiveStreamingClient {
  private ws: WebSocket | null = null;
  private ready = false;
  private intentionallyClosed = false;
  private callbacks: GeminiLiveStreamCallbacks | null = null;

  isReady(): boolean {
    return (
      this.ready &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    );
  }

  close(): void {
    this.intentionallyClosed = true;
    this.ready = false;
    this.callbacks = null;
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  async connect(
    apiKey: string,
    languageCode: string,
    callbacks: GeminiLiveStreamCallbacks
  ): Promise<void> {
    const trimmedKey = apiKey.trim();
    const selectedLang = languageCode.trim() || DEFAULT_VOICE_LANGUAGE;
    const explicitLangCode =
      selectedLang === DEFAULT_VOICE_LANGUAGE ? '' : selectedLang;

    if (!trimmedKey) {
      throw new Error('Add your Gemini API key in Settings to enable live voice.');
    }

    this.close();
    this.intentionallyClosed = false;
    this.callbacks = callbacks;

    try {
      await this.openWithOptions(trimmedKey, LIVE_MODEL, explicitLangCode);
    } catch (primaryErr) {
      if (this.intentionallyClosed) return;
      const msg =
        primaryErr instanceof Error ? primaryErr.message.toLowerCase() : '';
      if (
        explicitLangCode &&
        (msg.includes('languagecode') ||
          msg.includes('speechconfig') ||
          msg.includes('1007'))
      ) {
        await this.openWithOptions(trimmedKey, LIVE_MODEL, '');
      } else if (
        msg.includes('not found') ||
        msg.includes('1008') ||
        msg.includes('not supported') ||
        msg.includes('invalid argument')
      ) {
        await this.openWithOptions(
          trimmedKey,
          FALLBACK_LIVE_MODEL,
          explicitLangCode
        );
      } else {
        throw primaryErr;
      }
    }
  }

  private openWithOptions(
    apiKey: string,
    model: string,
    explicitLangCode: string
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const url = `${GEMINI_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.ready = false;

      let settled = false;
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // Ignore
        }
        reject(new Error('Timed out connecting to Gemini Live.'));
      }, CONNECT_TIMEOUT_MS);

      const failConnect = (errMsg: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (this.ws === ws) {
          this.ws = null;
          this.ready = false;
        }
        reject(new Error(formatLiveError(errMsg)));
      };

      ws.onopen = () => {
        if (this.ws !== ws || this.intentionallyClosed) {
          ws.close();
          return;
        }

        const speechConfig: Record<string, unknown> = {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: GEMINI_VOICE_NAME,
            },
          },
        };
        if (explicitLangCode) {
          speechConfig.languageCode = explicitLangCode;
        }

        // Server-side turn-taking: Gemini Live detects speech onset and end of speech automatically.
        ws.send(
          JSON.stringify({
            setup: {
              model,
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig,
              },
              systemInstruction: {
                parts: [{ text: buildSystemInstruction(explicitLangCode || DEFAULT_VOICE_LANGUAGE) }],
              },
              tools: [
                {
                  functionDeclarations: MOBILE_FUNCTION_DECLARATIONS,
                },
              ],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              realtimeInputConfig: {
                automaticActivityDetection: {
                  silenceDurationMs: 500,
                  prefixPaddingMs: 100,
                },
              },
            },
          })
        );
      };

      ws.onmessage = async (event) => {
        if (this.ws !== ws || this.intentionallyClosed) return;

        let rawText = '';
        try {
          rawText = await decodeWsData(event.data);
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : 'Failed to decode Gemini Live message.';
          if (!settled) {
            failConnect(message);
          } else {
            this.callbacks?.onError(message);
          }
          return;
        }

        if (!rawText) return;

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as { message?: string };
          const errMsg = formatLiveError(
            errObj.message || 'Gemini Live returned an error.'
          );
          if (!settled) {
            failConnect(errMsg);
          } else {
            this.callbacks?.onError(errMsg);
          }
          return;
        }

        if (msg.setupComplete !== undefined) {
          this.ready = true;
          if (!settled) {
            settled = true;
            clearTimeout(connectTimer);
            this.callbacks?.onReady(model);
            resolve();
          }
          return;
        }

        const serverContent = msg.serverContent as
          | {
              interrupted?: boolean;
              turnComplete?: boolean;
              inputTranscription?: { text?: string };
              outputTranscription?: { text?: string };
              modelTurn?: {
                parts?: Array<{
                  text?: string;
                  inlineData?: { mimeType?: string; data?: string };
                }>;
              };
            }
          | undefined;

        if (serverContent) {
          if (serverContent.interrupted) {
            this.callbacks?.onInterrupted();
          }

          const parts = serverContent.modelTurn?.parts ?? [];
          for (const part of parts) {
            if (part.inlineData?.data) {
              const rate = parseSampleRateFromMimeType(
                part.inlineData.mimeType
              );
              this.callbacks?.onAudioChunk(
                base64ToUint8Array(part.inlineData.data),
                rate
              );
            } else if (part.text) {
              this.callbacks?.onModelTranscript(part.text);
            }
          }

          if (serverContent.inputTranscription?.text) {
            this.callbacks?.onUserTranscript(
              serverContent.inputTranscription.text
            );
          }

          if (serverContent.outputTranscription?.text) {
            this.callbacks?.onModelTranscript(
              serverContent.outputTranscription.text
            );
          }

          if (serverContent.turnComplete) {
            this.callbacks?.onTurnComplete();
          }
        }

        const toolCall = msg.toolCall as
          | { functionCalls?: ToolCallItem[] }
          | undefined;
        if (toolCall?.functionCalls?.length) {
          void this.handleToolCalls(ws, toolCall.functionCalls);
        }
      };

      ws.onerror = (event) => {
        if (this.intentionallyClosed) return;
        const errEvent = event as { message?: string };
        const errMsg = formatLiveError(
          errEvent?.message ||
            'WebSocket connection error. Check your internet connection and API key.'
        );
        if (!settled) {
          failConnect(errMsg);
        } else {
          this.callbacks?.onError(errMsg);
        }
      };

      ws.onclose = (event) => {
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ws = null;
          this.ready = false;
        }
        if (this.intentionallyClosed) return;

        if (!settled) {
          failConnect(
            event.reason
              ? `Gemini Live closed (${event.code}): ${event.reason}`
              : `Gemini Live connection closed (code ${event.code}).`
          );
          return;
        }

        if (event.code !== 1000 && event.reason) {
          this.callbacks?.onError(
            formatLiveError(`Gemini Live closed (${event.code}): ${event.reason}`)
          );
        }
        this.callbacks?.onClose();
      };
    });
  }

  private async handleToolCalls(
    ws: WebSocket,
    functionCalls: ToolCallItem[]
  ): Promise<void> {
    const functionResponses = await Promise.all(
      functionCalls.map(async (call) => {
        const name = call.name ?? '';
        const result = await executeMobileTool(name, call.args ?? {});
        return {
          id: call.id,
          name,
          response: result,
        };
      })
    );

    if (
      this.ws === ws &&
      !this.intentionallyClosed &&
      ws.readyState === WebSocket.OPEN
    ) {
      try {
        ws.send(
          JSON.stringify({
            toolResponse: {
              functionResponses,
            },
          })
        );
      } catch {
        // Ignore send errors while closing
      }
    }
  }

  sendPcmChunk(pcm16kBytes: Uint8Array): void {
    if (!this.isReady() || pcm16kBytes.length === 0) return;
    try {
      this.ws!.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: uint8ArrayToBase64(pcm16kBytes),
            },
          },
        })
      );
    } catch {
      // Ignore send errors while socket is closing
    }
  }
}
