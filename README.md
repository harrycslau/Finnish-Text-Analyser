# Finnish Text Analyzer

Paste Finnish text to get click-to-translate English word tooltips and read-aloud TTS with pitch-preserved speed control, powered by Google Gemini.

## Quick Start

**Prerequisites:** Node.js and a [Google Gemini API key](https://aistudio.google.com/).

```sh
npm install
cp .env.local.example .env.local
```

Set `GEMINI_API_KEY` in `.env.local`, then start the dev server:

```sh
npm run dev
```

Open `http://localhost:3000`.

## Configuration (`.env.local`)

`.env.local` is ignored by git (`*.local`). Copy from [`.env.local.example`](.env.local.example).

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Primary Gemini API key for translation and TTS. |
| `GEMINI_FALLBACK_API_KEY` | *(unset)* | Optional backup key used on `429`/`401`/`403` (and `503` if on a separate/paid tier). |
| `GEMINI_TTS_MODEL` | `gemini-3.8-flash-lite-tts` | Gemini model used for streaming TTS (`v1beta`). |
| `GEMINI_TRANSLATION_MODEL` | `gemini-3.5-flash-lite` | Primary model for word and batch translation. |
| `GEMINI_TRANSLATION_FALLBACK_MODELS` | `gemini-3.1-flash-lite,gemini-3.5-flash` | Comma-separated fallback models tried in order on `503`/`429`/`404`. |

## How It Works & Notes

- **Translation:** Clicking **Analyse** batch-translates unique words (50 per request) in the background for instant tooltips, with single-word fallback on click. Requests retry with exponential backoff + jitter on `429`/`500`/`503`/`504`, switch to `GEMINI_FALLBACK_API_KEY` when configured, and fall back through `GEMINI_TRANSLATION_FALLBACK_MODELS`.
- **TTS:** Streams sentences on demand (no preloading ahead, to avoid unused API credits) via `gemini-3.8-flash-lite-tts` and caches each sentence in memory for replay. Uses Web Audio API at `1.0×` for low-latency streaming and switches to `HTMLAudioElement` (`preservesPitch = true`) for speed changes without pitch shifting—including mid-sentence handoff on the first sentence.
- **Timing logs:** Open DevTools Console to see `[TTS]` TTFB, total stream time, playback mode, and `[Translate]` retry/fallback logs.
- **Local-use caveat:** Vite embeds `.env.local` values into the client bundle (`vite.config.ts`), so this setup is intended for personal local use—not public deployment without a backend proxy. Styling uses the Tailwind CSS CDN (`index.html`), so an internet connection is required.

## Scripts

- `npm run dev` — start Vite dev server on port `3000`
- `npm run build` — build production bundle to `dist/`
- `npm run preview` — preview the production build locally
