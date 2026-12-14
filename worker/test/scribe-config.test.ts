import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { normalizeKeyterms } from "../src/term-dictionaries.js";
import { buildScribeAudioArgs, buildSplitAudioArgs } from "../src/ffmpeg.js";

test("engine defaults, required keys and unknown engines never silently fall back", () => {
  const env = { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "fake" };
  const scribe = loadConfig({ ...env, ELEVENLABS_API_KEY: "fake-scribe" });
  assert.equal(scribe.transcriptionEngine, "scribe");
  assert.equal(scribe.elevenlabsModel, "scribe_v3");
  assert.equal(scribe.elevenlabsTimeoutSeconds, 300);
  assert.equal(loadConfig({ ...env, ELEVENLABS_API_KEY: "fake", ELEVENLABS_TIMEOUT_SECONDS: "600" }).elevenlabsTimeoutSeconds, 600);
  assert.equal(scribe.openaiApiKey, "");
  const openai = loadConfig({ ...env, TRANSCRIPTION_ENGINE: "openai", OPENAI_API_KEY: "fake-openai" });
  assert.equal(openai.elevenlabsApiKey, "");
  assert.equal(openai.openaiApiKey, "fake-openai");
  assert.throws(() => loadConfig({ ...env, OPENAI_API_KEY: "fake" }), /ELEVENLABS_API_KEY/);
  assert.throws(() => loadConfig({ ...env, TRANSCRIPTION_ENGINE: "openai", ELEVENLABS_API_KEY: "fake" }), /OPENAI_API_KEY/);
  for (const value of ["", "unknown", "Scribe"]) assert.throws(() => loadConfig({ ...env, TRANSCRIPTION_ENGINE: value }), /TRANSCRIPTION_ENGINE/);
  assert.throws(() => loadConfig({ ...env, ELEVENLABS_API_KEY: "fake", ELEVENLABS_TIMEOUT_SECONDS: "0" }), /ELEVENLABS_TIMEOUT_SECONDS/);
});

test("keyterm sanitation, deduplication, word/character/count bounds", () => {
  assert.deepEqual(normalizeKeyterms([" <架空> ", "{架空}", "[a]\\b", " a  b\nc ", "", "あ".repeat(51), "a b c d e f"]),
    { keyterms: ["架空", "ab", "a b c"], droppedCount: 4 });
  assert.equal(normalizeKeyterms(["あ".repeat(50), "a b c d e"]).keyterms.length, 2);
  const result = normalizeKeyterms(Array.from({ length: 102 }, (_, i) => `架空${i}`));
  assert.equal(result.keyterms.length, 100);
  assert.equal(result.droppedCount, 2);
});

test("FLAC shares chunk gain filter, mono and 16kHz while preserving chunk command", () => {
  for (const gainDb of [0, 13.6]) {
    const scribe = buildScribeAudioArgs({ inputPath: "/in.wav", outputPath: "/out.flac", gainDb });
    const split = buildSplitAudioArgs({ inputPath: "/in.wav", outputDir: "/chunks", jobId: "job", chunkSeconds: 300, gainDb });
    assert.deepEqual(scribe.slice(0, scribe.indexOf("-c:a")), split.slice(0, split.indexOf("-c:a")));
    assert.deepEqual(scribe.slice(scribe.indexOf("-c:a")), ["-c:a", "flac", "/out.flac"]);
  }
});
