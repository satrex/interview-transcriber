import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyScribeError, ScribeTranscriptionError, transcribeScribe } from "../src/scribe.js";

async function run(t: TestContext, fetcher: typeof fetch, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "scribe-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputPath = join(dir, "audio.flac");
  await writeFile(inputPath, "synthetic file");
  return transcribeScribe({ inputPath, apiKey: "fake-key", model: "scribe_v3", timeoutSeconds: 10,
    assertHealthy: () => {}, sleep: async () => {}, fetch: fetcher, ...extra });
}

test("multipart request fields, repeated keyterms and no num_speakers", async (t) => {
  const words = [{ type: "word", text: "架空", start: 0, end: 1 }];
  const result = await run(t, async (url, init) => {
    assert.equal(url, "https://api.elevenlabs.io/v1/speech-to-text");
    assert.equal(init?.method, "POST");
    assert.deepEqual(init?.headers, { "xi-api-key": "fake-key" });
    const form = init?.body as FormData;
    for (const [key, value] of Object.entries({ model_id: "scribe_v3", language_code: "jpn", diarize: "true",
      timestamps_granularity: "word", tag_audio_events: "false", temperature: "0" })) assert.equal(form.get(key), value);
    assert.equal(form.has("num_speakers"), false);
    assert.deepEqual(form.getAll("keyterms"), ["架空語", "test term"]);
    assert.equal((form.get("file") as Blob).type, "audio/flac");
    assert.ok(init?.signal);
    return Response.json({ words });
  }, { keyterms: ["架空語", "test term"] });
  assert.deepEqual(result, words);
});

for (const [status, code, attempts] of [[402, "quota_exceeded", 1], [401, "transcription_auth_error", 1],
  [403, "transcription_auth_error", 1], [429, "rate_limited", 3], [500, "transcription_error", 4],
  [503, "transcription_error", 4], [400, "transcription_error", 1], [422, "transcription_error", 1]] as const) {
  test(`HTTP ${status}: classification, attempts, delays and health checks`, async (t) => {
    let calls = 0, healthy = 0;
    const delays: number[] = [];
    await assert.rejects(run(t, async () => { calls++; return new Response("not JSON", { status }); }, {
      assertHealthy: () => { healthy++; }, sleep: async (ms: number) => { delays.push(ms); },
    }), (error: unknown) => error instanceof ScribeTranscriptionError && error.errorCode === code && error.status === status);
    assert.equal(calls, attempts);
    assert.equal(healthy, attempts);
    assert.deepEqual(delays, Array.from({ length: attempts - 1 }, (_, i) => (i + 1) * (status === 429 ? 30000 : 15000)));
  });
}

test("quota code/status beats 401 authentication and accepts nested detail", async (t) => {
  for (const field of ["code", "status"]) for (const value of ["insufficient_credits", "quota_exceeded"]) {
    let calls = 0;
    await assert.rejects(run(t, async () => { calls++; return Response.json({ detail: { [field]: value } }, { status: 401 }); }),
      (e: unknown) => e instanceof ScribeTranscriptionError && e.errorCode === "quota_exceeded");
    assert.equal(calls, 1);
  }
});

test("network failures retry 4 times; timeout only twice", async (t) => {
  for (const [name, code, count] of [["TypeError", "transcription_error", 4], ["TimeoutError", "transcription_timeout", 2]] as const) {
    let calls = 0;
    await assert.rejects(run(t, async () => { calls++; const e = new Error("failure"); e.name = name; throw e; }),
      (e: unknown) => e instanceof ScribeTranscriptionError && e.errorCode === code && e.retryable);
    assert.equal(calls, count);
  }
});

test("400/422 keyterms rejection retries once without terms, including array detail", async (t) => {
  for (const status of [400, 422]) {
    let calls = 0;
    await assert.rejects(run(t, async (_url, init) => {
      assert.deepEqual((init?.body as FormData).getAll("keyterms"), calls++ === 0 ? ["架空"] : []);
      return Response.json({ detail: [{ param: "keyterms", msg: "invalid keyterms" }] }, { status });
    }, { keyterms: ["架空"] }), ScribeTranscriptionError);
    assert.equal(calls, 2);
  }
  let calls = 0;
  assert.deepEqual(await run(t, async () => ++calls === 1
    ? Response.json({ detail: { message: "bad keyterms" } }, { status: 400 }) : Response.json({ words: [] }), { keyterms: ["架空"] }), []);
  assert.equal(calls, 2);
  assert.equal(classifyScribeError(422, { detail: [null, 2, "bad", { message: "unrelated" }] }).keytermsRejected, false);
});

test("missing words errors, and failed heartbeat prevents the next request", async (t) => {
  await assert.rejects(run(t, async () => Response.json({ words: null })), ScribeTranscriptionError);
  let calls = 0, healthy = 0;
  await assert.rejects(run(t, async () => { calls++; return new Response("failure", { status: 500 }); }, {
    assertHealthy: () => { if (++healthy === 2) throw new Error("lost claim"); },
  }), /lost claim/);
  assert.equal(calls, 1);
});

for (const cause of [
  { code: "UND_ERR_HEADERS_TIMEOUT" }, { name: "HeadersTimeoutError" },
  { code: "UND_ERR_BODY_TIMEOUT" }, { name: "BodyTimeoutError" },
]) {
  for (const phase of ["headers", "body"]) {
    test(`undici ${JSON.stringify(cause)} during ${phase} uses two timeout attempts`, async (t) => {
      let calls = 0, healthy = 0;
      const delays: number[] = [];
      const failure = new TypeError("fetch failed", { cause });
      await assert.rejects(run(t, async () => {
        calls++;
        if (phase === "headers") throw failure;
        const response = Response.json({ words: [] });
        response.text = async () => { throw failure; };
        return response;
      }, { assertHealthy: () => { healthy++; }, sleep: async (ms: number) => { delays.push(ms); } }),
      (e: unknown) => e instanceof ScribeTranscriptionError && e.errorCode === "transcription_timeout" && e.status === null && e.retryable);
      assert.equal(calls, 2);
      assert.equal(healthy, 2);
      assert.deepEqual(delays, [15000]);
    });
  }
}

test("unrelated undici connection errors retain four attempts", async (t) => {
  let calls = 0;
  await assert.rejects(run(t, async () => {
    calls++;
    throw new TypeError("fetch failed", { cause: { code: "ECONNRESET", name: "SocketError" } });
  }), (e: unknown) => e instanceof ScribeTranscriptionError && e.errorCode === "transcription_error");
  assert.equal(calls, 4);
});
