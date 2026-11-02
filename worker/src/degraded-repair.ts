import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type OpenAI from "openai";
import type { WorkerConfig } from "./config.js";
import { detectDegradedRegions, type DegradedRegion } from "./degraded-output.js";
import { createManualPlaceholderSegment } from "./diarize-fallback.js";
import { extractAudioRange, type AudioChunk } from "./ffmpeg.js";
import { isDiarizeContentFailure, transcribeChunkWithWhisper, type NormalizedSegment } from "./transcribe.js";

export function replaceDegradedRegions(
  segments: NormalizedSegment[],
  replacements: Array<{ region: DegradedRegion; segments: NormalizedSegment[] }>,
  chunkIndex: number,
): NormalizedSegment[] {
  if (!replacements.length) return segments;
  return [
    ...segments.filter((s) => !replacements.some(({ region }) =>
      s.startSec >= region.startSec && s.endSec <= region.endSec)),
    ...replacements.flatMap((r) => r.segments),
  ].sort((a, b) => a.startSec - b.startSec).map((s, segmentIndex) => ({
    ...s, chunkIndex, segmentIndex,
  }));
}

export async function repairDegradedRegions(options: {
  openai: OpenAI;
  config: WorkerConfig;
  chunk: AudioChunk;
  chunkStartSec: number;
  segments: NormalizedSegment[];
  promptSuffix?: string | null;
  workDir: string;
  assertHealthy: () => void;
}): Promise<{ segments: NormalizedSegment[]; repairedRegions: number; placeholderRegions: number }> {
  const { regions, oversized } = detectDegradedRegions(options.segments);
  for (const r of oversized) {
    console.warn(`[worker] skipped oversized degraded region ${r.startSec}s-${r.endSec}s (${r.reasons.join(", ")})`);
  }
  if (!regions.length) return { segments: options.segments, repairedRegions: 0, placeholderRegions: 0 };

  await mkdir(options.workDir, { recursive: true });
  const repairDir = await mkdtemp(join(options.workDir, "degraded-"));
  const replacements: Array<{ region: DegradedRegion; segments: NormalizedSegment[] }> = [];
  let placeholderRegions = 0;
  try {
    for (const [index, region] of regions.entries()) {
      options.assertHealthy();
      // Extraction errors must escape, even if their messages resemble API errors.
      const chunk = await extractAudioRange({
        ffmpegPath: options.config.ffmpegPath,
        inputPath: options.chunk.path,
        outputPath: join(repairDir, `region_${index}.wav`),
        chunkIndex: options.chunk.chunkIndex,
        startSec: region.startSec - options.chunkStartSec,
        endSec: region.endSec - options.chunkStartSec,
        timeoutMs: options.config.ffmpegTimeoutSeconds * 1000,
      });
      options.assertHealthy();
      let recovered: NormalizedSegment[] | undefined;
      try {
        // E2/E3 hallucinated the Japanese prompt itself on short overlap audio.
        // Neither the default prompt nor the term dictionary is safe here.
        const result = await transcribeChunkWithWhisper({
          openai: options.openai, chunk, chunkStartSec: region.startSec, usePrompt: false,
        });
        const remaining = detectDegradedRegions(result.segments);
        if (!remaining.regions.length && !remaining.oversized.length) recovered = result.segments;
      } catch (error) {
        if (!isDiarizeContentFailure(error)) throw error;
      }
      options.assertHealthy();
      const label = `[worker] degraded region ${region.startSec.toFixed(1)}s-${region.endSec.toFixed(1)}s (${region.reasons.join(", ")})`;
      if (recovered === undefined) {
        placeholderRegions++;
        recovered = [createManualPlaceholderSegment({
          chunkIndex: options.chunk.chunkIndex,
          startSec: region.startSec,
          durationSec: region.endSec - region.startSec,
        })];
        console.warn(`${label}: saving manual-transcription placeholder`);
      } else if (!recovered.length) {
        console.log(`${label}: whisper-1 returned 0 segment(s); discarded original degraded segments`);
      } else {
        console.log(`${label}: whisper-1 recovered ${recovered.length} segment(s)`);
      }
      replacements.push({ region, segments: recovered });
    }
    return {
      segments: replaceDegradedRegions(options.segments, replacements, options.chunk.chunkIndex),
      repairedRegions: replacements.length,
      placeholderRegions,
    };
  } finally {
    await rm(repairDir, { recursive: true, force: true });
  }
}
