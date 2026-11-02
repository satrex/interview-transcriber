import { createReadStream } from "node:fs";
import OpenAI, { APIConnectionTimeoutError } from "openai";
import type { TranscriptionCreateParamsNonStreaming } from "openai/resources/audio/transcriptions";
import type { AudioChunk } from "./ffmpeg.js";
import { formatErrorMessage } from "./retry.js";

export const TRANSCRIPTION_LANGUAGE = "ja";
export const TRANSCRIPTION_PROMPT = [
  "これは日本語のインタビュー音声です。",
  "翻訳せず、日本語のまま文字起こししてください。",
  "口語、相槌、固有名詞、音楽用語を含みます。",
].join("\n");
export const TRANSCRIPTION_TEMPERATURE = 0;
export const NEW_SPEAKER_LABEL_PREFIX = "__new_speaker__";

export type NormalizedSegment = {
  speakerLabel: string;
  startSec: number;
  endSec: number;
  text: string;
  chunkIndex: number;
  segmentIndex: number;
  mixSuspectBoundarySec?: number | null;
  mixSuspectSpeakerLabel?: string | null;
  needsManualTranscription?: boolean;
};

export type TranscribedChunk = {
  segments: NormalizedSegment[];
  skippedSegmentsCount: number;
  sourceSegmentsCount: number;
};

export type OpenAITranscriptionErrorCode =
  | "quota_exceeded"
  | "rate_limited"
  | "unsupported_prompt_for_diarization"
  | "invalid_speaker_reference"
  | "openai_timeout"
  | "openai_error";

export class OpenAITranscriptionError extends Error {
  readonly errorCode: OpenAITranscriptionErrorCode;
  readonly status: number | null;

  constructor(
    message: string,
    options: {
      cause: unknown;
      errorCode: OpenAITranscriptionErrorCode;
      status?: number | null;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "OpenAITranscriptionError";
    this.errorCode = options.errorCode;
    this.status = options.status ?? null;
  }
}

/**
 * True when a chunk failure looks like the deterministic diarize content bug:
 * the server 500s (or hangs into a timeout) on overlap-heavy audio. These are
 * not recovered by retry; the caller should fall back to sub-chunking.
 */
export function isDiarizeContentFailure(error: unknown): boolean {
  return (
    error instanceof OpenAITranscriptionError &&
    ((error.status !== null && error.status >= 500) ||
      error.errorCode === "openai_timeout")
  );
}

type DiarizedTranscriptionResponse = {
  segments?: Array<{
    speaker?: string;
    start?: number;
    end?: number;
    text?: string;
  }>;
};

export function createOpenAIClient(apiKey: string, timeoutSeconds: number) {
  return new OpenAI({
    apiKey,
    timeout: timeoutSeconds * 1000,
    maxRetries: 0,
  });
}

export async function transcribeChunk(options: {
  openai: OpenAI;
  model: string;
  chunk: AudioChunk;
  chunkStartSec: number;
  promptSuffix?: string | null;
  knownSpeakers?: Array<{ name: string; displayLabel: string; dataUrl: string }>;
}): Promise<TranscribedChunk> {
  const transcription = await createTranscriptionWithRetry({
    ...options,
    useDiarization: true,
  });

  return normalizeTranscriptionResponse(transcription, {
    chunkIndex: options.chunk.chunkIndex,
    chunkStartSec: options.chunkStartSec,
    knownSpeakers: options.knownSpeakers,
  });
}

/**
 * Fallback transcription with whisper-1 (verbose_json). Produces no speaker
 * labels — every segment lands on "unknown" and needs manual speaker review.
 * Also used without a prompt to repair locally degraded output.
 */
export async function transcribeChunkWithWhisper(options: {
  openai: OpenAI;
  chunk: AudioChunk;
  chunkStartSec: number;
  promptSuffix?: string | null;
  usePrompt?: boolean;
}): Promise<TranscribedChunk> {
  const transcription = await createTranscriptionWithRetry({
    openai: options.openai,
    model: "whisper-1",
    chunk: options.chunk,
    promptSuffix: options.promptSuffix,
    useDiarization: false,
    usePrompt: options.usePrompt,
  });

  return normalizeTranscriptionResponse(transcription, {
    chunkIndex: options.chunk.chunkIndex,
    chunkStartSec: options.chunkStartSec,
    knownSpeakers: undefined,
  });
}

function normalizeTranscriptionResponse(
  transcription: DiarizedTranscriptionResponse,
  context: {
    chunkIndex: number;
    chunkStartSec: number;
    knownSpeakers?: Array<{ name: string; displayLabel: string; dataUrl: string }>;
  },
): TranscribedChunk {
  if (!Array.isArray(transcription.segments)) {
    const error = new Error("OpenAI transcription response did not include segments.");
    throw new OpenAITranscriptionError(error.message, {
      cause: error,
      errorCode: "openai_error",
    });
  }

  const segments: NormalizedSegment[] = [];
  let skippedSegmentsCount = 0;
  let segmentIndex = 0;

  for (const segment of transcription.segments) {
    const normalized = normalizeSegment(
      segment,
      context.chunkIndex,
      context.chunkStartSec,
      context.knownSpeakers,
    );

    if (!normalized) {
      skippedSegmentsCount += 1;
      continue;
    }

    segments.push({
      ...normalized,
      segmentIndex,
    });
    segmentIndex += 1;
  }

  return {
    segments,
    skippedSegmentsCount,
    sourceSegmentsCount: transcription.segments.length,
  };
}

export function buildTranscriptionRequest(options: {
  file: TranscriptionCreateParamsNonStreaming["file"];
  model: string;
  promptSuffix?: string | null;
  knownSpeakers?: Array<{ name: string; dataUrl: string }>;
  useDiarization: boolean;
  usePrompt?: boolean;
}): TranscriptionCreateParamsNonStreaming {
  const request: TranscriptionCreateParamsNonStreaming = {
    file: options.file,
    model: options.model,
    language: TRANSCRIPTION_LANGUAGE,
    response_format: options.useDiarization ? "diarized_json" : "verbose_json",
    temperature: TRANSCRIPTION_TEMPERATURE,
  };

  if (options.useDiarization) {
    request.chunking_strategy = "auto";
  }
  const promptText = buildTranscriptionPrompt(options.promptSuffix);

  if (!options.useDiarization && options.usePrompt !== false && promptText) {
    request.prompt = promptText;
  }

  if (options.knownSpeakers && options.knownSpeakers.length > 0) {
    request.known_speaker_names = options.knownSpeakers.map((speaker) => speaker.name);
    request.known_speaker_references = options.knownSpeakers.map(
      (speaker) => speaker.dataUrl,
    );
  }
  return request;
}

async function createTranscriptionWithRetry(options: {
  openai: OpenAI;
  model: string;
  chunk: AudioChunk;
  promptSuffix?: string | null;
  knownSpeakers?: Array<{ name: string; dataUrl: string }>;
  useDiarization: boolean;
  usePrompt?: boolean;
}) {
  let attempt = 1;

  while (true) {
    const startedAt = Date.now();

    try {
      const request = buildTranscriptionRequest({
        ...options,
        file: createReadStream(options.chunk.path),
      });

      const transcription = (await options.openai.audio.transcriptions.create(
        request,
      )) as DiarizedTranscriptionResponse;
      const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(
        `[worker] chunk ${options.chunk.chunkIndex} transcribed in ${elapsedSeconds}s (${options.chunk.bytes} bytes)`,
      );
      return transcription;
    } catch (error) {
      const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      const classification = classifyOpenAITranscriptionError(error);

      if (!classification.retryable || attempt >= classification.maxAttempts) {
        throw new OpenAITranscriptionError(formatErrorMessage(error), {
          cause: error,
          errorCode: classification.errorCode,
          status: extractOpenAIStatus(error),
        });
      }

      const delayMs = classification.delayMs(attempt);
      console.warn(
        `[worker] OpenAI transcription ${classification.errorCode} for chunk ${options.chunk.chunkIndex} failed after ${elapsedSeconds}s; retrying attempt ${attempt + 1}/${classification.maxAttempts} in ${delayMs}ms: ${formatErrorMessage(error)}`,
      );
      await sleep(delayMs);
      attempt += 1;
    }
  }
}

function buildTranscriptionPrompt(promptSuffix?: string | null) {
  return [TRANSCRIPTION_PROMPT, promptSuffix?.trim()].filter(Boolean).join("\n\n");
}

export function classifyOpenAITranscriptionError(error: unknown): {
  delayMs: (attempt: number) => number;
  errorCode: OpenAITranscriptionErrorCode;
  maxAttempts: number;
  retryable: boolean;
} {
  const message = formatErrorMessage(error).toLowerCase();
  const apiCode = extractOpenAIErrorCode(error).toLowerCase();
  const status = extractOpenAIStatus(error);
  const isQuotaFailure =
    apiCode === "insufficient_quota" ||
    message.includes("exceeded your current quota") ||
    message.includes("check your plan and billing");
  const isUnsupportedPromptForDiarization =
    status === 400 &&
    message.includes("prompt is not supported") &&
    message.includes("diarization");
  const isInvalidSpeakerReference =
    status === 400 &&
    (message.includes("speaker reference") ||
      message.includes("known_speaker") ||
      message.includes("known speaker"));

  if (isQuotaFailure) {
    return {
      delayMs: () => 0,
      errorCode: "quota_exceeded",
      maxAttempts: 1,
      retryable: false,
    };
  }

  if (isUnsupportedPromptForDiarization) {
    return {
      delayMs: () => 0,
      errorCode: "unsupported_prompt_for_diarization",
      maxAttempts: 1,
      retryable: false,
    };
  }

  if (isInvalidSpeakerReference) {
    return {
      delayMs: () => 0,
      errorCode: "invalid_speaker_reference",
      maxAttempts: 1,
      retryable: false,
    };
  }

  if (
    error instanceof APIConnectionTimeoutError ||
    message.includes("request timed out")
  ) {
    return {
      delayMs: (attempt) => attempt * 15_000,
      errorCode: "openai_timeout",
      maxAttempts: 3,
      retryable: true,
    };
  }

  if (
    status === 429 ||
    message.includes("rate limit") ||
    message.includes("too many requests")
  ) {
    return {
      delayMs: (attempt) => attempt * 30_000,
      errorCode: "rate_limited",
      maxAttempts: 3,
      retryable: true,
    };
  }

  if (
    (status !== null && status >= 500) ||
    message.includes("the server had an error")
  ) {
    return {
      delayMs: (attempt) => attempt * 30_000,
      errorCode: "openai_error",
      maxAttempts: 5,
      retryable: true,
    };
  }

  return {
    delayMs: (attempt) => {
      const baseDelayMs = 2_000 * 2 ** (attempt - 1);
      const jitterMs = Math.floor(Math.random() * 1_000);
      return Math.min(10_000, baseDelayMs) + jitterMs;
    },
    errorCode: "openai_error",
    maxAttempts: 4,
    retryable: true,
  };
}

function extractOpenAIErrorCode(error: unknown) {
  if (!error || typeof error !== "object") {
    return "";
  }

  const directCode = "code" in error ? error.code : null;

  if (typeof directCode === "string") {
    return directCode;
  }

  const nestedError = "error" in error ? error.error : null;

  if (nestedError && typeof nestedError === "object" && "code" in nestedError) {
    const nestedCode = nestedError.code;
    return typeof nestedCode === "string" ? nestedCode : "";
  }

  return "";
}

function extractOpenAIStatus(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return null;
  }

  return typeof error.status === "number" ? error.status : null;
}

function sleep(delayMs: number) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function normalizeSegment(
  segment: NonNullable<DiarizedTranscriptionResponse["segments"]>[number],
  chunkIndex: number,
  chunkStartSec: number,
  knownSpeakers?: Array<{ name: string; displayLabel: string }>,
): Omit<NormalizedSegment, "segmentIndex"> | null {
  if (typeof segment.start !== "number" || typeof segment.end !== "number") {
    throw new Error(`OpenAI segment is missing timestamps for chunk ${chunkIndex}.`);
  }

  const text = segment.text?.trim();

  if (!text) {
    return null;
  }

  const knownSpeaker = knownSpeakers?.find((speaker) => speaker.name === segment.speaker);
  const speakerLabel =
    knownSpeaker?.displayLabel ||
    (knownSpeakers && knownSpeakers.length > 0 && isApiGeneratedSpeakerLabel(segment.speaker)
      ? `${NEW_SPEAKER_LABEL_PREFIX}${segment.speaker}`
      : segment.speaker || "unknown");

  return {
    speakerLabel,
    startSec: roundSeconds(chunkStartSec + segment.start),
    endSec: roundSeconds(chunkStartSec + segment.end),
    text,
    chunkIndex,
  };
}

function roundSeconds(value: number) {
  return Math.round(value * 1000) / 1000;
}

function isApiGeneratedSpeakerLabel(value: string | undefined) {
  return Boolean(value && /^[A-Z]$/.test(value));
}
