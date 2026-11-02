import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type LoudnessMeasurement = { integratedLufs: number; peakDbfs: number };

export function parseEbur128Summary(stderr: string): LoudnessMeasurement | null {
  // Earlier summaries and per-frame I values must never replace the final summary.
  const summaryIndex = stderr.lastIndexOf("Summary:");
  if (summaryIndex < 0) return null;
  const summary = stderr.slice(summaryIndex);
  const integrated = summary.match(/Integrated loudness:\s*I:\s*([-+]?\d+(?:\.\d+)?|-inf)\s+LUFS/);
  const peak = summary.match(/True peak:\s*Peak:\s*([-+]?\d+(?:\.\d+)?|-inf)\s+dBFS/);
  if (!integrated || !peak) return null;
  const integratedLufs = Number(integrated[1]);
  const peakDbfs = Number(peak[1]);
  if (!Number.isFinite(integratedLufs) || integratedLufs <= -70 || !Number.isFinite(peakDbfs)) return null;
  return { integratedLufs, peakDbfs };
}

export function computeLevelGainDb(integratedLufs: number | null): number {
  if (integratedLufs === null || !Number.isFinite(integratedLufs) || integratedLufs <= -70) return 0;
  const gain = Math.min(18, Math.max(0, -20 - integratedLufs));
  return gain < 3 ? 0 : gain;
}

export async function measureLoudness(options: {
  ffmpegPath: string;
  inputPath: string;
  timeoutMs: number;
}): Promise<LoudnessMeasurement | null> {
  try {
    const { stderr } = await execFileAsync(options.ffmpegPath, [
      "-hide_banner", "-nostats", "-loglevel", "info",
      "-i", options.inputPath, "-vn", "-map", "0:a:0",
      // Suppress frame logs so two-hour recordings cannot fill execFile's buffer.
      "-af", "aformat=channel_layouts=mono,ebur128=peak=true:framelog=verbose",
      "-f", "null", "-",
    ], { timeout: options.timeoutMs, killSignal: "SIGKILL" });
    const measurement = parseEbur128Summary(stderr);
    if (!measurement) throw new Error("No usable ebur128 summary (invalid or silent audio).");
    return measurement;
  } catch (error) {
    console.warn(`[worker] level: measurement failed; continuing without adjustment. ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
