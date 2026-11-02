import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSplitAudioArgs, splitAudioIntoChunks } from "../src/ffmpeg.js";
import { computeLevelGainDb, measureLoudness, parseEbur128Summary } from "../src/loudness.js";
const exec = promisify(execFile);
// Actual local ffmpeg output (Lavf61.7.100), generated with:
// -f lavfi -i sine=frequency=440:duration=5
// -af volume=-12dB,aformat=channel_layouts=mono,ebur128=peak=true -nostats -f null -
const fixture = `[Parsed_ebur128_2 @ 0x12be30d00] Summary:

  Integrated loudness:
    I:         -33.8 LUFS
    Threshold: -43.8 LUFS

  Loudness range:
    LRA:         0.0 LU
    Threshold: -53.8 LUFS
    LRA low:   -33.8 LUFS
    LRA high:  -33.8 LUFS

  True peak:
    Peak:      -30.1 dBFS
[out#0/null @ 0x12bf07e80] video:0KiB audio:431KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
size=N/A time=00:00:05.00 bitrate=N/A speed=80.4x
`;

test("parse real ebur128 output, last summary, invalid and silent output", () => {
  const expected = { integratedLufs: -33.8, peakDbfs: -30.1 };
  assert.deepEqual(parseEbur128Summary(fixture), expected);
  assert.deepEqual(parseEbur128Summary(fixture.replace('-33.8', '-50.0') + fixture), expected);
  for (const invalid of ['', 'I: -33.8 LUFS Peak: -30.1 dBFS', fixture + 'Summary:',
    ...['-inf', '-70.0', '-80.0', 'bad'].map(value => fixture.replace('-33.8', value)),
    fixture.replace('-30.1', '-inf'), fixture.replace('Peak:', 'missing:')]) {
    assert.equal(parseEbur128Summary(invalid), null);
  }
});

test("gain targets, cap, threshold and invalid values", () => {
  for (const [input, expected] of [[-33.6, 13.6], [-21, 0], [-24, 4], [-22, 0], [-60, 18],
    [null, 0], [NaN, 0], [-Infinity, 0], [Infinity, 0], [-70, 0], [-80, 0], [-23, 3], [0, 0]] as const) {
    assert.ok(Math.abs(computeLevelGainDb(input) - expected) < 1e-10);
  }
});

test("chunk arguments preserve original command and insert mono gain before -ac", () => {
  const options = { inputPath: '/input.wav', outputDir: '/chunks', jobId: 'job', chunkSeconds: 300 };
  const original = ['-hide_banner', '-loglevel', 'error', '-y', '-i', '/input.wav',
    '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-f', 'segment', '-segment_time', '300', '-segment_start_number', '0',
    '-reset_timestamps', '1', '/chunks/job_chunk_%03d.wav'];
  assert.deepEqual(buildSplitAudioArgs(options), original);
  for (const gainDb of [0, -3, NaN, Infinity]) assert.deepEqual(buildSplitAudioArgs({ ...options, gainDb }), original);
  const expected = [...original];
  expected.splice(expected.indexOf('-ac'), 0, '-af', 'aformat=channel_layouts=mono,volume=13.6dB,alimiter=limit=0.89:level=0');
  assert.deepEqual(buildSplitAudioArgs({ ...options, gainDb: 13.6 }), expected);
});

test("measurement errors warn and return null", async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.equal(await measureLoudness({ ffmpegPath: '/nonexistent-auto-level-ffmpeg', inputPath: '/unused', timeoutMs: 1000 }), null);
  assert.match(String(warnings.mock.calls[0].arguments[0]), /measurement failed; continuing without adjustment/);
});

test("real ffmpeg measurement, gain, chunks, remeasurement and timeout", async (t) => {
  try { await exec('ffmpeg', ['-version']); } catch { t.skip('ffmpeg unavailable'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'auto-level-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputPath = join(dir, 'quiet.wav');
  await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=5', '-af', 'volume=-12dB', inputPath]);
  const options = { ffmpegPath: 'ffmpeg', inputPath, timeoutMs: 10000 };
  const before = await measureLoudness(options);
  assert.ok(before);
  const gainDb = computeLevelGainDb(before.integratedLufs);
  assert.ok(gainDb >= 3 && gainDb <= 18);
  const chunks = await splitAudioIntoChunks({ ...options, outputDir: join(dir, 'chunks'),
    jobId: 'test', chunkSeconds: 2, gainDb });
  assert.equal(chunks.length, 3);
  for (const chunk of chunks) {
    const after = await measureLoudness({ ...options, inputPath: chunk.path });
    assert.ok(after);
    assert.ok(Math.abs(after.integratedLufs + 20) <= 2, JSON.stringify(after));
    assert.ok(after.peakDbfs <= -1, JSON.stringify(after));
    t.diagnostic(`${before.integratedLufs} -> ${after.integratedLufs} LUFS, peak ${after.peakDbfs} dBFS`);
  }
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.equal(await measureLoudness({ ...options, timeoutMs: 1 }), null);
  assert.equal(warnings.mock.callCount(), 1);
});
