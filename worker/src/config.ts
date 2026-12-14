export type WorkerConfig = {
  transcriptionEngine: "scribe" | "openai";
  elevenlabsApiKey: string;
  elevenlabsModel: string;
  elevenlabsTimeoutSeconds: number;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  workerId: string;
  tmpDir: string;
  ffmpegPath: string;
  ffprobePath: string;
  audioChunkSeconds: number;
  diarizeFallbackSubchunkSeconds: number;
  openaiApiKey: string;
  openaiTranscriptionModel: string;
  openaiTranscriptionTimeoutSeconds: number;
  ffmpegTimeoutSeconds: number;
  downloadTimeoutSeconds: number;
  maxConcurrentJobs: number;
  lockTimeoutMinutes: number;
  maxLockRefreshFailures: number;
  maxAttempts: number;
  pollIntervalMs: number;
  panRelabelEnabled: boolean;
  speakerReferencesEnabled: boolean;
  mixResplitEnabled: boolean;
  degradedRepairEnabled: boolean;
  autoLevelEnabled: boolean;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const transcriptionEngine = parseTranscriptionEngine(env.TRANSCRIPTION_ENGINE);
  return {
    transcriptionEngine,
    elevenlabsApiKey: transcriptionEngine === "scribe" ? requireEnv(env, "ELEVENLABS_API_KEY") : "",
    elevenlabsModel: env.ELEVENLABS_MODEL || "scribe_v3",
    elevenlabsTimeoutSeconds: parsePositiveInteger(env.ELEVENLABS_TIMEOUT_SECONDS, 300, "ELEVENLABS_TIMEOUT_SECONDS"),
    supabaseUrl: requireEnv(env, "SUPABASE_URL"),
    supabaseServiceRoleKey: requireEnv(env, "SUPABASE_SERVICE_ROLE_KEY"),
    workerId: env.WORKER_ID || "local-worker",
    tmpDir: env.WORKER_TMP_DIR || "/tmp/interview-transcriber",
    ffmpegPath: env.FFMPEG_PATH || "ffmpeg",
    ffprobePath: env.FFPROBE_PATH || "ffprobe",
    audioChunkSeconds: parsePositiveInteger(
      env.AUDIO_CHUNK_SECONDS,
      600,
      "AUDIO_CHUNK_SECONDS",
    ),
    diarizeFallbackSubchunkSeconds: parsePositiveInteger(
      env.DIARIZE_FALLBACK_SUBCHUNK_SECONDS,
      75,
      "DIARIZE_FALLBACK_SUBCHUNK_SECONDS",
    ),
    openaiApiKey: transcriptionEngine === "openai" ? requireEnv(env, "OPENAI_API_KEY") : "",
    openaiTranscriptionModel:
      env.OPENAI_TRANSCRIPTION_MODEL || "gpt-4o-transcribe-diarize",
    openaiTranscriptionTimeoutSeconds: parsePositiveInteger(
      env.OPENAI_TRANSCRIPTION_TIMEOUT_SECONDS,
      1200,
      "OPENAI_TRANSCRIPTION_TIMEOUT_SECONDS",
    ),
    ffmpegTimeoutSeconds: parsePositiveInteger(
      env.FFMPEG_TIMEOUT_SECONDS,
      1800,
      "FFMPEG_TIMEOUT_SECONDS",
    ),
    downloadTimeoutSeconds: parsePositiveInteger(
      env.WORKER_DOWNLOAD_TIMEOUT_SECONDS,
      900,
      "WORKER_DOWNLOAD_TIMEOUT_SECONDS",
    ),
    maxConcurrentJobs: parseMaxConcurrentJobs(env.MAX_CONCURRENT_JOBS),
    lockTimeoutMinutes: parsePositiveInteger(
      env.WORKER_LOCK_TIMEOUT_MINUTES,
      30,
      "WORKER_LOCK_TIMEOUT_MINUTES",
    ),
    maxLockRefreshFailures: parsePositiveInteger(
      env.WORKER_MAX_LOCK_REFRESH_FAILURES,
      3,
      "WORKER_MAX_LOCK_REFRESH_FAILURES",
    ),
    maxAttempts: parsePositiveInteger(
      env.WORKER_MAX_ATTEMPTS,
      3,
      "WORKER_MAX_ATTEMPTS",
    ),
    pollIntervalMs: parsePositiveInteger(
      env.WORKER_POLL_INTERVAL_MS,
      10_000,
      "WORKER_POLL_INTERVAL_MS",
    ),
    panRelabelEnabled: parseBoolean(
      env.SPEAKER_PAN_RELABEL_ENABLED,
      true,
      "SPEAKER_PAN_RELABEL_ENABLED",
    ),
    speakerReferencesEnabled: parseBoolean(
      env.SPEAKER_REFERENCES_ENABLED,
      true,
      "SPEAKER_REFERENCES_ENABLED",
    ),
    autoLevelEnabled: parseBoolean(
      env.AUTO_LEVEL_ENABLED,
      true,
      "AUTO_LEVEL_ENABLED",
    ),
    degradedRepairEnabled: parseBoolean(
      env.DEGRADED_REPAIR_ENABLED,
      true,
      "DEGRADED_REPAIR_ENABLED",
    ),
    mixResplitEnabled: parseBoolean(
      env.SPEAKER_MIX_RESPLIT_ENABLED,
      false,
      "SPEAKER_MIX_RESPLIT_ENABLED",
    ),
  };
}

function parseMaxConcurrentJobs(value: string | undefined) {
  const parsed = parsePositiveInteger(value, 1, "MAX_CONCURRENT_JOBS");

  if (parsed !== 1) {
    throw new Error("MAX_CONCURRENT_JOBS must be 1. Parallel jobs are not enabled yet.");
  }

  return parsed;
}

function requireEnv(env: Record<string, string | undefined>, name: string) {
  const value = env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
  name: string,
) {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }

  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean, name: string) {
  if (value === undefined || value === "") {
    return fallback;
  }

  const normalized = value.toLowerCase();

  if (normalized === "true") {
    return true;
  }

  if (normalized === "false") {
    return false;
  }

  throw new Error(`${name} must be "true" or "false".`);
}

export function parseTranscriptionEngine(value: string | undefined): "scribe" | "openai" {
  if (value === undefined) return "scribe";
  if (value === "scribe" || value === "openai") return value;
  throw new Error("TRANSCRIPTION_ENGINE must be scribe or openai.");
}
