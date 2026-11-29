import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSegmentMove,
  orderSegmentsForDisplay,
} from "../src/lib/segment-order";
import { classifyBackchannels } from "../src/lib/backchannel";
import type { SegmentEditMap, TranscriptSegment } from "../src/lib/transcript";

const segment = (id: string, startSec: number): TranscriptSegment => ({
  id,
  startSec,
  endSec: startSec + 1,
  speakerLabel: "A",
  text: "本文",
  chunkIndex: 0,
});
const edit = (sortKey: number | null) => ({
  editedText: null,
  speakerOverride: null,
  isSkipped: false,
  sortKey,
});
const ids = (segments: TranscriptSegment[]) => segments.map((s) => s.id);

function move(
  segments: TranscriptSegment[],
  edits: SegmentEditMap,
  movedSegmentId: string,
  targetSegmentId: string,
  placement: "before" | "after",
) {
  const before = orderSegmentsForDisplay(segments, edits);
  const expected = before.filter((s) => s.id !== movedSegmentId);
  expected.splice(
    expected.findIndex((s) => s.id === targetSegmentId) +
      (placement === "after" ? 1 : 0),
    0,
    before.find((s) => s.id === movedSegmentId)!,
  );
  const updates = computeSegmentMove({
    segments: before,
    segmentEdits: edits,
    movedSegmentId,
    targetSegmentId,
    placement,
  });
  for (const update of updates) {
    edits[update.segmentId] = {
      ...(edits[update.segmentId] ?? edit(null)),
      sortKey: update.sortKey,
    };
  }
  assert.deepEqual(ids(orderSegmentsForDisplay(segments, edits)), ids(expected));
  return updates;
}

test("display ordering preserves reference without keys and stable chronological ties", () => {
  const segments = [segment("a", 1), segment("b", 2), segment("c", 3)];
  assert.equal(orderSegmentsForDisplay(segments, {}), segments);
  assert.equal(orderSegmentsForDisplay(segments, { a: edit(null) }), segments);
  assert.deepEqual(ids(orderSegmentsForDisplay(segments, { c: edit(0) })), [
    "c",
    "a",
    "b",
  ]);
  assert.deepEqual(
    ids(orderSegmentsForDisplay(segments, { a: edit(2), c: edit(2) })),
    ["a", "b", "c"],
  );
  assert.deepEqual(ids(segments), ["a", "b", "c"]);
});

for (const [moved, target, placement] of [
  ["d", "b", "before"],
  ["a", "c", "after"],
  ["c", "a", "before"],
  ["b", "d", "after"],
] as const) {
  test(`single-row move ${moved} ${placement} ${target}`, () => {
    const segments = ["a", "b", "c", "d"].map((id, i) => segment(id, i * 10));
    assert.equal(move(segments, {}, moved, target, placement).length, 1);
  });
}

test("no-op, self move, and moving an already moved segment", () => {
  const segments = ["a", "b", "c"].map((id, i) => segment(id, i * 10));
  const edits: SegmentEditMap = {};
  assert.equal(move(segments, edits, "a", "b", "before").length, 0);
  assert.equal(move(segments, edits, "c", "b", "after").length, 0);
  assert.deepEqual(
    computeSegmentMove({
      segments,
      segmentEdits: edits,
      movedSegmentId: "a",
      targetSegmentId: "a",
      placement: "after",
    }),
    [],
  );
  assert.equal(move(segments, edits, "c", "a", "before").length, 1);
  assert.equal(move(segments, edits, "c", "b", "after").length, 1);
});

test("insert between equal start times", () => {
  const segments = [segment("a", 0), segment("b", 0), segment("c", 10)];
  assert.ok(move(segments, {}, "c", "a", "after").length > 1);
});

test("rebalance favors previously moved neighbors", () => {
  const segments = [
    segment("a", 0),
    segment("b", 1),
    segment("c", 2),
    segment("d", 3),
  ];
  const edits = { b: edit(1e-8) };
  const updates = move(segments, edits, "d", "a", "after");
  assert.deepEqual(
    new Set(updates.map((u) => u.segmentId)),
    new Set(["b", "d"]),
  );
});

test("100 consecutive insertions preserve the exact requested order through rebalances", () => {
  // Keep this fixture narrow enough to exercise rebalancing with 0.1ms steps.
  const segments = Array.from({ length: 102 }, (_, i) =>
    segment(String(i), i * 0.01),
  );
  const edits: SegmentEditMap = {};
  let rebalances = 0;
  for (let i = 2; i < 102; i++) {
    const updates = move(segments, edits, String(i), "0", "after");
    if (i < 20) assert.equal(updates.length, 1);
    if (updates.length > 1) rebalances++;
  }
  assert.ok(rebalances > 0);
  assert.equal(edits["0"], undefined);
  assert.equal(edits["1"], undefined);
});

test("hidden segments still occupy the positions adjacent to a target", () => {
  const segments = ["a", "skip", "filler", "b", "c"].map((id, i) =>
    segment(id, i),
  );
  const edits: SegmentEditMap = { skip: { ...edit(null), isSkipped: true } };
  move(segments, edits, "c", "a", "after");
  assert.deepEqual(ids(orderSegmentsForDisplay(segments, edits)), [
    "a",
    "c",
    "skip",
    "filler",
    "b",
  ]);
});

test("moved filler is excluded from backchannels, including sortKey zero", () => {
  const segments = [
    segment("a", 0),
    { ...segment("b", 1), speakerLabel: "B", text: "はい" },
    segment("c", 2),
  ];
  assert.ok(classifyBackchannels(segments, {}).has("b"));
  assert.ok(!classifyBackchannels(segments, { b: edit(0) }).has("b"));
});

test("repeated moves across tied groups preserve the invariant", () => {
  const segments = Array.from({ length: 80 }, (_, i) =>
    segment(String(i), Math.floor(i / 4)),
  );
  const edits: SegmentEditMap = {};
  for (let i = 0; i < 500; i++) {
    const moved = String((i * 17) % 80);
    const target = String((i * 31 + 1) % 80);
    if (moved !== target) {
      move(segments, edits, moved, target, i % 2 ? "before" : "after");
    }
  }
});

for (const spacing of [2, 0.2, 0.01]) {
  for (const placement of ["after", "before"] as const) {
    test(`200 consecutive ${placement} moves at ${spacing}s spacing limit updates`, (t) => {
      const segments = Array.from({ length: 260 }, (_, i) =>
        segment(`s${i}`, i * spacing),
      );
      const edits: SegmentEditMap = {};
      let target = "s10";
      let total = 0;
      let maximum = 0;
      let rebalances = 0;
      for (let i = 50; i < 250; i++) {
        const moved = `s${i}`;
        const updates = move(segments, edits, moved, target, placement);
        if (spacing >= 0.2) assert.equal(updates.length, 1);
        if (updates.length > 1) rebalances++;
        total += updates.length;
        maximum = Math.max(maximum, updates.length);
        target = moved;
      }
      t.diagnostic(`total updates: ${total}, maximum updates: ${maximum}`);
      if (spacing === 0.01) assert.ok(rebalances > 0);
      assert.ok(total <= 800, `total updates: ${total}`);
      assert.ok(maximum <= 200, `maximum updates: ${maximum}`);
      // These fixtures have enough room without marking untouched rows as moved.
      for (let i = 0; i < 260; i++) {
        if (i < 50 || i >= 250) assert.equal(edits[`s${i}`], undefined);
      }
    });
  }
}

for (const placement of ["before", "after"] as const) {
  test(`rebalance ${placement} reduces reserve to keep minimum spacing`, () => {
    const segments = [
      segment("a", 0),
      segment("b", 1e-6),
      segment("c", 3e-6),
      segment("d", 1),
    ];
    const edits: SegmentEditMap = {
      b: edit(placement === "before" ? 1e-8 : 3e-6 - 1e-8),
    };
    const updates = move(segments, edits, "d", "b", placement);
    assert.equal(updates.length, 2);
    const keys = updates.map((update) => update.sortKey);
    assert.ok(Math.abs(keys[0] - 1e-6) < 1e-15);
    assert.ok(Math.abs(keys[1] - 2e-6) < 1e-15);
    assert.equal(edits.a, undefined);
    assert.equal(edits.c, undefined);
  });
}
