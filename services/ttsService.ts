import { GoogleGenAI, Modality } from "@google/genai";
import { SynthesizedSpeech } from "../types";

// Ensure the primary API key is available from environment variables
const API_KEYS = Array.from(
  new Set(
    [process.env.API_KEY, process.env.GEMINI_FALLBACK_API_KEY]
      .map((k) => k?.trim())
      .filter((k): k is string => Boolean(k))
  )
);

if (API_KEYS.length === 0) {
  throw new Error("API_KEY environment variable not set.");
}

// Gemini TTS features require the v1beta API version.
const clients = API_KEYS.map(
  (apiKey) =>
    new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: "v1beta" },
    })
);

const KEY_FALLBACK_STATUS_CODES = new Set([401, 403, 429, 500, 503, 504]);

const getErrorStatus = (error: unknown): number | undefined => {
  if (error && typeof error === "object") {
    const err = error as { status?: unknown; code?: unknown; message?: unknown };
    if (typeof err.status === "number") return err.status;
    if (typeof err.code === "number") return err.code;
    if (typeof err.message === "string") {
      const match = /"code"\s*:\s*(\d{3})/.exec(err.message);
      if (match) return parseInt(match[1], 10);
    }
  }
  return undefined;
};

export const TTS_MODEL =
  process.env.GEMINI_TTS_MODEL?.trim() || "gemini-3.8-flash-lite-tts";

export type TtsStreamChunk = {
  data: Uint8Array;
  mimeType: string;
  sampleRate: number;
  bitsPerSample: number;
};

export type SynthesizeStreamOptions = {
  label?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: TtsStreamChunk) => void;
};

/**
 * Decodes a base64 string into a Uint8Array.
 */
const base64ToUint8Array = (base64: string): Uint8Array => {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
};

/**
 * Checks whether a MIME type represents raw Linear PCM audio (e.g., "audio/L16" or "audio/l16").
 */
export const isPcmMimeType = (mimeType: string): boolean => {
  return mimeType.toLowerCase().startsWith("audio/l");
};

/**
 * Parses audio parameters from a raw audio MIME type string.
 * e.g., "audio/L16;codec=pcm;rate=24000" or "audio/l16; rate=24000; channels=1"
 */
export const parseAudioMimeType = (
  mimeType: string
): { bitsPerSample: number; rate: number } => {
  let bitsPerSample = 16;
  let rate = 24000;

  const rateMatch = /rate=(\d+)/i.exec(mimeType);
  if (rateMatch) {
    rate = parseInt(rateMatch[1], 10);
  }

  const bitsMatch = /audio\/l(\d+)/i.exec(mimeType);
  if (bitsMatch) {
    bitsPerSample = parseInt(bitsMatch[1], 10);
  }

  return { bitsPerSample, rate };
};

const concatUint8Arrays = (chunks: Uint8Array[], totalLength: number): Uint8Array => {
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
};

/**
 * Streams TTS audio from Gemini using generateContentStream.
 * Calls `onChunk` immediately as each audio chunk arrives for low-latency playback,
 * and resolves with the full concatenated audio once the stream finishes.
 */
export const synthesizeSpeechStream = async (
  text: string,
  options: SynthesizeStreamOptions = {}
): Promise<SynthesizedSpeech> => {
  const { label = "tts", signal, onChunk } = options;
  const startTime = performance.now();
  let ttfbMs: number | null = null;
  let decodeMs = 0;
  let chunkCount = 0;
  let totalBytes = 0;
  let resolvedMimeType = "audio/L16;rate=24000";
  let sampleRate = 24000;
  let bitsPerSample = 16;
  const chunks: Uint8Array[] = [];

  let lastError: unknown;

  for (let keyIdx = 0; keyIdx < clients.length; keyIdx++) {
    const client = clients[keyIdx];
    const hasNextKey = keyIdx < clients.length - 1;
    const keyLabel = `key ${keyIdx + 1}/${clients.length}`;

    try {
      const responseStream = await client.models.generateContentStream({
        model: TTS_MODEL,
        contents: text,
        config: {
          responseModalities: [Modality.AUDIO],
        },
      });

      for await (const response of responseStream) {
        if (signal?.aborted) {
          const elapsed = performance.now() - startTime;
          console.log(`[TTS] ${label} stream aborted after ${elapsed.toFixed(0)}ms (${chunkCount} chunks)`);
          break;
        }

        const parts = response.candidates?.[0]?.content?.parts || [];
        for (const part of parts) {
          if (part.inlineData && part.inlineData.mimeType?.startsWith("audio/")) {
            const { data, mimeType } = part.inlineData;
            if (!data) continue;

            if (chunkCount === 0) {
              ttfbMs = performance.now() - startTime;
              resolvedMimeType = mimeType;
              if (isPcmMimeType(mimeType)) {
                const parsed = parseAudioMimeType(mimeType);
                sampleRate = parsed.rate;
                bitsPerSample = parsed.bitsPerSample;
              }
            }

            const decodeStart = performance.now();
            const bytes = base64ToUint8Array(data);
            decodeMs += performance.now() - decodeStart;

            chunks.push(bytes);
            totalBytes += bytes.length;
            chunkCount += 1;

            if (chunkCount === 1 && ttfbMs !== null) {
              console.log(
                `[TTS] ${label} first chunk (${TTS_MODEL}, ${keyLabel}) | ` +
                  `ttfb=${ttfbMs.toFixed(0)}ms, firstChunk=${(bytes.length / 1024).toFixed(1)} KB, mime=${mimeType}`
              );
            }

            onChunk?.({
              data: bytes,
              mimeType,
              sampleRate,
              bitsPerSample,
            });
          }
        }
      }

      if (signal?.aborted) {
        return {
          data: concatUint8Arrays(chunks, totalBytes),
          mimeType: resolvedMimeType,
          sampleRate,
          bitsPerSample,
        };
      }

      if (totalBytes === 0) {
        throw new Error("No audio content found in Gemini TTS stream response.");
      }

      const totalMs = performance.now() - startTime;
      const isPcm = isPcmMimeType(resolvedMimeType);
      const byteRate = sampleRate * (bitsPerSample / 8);
      const audioDurationSec = isPcm && byteRate > 0 ? totalBytes / byteRate : null;

      console.log(
        `[TTS] ${label} stream done (${TTS_MODEL}, ${keyLabel}, ${text.length} chars) | ` +
          `ttfb=${ttfbMs !== null ? ttfbMs.toFixed(0) : "?"}ms, decode=${decodeMs.toFixed(1)}ms, total=${totalMs.toFixed(0)}ms | ` +
          `chunks=${chunkCount}, ` +
          (audioDurationSec !== null ? `audio=${audioDurationSec.toFixed(2)}s ` : "") +
          `(${(totalBytes / 1024).toFixed(1)} KB, ${resolvedMimeType})`
      );

      return {
        data: concatUint8Arrays(chunks, totalBytes),
        mimeType: resolvedMimeType,
        sampleRate,
        bitsPerSample,
      };
    } catch (error) {
      lastError = error;
      const status = getErrorStatus(error);
      const canFallbackKey =
        !signal?.aborted &&
        chunkCount === 0 &&
        hasNextKey &&
        status !== undefined &&
        KEY_FALLBACK_STATUS_CODES.has(status);

      if (canFallbackKey) {
        console.warn(
          `[TTS] ${label}: ${TTS_MODEL} returned ${status} on ${keyLabel}; switching to key ${keyIdx + 2}/${clients.length}.`
        );
        continue;
      }

      const totalMs = performance.now() - startTime;
      console.error(`[TTS] ${label} failed after ${totalMs.toFixed(0)}ms (${keyLabel}):`, error);
      const message = error instanceof Error ? error.message : "An unknown error occurred";
      throw new Error(`Gemini TTS failed: ${message}`);
    }
  }

  const totalMs = performance.now() - startTime;
  console.error(`[TTS] ${label} failed on all API keys after ${totalMs.toFixed(0)}ms:`, lastError);
  const message = lastError instanceof Error ? lastError.message : "An unknown error occurred";
  throw new Error(`Gemini TTS failed: ${message}`);
};
