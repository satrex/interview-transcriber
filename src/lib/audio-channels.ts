export type AudioChannels = 1 | 2 | "other" | "unknown";

export function parseAudioChannels(log: string): AudioChannels {
  const streams = log.split(/\r?\n/).filter((line) => /^\s*Stream #0:\d+.*?: Audio:/.test(line));
  // With multiple audio streams, a first-stream guess may differ from ffmpeg's
  // automatic selection. Keep the existing mono fallback in that case.
  if (streams.length !== 1) return "unknown";

  const layout = streams[0].match(/\b\d+ Hz,\s*([^,]+)/)?.[1].trim();
  if (layout === "mono") return 1;
  if (layout === "stereo") return 2;
  const channels = layout?.match(/^(\d+) channels?\b/);
  if (channels) {
    const count = Number(channels[1]);
    return count === 1 || count === 2 ? count : count > 2 ? "other" : "unknown";
  }
  if (layout && /^(?:\d+\.\d+(?:\([^)]*\))?|quad(?:\(side\))?|hexagonal|octagonal|downmix)$/.test(layout)) {
    return "other";
  }
  return "unknown";
}
