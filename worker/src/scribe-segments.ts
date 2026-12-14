import type { NormalizedSegment } from "./transcribe.js";

export type ScribeWord = {
  text: string;
  type: "word" | "spacing" | "audio_event";
  start: number | null;
  end: number | null;
  speaker_id?: string | null;
  logprob?: number;
};

export function cleanScribeText(text: string): string {
  return text
    .replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{N}])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{N}])/gu, "")
    .replace(/^\s*\.\.\.\s*/, "")
    .replace(/-{1,2}\s*$/, "")
    .replace(/\s*--\s*/g, "…")
    .trim();
}

const punctuationOnly = (text: string) => !/[\p{L}\p{N}]/u.test(text);
const openingBracketsOnly = (text: string) => /^[（(「『\[【{]+$/u.test(text);
const continuesWord = (text: string) => /^[ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮんン]/u.test(text);
const round = (value: number) => Math.round(value * 1000) / 1000;

export function normalizeScribeWords(words: ScribeWord[], chunkSeconds: number) {
  if (!Number.isFinite(chunkSeconds) || chunkSeconds <= 0) {
    throw new Error("chunkSeconds must be positive.");
  }
  const segments: NormalizedSegment[] = [];
  const indices = new Map<number, number>();
  const labels = new Map<string, string>();
  let skippedSegmentsCount = 0;
  let current: { text: string; start: number; end: number; speaker: string } | null = null;
  let previousEnd = 0;
  let previousStart = 0;
  let previousSpeaker = words.find((word) => word.type === "word" && !openingBracketsOnly(word.text) && word.speaker_id)?.speaker_id ?? "unknown";
  let pendingOpeners = "";
  let brackets: string[] = [];
  const closers: Record<string, string> = { "（": "）", "(": ")", "「": "」", "『": "』", "[": "]", "【": "】", "{": "}" };
  function flush() {
    if (!current) return;
    const text = cleanScribeText(current.text);
    if (!text || punctuationOnly(text)) {
      skippedSegmentsCount++;
    } else {
      const chunkIndex = Math.floor(current.start / chunkSeconds);
      const segmentIndex = indices.get(chunkIndex) ?? 0;
      indices.set(chunkIndex, segmentIndex + 1);
      segments.push({ text, startSec: current.start, endSec: current.end,
        speakerLabel: labels.get(current.speaker) ?? "unknown", chunkIndex, segmentIndex });
    }
    current = null;
    brackets = [];
  }
  for (const word of words) {
    if (word.type === "audio_event") continue;
    if (word.type === "spacing") {
      if (pendingOpeners) pendingOpeners += word.text;
      else if (current) current.text += word.text;
      continue;
    }
    // Standalone openers in real recordings carried the preceding speaker's ID.
    // Defer them until after the next word's boundary decision and ignore their timing.
    if (openingBracketsOnly(word.text)) {
      pendingOpeners += word.text;
      continue;
    }
    const start = round(Math.max(0, previousStart, Number.isFinite(word.start) ? word.start! : previousEnd));
    const end = round(Math.max(start, Number.isFinite(word.end) ? word.end! : previousEnd));
    const speaker: string = punctuationOnly(word.text) && current ? current.speaker : word.speaker_id || previousSpeaker;
    if (speaker !== "unknown" && !labels.has(speaker)) {
      labels.set(speaker, labels.size < 26 ? String.fromCharCode(65 + labels.size) : "unknown");
    }
    if (current && !punctuationOnly(word.text)) {
      const text = cleanScribeText(current.text);
      const duration = current.end - current.start;
      const sentenceEnd = /[。？！?!]$/.test(text);
      const boundary = Math.floor(start / chunkSeconds) !== Math.floor(current.start / chunkSeconds);
      if (speaker !== current.speaker || boundary || (brackets.length === 0 && !continuesWord(word.text) && (
        start - previousEnd >= 1.5 ||
        (sentenceEnd && (text.length >= 40 || duration >= 8)) ||
        ((text.length >= 120 || duration >= 30) && /[、。？！?!]$/.test(text)) || text.length >= 200
      ))) flush();
    }
    if (!current) current = { text: "", start, end, speaker };
    const text = pendingOpeners + word.text;
    pendingOpeners = "";
    current.text += text;
    current.end = Math.max(current.end, end);
    for (const char of text) {
      if (closers[char]) brackets.push(closers[char]);
      else if (char === brackets.at(-1)) brackets.pop();
    }
    previousStart = start;
    previousEnd = end;
    // Punctuation often carries a stray speaker ID; it belongs to the preceding utterance.
    previousSpeaker = punctuationOnly(word.text) ? current.speaker : speaker;
  }
  flush();
  return { segments, skippedSegmentsCount };
}
