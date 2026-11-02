import assert from "node:assert/strict";
import test from "node:test";
import { createManualPlaceholderSegment } from "../src/diarize-fallback.js";

test("createManualPlaceholderSegment produces an empty unknown-speaker placeholder", () => {
  const placeholder = createManualPlaceholderSegment({
    chunkIndex: 3,
    startSec: 750,
    durationSec: 75,
  });

  assert.equal(placeholder.text, "");
  assert.equal(placeholder.speakerLabel, "unknown");
  assert.equal(placeholder.needsManualTranscription, true);
  assert.equal(placeholder.chunkIndex, 3);
  assert.equal(placeholder.startSec, 750);
  assert.equal(placeholder.endSec, 825);
});
