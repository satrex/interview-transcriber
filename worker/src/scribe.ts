import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import type { ScribeWord } from "./scribe-segments.js";

export type ScribeErrorCode = "quota_exceeded" | "transcription_auth_error" | "rate_limited" | "transcription_timeout" | "transcription_error";
export class ScribeTranscriptionError extends Error {
  constructor(message: string, readonly errorCode: ScribeErrorCode,
    readonly status: number | null = null, readonly retryable = false) {
    super(message);
    this.name = "ScribeTranscriptionError";
  }
}

function errorFields(value: unknown): Array<{ key: string; value: string }> {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" ? [{ key, value: item }] : errorFields(item));
}

function isTimeoutError(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const { code, name, cause } = error as { code?: unknown; name?: unknown; cause?: unknown };
    // Undici wraps its own header/body deadlines in fetch errors before our signal expires.
    if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT" ||
      name === "HeadersTimeoutError" || name === "BodyTimeoutError" ||
      name === "TimeoutError" || name === "AbortError") return true;
    error = cause;
  }
  return false;
}

export function classifyScribeError(status: number | null, body: unknown, timeout = false) {
  const fields = errorFields(body);
  const quota = fields.some(({ key, value }) =>
    (key === "code" || key === "status") && ["insufficient_credits", "quota_exceeded"].includes(value));
  let errorCode: ScribeErrorCode = "transcription_error";
  let maxAttempts = 1;
  if (status === 402 || quota) errorCode = "quota_exceeded";
  else if (status === 401 || status === 403) errorCode = "transcription_auth_error";
  else if (status === 429) { errorCode = "rate_limited"; maxAttempts = 3; }
  else if (timeout) { errorCode = "transcription_timeout"; maxAttempts = 2; }
  else if (status === null || status >= 500) maxAttempts = 4;
  const keytermsRejected = (status === 400 || status === 422) && fields.some(({ key, value }) =>
    ["param", "message", "msg"].includes(key) && /keyterms/i.test(value));
  return { errorCode, maxAttempts, keytermsRejected,
    delayMs: (attempt: number) => attempt * (errorCode === "rate_limited" ? 30_000 : 15_000) };
}

export type ScribeRequestOptions = {
  inputPath: string;
  apiKey: string;
  model: string;
  timeoutSeconds: number;
  keyterms?: string[];
  assertHealthy: () => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

export async function transcribeScribe(options: ScribeRequestOptions): Promise<ScribeWord[]> {
  const file = await openAsBlob(options.inputPath, { type: "audio/flac" });
  let keyterms = options.keyterms ?? [];
  let attempt = 1;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  while (true) {
    options.assertHealthy();
    const form = new FormData();
    for (const [key, value] of Object.entries({ model_id: options.model, language_code: "jpn",
      diarize: "true", timestamps_granularity: "word", tag_audio_events: "false", temperature: "0" })) {
      form.append(key, value);
    }
    // Specifying the expected count collapsed some real recordings to one speaker.
    // Deliberately omit num_speakers and let Scribe infer identities over the whole part.
    for (const term of keyterms) form.append("keyterms", term);
    form.append("file", file, basename(options.inputPath));
    const signal = AbortSignal.timeout(options.timeoutSeconds * 1000);
    let status: number | null = null;
    let body: unknown;
    let timeout = false;
    try {
      const response = await (options.fetch ?? fetch)("https://api.elevenlabs.io/v1/speech-to-text", {
        method: "POST", headers: { "xi-api-key": options.apiKey }, body: form, signal,
      });
      status = response.status;
      const text = await response.text();
      try { body = JSON.parse(text); } catch { body = { message: text }; }
      if (response.ok) {
        if (!body || typeof body !== "object" || !("words" in body) || !Array.isArray(body.words)) {
          throw new ScribeTranscriptionError("Scribe response did not include words.", "transcription_error", status);
        }
        return body.words as ScribeWord[];
      }
    } catch (error) {
      if (error instanceof ScribeTranscriptionError) throw error;
      timeout = signal.aborted || isTimeoutError(error);
      status = null;
      body = null;
    }
    const classification = classifyScribeError(status, body, timeout);
    if (keyterms.length > 0 && classification.keytermsRejected) {
      console.warn("[worker] Scribe rejected keyterms; retrying once without dictionary hints");
      keyterms = [];
      continue;
    }
    if (attempt >= classification.maxAttempts) {
      // Do not log vendor response bodies: they may echo credentials or transcript content.
      throw new ScribeTranscriptionError(`Scribe ${classification.errorCode} (HTTP ${status ?? "unavailable"})`,
        classification.errorCode, status, classification.maxAttempts > 1);
    }
    const delayMs = classification.delayMs(attempt);
    console.warn(`[worker] Scribe ${classification.errorCode}; retrying attempt ${attempt + 1}/${classification.maxAttempts} in ${delayMs}ms`);
    await sleep(delayMs);
    attempt++;
  }
}
