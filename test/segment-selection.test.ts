import assert from "node:assert/strict";
import test from "node:test";
import { selectSegmentRange } from "../src/lib/segment-selection";

const visible = ["d", "b", "a", "e"];

for (const [anchor, clicked, expected] of [
  ["d", "a", ["d", "b", "a"]],
  ["a", "d", ["d", "b", "a"]],
  ["b", "b", ["b"]],
  ["d", "e", visible],
] as const) {
  test(`range ${anchor} to ${clicked} follows visible order including endpoints`, () => {
    assert.deepEqual(selectSegmentRange(visible, anchor, clicked), {
      segmentIds: expected, anchorId: anchor,
    });
  });
}

for (const anchor of [null, "hidden"]) {
  test(`missing anchor ${anchor} starts a single selection`, () => {
    assert.deepEqual(selectSegmentRange(visible, anchor, "a"), {
      segmentIds: ["a"], anchorId: "a",
    });
  });
}

for (const ids of [visible, []]) {
  test(`missing clicked ID produces no selection for ${ids.length} visible IDs`, () => {
    assert.deepEqual(selectSegmentRange(ids, "b", "missing"), {
      segmentIds: [], anchorId: "b",
    });
  });
}

test("adding a range preserves other selections and excludes hidden IDs", () => {
  const selected = new Set(["e", "b"]);
  const original = [...visible];
  const range = selectSegmentRange(visible, "d", "a");
  assert.deepEqual([...new Set([...selected, ...range.segmentIds])], ["e", "b", "d", "a"]);
  assert.deepEqual(visible, original);
  assert.deepEqual([...selected], ["e", "b"]);
});
