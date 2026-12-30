export type TooltipData = {
  x: number;
  y: number;
  text: string;
} | null;

export type SynthesizedSpeech = {
  data: Uint8Array;
  mimeType: string;
  sampleRate?: number;
  bitsPerSample?: number;
};
