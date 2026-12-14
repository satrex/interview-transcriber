# Interview Transcriber Worker

This worker is intentionally separate from the Next.js app. It is meant to run on Sakura VPS and perform long-running audio work outside Vercel.

The worker:

- Runs as a long-lived worker process that polls Supabase for claimable jobs
- Claims one `queued` job at a time from Supabase
- Updates the job to `processing`
- Safely retries failed or stale jobs up to 3 attempts
- Downloads the source audio from Supabase Storage
- Runs `ffprobe` to read audio metadata
- Splits audio into 5-minute chunks with `ffmpeg`
- Sends the whole job (30-minute project part) as mono 16 kHz FLAC to ElevenLabs Scribe v3; keeps WAV chunks for playback
- Saves diarized segments into `transcription_segments`
- Updates progress before sending (15), after receiving (90), and while saving chunks (up to 99)
- Marks the job as `completed` after all segments are saved
- Deletes temporary files

`TRANSCRIPTION_ENGINE=scribe` is the default. It requires `ELEVENLABS_API_KEY`,
uses `ELEVENLABS_MODEL=scribe_v3`, and times out after
`ELEVENLABS_TIMEOUT_SECONDS=300`. `OPENAI_API_KEY` is not required for Scribe.
`TRANSCRIPTION_ENGINE=openai` requires `OPENAI_API_KEY` instead and preserves the
existing chunk pipeline. It is an emergency rollback until the old models stop
on 2027-02-26 (see the implementation brief). Unknown engine values and missing
selected-engine keys fail at startup; there is no automatic engine fallback.
Startup logs identify the engine and model, never the key.

## Requirements

- Node.js 22+
- npm
- ffmpeg package installed on the VPS
- Supabase project with the repository migrations applied
- A `.env` file based on `.env.example`

## Environment

```env
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=

WORKER_ID=sakura-vps-1
MAX_CONCURRENT_JOBS=1
WORKER_LOCK_TIMEOUT_MINUTES=30
WORKER_MAX_LOCK_REFRESH_FAILURES=3
WORKER_MAX_ATTEMPTS=3
WORKER_POLL_INTERVAL_MS=10000
WORKER_TMP_DIR=/tmp/interview-transcriber
FFMPEG_PATH=ffmpeg
FFPROBE_PATH=ffprobe
FFMPEG_TIMEOUT_SECONDS=1800
AUDIO_CHUNK_SECONDS=300
DIARIZE_FALLBACK_SUBCHUNK_SECONDS=75
WORKER_DOWNLOAD_TIMEOUT_SECONDS=900

TRANSCRIPTION_ENGINE=scribe
ELEVENLABS_API_KEY=
ELEVENLABS_MODEL=scribe_v3
ELEVENLABS_TIMEOUT_SECONDS=300

# Emergency rollback only
OPENAI_API_KEY=
OPENAI_TRANSCRIPTION_MODEL=gpt-4o-transcribe-diarize
OPENAI_TRANSCRIPTION_TIMEOUT_SECONDS=1800
SPEAKER_PAN_RELABEL_ENABLED=true
SPEAKER_REFERENCES_ENABLED=true
SPEAKER_MIX_RESPLIT_ENABLED=false
```

Use the Supabase service role key only on the VPS. Do not expose it to the browser.

## Local Run

```bash
cd worker
npm install
cp .env.example .env
npm run dev
```

The worker stays running and polls for claimable jobs every `WORKER_POLL_INTERVAL_MS` milliseconds. If no queued or stale job exists, it logs `no claimable jobs found` at most once per minute and waits for the next poll.

Job claiming is handled by the Supabase RPC function `claim_next_transcription_job`. It uses row locking so multiple workers do not claim the same job at the same time. Keep `MAX_CONCURRENT_JOBS=1`; parallel job and parallel chunk processing are intentionally not enabled yet. A `processing` job whose `locked_at` is older than `WORKER_LOCK_TIMEOUT_MINUTES` can be claimed again until `WORKER_MAX_ATTEMPTS` is reached. While a worker is active, it refreshes `locked_at` periodically so a long-running job is not treated as stale. Transient Supabase communication failures are retried with exponential backoff; heartbeat refresh failures only stop the job after `WORKER_MAX_LOCK_REFRESH_FAILURES` consecutive failed refresh operations.

Scribe sends Japanese (`jpn`), word timestamps, diarization and enabled dictionary
terms as repeated `keyterms` fields. It deliberately omits `num_speakers`: forcing
the expected count collapsed some recordings to one speaker. It never runs pan
analysis/relabel, speaker references, 5xx fallback, degraded repair or mix-resplit.

Scribe failures: quota (402 or quota code/status, even with 401), auth (401/403),
and other 4xx are final. Rate limits use at most 3 attempts with 30/60 second waits;
timeouts use at most 2 attempts with a 15 second wait; 5xx/network failures use at
most 4 attempts with 15/30/45 second waits. Exhausted transient failures follow the
existing job retry policy. Retries can charge again, especially after a timeout.
`ELEVENLABS_TIMEOUT_SECONDS` defaults to 300 seconds. Node's built-in fetch
(undici) also limits the wait for response headers to 300 seconds, even when this
setting is higher. Header/body timeouts (`UND_ERR_HEADERS_TIMEOUT` /
`UND_ERR_BODY_TIMEOUT`) are classified as `transcription_timeout`, with at most
2 attempts. Measured 30-minute recordings took 32–40 seconds to transcribe.
A keyterms-specific 400/422 retries once without terms. Heartbeats continue while
waiting and are checked before each request.

Scribe never resumes partway: existing segments are replaced only after a successful
API response with usable segments. Claim and heartbeat checks precede deletion and
each chunk save. A failed API call preserves old results. An empty result fails.
The delete and saves are separate operations; a database failure during saving can
leave partial results, which the next successful whole-part request replaces.

### OpenAI rollback behavior

OpenAI transcription API failures are classified separately from job attempts. The OpenAI SDK's internal retries are disabled so the worker controls retry timing:

- `quota_exceeded`: billing/quota 429, including `insufficient_quota`, is not retried. The job is marked `failed`.
- `unsupported_prompt_for_diarization`: an incompatible prompt/model request is not retried. The job is marked `failed`.
- `openai_timeout`: a timed-out chunk is retried up to twice after 15 seconds and 30 seconds, then the job is requeued.
- `rate_limited`: non-quota 429 is retried inside the chunk call after 30 seconds and 60 seconds, then the job is requeued.
- HTTP 5xx errors (and the server-error response message) use a longer backoff: up to 5 attempts with 30, 60, 90, and 120 second waits, then the job is requeued.
- `openai_error`: other OpenAI API errors are retried inside the chunk call up to 3 times, then the job is requeued.

Requeued OpenAI failures are attempted up to `WORKER_MAX_ATTEMPTS`; the final failed job retains its specific `error_code`. `attempt_count` means the number of times a worker claimed the job. Chunk-level OpenAI retries do not increment it.

The recommended defaults are `AUDIO_CHUNK_SECONDS=300` and `OPENAI_TRANSCRIPTION_TIMEOUT_SECONDS=1800`. If transcription still exceeds the timeout on the target VPS, reduce `AUDIO_CHUNK_SECONDS` further so each request contains less audio.

### Diarize 5xx content fallback

Some audio content deterministically makes the diarization model fail with an HTTP 5xx (or hang into a timeout) no matter how many times it is retried — typically overlap-heavy stretches with many back-channel responses. When a chunk exhausts its 5xx/timeout retries, the worker does not fail the job immediately. Instead it re-splits that chunk into `DIARIZE_FALLBACK_SUBCHUNK_SECONDS` (default 75) sub-chunks and transcribes each one with the same diarization model. Any sub-chunk that still fails the same way falls back to `whisper-1` (no diarization), producing text-only segments whose speaker labels need manual review. Only if `whisper-1` also fails is the chunk error propagated to requeue the job. Known speaker references are not sent on the fallback path, and a chunk recovered via fallback is not used as a source of new speaker references. The fallback is always on; it does nothing unless a 5xx/timeout actually occurs.

## Speaker Identity (OpenAI rollback only)

The worker keeps sending mono 16 kHz WAV chunks to the diarization model, then improves speaker identity across chunks as a best-effort post-processing step.

When `SPEAKER_PAN_RELABEL_ENABLED=true`, stereo source audio is analyzed once before chunk transcription. The worker extracts a 0.25 second L/R energy envelope from the original uploaded file, computes each segment's pan position, and clusters segment pans across the whole job. The relabel is applied only when the stereo separation gate passes: cluster centers must be far enough apart and every cluster must have enough speech duration. Mono, dual-mono, and center-mixed files keep the API labels unchanged.

When `SPEAKER_REFERENCES_ENABLED=true`, the worker also builds short reference clips for newly observed speakers and sends them as `known_speaker_references` on later chunks. If reference extraction fails for a candidate, that speaker is skipped and retried from a later chunk. If OpenAI rejects the references for a chunk, that chunk is retried once without references and reference use is disabled for the rest of the job.

Both features are enhancements only. Failures in pan extraction, pan relabeling, reference clip creation, or reference validation are logged and the job continues with the transcription labels already saved.

The pan pass also flags possible tail-overlap segments when a segment edge contains a sustained run of energy from another speaker cluster. The UI shows these as 語尾かぶり疑い so editors can jump directly to the suspect segment and correct it. When `SPEAKER_MIX_RESPLIT_ENABLED=true`, the worker re-transcribes only those suspect regions from the source L/R channels, replaces the main speaker text, and inserts the intruding speaker text as a new segment when non-empty. It defaults to `false`; keep it disabled until suspect detection has been checked on real recordings.

Chunk files are written under the job temporary directory with names like:

```txt
{job_id}_chunk_000.wav
{job_id}_chunk_001.wav
```

The temporary directory is deleted after processing, even if ffmpeg or transcription fails.

## Sakura VPS Setup With systemd

Install runtime dependencies:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg ffmpeg
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt-get install -y nodejs
node -v
```

Create a dedicated user:

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin interview-worker
```

Place the repository under `/opt/interview-transcriber`, then install and build the worker:

```bash
cd /opt/interview-transcriber/worker
npm install
npm run build
sudo chown -R interview-worker:interview-worker /opt/interview-transcriber
```

Create `/etc/interview-transcriber/worker.env` from `.env.example` and fill in real values:

```bash
sudo mkdir -p /etc/interview-transcriber
sudo install -o root -g interview-worker -m 0640 \
  /opt/interview-transcriber/worker/.env.example \
  /etc/interview-transcriber/worker.env
sudoedit /etc/interview-transcriber/worker.env
```

Install the service:

```bash
sudo cp /opt/interview-transcriber/worker/systemd/interview-transcriber-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable interview-transcriber-worker
sudo systemctl start interview-transcriber-worker
```

Check logs:

```bash
sudo systemctl status interview-transcriber-worker
sudo journalctl -u interview-transcriber-worker -f
```

The service uses Node.js 22 and starts with `/usr/bin/npm start` directly; it
does not use a login shell. The worker is a long-lived process, so systemd uses
`Restart=on-failure` and should normally show `Active: active (running)`.

For OS rebuilds, use the bootstrap script after placing the repository at
`/opt/interview-transcriber`:

```bash
sudo bash /opt/interview-transcriber/worker/scripts/bootstrap-sakura-vps.sh
sudoedit /etc/interview-transcriber/worker.env
sudo systemctl restart interview-transcriber-worker
```

## Docker Compose

```bash
cd worker
cp .env.example .env
docker compose up --build
```

The Docker image installs `ffmpeg` and runs the same long-lived polling worker.

## Resetting a Job

Normally use the retry button in the UI. It resets a failed job to `queued` while preserving saved transcription segments so OpenAI can resume after the last saved chunk; Scribe replaces them after its next successful whole-part response. The project-part retry endpoint follows the same behavior.

Manual SQL is intended for development/debugging only:

```sql
update transcription_jobs
set
    status = 'queued',
    progress = 0,
    error_message = null,
    error_code = null,
    failed_at = null,
    started_at = null,
    completed_at = null,
    locked_at = null,
    worker_id = null,
    attempt_count = 0,
    processed_audio_seconds = null,
    updated_at = now()
where id = '<job-id>';

```

Do not delete `transcription_segments` for a normal retry. For OpenAI only, if saved segments exist and `audio_chunk_duration_sec` still matches `AUDIO_CHUNK_SECONDS`, the worker logs `resuming job ... from chunk N` and skips completed chunks. If the chunk duration changed, or no segments exist, it clears the job's segments and starts from chunk 0. To intentionally restart completely from the beginning, also run:

```sql
delete from transcription_segments
where job_id = '<job-id>';
```

### Degraded repetition repair (OpenAI rollback only)

`DEGRADED_REPAIR_ENABLED` defaults to `true`. Set it to `false` to skip detection
and repair entirely. After either normal diarization or the existing 5xx fallback,
repeat clusters are detected per chunk before display labels are assigned. The
thresholds are constants in `src/degraded-output.ts`: 4 identical normalized texts
of at least 4 characters in 10 seconds, excluding common interjections. At least
12 fragments shorter than 0.3 seconds can extend a repeat region within 10 seconds;
fragmentation alone cannot trigger repair. Regions merge within 3 seconds, receive
1.5 seconds of padding, and expand to include whole overlapping segments. Regions
longer than 90 seconds are logged and skipped.
Normalized text containing hiragana, katakana, or kanji is excluded from repetition counting to avoid flagging real Japanese greetings.
Known limitation: hallucinated repetitions that remain in Japanese are not detected by the repetition signal.

Only detected ranges are extracted and transcribed with `whisper-1` **without any
prompt or term dictionary**. The experiment's prompted requests hallucinated the
prompt text; the existing 5xx fallback still uses its original prompt, and the same
risk there remains a separate, unverified issue. Repaired text has speaker
`unknown`. Browser-compressed uploads are generally mono, so pan relabel cannot
recover speakers; users must assign those labels. Chunks repaired in this pass
are not used to collect speaker references. On resume, `unknown` candidates are
excluded because the in-memory repair count is no longer available. Temporary repair audio is removed even
on failure. Replacements are sorted and reindexed from zero within the chunk.

Remaining repetition or a content failure (5xx/timeout) creates an existing manual
transcription placeholder. Other failures propagate. An empty Whisper result
removes the original degraded segments without a placeholder and logs the range.
Apply migration `0027_manual_transcription_segments.sql` before deploying Web and
then worker; a database without 0027 cannot store these placeholders.

Reviewer-only read-only analysis (not run during implementation):
`cd worker && node --env-file=.env --import tsx scripts/analyze-degraded.ts`.
It reads all jobs/segments with pagination, detects separately per chunk, reports
up to 20 longest regions per job plus the specified target ranges, and compares
threshold variants. Use a stable database snapshot for consistent pagination.
ASCII-English ratios are review evidence only, never a detection signal.

Implementation choices: the 10-second window includes starts exactly at its end;
fragmentation proximity is measured between interval edges and extends the original
repeat region (never another fragmentation region). Overlapping segment expansion
runs until no boundary crosses an original segment. Thresholds remain as specified;
the supplied 33-row fixture yields one region at 1444.104–1452.504 seconds.

### Automatic level adjustment

`AUTO_LEVEL_ENABLED` defaults to `true`; set it to `false` to skip measurement
and adjustment entirely. Before chunking, ebur128 measures the whole source after
mono downmix. Quiet recordings receive fixed gain targeting -20 LUFS, capped at
+18 dB; gains below 3 dB are skipped. Loud recordings are unchanged and gain is
never negative. The adjusted filter explicitly downmixes before applying
`volume=<gain>dB,alimiter=limit=0.89:level=0` (approximately -1 dBFS, auto level off).
All chunks share the same gain. Silence at or below -70 LUFS, invalid measurements,
ffmpeg errors and timeouts log a warning and continue without adjustment.
Measurement uses the existing `FFMPEG_TIMEOUT_SECONDS` timeout.

Scribe FLAC and browser playback chunks use the same gain, limiter, mono downmix and 16 kHz sample rate. OpenAI transcribes the adjusted WAV chunks. Existing jobs'
playback volume does not change until reprocessing. OpenAI resume recreates chunks using
the same deterministic measurement and skips saved transcript segments. Scribe always transcribes the whole part.
Fallback re-splitting and degraded repair inherit adjusted chunk audio without
applying gain again. Stereo pan analysis and optional L/R mix re-splitting use the
original source and are unaffected (`SPEAKER_MIX_RESPLIT_ENABLED=false` by default).
Project parts are measured independently, so their gains can differ.
A source that is already clipped can still receive gain if its integrated loudness
is low; the limiter caps the adjusted signal, but cannot repair source clipping.

Check limiter availability on the VPS before enabling:

```bash
ffmpeg -h filter=alimiter
```

Implementation/test choices: mono downmix is explicit in the adjustment filter
because output `-ac 1` runs after filtering. The integration test uses a sine
attenuated by 12 dB; attenuation by 30 dB would require more than the allowed
18 dB gain to reach -20 LUFS. Gain-cap behavior is tested separately.

## Local Scribe verification (no Supabase)

Provide `ELEVENLABS_API_KEY` in the process environment, then run:

```bash
cd worker
npm run transcribe-local -- /path/to/audio.wav --out /tmp/scribe-output --keyterms 架空語,Example
```

This script does not load `.env` files or use Supabase. It uses the production
FLAC/API/segment pipeline and writes `segments.json` and `transcript.md`
(`[hh:mm:ss] A: text`). It prints segment counts by speaker and elapsed seconds.
It honors `ELEVENLABS_MODEL`, `ELEVENLABS_TIMEOUT_SECONDS`, `FFMPEG_PATH`,
`FFMPEG_TIMEOUT_SECONDS`, `AUTO_LEVEL_ENABLED`, and `AUDIO_CHUNK_SECONDS`.
Temporary FLAC is removed even on failure. The existing code default for
`AUDIO_CHUNK_SECONDS` remains 600; deployments/examples recommend 300 for playback.
