import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { prepareScribeAudio } from "./ffmpeg.js";
import { transcribeScribe, type ScribeRequestOptions } from "./scribe.js";
import { normalizeScribeWords } from "./scribe-segments.js";

export async function transcribeAudioWithScribe(options: Omit<ScribeRequestOptions, "inputPath"> & {
  inputPath: string;
  workDir: string;
  ffmpegPath: string;
  ffmpegTimeoutMs: number;
  gainDb: number;
  chunkSeconds: number;
  onSending?: () => Promise<void>;
  onReceived?: () => Promise<void>;
}) {
  await mkdir(options.workDir, { recursive: true });
  const tempDir = await mkdtemp(join(options.workDir, "scribe-"));
  try {
    const outputPath = join(tempDir, "audio.flac");
    options.assertHealthy();
    await prepareScribeAudio({ ...options, outputPath, timeoutMs: options.ffmpegTimeoutMs });
    await options.onSending?.();
    const words = await transcribeScribe({ ...options, inputPath: outputPath });
    await options.onReceived?.();
    return normalizeScribeWords(words, options.chunkSeconds);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
