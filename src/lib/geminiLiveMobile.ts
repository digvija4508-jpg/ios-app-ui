import { Linking } from 'react-native';
import { DEFAULT_VOICE_LANGUAGE } from './apiKeyStore';
import {
  base64ToUint8Array,
  parseSampleRateFromMimeType,
  uint8ArrayToBase64,
  utf8BytesToString,
  wrapPcmInWavBytes,
} from './audioUtils';

// Mirrored from nahiyandev/Conversation (src/lib/geminiLive.ts & src/lib/tools.ts)
export const LIVE_MODEL = 'models/gemini-4-live';
const FALLBACK_LIVE_MODEL = 'models/gemini-3.8-live';
const TRANSCRIBE_MODEL = 'gemini-3.5-flash-lite';

// Clear multilingual Gemini Live voice with strong Bengali (bn-BD) pronunciation
export const GEMINI_VOICE_NAME = 'Aoede';

const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent';

const CONNECT_TIMEOUT_MS = 15000;
const TURN_TIMEOUT_MS = 22000;
const PCM_CHUNK_BYTES = 16000; // 0.5s of 16kHz 16-bit mono PCM

function buildSystemInstruction(languageCode: string): string {
  const isBengali = languageCode.toLowerCase().startsWith('bn');
  const languageRule = isBengali
    ? 'The user speaks Bengali (Bangla). Always understand and reply in Bengali (Bangla) only. Never reply in Hindi, Spanish, English, or any other language. If you are unsure of a word, ask in Bengali.'
    : `Always understand and reply only in language code ${languageCode}.`;

  return [
    'You are Overwork AI, a helpful real-time voice assistant.',
    languageRule,
    'Answer spoken questions immediately with voice, without calling any tool first.',
    'Call open_app_or_website, take_note, or get_time_and_date ONLY when the user asks to open an app or website, save a note, or check the time or date.',
    'Use open_app_or_website when the user asks to open a website or application, and confirm what was opened in Bengali.',
    'Use take_note when the user asks to take or save a note, and confirm that the note was saved in Bengali.',
    'Use get_time_and_date when the user asks for the current time or date, and say the result in Bengali.',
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

export interface GeminiTurnResult {
  wavBytes: Uint8Array | null;
  transcript: string;
  userTranscript: string;
  emptySpeech?: boolean;
}

interface ToolCallItem {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface PendingTurn {
  pcmChunks: Uint8Array[];
  sampleRate: number;
  transcript: string;
  userTranscript: string;
  timeoutId: ReturnType<typeof setTimeout> | null;
  resolve: (result: GeminiTurnResult) => void;
  reject: (err: Error) => void;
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

async function transcribeCompressedAudio(
  apiKey: string,
  audioBytes: Uint8Array,
  mimeType: string,
  languageCode: string
): Promise<string> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${TRANSCRIBE_MODEL}:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

  const isBengali = languageCode.toLowerCase().startsWith('bn');
  const transcriptionPrompt = isBengali
    ? 'The speaker is speaking Bengali (Bangla, language code bn-BD). Transcribe the spoken Bengali words verbatim in Bengali script (বাংলা) ONLY. Never transcribe into Spanish, Hindi (Devanagari), or English. Return ONLY the Bengali transcription text with no extra commentary. If there is only silence or background noise, return an empty string.'
    : `The speaker is speaking language ${languageCode}. Transcribe the spoken words verbatim in ${languageCode} ONLY. Return ONLY the transcription text with no commentary. If there is only silence, return an empty string.`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: uint8ArrayToBase64(audioBytes),
                },
              },
              {
                text: transcriptionPrompt,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
        },
      }),
    });

    const json = (await response.json()) as {
      error?: { message?: string };
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    if (!response.ok) {
      throw new Error(
        formatLiveError(
          json.error?.message || `Audio transcription failed (${response.status}).`
        )
      );
    }

    const parts = json.candidates?.[0]?.content?.parts ?? [];
    return parts
      .map((p) => p.text ?? '')
      .join(' ')
      .trim();
  } finally {
    clearTimeout(timer);
  }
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
    return {
      status: 'saved',
      content,
      savedAt: new Date().toISOString(),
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

export class GeminiLiveVoiceSession {
  private ws: WebSocket | null = null;
  private isReady = false;
  private activeApiKey = '';
  private activeLanguageCode = DEFAULT_VOICE_LANGUAGE;
  private activeModel = LIVE_MODEL;
  private connectPromise: Promise<void> | null = null;
  private pendingTurn: PendingTurn | null = null;

  close(): void {
    this.rejectPendingTurn(new Error('Voice session ended.'));
    this.isReady = false;
    this.connectPromise = null;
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

  private rejectPendingTurn(error: Error): void {
    if (!this.pendingTurn) return;
    const turn = this.pendingTurn;
    this.pendingTurn = null;
    if (turn.timeoutId !== null) {
      clearTimeout(turn.timeoutId);
    }
    turn.reject(error);
  }

  private resolvePendingTurn(): void {
    if (!this.pendingTurn) return;
    const turn = this.pendingTurn;
    this.pendingTurn = null;
    if (turn.timeoutId !== null) {
      clearTimeout(turn.timeoutId);
    }
    const wavBytes =
      turn.pcmChunks.length > 0
        ? wrapPcmInWavBytes(turn.pcmChunks, turn.sampleRate)
        : null;
    turn.resolve({
      wavBytes,
      transcript: turn.transcript.trim(),
      userTranscript: turn.userTranscript.trim(),
    });
  }

  private resetTurnTimeout(): void {
    if (!this.pendingTurn) return;
    const turn = this.pendingTurn;
    if (turn.timeoutId !== null) {
      clearTimeout(turn.timeoutId);
    }
    turn.timeoutId = setTimeout(() => {
      this.rejectPendingTurn(
        new Error(
          'Timed out waiting for Gemini Live reply. Check your network and try again.'
        )
      );
      this.close();
    }, TURN_TIMEOUT_MS);
  }

  async ensureConnected(
    apiKey: string,
    languageCode = DEFAULT_VOICE_LANGUAGE
  ): Promise<void> {
    const trimmedKey = apiKey.trim();
    const lang = languageCode.trim() || DEFAULT_VOICE_LANGUAGE;
    if (!trimmedKey) {
      throw new Error('Add your Gemini API key in Settings to enable live voice.');
    }

    if (
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.isReady &&
      this.activeApiKey === trimmedKey &&
      this.activeLanguageCode === lang
    ) {
      return;
    }

    if (
      this.connectPromise &&
      this.activeApiKey === trimmedKey &&
      this.activeLanguageCode === lang
    ) {
      return this.connectPromise;
    }

    this.close();
    this.activeApiKey = trimmedKey;
    this.activeLanguageCode = lang;

    this.connectPromise = (async () => {
      try {
        await this.openWithModel(trimmedKey, LIVE_MODEL, lang, true);
      } catch (primaryErr) {
        const msg =
          primaryErr instanceof Error ? primaryErr.message.toLowerCase() : '';
        if (msg.includes('languagecode') || msg.includes('speechconfig') || msg.includes('1007')) {
          // Retry same model with prebuilt voice + Bengali system instruction if languageCode is rejected
          await this.openWithModel(trimmedKey, LIVE_MODEL, lang, false);
        } else if (
          msg.includes('not found') ||
          msg.includes('1008') ||
          msg.includes('not supported') ||
          msg.includes('invalid argument')
        ) {
          await this.openWithModel(trimmedKey, FALLBACK_LIVE_MODEL, lang, true);
        } else {
          throw primaryErr;
        }
      }
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private openWithModel(
    apiKey: string,
    model: string,
    languageCode: string,
    includeLanguageCode: boolean
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const url = `${GEMINI_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.activeModel = model;
      this.isReady = false;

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
          this.isReady = false;
        }
        reject(new Error(formatLiveError(errMsg)));
      };

      ws.onopen = () => {
        if (this.ws !== ws) {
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
        if (includeLanguageCode && languageCode) {
          speechConfig.languageCode = languageCode;
        }

        ws.send(
          JSON.stringify({
            setup: {
              model,
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig,
              },
              systemInstruction: {
                parts: [{ text: buildSystemInstruction(languageCode) }],
              },
              tools: [
                {
                  functionDeclarations: MOBILE_FUNCTION_DECLARATIONS,
                },
              ],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            },
          })
        );
      };

      ws.onmessage = async (event) => {
        if (this.ws !== ws) return;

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
            this.rejectPendingTurn(new Error(message));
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
            this.rejectPendingTurn(new Error(errMsg));
          }
          return;
        }

        if (msg.setupComplete !== undefined) {
          this.isReady = true;
          if (!settled) {
            settled = true;
            clearTimeout(connectTimer);
            resolve();
          }
          return;
        }

        const toolCall = msg.toolCall as
          | { functionCalls?: ToolCallItem[] }
          | undefined;
        if (toolCall?.functionCalls?.length) {
          this.resetTurnTimeout();
          const functionResponses = await Promise.all(
            toolCall.functionCalls.map(async (call) => {
              const name = call.name ?? '';
              const result = await executeMobileTool(name, call.args ?? {});
              return {
                id: call.id,
                name,
                response: result,
              };
            })
          );
          if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                toolResponse: {
                  functionResponses,
                },
              })
            );
          }
          return;
        }

        const serverContent = msg.serverContent as
          | {
              modelTurn?: {
                parts?: Array<{
                  text?: string;
                  inlineData?: { mimeType?: string; data?: string };
                }>;
              };
              inputTranscription?: { text?: string };
              outputTranscription?: { text?: string };
              turnComplete?: boolean;
            }
          | undefined;

        if (serverContent && this.pendingTurn) {
          this.resetTurnTimeout();

          if (serverContent.inputTranscription?.text) {
            this.pendingTurn.userTranscript +=
              serverContent.inputTranscription.text;
          }

          if (serverContent.outputTranscription?.text) {
            this.pendingTurn.transcript +=
              serverContent.outputTranscription.text;
          }

          const parts = serverContent.modelTurn?.parts ?? [];
          for (const part of parts) {
            if (part.text) {
              this.pendingTurn.transcript += part.text;
            }
            if (part.inlineData?.data) {
              this.pendingTurn.sampleRate = parseSampleRateFromMimeType(
                part.inlineData.mimeType
              );
              this.pendingTurn.pcmChunks.push(
                base64ToUint8Array(part.inlineData.data)
              );
            }
          }

          if (serverContent.turnComplete) {
            this.resolvePendingTurn();
          }
        }
      };

      ws.onerror = (event) => {
        const errEvent = event as { message?: string };
        const errMsg = formatLiveError(
          errEvent?.message ||
            'WebSocket connection error. Check your internet connection and API key.'
        );
        if (!settled) {
          failConnect(errMsg);
        } else {
          this.rejectPendingTurn(new Error(errMsg));
        }
      };

      ws.onclose = (event) => {
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ws = null;
          this.isReady = false;
        }

        if (!settled) {
          failConnect(
            event.reason
              ? `Gemini Live closed (${event.code}): ${event.reason}`
              : `Gemini Live connection closed (code ${event.code}).`
          );
          return;
        }

        if (this.pendingTurn) {
          if (
            this.pendingTurn.pcmChunks.length > 0 ||
            this.pendingTurn.transcript.length > 0
          ) {
            this.resolvePendingTurn();
          } else {
            this.rejectPendingTurn(
              new Error(
                formatLiveError(
                  event.reason ||
                    `Gemini Live closed before replying (code ${event.code}).`
                )
              )
            );
          }
        }
      };
    });
  }

  async sendAudioTurn(
    apiKey: string,
    audioBytes: Uint8Array,
    mimeType: string,
    isRawPcm: boolean,
    languageCode = DEFAULT_VOICE_LANGUAGE,
    onUserTranscript?: (text: string) => void
  ): Promise<GeminiTurnResult> {
    const lang = languageCode.trim() || DEFAULT_VOICE_LANGUAGE;
    let transcribedText = '';

    // On Android (audio/mp4 AAC), transcribe explicitly in Bengali (bn-BD) first,
    // then send into the live Gemini audio session.
    if (!isRawPcm) {
      transcribedText = await transcribeCompressedAudio(
        apiKey.trim(),
        audioBytes,
        mimeType,
        lang
      );
      if (!transcribedText) {
        return {
          wavBytes: null,
          transcript: '',
          userTranscript: '',
          emptySpeech: true,
        };
      }
      onUserTranscript?.(transcribedText);
    }

    await this.ensureConnected(apiKey, lang);

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Gemini Live session is not connected.');
    }

    const ws = this.ws;

    return new Promise<GeminiTurnResult>((resolve, reject) => {
      this.rejectPendingTurn(new Error('Interrupted by a new turn.'));

      this.pendingTurn = {
        pcmChunks: [],
        sampleRate: 24000,
        transcript: '',
        userTranscript: transcribedText,
        timeoutId: null,
        resolve,
        reject,
      };
      this.resetTurnTimeout();

      try {
        if (isRawPcm) {
          for (
            let offset = 0;
            offset < audioBytes.length;
            offset += PCM_CHUNK_BYTES
          ) {
            const slice = audioBytes.subarray(
              offset,
              Math.min(offset + PCM_CHUNK_BYTES, audioBytes.length)
            );
            ws.send(
              JSON.stringify({
                realtimeInput: {
                  audio: {
                    mimeType,
                    data: uint8ArrayToBase64(slice),
                  },
                },
              })
            );
          }
          ws.send(
            JSON.stringify({
              realtimeInput: {
                audioStreamEnd: true,
              },
            })
          );
        } else {
          ws.send(
            JSON.stringify({
              clientContent: {
                turns: [
                  {
                    role: 'user',
                    parts: [{ text: transcribedText }],
                  },
                ],
                turnComplete: true,
              },
            })
          );
        }
      } catch (err) {
        this.rejectPendingTurn(
          err instanceof Error
            ? err
            : new Error('Failed to send audio to Gemini Live.')
        );
      }
    });
  }
}
