import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type OpenAI from "openai";
import type { WorkerConfig } from "./config.js";
import { splitAudioIntoChunks, type AudioChunk } from "./ffmpeg.js";
import { probeAudio } from "./ffprobe.js";
import { formatErrorMessage } from "./retry.js";
import type { TranscriptionJob } from "./supabase.js";
import {
  isDiarizeContentFailure,
  transcribeChunk,
  transcribeChunkWithWhisper,
  type NormalizedSegment,
  type TranscribedChunk,
} from "./transcribe.js";

/** Speaker label for placeholders; matches the whisper (no-diarization) path. */
const MANUAL_PLACEHOLDER_LABEL = "unknown";

/**
 * Recovers a chunk that the diarize model deterministically fails on (the
 * overlap-heavy content 500 / hang). Re-splits the chunk into smaller
 * sub-chunks and transcribes each with diarization; any sub-chunk that still
 * fails the same way falls back to whisper-1 (no speaker labels). Segments are
 * merged back under the original chunk index with a fresh 0-based segmentIndex
 * so the (job_id, chunk_index, segment_index) upsert key stays unique.
 *
 * Known speaker references are intentionally not sent on this path.
 */
export async function transcribeChunkWithDiarizeFallback(options: {
  openai: OpenAI;
  config: WorkerConfig;
  job: TranscriptionJob;
  chunk: AudioChunk;
  chunkStartSec: number;
  promptSuffix?: string | null;
  fallbackDir: string;
  assertHealthy: () => void;
}): Promise<TranscribedChunk> {
  const subchunkSeconds = options.config.diarizeFallbackSubchunkSeconds;
  const outputDir = join(options.fallbackDir, `chunk_${options.chunk.chunkIndex}`);
  await mkdir(outputDir, { recursive: true });

  const subChunks = await splitAudioIntoChunks({
    ffmpegPath: options.config.ffmpegPath,
    inputPath: options.chunk.path,
    outputDir,
    jobId: `${options.job.id}_fb${options.chunk.chunkIndex}`,
    chunkSeconds: subchunkSeconds,
    timeoutMs: options.config.ffmpegTimeoutSeconds * 1000,
  });

  console.log(
    `[worker] chunk ${options.chunk.chunkIndex} split into ${subChunks.length} fallback sub-chunk(s) of ${subchunkSeconds}s`,
  );

  const mergedSegments: NormalizedSegment[] = [];
  let skippedSegmentsCount = 0;
  let sourceSegmentsCount = 0;

  for (const subChunk of subChunks) {
    options.assertHealthy();

    const subChunkStartSec =
      options.chunkStartSec + subChunk.chunkIndex * subchunkSeconds;

    const transcribed = await transcribeSubChunk({
      openai: options.openai,
      config: options.config,
      chunk: subChunk,
      chunkStartSec: subChunkStartSec,
      promptSuffix: options.promptSuffix,
      subchunkSeconds,
    });

    for (const segment of transcribed.segments) {
      mergedSegments.push(segment);
    }
    skippedSegmentsCount += transcribed.skippedSegmentsCount;
    sourceSegmentsCount += transcribed.sourceSegmentsCount;
  }

  mergedSegments.sort((a, b) => a.startSec - b.startSec);

  const segments = mergedSegments.map((segment, index) => ({
    ...segment,
    chunkIndex: options.chunk.chunkIndex,
    segmentIndex: index,
  }));

  return {
    segments,
    skippedSegmentsCount,
    sourceSegmentsCount,
  };
}

async function transcribeSubChunk(options: {
  openai: OpenAI;
  config: WorkerConfig;
  chunk: AudioChunk;
  chunkStartSec: number;
  promptSuffix?: string | null;
  subchunkSeconds: number;
}): Promise<TranscribedChunk> {
  try {
    return await transcribeChunk({
      openai: options.openai,
      model: options.config.openaiTranscriptionModel,
      chunk: options.chunk,
      chunkStartSec: options.chunkStartSec,
      promptSuffix: options.promptSuffix,
      knownSpeakers: undefined,
    });
  } catch (error) {
    if (!isDiarizeContentFailure(error)) {
      throw error;
    }

    console.warn(
      `[worker] sub-chunk ${options.chunk.chunkIndex} fell back to whisper-1 (no diarization); speaker labels need manual review. ${formatErrorMessage(error)}`,
    );

    try {
      return await transcribeChunkWithWhisper({
        openai: options.openai,
        chunk: options.chunk,
        chunkStartSec: options.chunkStartSec,
        promptSuffix: options.promptSuffix,
      });
    } catch (whisperError) {
      if (!isDiarizeContentFailure(whisperError)) {
        throw whisperError;
      }

      console.warn(
        `[worker] sub-chunk ${options.chunk.chunkIndex} failed all transcription fallbacks; saving manual-transcription placeholder for ${options.chunkStartSec}s. ${formatErrorMessage(whisperError)}`,
      );

      return buildManualPlaceholder(options);
    }
  }
}

/**
 * Represents a sub-chunk that no model could transcribe as a single empty
 * placeholder segment covering its time range. The user transcribes it by ear
 * in the web UI. Kept as a real segment (with start/end) so segment playback
 * can replay exactly that span.
 */
async function buildManualPlaceholder(options: {
  config: WorkerConfig;
  chunk: AudioChunk;
  chunkStartSec: number;
  subchunkSeconds: number;
}): Promise<TranscribedChunk> {
  const durationSec = await probeSubChunkDuration(options);

  return {
    segments: [
      createManualPlaceholderSegment({
        chunkIndex: options.chunk.chunkIndex,
        startSec: options.chunkStartSec,
        durationSec,
      }),
    ],
    skippedSegmentsCount: 0,
    sourceSegmentsCount: 0,
  };
}

/**
 * Empty placeholder segment for a span no model could transcribe. Text is empty
 * and the speaker is "unknown" so downstream skip/punctuation heuristics ignore
 * it and pan relabel leaves it alone; the user fills it in by ear.
 */
export function createManualPlaceholderSegment(options: {
  chunkIndex: number;
  startSec: number;
  durationSec: number;
}): NormalizedSegment {
  return {
    speakerLabel: MANUAL_PLACEHOLDER_LABEL,
    startSec: options.startSec,
    endSec: options.startSec + options.durationSec,
    text: "",
    chunkIndex: options.chunkIndex,
    segmentIndex: 0,
    needsManualTranscription: true,
  };
}

async function probeSubChunkDuration(options: {
  config: WorkerConfig;
  chunk: AudioChunk;
  subchunkSeconds: number;
}): Promise<number> {
  try {
    const info = await probeAudio(
      options.config.ffprobePath,
      options.chunk.path,
      options.config.ffmpegTimeoutSeconds * 1000,
    );

    if (info.durationSec && info.durationSec > 0) {
      return info.durationSec;
    }
  } catch (error) {
    console.warn(
      `[worker] failed to probe placeholder sub-chunk duration; using nominal ${options.subchunkSeconds}s. ${formatErrorMessage(error)}`,
    );
  }

  return options.subchunkSeconds;
}
