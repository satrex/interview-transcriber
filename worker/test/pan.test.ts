import assert from "node:assert/strict";
import test from "node:test";
import { relabelSegmentsByPan, type PanEnvelope } from "../src/pan.js";
import type { NormalizedSegment } from "../src/transcribe.js";

const WINDOW_SEC = 0.25;

/**
 * Builds a stereo envelope where each [startSec, endSec) span is hard-panned to
 * one channel ("left" / "right") or silent, so pan clustering sees two clearly
 * separated speakers.
 */
function buildEnvelope(
  spans: Array<{ startSec: number; endSec: number; channel: "left" | "right" | "silent" }>,
  totalSec: number,
): PanEnvelope {
  const windowCount = Math.ceil(totalSec / WINDOW_SEC);
  const left = new Float64Array(windowCount);
  const right = new Float64Array(windowCount);

  for (const span of spans) {
    const startIndex = Math.floor(span.startSec / WINDOW_SEC);
    const endIndex = Math.ceil(span.endSec / WINDOW_SEC);

    for (let i = startIndex; i < endIndex && i < windowCount; i++) {
      if (span.channel === "left") {
        left[i] = 1;
      } else if (span.channel === "right") {
        right[i] = 1;
      }
    }
  }

  return { windowSec: WINDOW_SEC, left, right };
}

function segment(overrides: Partial<NormalizedSegment>): NormalizedSegment {
  return {
    speakerLabel: "A",
    startSec: 0,
    endSec: 10,
    text: "text",
    chunkIndex: 0,
    segmentIndex: 0,
    ...overrides,
  };
}

test("pan relabel leaves manual-transcription placeholders as unknown", () => {
  const envelope = buildEnvelope(
    [
      { startSec: 0, endSec: 10, channel: "left" },
      { startSec: 10, endSec: 20, channel: "right" },
      { startSec: 20, endSec: 30, channel: "silent" },
      { startSec: 30, endSec: 40, channel: "left" },
    ],
    40,
  );

  const segments: NormalizedSegment[] = [
    segment({ speakerLabel: "A", startSec: 0, endSec: 10, segmentIndex: 0 }),
    segment({ speakerLabel: "B", startSec: 10, endSec: 20, segmentIndex: 1 }),
    segment({
      speakerLabel: "unknown",
      startSec: 20,
      endSec: 30,
      segmentIndex: 2,
      text: "",
      needsManualTranscription: true,
    }),
    segment({ speakerLabel: "A", startSec: 30, endSec: 40, segmentIndex: 2 }),
  ];

  const result = relabelSegmentsByPan({
    segments,
    envelope,
    expectedSpeakerCount: 2,
  });

  assert.equal(result.applied, true, result.summary);

  const placeholder = result.segments[2];
  assert.equal(placeholder.speakerLabel, "unknown");
  assert.equal(placeholder.needsManualTranscription, true);

  // The two left-panned segments share a label distinct from the right one.
  assert.equal(result.segments[0].speakerLabel, result.segments[3].speakerLabel);
  assert.notEqual(result.segments[0].speakerLabel, result.segments[1].speakerLabel);
});
