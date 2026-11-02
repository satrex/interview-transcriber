import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTranscriptionRequest,
  TRANSCRIPTION_PROMPT,
  classifyOpenAITranscriptionError,
  isDiarizeContentFailure,
  OpenAITranscriptionError,
} from "../src/transcribe.js";

test("classifies HTTP 5xx errors with the long backoff", () => {
  const classification = classifyOpenAITranscriptionError({
    status: 500,
    message: "Internal server error",
  });

  assert.equal(classification.errorCode, "openai_error");
  assert.equal(classification.retryable, true);
  assert.equal(classification.maxAttempts, 5);
  assert.deepEqual(
    [1, 2, 3, 4].map((attempt) => classification.delayMs(attempt)),
    [30_000, 60_000, 90_000, 120_000],
  );
});

test("classifies the server-error message as a 5xx-style failure", () => {
  const classification = classifyOpenAITranscriptionError(
    new Error("The server had an error while processing the request."),
  );

  assert.equal(classification.errorCode, "openai_error");
  assert.equal(classification.maxAttempts, 5);
  assert.equal(classification.delayMs(1), 30_000);
});

test("isDiarizeContentFailure triggers on 5xx and timeout, not on 4xx", () => {
  const serverError = new OpenAITranscriptionError("500", {
    cause: null,
    errorCode: "openai_error",
    status: 500,
  });
  const timeout = new OpenAITranscriptionError("timed out", {
    cause: null,
    errorCode: "openai_timeout",
  });
  const badRequest = new OpenAITranscriptionError("400", {
    cause: null,
    errorCode: "invalid_speaker_reference",
    status: 400,
  });

  assert.equal(isDiarizeContentFailure(serverError), true);
  assert.equal(isDiarizeContentFailure(timeout), true);
  assert.equal(isDiarizeContentFailure(badRequest), false);
  assert.equal(isDiarizeContentFailure(new Error("plain error")), false);
});


test("whisper repair omits both prompts while default whisper and diarize stay unchanged", () => {
  const options = { file: new File([], "test.wav"), model: "whisper-1", useDiarization: false, promptSuffix: "dictionary" };
  const repair = buildTranscriptionRequest({ ...options, usePrompt: false });
  assert.equal(Object.hasOwn(repair, "prompt"), false);
  assert.equal(repair.response_format, "verbose_json");
  assert.equal(buildTranscriptionRequest(options).prompt, `${TRANSCRIPTION_PROMPT}\n\ndictionary`);
  assert.equal(buildTranscriptionRequest({ ...options, promptSuffix: undefined }).prompt, TRANSCRIPTION_PROMPT);
  const diarize = buildTranscriptionRequest({ ...options, model: "gpt-4o-transcribe-diarize", useDiarization: true,
    knownSpeakers: [{ name: "speaker", dataUrl: "data:audio/wav;base64,AA==" }] });
  assert.equal(Object.hasOwn(diarize, "prompt"), false);
  assert.equal(diarize.response_format, "diarized_json");
  assert.equal(diarize.chunking_strategy, "auto");
  assert.deepEqual(diarize.known_speaker_names, ["speaker"]);
  assert.deepEqual(diarize.known_speaker_references, ["data:audio/wav;base64,AA=="]);
});
