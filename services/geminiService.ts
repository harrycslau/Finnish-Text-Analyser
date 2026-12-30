import { GoogleGenAI, Type, type GenerateContentParameters, type GenerateContentResponse } from "@google/genai";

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

const clients = API_KEYS.map((apiKey) => new GoogleGenAI({ apiKey }));

const PRIMARY_TRANSLATION_MODEL =
  process.env.GEMINI_TRANSLATION_MODEL?.trim() || "gemini-3.5-flash-lite";

const FALLBACK_TRANSLATION_MODELS = (
  process.env.GEMINI_TRANSLATION_FALLBACK_MODELS || "gemini-3.1-flash-lite,gemini-3.5-flash"
)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

const TRANSLATION_MODELS = Array.from(
  new Set([PRIMARY_TRANSLATION_MODEL, ...FALLBACK_TRANSLATION_MODELS])
);

const MAX_RETRIES_PER_MODEL = 2;
const BASE_RETRY_DELAY_MS = 600;
const MAX_RETRY_JITTER_MS = 300;
const RETRYABLE_STATUS_CODES = new Set([429, 500, 503, 504]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

/**
 * Runs a Gemini generateContent request with exponential backoff + jitter retries
 * and automatic fallback across TRANSLATION_MODELS on 503/429/500/504/404.
 */
const generateContentWithRetryAndFallback = async (
  params: Omit<GenerateContentParameters, "model">,
  label: string
): Promise<GenerateContentResponse> => {
  let lastError: unknown;

  for (let modelIdx = 0; modelIdx < TRANSLATION_MODELS.length; modelIdx++) {
    const model = TRANSLATION_MODELS[modelIdx];
    const hasNextModel = modelIdx < TRANSLATION_MODELS.length - 1;
    let modelUnavailable = false;

    for (let keyIdx = 0; keyIdx < clients.length; keyIdx++) {
      const client = clients[keyIdx];
      const hasNextKey = keyIdx < clients.length - 1;
      const keyLabel = `key ${keyIdx + 1}/${clients.length}`;

      for (let attempt = 0; attempt <= MAX_RETRIES_PER_MODEL; attempt++) {
        try {
          const response = await client.models.generateContent({
            ...params,
            model,
          });
          if (modelIdx > 0 || keyIdx > 0 || attempt > 0) {
            console.log(
              `[Translate] ${label} succeeded with ${model} (${keyLabel}, attempt ${attempt + 1}/${MAX_RETRIES_PER_MODEL + 1})`
            );
          }
          return response;
        } catch (error) {
          lastError = error;
          const status = getErrorStatus(error);

          // If this model ID doesn't exist / isn't available, skip straight to fallback model.
          if (status === 404) {
            if (hasNextModel) {
              console.warn(
                `[Translate] ${label}: ${model} returned 404 (${keyLabel}); falling back to ${TRANSLATION_MODELS[modelIdx + 1]}.`
              );
              modelUnavailable = true;
              break;
            }
            throw error;
          }

          // Auth/permission errors: try the fallback key immediately if available.
          if (status === 401 || status === 403) {
            if (hasNextKey) {
              console.warn(
                `[Translate] ${label}: ${model} returned ${status} on ${keyLabel}; switching to key ${keyIdx + 2}/${clients.length}.`
              );
              break;
            }
            throw error;
          }

          const retryable = status !== undefined && RETRYABLE_STATUS_CODES.has(status);
          if (!retryable) {
            throw error;
          }

          // On quota/rate-limit 429, switch to the fallback key immediately before backing off.
          if (status === 429 && hasNextKey) {
            console.warn(
              `[Translate] ${label}: ${model} returned 429 on ${keyLabel}; switching to key ${keyIdx + 2}/${clients.length}.`
            );
            break;
          }

          if (attempt < MAX_RETRIES_PER_MODEL) {
            const delayMs =
              BASE_RETRY_DELAY_MS * Math.pow(2, attempt) +
              Math.floor(Math.random() * MAX_RETRY_JITTER_MS);
            console.warn(
              `[Translate] ${label}: ${model} (${keyLabel}) returned ${status} (attempt ${attempt + 1}/${MAX_RETRIES_PER_MODEL + 1}). Retrying in ${delayMs}ms...`
            );
            await sleep(delayMs);
          } else if (hasNextKey) {
            console.warn(
              `[Translate] ${label}: ${model} (${keyLabel}) exhausted retries with ${status}; trying key ${keyIdx + 2}/${clients.length}.`
            );
          } else if (hasNextModel) {
            console.warn(
              `[Translate] ${label}: ${model} exhausted retries with ${status}; falling back to ${TRANSLATION_MODELS[modelIdx + 1]}.`
            );
          }
        }
      }

      if (modelUnavailable) {
        break;
      }
    }
  }

  throw lastError ?? new Error("All translation models failed.");
};

/**
 * Translates a single Finnish word to English using the Gemini API.
 * @param word The Finnish word to translate.
 * @returns A promise that resolves to the English translation.
 */
export const translateWord = async (word: string): Promise<string> => {
  // Remove common punctuation from the end of the word for better translation results.
  const cleanedWord = word.replace(/[.,!?;:)"'”\]`]*$/, '');

  if (!cleanedWord) {
    return word; // Return original if it's only punctuation
  }
  
  try {
    const response = await generateContentWithRetryAndFallback(
      {
        contents: `Translate the following Finnish word to English: "${cleanedWord}"`,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              translation: {
                type: Type.STRING,
                description: "The English translation of the word.",
              },
            },
          },
        },
      },
      `word "${cleanedWord}"`
    );

    // FIX: The model may wrap the JSON response in markdown backticks or return an empty string.
    // This makes parsing more robust by extracting JSON from a markdown code block if present
    // and handling empty responses before attempting to parse.
    let jsonString = response.text.trim();
    const match = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(jsonString);
    if (match) {
      jsonString = match[1];
    }

    if (!jsonString) {
      return "Translation not found.";
    }
    
    const result = JSON.parse(jsonString);
    
    return result.translation || "Translation not found.";

  } catch (error) {
    console.error("Error translating word:", error);
    return "Translation failed.";
  }
};

/**
 * A type for the structured translation response from the batch translation API.
 */
type BatchTranslation = {
  finnish: string;
  english: string;
};

/**
 * Translates a batch of Finnish words to English in a single API call.
 * @param words The array of Finnish words to translate.
 * @returns A promise that resolves to a Map of Finnish words to their English translations.
 */
export const translateWordsBatch = async (words: string[]): Promise<Map<string, string>> => {
  if (words.length === 0) {
    return new Map();
  }

  try {
    const response = await generateContentWithRetryAndFallback(
      {
        contents: `Translate the following list of Finnish words to English: ${JSON.stringify(words)}`,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              translations: {
                type: Type.ARRAY,
                description: "An array of translation objects.",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    finnish: {
                      type: Type.STRING,
                      description: "The original Finnish word.",
                    },
                    english: {
                      type: Type.STRING,
                      description: "The English translation.",
                    },
                  },
                  required: ['finnish', 'english'],
                },
              },
            },
          },
        },
      },
      `batch (${words.length} words)`
    );

    let jsonString = response.text.trim();
    const match = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(jsonString);
    if (match) {
      jsonString = match[1];
    }

    if (!jsonString) {
      console.warn("Batch translation returned an empty response.");
      return new Map();
    }

    const result: { translations: BatchTranslation[] } = JSON.parse(jsonString);
    const translationMap = new Map<string, string>();
    
    if (result.translations) {
      for (const item of result.translations) {
        // Normalize to lowercase for consistent cache lookups
        translationMap.set(item.finnish.toLowerCase(), item.english);
      }
    }
    
    return translationMap;

  } catch (error) {
    console.error("Error in batch translating words:", error);
    // Return an empty map on failure so the app can continue and use the fallback mechanism.
    return new Map();
  }
};
