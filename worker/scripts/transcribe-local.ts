import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { transcribeAudioWithScribe } from "../src/scribe-audio.js";
import { computeLevelGainDb, measureLoudness } from "../src/loudness.js";
import { normalizeKeyterms } from "../src/term-dictionaries.js";

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    out: { type: "string" }, keyterms: { type: "string" },
  } });
  if (positionals.length !== 1 || !values.out) {
    throw new Error("Usage: npm run transcribe-local -- <audio> --out <dir> [--keyterms a,b]");
  }
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) throw new Error("Missing required environment variable: ELEVENLABS_API_KEY");
  const positive = (name: string, fallback: number) => {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
    return value;
  };
  const autoLevel = process.env.AUTO_LEVEL_ENABLED?.toLowerCase() || "true";
  if (!["true", "false"].includes(autoLevel)) throw new Error("AUTO_LEVEL_ENABLED must be true or false.");
  const started = Date.now();
  const workDir = await mkdtemp(join(tmpdir(), "transcribe-local-"));
  try {
    const inputPath = resolve(positionals[0]);
    const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
    const ffmpegTimeoutMs = positive("FFMPEG_TIMEOUT_SECONDS", 1800) * 1000;
    const loudness = autoLevel === "true" ? await measureLoudness({ ffmpegPath, inputPath, timeoutMs: ffmpegTimeoutMs }) : null;
    const { keyterms, droppedCount } = normalizeKeyterms(values.keyterms?.split(",") ?? []);
    if (droppedCount) console.warn(`Dropped ${droppedCount} keyterm(s).`);
    const result = await transcribeAudioWithScribe({
      inputPath, workDir, ffmpegPath, ffmpegTimeoutMs,
      gainDb: computeLevelGainDb(loudness?.integratedLufs ?? null), keyterms, apiKey,
      model: process.env.ELEVENLABS_MODEL || "scribe_v3",
      timeoutSeconds: positive("ELEVENLABS_TIMEOUT_SECONDS", 300),
      chunkSeconds: positive("AUDIO_CHUNK_SECONDS", 600), assertHealthy: () => {},
    });
    const outDir = resolve(values.out);
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "segments.json"), JSON.stringify(result.segments, null, 2) + "\n");
    const timestamp = (seconds: number) => {
      const whole = Math.floor(seconds);
      return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map((v) => String(v).padStart(2, "0")).join(":");
    };
    await writeFile(join(outDir, "transcript.md"), result.segments.map((s) => `[${timestamp(s.startSec)}] ${s.speakerLabel}: ${s.text}`).join("\n\n") + "\n");
    const counts: Record<string, number> = {};
    for (const segment of result.segments) counts[segment.speakerLabel] = (counts[segment.speakerLabel] ?? 0) + 1;
    console.log(JSON.stringify({ segments: result.segments.length, segmentsBySpeaker: counts,
      skipped: result.skippedSegmentsCount, elapsedSeconds: (Date.now() - started) / 1000 }, null, 2));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
