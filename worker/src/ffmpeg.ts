import { execFile } from "node:child_process";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type AudioChunk = {
  chunkIndex: number;
  path: string;
  bytes: number;
};

type SplitAudioOptions = {
  ffmpegPath: string;
  inputPath: string;
  outputDir: string;
  jobId: string;
  chunkSeconds: number;
  timeoutMs: number;
  gainDb?: number;
};

export async function splitAudioIntoChunks(options: SplitAudioOptions) {
  await mkdir(options.outputDir, { recursive: true });

  await execFileAsync(
    options.ffmpegPath,
    buildSplitAudioArgs(options),
    { timeout: options.timeoutMs, killSignal: "SIGKILL" },
  );

  const files = await readdir(options.outputDir);
  const chunks = await Promise.all(
    files
      .map((filename) => parseChunkFilename(options.jobId, filename))
      .filter((chunk): chunk is { filename: string; chunkIndex: number } =>
        Boolean(chunk),
      )
      .map(async ({ filename, chunkIndex }) => {
        const path = join(options.outputDir, filename);
        const fileStat = await stat(path);

        return {
          chunkIndex,
          path,
          bytes: fileStat.size,
        } satisfies AudioChunk;
      }),
  );

  return chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
}

function parseChunkFilename(jobId: string, filename: string) {
  const match = filename.match(
    new RegExp(`^${escapeRegExp(jobId)}_chunk_(\\d{3})\\.wav$`),
  );

  if (!match) {
    return null;
  }

  return {
    filename,
    chunkIndex: Number.parseInt(match[1], 10),
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function extractAudioRange(options: {
  ffmpegPath: string;
  inputPath: string;
  outputPath: string;
  chunkIndex: number;
  startSec: number;
  endSec: number;
  timeoutMs: number;
}): Promise<AudioChunk> {
  if (options.startSec < 0 || options.endSec <= options.startSec) {
    throw new Error("Invalid audio extraction range.");
  }
  await execFileAsync(options.ffmpegPath, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ss", options.startSec.toFixed(3),
    "-t", (options.endSec - options.startSec).toFixed(3),
    "-i", options.inputPath, "-vn", "-map", "0:a:0",
    "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", options.outputPath,
  ], { timeout: options.timeoutMs, killSignal: "SIGKILL" });
  return {
    chunkIndex: options.chunkIndex,
    path: options.outputPath,
    bytes: (await stat(options.outputPath)).size,
  };
}

export function buildSplitAudioArgs(options: Pick<SplitAudioOptions, "inputPath" | "outputDir" | "jobId" | "chunkSeconds" | "gainDb">): string[] {
  const outputPattern = join(options.outputDir, `${options.jobId}_chunk_%03d.wav`);
  return [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      options.inputPath,
      "-vn",
      "-map",
      "0:a:0",
      ...buildAudioFilterArgs(options.gainDb),
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      "-f",
      "segment",
      "-segment_time",
      String(options.chunkSeconds),
      "-segment_start_number",
      "0",
      "-reset_timestamps",
      "1",
      outputPattern,
    ];
}

function buildAudioFilterArgs(gainDb?: number): string[] {
  // Output -ac runs after filters; downmix first to match the measurement.
  return Number.isFinite(gainDb) && gainDb! > 0
    ? ["-af", `aformat=channel_layouts=mono,volume=${gainDb}dB,alimiter=limit=0.89:level=0`]
    : [];
}

export function buildScribeAudioArgs(options: { inputPath: string; outputPath: string; gainDb?: number }): string[] {
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", options.inputPath,
    "-vn", "-map", "0:a:0", ...buildAudioFilterArgs(options.gainDb),
    "-ac", "1", "-ar", "16000", "-c:a", "flac", options.outputPath];
}

export async function prepareScribeAudio(options: {
  ffmpegPath: string; inputPath: string; outputPath: string; gainDb: number; timeoutMs: number;
}) {
  await execFileAsync(options.ffmpegPath, buildScribeAudioArgs(options),
    { timeout: options.timeoutMs, killSignal: "SIGKILL" });
}
