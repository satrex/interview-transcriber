import type { NormalizedSegment } from "./transcribe.js";

export type DegradedRegion = {
  startSec: number;
  endSec: number;
  reasons: Array<"repeat" | "fragmentation">;
};

export type DegradedDetectionOptions = {
  windowSeconds: number;
  repeatCount: number;
  minimumTextLength: number;
  fragmentSeconds: number;
  fragmentCount: number;
  fragmentationProximitySeconds: number;
  mergeGapSeconds: number;
  paddingSeconds: number;
  maxRegionSeconds: number;
};

export const DEFAULT_DEGRADED_DETECTION_OPTIONS: Readonly<DegradedDetectionOptions> = {
  windowSeconds: 10,
  repeatCount: 4,
  minimumTextLength: 4,
  fragmentSeconds: 0.3,
  fragmentCount: 12,
  fragmentationProximitySeconds: 10,
  mergeGapSeconds: 3,
  paddingSeconds: 1.5,
  maxRegionSeconds: 90,
};

const INTERJECTIONS = new Set([
  "hi", "hmm", "mm", "mmhmm", "ohyeah", "okay", "うん", "うんうん",
  "はい", "ええ", "ああ", "なるほど", "そうですね", "ですね", "はいはい",
  "うーん", "ふふ", "笑", "uhhuh", "yeah", "yes", "ah", "oh", "right", "sure", "uhuh",
]);

// Keep the same normalization as segments.ts so punctuation does not turn
// ordinary interjections into repair candidates.
function normalizeText(text: string) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[\s。、，,.!！?？…'"“”‘’\-–—]+/g, "").trim();
}

function mergeRegions(regions: DegradedRegion[], gap: number): DegradedRegion[] {
  const merged: DegradedRegion[] = [];
  for (const region of [...regions].sort((a, b) => a.startSec - b.startSec)) {
    const last = merged.at(-1);
    if (last && region.startSec <= last.endSec + gap) {
      last.endSec = Math.max(last.endSec, region.endSec);
      last.reasons = [...new Set([...last.reasons, ...region.reasons])];
    } else {
      merged.push({ ...region, reasons: [...region.reasons] });
    }
  }
  return merged;
}

export function detectDegradedRegions(
  segments: NormalizedSegment[],
  options: Partial<DegradedDetectionOptions> = {},
): { regions: DegradedRegion[]; oversized: DegradedRegion[] } {
  const opts = { ...DEFAULT_DEGRADED_DETECTION_OPTIONS, ...options };
  if (!segments.length) return { regions: [], oversized: [] };
  const sorted = [...segments].sort((a, b) => a.startSec - b.startSec);
  const texts = sorted.map((s) => normalizeText(s.text));
  const repeats: DegradedRegion[] = [];
  const fragments: DegradedRegion[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const groups = new Map<string, NormalizedSegment[]>();
    const short: NormalizedSegment[] = [];
    for (let j = i; j < sorted.length && sorted[j].startSec <= sorted[i].startSec + opts.windowSeconds; j++) {
      const segment = sorted[j];
      const text = texts[j];
      // Real Japanese greetings repeated by multiple speakers were false positives.
      if (text.length >= opts.minimumTextLength && !INTERJECTIONS.has(text) && !/[぀-ヿ㐀-鿿]/.test(text)) {
        const group = groups.get(text) ?? [];
        group.push(segment);
        groups.set(text, group);
      }
      // Millisecond timestamps can otherwise put exactly 0.3s below the threshold.
      if (segment.endSec - segment.startSec < opts.fragmentSeconds - 1e-9) short.push(segment);
    }
    const region = (items: NormalizedSegment[], reason: "repeat" | "fragmentation"): DegradedRegion => ({
      startSec: items[0].startSec,
      endSec: Math.max(...items.map((s) => s.endSec)),
      reasons: [reason],
    });
    for (const group of groups.values()) {
      if (group.length >= opts.repeatCount) repeats.push(region(group, "repeat"));
    }
    if (short.length >= opts.fragmentCount) fragments.push(region(short, "fragmentation"));
  }
  // Compare B against A only, never against other B windows: otherwise a chain
  // of real rapid backchannels could expand a local repair across the recording.
  const expandedRepeats = repeats.map((a) => {
    const nearby = fragments.filter((b) =>
      b.startSec <= a.endSec + opts.fragmentationProximitySeconds &&
      b.endSec >= a.startSec - opts.fragmentationProximitySeconds);
    return {
      startSec: Math.min(a.startSec, ...nearby.map((b) => b.startSec)),
      endSec: Math.max(a.endSec, ...nearby.map((b) => b.endSec)),
      reasons: nearby.length ? ["repeat", "fragmentation"] as DegradedRegion["reasons"] : a.reasons,
    };
  });
  const min = sorted[0].startSec;
  const max = Math.max(...sorted.map((s) => s.endSec));
  const padded = mergeRegions(expandedRepeats, opts.mergeGapSeconds).map((region) => {
    let startSec = Math.max(min, region.startSec - opts.paddingSeconds);
    let endSec = Math.min(max, region.endSec + opts.paddingSeconds);
    // Overlapping speakers can form a chain; expand to a fixed point so no
    // original segment is left crossing a replacement boundary.
    let changed: boolean;
    do {
      changed = false;
      for (const s of sorted) {
        if (s.startSec < endSec && s.endSec > startSec) {
          const nextStart = Math.min(startSec, s.startSec);
          const nextEnd = Math.max(endSec, s.endSec);
          changed ||= nextStart !== startSec || nextEnd !== endSec;
          startSec = nextStart;
          endSec = nextEnd;
        }
      }
    } while (changed);
    return { ...region, startSec, endSec };
  });
  const merged = mergeRegions(padded, opts.mergeGapSeconds);
  return {
    regions: merged.filter((r) => r.endSec - r.startSec <= opts.maxRegionSeconds),
    oversized: merged.filter((r) => r.endSec - r.startSec > opts.maxRegionSeconds),
  };
}
