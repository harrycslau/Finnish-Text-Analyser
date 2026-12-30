
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { TooltipData, SynthesizedSpeech } from './types';
import { translateWord, translateWordsBatch } from './services/geminiService';
import { isPcmMimeType, synthesizeSpeechStream } from './services/ttsService';
import { sanitizeHtml } from './services/htmlService';
import Tooltip from './components/Tooltip';
import Controls from './components/Controls';
import Spinner from './components/Spinner';
import RichTextDisplay from './components/RichTextDisplay';

const App: React.FC = () => {
  const [htmlContent, setHtmlContent] = useState<string>('');
  const [sentencesForTTS, setSentencesForTTS] = useState<string[]>([]);
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false);
  
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [speakingSentenceId, setSpeakingSentenceId] = useState<number | null>(null);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  
  const [tooltip, setTooltip] = useState<TooltipData>(null);
  const [isTranslating, setIsTranslating] = useState<boolean>(false);
  const [isBatchTranslating, setIsBatchTranslating] = useState<boolean>(false);
  const [translations, setTranslations] = useState<Map<string, string>>(new Map());

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioCleanupRef = useRef<(() => void) | null>(null);
  const requestSpeedHandoffRef = useRef<(() => void) | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const abortControllerRef = useRef<AbortController | null>(null);
  const playbackRateRef = useRef<number>(1);
  const isCancelledRef = useRef(false);
  const audioCacheRef = useRef<Map<number, SynthesizedSpeech>>(new Map());

  const stopActiveAudio = useCallback(() => {
    isCancelledRef.current = true;
    requestSpeedHandoffRef.current = null;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    if (audioCleanupRef.current) {
      audioCleanupRef.current();
      audioCleanupRef.current = null;
    }
    for (const source of activeSourcesRef.current) {
      try {
        source.stop();
      } catch {
        // Ignore if source has already ended or not started
      }
      source.disconnect();
    }
    activeSourcesRef.current.clear();
  }, []);

  const getAudioContext = useCallback(async (): Promise<AudioContext> => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      audioCtxRef.current = new AudioContext();
    }
    if (audioCtxRef.current.state === 'suspended') {
      await audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  }, []);

  // Stop speech on component unmount
  useEffect(() => {
    return () => {
      stopActiveAudio();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [stopActiveAudio]);
  
  // Close tooltip on outside click
  useEffect(() => {
    const closeTooltip = () => setTooltip(null);
    if (tooltip) {
      window.addEventListener('click', closeTooltip);
    }
    return () => {
      window.removeEventListener('click', closeTooltip);
    };
  }, [tooltip]);
  
  // Apply playback rate changes immediately for pitch-preserved HTMLAudio playback.
  // If Web Audio is streaming at 1.0x, trigger a seamless mid-sentence handoff to HTMLAudio.
  useEffect(() => {
    playbackRateRef.current = playbackRate;
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    } else if (requestSpeedHandoffRef.current && playbackRate !== 1) {
      requestSpeedHandoffRef.current();
    }
  }, [playbackRate]);


  const handleAnalyse = async () => {
    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = htmlContent;
    const plainText = tempDiv.innerText;

    if (!plainText.trim()) return;
    
    setIsBatchTranslating(true);

    // 1. Split text into sentences for TTS (this is fast)
    const sentenceRegex = /[^.!?]+[.!?]?/g;
    const sentencesText = plainText.match(sentenceRegex) || [];
    setSentencesForTTS(sentencesText.filter(s => s.trim().length > 0));

    // 2. Switch to the analysis view immediately
    setIsAnalyzing(true);

    // 3. Start batch translation in the background
    try {
      // Extract unique words (lowercase for consistency and to avoid duplicates)
      const wordRegex = /[a-zA-ZäöüÄÖÜ]+/g;
      const words = plainText.match(wordRegex) || [];
      const uniqueWords = Array.from(new Set(words.map(w => w.toLowerCase())));

      // Chunk words into batches of 50
      const chunkSize = 50;
      for (let i = 0; i < uniqueWords.length; i += chunkSize) {
          const chunk = uniqueWords.slice(i, i + chunkSize);
          const newTranslations = await translateWordsBatch(chunk);
          
          // Merge new translations into the existing map without re-rendering per chunk
          setTranslations(prevMap => new Map([...prevMap, ...newTranslations]));
      }

    } catch (error) {
        console.error("Failed to perform batch translation:", error);
    } finally {
        setIsBatchTranslating(false);
    }
  };
  
  const handleWordClick = useCallback(async (event: React.MouseEvent<HTMLSpanElement>) => {
    event.stopPropagation();
    if (isTranslating) return;

    const wordText = event.currentTarget.textContent || '';
    if (!wordText.trim()) return;

    // Clean and normalize the word for lookup/API call
    const cleanedWord = wordText.replace(/[.,!?;:)"'”\]`]*$/, '').toLowerCase();
    if (!cleanedWord) return;

    const rect = event.currentTarget.getBoundingClientRect();
    const tooltipX = rect.left + rect.width / 2;
    const tooltipY = rect.top;

    // 1. Check cache first for instant translation
    const cachedTranslation = translations.get(cleanedWord);
    if (cachedTranslation) {
        setTooltip({ x: tooltipX, y: tooltipY, text: cachedTranslation });
        return; // Found in cache, we're done!
    }

    // 2. Fallback to individual translation if not in cache
    setIsTranslating(true);
    setTooltip({ x: tooltipX, y: tooltipY, text: '...' });

    try {
      const translation = await translateWord(cleanedWord);
      // Update cache with the new translation for future clicks
      setTranslations(prevMap => new Map(prevMap).set(cleanedWord, translation));
      setTooltip({ x: tooltipX, y: tooltipY, text: translation });
    } catch (error) {
      setTooltip({ x: tooltipX, y: tooltipY, text: 'Error' });
    } finally {
      setIsTranslating(false);
    }
  }, [isTranslating, translations]);

  const pcm16ToFloat32 = (bytes: Uint8Array): Float32Array => {
    const sampleCount = Math.floor(bytes.length / 2);
    const samples = new Float32Array(sampleCount);
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }
    return samples;
  };

  const pcmToWavBlob = (
    pcmData: Uint8Array,
    sampleRate: number,
    bitsPerSample: number
  ): Blob => {
    const numChannels = 1;
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = numChannels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataSize = pcmData.length;
    const header = new ArrayBuffer(44);
    const view = new DataView(header);

    const writeString = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeString(36, 'data');
    view.setUint32(40, dataSize, true);

    return new Blob([header, pcmData.slice()], { type: 'audio/wav' });
  };

  /**
   * Plays audio through HTMLAudioElement with preservesPitch = true
   * for high-quality speed changes without pitch shifting.
   */
  const playWithHtmlAudio = useCallback(async (
    speech: SynthesizedSpeech,
    label: string,
    onPlaybackStarted?: () => void,
    initialOffsetSec: number = 0
  ): Promise<void> => {
    if (isCancelledRef.current) return;

    const blobStart = performance.now();
    const audioBlob = isPcmMimeType(speech.mimeType)
      ? pcmToWavBlob(speech.data, speech.sampleRate || 24000, speech.bitsPerSample || 16)
      : new Blob([speech.data.slice()], { type: speech.mimeType });
    const audioUrl = URL.createObjectURL(audioBlob);
    const blobCreateMs = performance.now() - blobStart;

    await new Promise<void>((resolve, reject) => {
      if (isCancelledRef.current) {
        URL.revokeObjectURL(audioUrl);
        resolve();
        return;
      }

      const audio = new Audio(audioUrl);
      const pitchAudio = audio as HTMLAudioElement & {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
        mozPreservesPitch?: boolean;
      };
      pitchAudio.preservesPitch = true;
      pitchAudio.webkitPreservesPitch = true;
      pitchAudio.mozPreservesPitch = true;
      audio.playbackRate = playbackRateRef.current;
      audioRef.current = audio;

      if (initialOffsetSec > 0) {
        const applyOffset = () => {
          const maxOffset = Number.isFinite(audio.duration)
            ? Math.max(0, audio.duration - 0.05)
            : initialOffsetSec;
          audio.currentTime = Math.min(initialOffsetSec, maxOffset);
        };
        if (audio.readyState >= 1) {
          applyOffset();
        } else {
          audio.addEventListener('loadedmetadata', applyOffset, { once: true });
        }
      }

      let settled = false;
      const cleanup = (fromAbort = false) => {
        if (settled) return;
        settled = true;
        audioCleanupRef.current = null;
        if (audioRef.current === audio) {
          audioRef.current = null;
        }
        URL.revokeObjectURL(audioUrl);
        if (fromAbort) resolve();
      };

      audioCleanupRef.current = () => cleanup(true);

      audio.onended = () => {
        cleanup();
        resolve();
      };
      audio.onerror = (e) => {
        cleanup();
        if (isCancelledRef.current) {
          resolve();
        } else {
          console.error('Audio playback error', e);
          reject(new Error('Audio playback failed'));
        }
      };

      const playStart = performance.now();
      audio.play().then(() => {
        const playStartMs = performance.now() - playStart;
        console.log(
          `[TTS] ${label} playback started (HTMLAudio, preservesPitch=true, rate=${audio.playbackRate.toFixed(1)}x) | ` +
            `blobCreate=${blobCreateMs.toFixed(1)}ms, playStart=${playStartMs.toFixed(1)}ms`
        );
        onPlaybackStarted?.();
      }).catch((e) => {
        cleanup();
        if (isCancelledRef.current) {
          resolve();
        } else {
          console.error('Error playing audio:', e);
          reject(e);
        }
      });
    });
  }, []);

  const streamAndPlaySentence = useCallback(async (
    text: string,
    label: string,
    signal: AbortSignal,
    onPlaybackStarted?: () => void
  ): Promise<SynthesizedSpeech | null> => {
    const ctx = await getAudioContext();
    if (signal.aborted || isCancelledRef.current) return null;

    let nextStartTime = 0;
    let streamStartCtxTime: number | null = null;
    let firstChunkScheduled = false;
    let leftoverByte: number | null = null;
    let streamFinished = false;
    let handedOff = false;
    let completedSpeech: SynthesizedSpeech | null = null;
    let pendingSources = 0;
    let nonPcmBytes: Uint8Array[] = [];
    let nonPcmTotalBytes = 0;
    let nonPcmMimeType: string | null = null;
    let resolvePlaybackDone: (() => void) | null = null;
    let rejectPlaybackDone: ((err: unknown) => void) | null = null;

    const maybeResolve = () => {
      if (streamFinished && !handedOff && pendingSources === 0 && resolvePlaybackDone) {
        const done = resolvePlaybackDone;
        resolvePlaybackDone = null;
        rejectPlaybackDone = null;
        done();
      }
    };

    const playbackDonePromise = new Promise<void>((resolve, reject) => {
      resolvePlaybackDone = resolve;
      rejectPlaybackDone = reject;
    });

    const triggerHandoff = () => {
      if (handedOff || signal.aborted || isCancelledRef.current) return;
      if (!completedSpeech || !streamFinished) {
        console.log(
          `[TTS] ${label} speed changed to ${playbackRateRef.current.toFixed(1)}x while streaming; will hand off cleanly when stream finishes.`
        );
        return;
      }

      handedOff = true;
      requestSpeedHandoffRef.current = null;
      const offsetSec =
        streamStartCtxTime !== null ? Math.max(0, ctx.currentTime - streamStartCtxTime) : 0;

      for (const source of activeSourcesRef.current) {
        try {
          source.stop();
        } catch {
          // Ignore if already ended
        }
        source.disconnect();
      }
      activeSourcesRef.current.clear();
      pendingSources = 0;

      console.log(
        `[TTS] ${label} handing off to HTMLAudio at ${offsetSec.toFixed(2)}s ` +
          `(rate=${playbackRateRef.current.toFixed(1)}x, preservesPitch=true)`
      );

      playWithHtmlAudio(completedSpeech, label, undefined, offsetSec)
        .then(() => {
          const done = resolvePlaybackDone;
          resolvePlaybackDone = null;
          rejectPlaybackDone = null;
          done?.();
        })
        .catch((err) => {
          const fail = rejectPlaybackDone;
          resolvePlaybackDone = null;
          rejectPlaybackDone = null;
          fail?.(err);
        });
    };

    requestSpeedHandoffRef.current = triggerHandoff;

    const onAbort = () => {
      streamFinished = true;
      handedOff = false;
      pendingSources = 0;
      maybeResolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const speech = await synthesizeSpeechStream(text, {
        label,
        signal,
        onChunk: (chunk) => {
          if (signal.aborted || isCancelledRef.current || handedOff) return;

          if (!isPcmMimeType(chunk.mimeType)) {
            nonPcmMimeType = chunk.mimeType;
            nonPcmBytes.push(chunk.data);
            nonPcmTotalBytes += chunk.data.length;
            return;
          }

          const scheduleStart = performance.now();
          let chunkBytes = chunk.data;
          if (leftoverByte !== null) {
            const merged = new Uint8Array(chunkBytes.length + 1);
            merged[0] = leftoverByte;
            merged.set(chunkBytes, 1);
            chunkBytes = merged;
            leftoverByte = null;
          }
          if (chunkBytes.length % 2 === 1) {
            leftoverByte = chunkBytes[chunkBytes.length - 1];
            chunkBytes = chunkBytes.subarray(0, chunkBytes.length - 1);
          }
          if (chunkBytes.length === 0) return;

          const samples = pcm16ToFloat32(chunkBytes);
          const audioBuffer = ctx.createBuffer(1, samples.length, chunk.sampleRate);
          audioBuffer.copyToChannel(samples, 0);

          const source = ctx.createBufferSource();
          source.buffer = audioBuffer;
          // Streaming path always runs at 1.0x for native pitch/quality; != 1.0x hands off to HTMLAudio.
          source.playbackRate.value = 1;
          source.connect(ctx.destination);
          activeSourcesRef.current.add(source);
          pendingSources += 1;

          source.onended = () => {
            activeSourcesRef.current.delete(source);
            source.disconnect();
            pendingSources = Math.max(0, pendingSources - 1);
            maybeResolve();
          };

          const now = ctx.currentTime;
          const startAt = Math.max(now, nextStartTime);
          source.start(startAt);
          nextStartTime = startAt + audioBuffer.duration;

          if (!firstChunkScheduled) {
            firstChunkScheduled = true;
            streamStartCtxTime = startAt;
            const scheduleMs = performance.now() - scheduleStart;
            console.log(
              `[TTS] ${label} playback started (WebAudio stream, rate=1.0x) | scheduleFirstChunk=${scheduleMs.toFixed(1)}ms`
            );
            onPlaybackStarted?.();
          }
        },
      });

      streamFinished = true;
      completedSpeech = speech;
      if (signal.aborted || isCancelledRef.current) {
        return null;
      }

      // Defensive fallback if the API returned a non-PCM container (e.g. audio/mp3)
      if (nonPcmMimeType && nonPcmTotalBytes > 0) {
        requestSpeedHandoffRef.current = null;
        await playWithHtmlAudio(speech, label, onPlaybackStarted);
        return speech;
      }

      // If the user changed speed while the stream was still downloading, hand off immediately.
      if (playbackRateRef.current !== 1 && firstChunkScheduled && !handedOff) {
        triggerHandoff();
      } else {
        maybeResolve();
      }
      await playbackDonePromise;
      return speech;
    } finally {
      requestSpeedHandoffRef.current = null;
      signal.removeEventListener('abort', onAbort);
    }
  }, [getAudioContext, playWithHtmlAudio]);

  const speakSentences = useCallback(async (startIndex: number = 0) => {
    if (startIndex >= sentencesForTTS.length) {
        setIsSpeaking(false);
        setSpeakingSentenceId(null);
        return;
    }

    isCancelledRef.current = false;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsSpeaking(true);

    // Unlock/resume AudioContext immediately from the user click gesture.
    try {
      await getAudioContext();
    } catch (e) {
      console.error("Failed to initialize AudioContext:", e);
    }

    const readAloudClickedAt = performance.now();
    let prevEndedAt: number | null = null;

    for (let i = startIndex; i < sentencesForTTS.length; i++) {
        if (isCancelledRef.current || controller.signal.aborted) break;

        const sentenceStartAt = performance.now();
        const sentenceText = sentencesForTTS[i];
        setSpeakingSentenceId(i);

        try {
            const cachedAudio = audioCacheRef.current.get(i);
            const isFirstSentence = i === startIndex;
            const sentenceLabel = `sentence #${i}`;
            const onPlaybackStarted = () => {
                const now = performance.now();
                if (isFirstSentence) {
                    console.log(
                      `[TTS] Time to first audio (click -> play): ${(now - readAloudClickedAt).toFixed(0)}ms`
                    );
                } else if (prevEndedAt !== null) {
                    console.log(
                      `[TTS] Gap before ${sentenceLabel}: ${(now - prevEndedAt).toFixed(0)}ms (loop wait: ${(now - sentenceStartAt).toFixed(0)}ms)`
                    );
                }
            };

            if (cachedAudio) {
                console.log(`[TTS] ${sentenceLabel} cache HIT`);
                await playWithHtmlAudio(cachedAudio, sentenceLabel, onPlaybackStarted);
            } else if (playbackRateRef.current !== 1) {
                console.log(
                  `[TTS] ${sentenceLabel} cache MISS (rate=${playbackRateRef.current.toFixed(1)}x -> buffering for pitch-preserved HTMLAudio)`
                );
                const bufferedAudio = await synthesizeSpeechStream(
                  sentenceText.replace(/\n/g, ' '),
                  { label: sentenceLabel, signal: controller.signal }
                );
                if (isCancelledRef.current || controller.signal.aborted) break;
                if (bufferedAudio.data.length > 0) {
                  audioCacheRef.current.set(i, bufferedAudio);
                  await playWithHtmlAudio(bufferedAudio, sentenceLabel, onPlaybackStarted);
                }
            } else {
                console.log(`[TTS] ${sentenceLabel} cache MISS`);
                const streamedAudio = await streamAndPlaySentence(
                  sentenceText.replace(/\n/g, ' '),
                  sentenceLabel,
                  controller.signal,
                  onPlaybackStarted
                );
                if (isCancelledRef.current || controller.signal.aborted) break;
                if (streamedAudio && streamedAudio.data.length > 0) {
                  audioCacheRef.current.set(i, streamedAudio);
                }
            }

            prevEndedAt = performance.now();
        } catch (error) {
            if (isCancelledRef.current || controller.signal.aborted) break;
            console.error("Failed to speak sentence:", error);
            const errorMessage = error instanceof Error ? error.message : "An unknown TTS error occurred.";
            alert(`Error during text-to-speech: ${errorMessage}`);
            break;
        }
    }

    if (abortControllerRef.current === controller) {
      abortControllerRef.current = null;
    }
    setIsSpeaking(false);
    setSpeakingSentenceId(null);
  }, [sentencesForTTS, getAudioContext, playWithHtmlAudio, streamAndPlaySentence]);


  const handleReadAloud = () => {
    if (isSpeaking) {
      stopActiveAudio();
      setIsSpeaking(false);
      setSpeakingSentenceId(null);
    } else {
        speakSentences(0);
    }
  };

  const handlePlaybackRateChange = (rate: number) => {
    setPlaybackRate(rate);
  };
  
  const handleReset = () => {
    stopActiveAudio();
    audioCacheRef.current.clear();
    setTranslations(new Map());
    setIsAnalyzing(false);
    setSentencesForTTS([]);
    setHtmlContent('');
    setIsSpeaking(false);
    setSpeakingSentenceId(null);
    setTooltip(null);
    setIsBatchTranslating(false);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault();
    const clipboardData = e.clipboardData;
    const pastedHtml = clipboardData.getData('text/html');
    const sanitized = sanitizeHtml(pastedHtml || clipboardData.getData('text/plain'));
    document.execCommand('insertHTML', false, sanitized);
  };

  const renderInputView = () => (
    <div className="w-full max-w-2xl flex flex-col items-center gap-6 p-4">
      <h1 className="text-4xl sm:text-5xl font-bold text-transparent bg-clip-text bg-gradient-to-r from-teal-300 to-blue-500 text-center">
        Finnish Text Analyzer
      </h1>
      <div
        contentEditable
        onInput={(e) => setHtmlContent(e.currentTarget.innerHTML)}
        onPaste={handlePaste}
        data-placeholder="Tervetuloa! Kirjoita tai liitä suomenkielistä tekstiä tähän."
        className="rich-text-input w-full h-64 overflow-y-auto bg-gray-800 border border-gray-600 rounded-lg p-4 text-lg text-gray-200 focus:ring-2 focus:ring-teal-400 focus:border-teal-400 transition resize-y shadow-lg"
        dangerouslySetInnerHTML={{ __html: htmlContent }} 
      />
      <button
        onClick={handleAnalyse}
        disabled={isBatchTranslating}
        className="bg-teal-500 hover:bg-teal-600 text-white font-bold py-3 px-8 rounded-full transition-transform transform hover:scale-105 text-lg shadow-md flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isBatchTranslating && <Spinner className="mr-3" />}
        {isBatchTranslating ? 'Analyzing...' : 'Analyse'}
      </button>
    </div>
  );

  const renderAnalysisView = () => (
    <div className="w-full flex flex-col items-center gap-8 p-4">
      <Controls 
        isSpeaking={isSpeaking}
        onReadAloud={handleReadAloud}
        onReset={handleReset}
        playbackRate={playbackRate}
        onPlaybackRateChange={handlePlaybackRateChange}
      />
      <div className="w-full max-w-3xl bg-gray-800 p-6 sm:p-8 rounded-lg shadow-xl border border-gray-700">
          <RichTextDisplay
            htmlContent={htmlContent}
            onWordClick={handleWordClick}
            speakingSentenceId={speakingSentenceId}
          />
      </div>
      {tooltip && isTranslating && tooltip.text === '...' && (
        <div 
          className="fixed z-50 flex items-center bg-gray-700 text-white text-sm rounded py-1.5 px-3 shadow-lg"
          style={{ 
            top: `${tooltip.y}px`, 
            left: `${tooltip.x}px`, 
            transform: 'translate(-50%, -100%)', 
            marginTop: '-8px' 
          }}
        >
          <Spinner className="mr-2"/> Translating...
        </div>
      )}
      {tooltip && (tooltip.text !== '...' || !isTranslating) && <Tooltip tooltipData={tooltip} />}
    </div>
  );

  return (
    <main className="min-h-screen bg-gray-900 text-white flex flex-col items-center justify-center font-sans">
      {isAnalyzing ? renderAnalysisView() : renderInputView()}
    </main>
  );
};

export default App;
