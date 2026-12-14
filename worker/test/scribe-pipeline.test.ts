import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadConfig } from "../src/config.js";
import { processScribeJob } from "../src/processor-scribe.js";
import { PermanentJobFailure } from "../src/job-failures.js";
import { ScribeTranscriptionError } from "../src/scribe.js";
import { transcribeAudioWithScribe } from "../src/scribe-audio.js";
import type { TranscriptionJob } from "../src/supabase.js";
const exec = promisify(execFile);
const words = [
  { type: "word", text: "架空の朝", start: 0, end: 0.5, speaker_id: "s1" },
  { type: "word", text: "架空の夜", start: 1, end: 1.5, speaker_id: "s2" },
];
async function setup(t: TestContext) {
  try { await exec("ffmpeg", ["-version"]); } catch { t.skip("ffmpeg unavailable"); return null; }
  const dir = await mkdtemp(join(tmpdir(), "scribe-pipeline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputPath = join(dir, "input.wav");
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", inputPath]);
  return { dir, inputPath };
}

function fakeDatabase(events: string[], loseClaimAt = Infinity) {
  let checks = 0;
  return {
    from(table: string) {
      let operation = "claim";
      const chain = {
        select() { return chain; }, eq() { return chain; },
        update(value: { progress: number; processed_audio_seconds?: number }) {
          operation = "progress";
          events.push(`progress:${value.progress}`);
          if (value.progress === 90) assert.equal(value.processed_audio_seconds, 2);
          return chain;
        },
        delete() { operation = "delete"; events.push("delete"); return chain; },
        upsert(rows: Array<{ chunk_index: number; segment_index: number }>) {
          operation = "save";
          assert.equal(table, "transcription_segments");
          assert.equal(rows.length, 1);
          assert.equal(rows[0].segment_index, 0);
          events.push(`save:${rows[0].chunk_index}`);
          return chain;
        },
        async maybeSingle() {
          if (operation === "claim") { events.push("claim"); checks++; }
          return { data: checks >= loseClaimAt ? null : { id: "job" }, error: null };
        },
        then(resolve: (value: { data: never[]; error: null }) => unknown) { return Promise.resolve(resolve({ data: [], error: null })); },
      };
      return chain;
    },
  } as unknown as SupabaseClient;
}

test("Scribe job preserves results on API failure and checks claims before delete/save", async (t) => {
  const setupResult = await setup(t);
  if (!setupResult) return;
  const { dir, inputPath } = setupResult;
  for (const mode of ["success", "api-failure", "empty", "lost-before-delete", "lost-before-save"] as const) {
    const events: string[] = [];
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
      events.push("api");
      return mode === "api-failure" ? new Response("denied", { status: 401 }) : Response.json({ words: mode === "empty" ? [] : words });
    });
    const promise = processScribeJob({
      supabase: fakeDatabase(events, mode === "lost-before-delete" ? 3 : mode === "lost-before-save" ? 4 : Infinity),
      config: loadConfig({ ELEVENLABS_API_KEY: "fake", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "fake", AUDIO_CHUNK_SECONDS: "1" }),
      job: { id: "job", user_id: "user", term_dictionary_id: null, worker_id: "worker", attempt_count: 1 } as TranscriptionJob,
      inputPath, workDir: dir, gainDb: 0, audioDurationSec: 2,
      assertHealthy: () => { events.push("healthy"); }, onReceived: () => { events.push("received"); },
    });
    if (mode === "success") {
      const result = await promise;
      assert.equal(result.segments.length, 2);
      assert.deepEqual(events.filter(e => e.startsWith("progress:")), ["progress:15", "progress:90", "progress:94", "progress:99"]);
      for (const event of ["delete", "save:0", "save:1"]) {
        const index = events.indexOf(event);
        assert.deepEqual(events.slice(index - 2, index), ["healthy", "claim"]);
        assert.ok(index > events.indexOf("received"));
      }
    } else {
      await assert.rejects(promise, mode === "api-failure" ? ScribeTranscriptionError : mode === "empty" ? PermanentJobFailure : /Lost ownership/);
      if (mode !== "lost-before-save") assert.equal(events.includes("delete"), false);
      assert.equal(events.some(e => e.startsWith("save:")), false);
      assert.equal(events.includes("received"), mode !== "api-failure");
    }
    assert.deepEqual(await readdir(dir), ["input.wav"]);
    fetchMock.mock.restore();
  }
});

test("production core sends real FLAC with shared audio properties and removes it", async (t) => {
  const setupResult = await setup(t);
  if (!setupResult) return;
  const { dir, inputPath } = setupResult;
  const result = await transcribeAudioWithScribe({
    inputPath, workDir: dir, ffmpegPath: "ffmpeg", ffmpegTimeoutMs: 10000, gainDb: 4,
    apiKey: "fake", model: "scribe_v3", timeoutSeconds: 10, chunkSeconds: 1, assertHealthy: () => {},
    fetch: async (_url, init) => {
      const file = (init?.body as FormData).get("file") as Blob;
      const buffer = Buffer.from(await file.arrayBuffer());
      assert.equal(buffer.subarray(0, 4).toString(), "fLaC");
      const captured = join(dir, "captured.flac");
      await writeFile(captured, buffer);
      const { stdout } = await exec("ffprobe", ["-v", "error", "-show_streams", "-of", "json", captured]);
      const stream = JSON.parse(stdout).streams[0];
      assert.equal(stream.channels, 1);
      assert.equal(stream.sample_rate, "16000");
      return Response.json({ words });
    },
  });
  assert.equal(result.segments.length, 2);
  assert.deepEqual((await readdir(dir)).sort(), ["captured.flac", "input.wav"]);
});

test("local CLI writes JSON/Markdown and speaker segment counts without Supabase or env files", async (t) => {
  const setupResult = await setup(t);
  if (!setupResult) return;
  const { dir, inputPath } = setupResult;
  const mockPath = join(dir, "mock-fetch.mjs");
  await writeFile(mockPath, `const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    if (ms !== 300000) throw new Error("Unexpected default Scribe timeout: " + ms);
    return originalTimeout(ms);
  };
  globalThis.fetch = async (url) => {
    if (url !== "https://api.elevenlabs.io/v1/speech-to-text") throw new Error("Unexpected network access");
    return Response.json({ words: ${JSON.stringify(words)} });
  };`);
  const out = join(dir, "out");
  const { stdout } = await exec(process.execPath, ["--import", "tsx", "--import", mockPath,
    resolve("scripts/transcribe-local.ts"), inputPath, "--out", out, "--keyterms", "架空"], {
    // No Supabase configuration, dotenv loading, or inherited credentials.
    env: { NODE_ENV: "test", PATH: process.env.PATH, ELEVENLABS_API_KEY: "fake", AUTO_LEVEL_ENABLED: "false" },
  });
  assert.equal(JSON.parse(await readFile(join(out, "segments.json"), "utf8")).length, 2);
  assert.equal(await readFile(join(out, "transcript.md"), "utf8"), "[00:00:00] A: 架空の朝\n\n[00:00:01] B: 架空の夜\n");
  assert.deepEqual(JSON.parse(stdout).segmentsBySpeaker, { A: 1, B: 1 });
});
