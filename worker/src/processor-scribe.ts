import type { SupabaseClient } from "@supabase/supabase-js";
import type { WorkerConfig } from "./config.js";
import type { TranscriptionJob } from "./supabase.js";
import { transcribeAudioWithScribe } from "./scribe-audio.js";
import { loadTermDictionaryKeyterms } from "./term-dictionaries.js";
import { assertJobClaimActive, updateJobProgress } from "./jobs.js";
import { clearJobSegments, saveSegments } from "./segments.js";
import { PermanentJobFailure } from "./job-failures.js";
import type { NormalizedSegment } from "./transcribe.js";

export async function processScribeJob(options: {
  supabase: SupabaseClient; config: WorkerConfig; job: TranscriptionJob;
  inputPath: string; workDir: string; gainDb: number; audioDurationSec: number | null;
  assertHealthy: () => void; onReceived: () => void;
}) {
  const { supabase, config, job } = options;
  const assertClaim = async () => {
    options.assertHealthy();
    await assertJobClaimActive(supabase, job);
  };
  const keyterms = await loadTermDictionaryKeyterms(supabase, job);
  const result = await transcribeAudioWithScribe({
    ...options, keyterms, apiKey: config.elevenlabsApiKey, model: config.elevenlabsModel,
    timeoutSeconds: config.elevenlabsTimeoutSeconds, ffmpegPath: config.ffmpegPath,
    ffmpegTimeoutMs: config.ffmpegTimeoutSeconds * 1000, chunkSeconds: config.audioChunkSeconds,
    onSending: async () => {
      await assertClaim();
      await updateJobProgress(supabase, job, 15, 0);
    },
    onReceived: async () => {
      options.onReceived();
      await assertClaim();
      await updateJobProgress(supabase, job, 90, 0, options.audioDurationSec);
    },
  });
  if (result.segments.length === 0) {
    throw new PermanentJobFailure(`Scribe produced 0 usable segments; skipped ${result.skippedSegmentsCount}.`, options.audioDurationSec);
  }
  // Preserve existing results until the whole-part request has succeeded.
  await assertClaim();
  await clearJobSegments(supabase, job.id);
  const byChunk = new Map<number, NormalizedSegment[]>();
  for (const segment of result.segments) {
    const group = byChunk.get(segment.chunkIndex) ?? [];
    group.push(segment);
    byChunk.set(segment.chunkIndex, group);
  }
  let saved = 0;
  for (const segments of byChunk.values()) {
    await assertClaim();
    await saveSegments(supabase, job.id, job.user_id, segments);
    saved += segments.length;
    await updateJobProgress(supabase, job, 90 + Math.floor(9 * saved / result.segments.length), result.skippedSegmentsCount);
  }
  return result;
}
