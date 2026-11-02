import assert from "node:assert/strict";
import test from "node:test";
import { detectDegradedRegions } from "../src/degraded-output.js";
import { replaceDegradedRegions } from "../src/degraded-repair.js";
import type { NormalizedSegment } from "../src/transcribe.js";

function segment(startSec: number, text = "repeated sentence", duration = 0.2, segmentIndex = 0): NormalizedSegment {
  return { startSec, endSec: startSec + duration, text, speakerLabel: "A", chunkIndex: 4, segmentIndex };
}

const fixture = `1444.104 1444.304 A It's not so much.
1444.304 1444.904 B Oh, it's amazing.
1444.904 1444.954 A Oh,
1444.954 1445.454 B Oh, it's amazing.
1445.454 1445.504 A it's so
1445.504 1445.554 B Oh,
1445.554 1445.604 A much.
1445.604 1445.704 B sorry.
1445.704 1445.854 A It's so much.
1445.854 1446.404 B Thank you very much. Sorry,
1446.404 1446.654 A It's so much.
1446.654 1446.704 B sorry.
1446.704 1446.854 A It's so much.
1446.854 1447.154 B I have a lot of time.
1447.154 1447.354 A It's so much.
1447.354 1447.604 B Oh, it's so much.
1447.604 1447.754 C Thank you.
1447.754 1447.954 A It's so much.
1448.104 1448.154 A It's so much.
1448.504 1448.554 A It's so much.
1448.654 1448.854 A It's so much.
1449.054 1449.354 A It's so much.
1449.954 1450.304 A It's so much.
1450.404 1450.804 A Thank you very much.
1450.804 1451.354 B Oh, sorry, sorry, sorry. Yeah, yeah, yeah.
1451.404 1451.504 A It's so much.
1451.604 1451.654 A It's so much.
1451.654 1451.704 B Yeah, yeah, yeah.
1451.804 1451.954 A It's so much.
1451.954 1452.054 B Yeah, yeah, yeah.
1452.104 1452.154 A It's so much.
1452.204 1452.354 A It's so much.
1452.404 1452.504 A It's so much.`.split("\n").map((line, segmentIndex): NormalizedSegment => {
  const [start, end, speakerLabel, ...text] = line.split(" ");
  return { startSec: Number(start), endSec: Number(end), speakerLabel,
    text: text.join(" "), chunkIndex: 4, segmentIndex };
});

test("all 33 real interleaved A/B/C segments are covered without mutating input", () => {
  const input = [...fixture].reverse();
  const before = structuredClone(input);
  const { regions, oversized } = detectDegradedRegions(input);
  assert.equal(fixture.length, 33);
  assert.equal(regions.length, 1);
  assert.deepEqual(oversized, []);
  assert.equal(regions[0].startSec, 1444.104);
  assert.equal(regions[0].endSec, 1452.504);
  assert.ok(regions[0].reasons.includes("repeat"));
  assert.ok(fixture.every((s) => s.startSec >= regions[0].startSec && s.endSec <= regions[0].endSec));
  assert.deepEqual(input, before);
});

test("interjections and unique short Japanese conversation are not degraded", () => {
  for (const text of ["Mm-hmm.", "Uh-huh.", "うん", "そうですね", "right", "sure", "okay", "なるほど"]) {
    assert.deepEqual(detectDegradedRegions(Array.from({ length: 20 }, (_, i) => segment(i / 3, text))).regions, []);
  }
  assert.deepEqual(detectDegradedRegions(Array.from({ length: 20 }, (_, i) => segment(i / 3, `話題その${i}`))).regions, []);
});

test("repeat window, minimum length, normalization and threshold", () => {
  assert.equal(detectDegradedRegions([0, 4, 8, 12].map((t) => segment(t))).regions.length, 0);
  assert.equal(detectDegradedRegions([0, 1, 2].map((t) => segment(t))).regions.length, 0);
  assert.equal(detectDegradedRegions([0, 1, 2, 10].map((t) => segment(t))).regions.length, 1);
  assert.equal(detectDegradedRegions([0, 1, 2, 3].map((t) => segment(t, "abc"))).regions.length, 0);
  assert.equal(detectDegradedRegions(["ＡＢＣＤ！", "ab cd", "AB-CD", "‘abcd’"].map((text, i) => segment(i, text))).regions.length, 1);
});

test("Japanese and mixed-language repetitions are excluded after normalization", () => {
  for (const [text, count] of [
    ["ありがとうございます", 5], ["よろしくお願いします", 4],
    ["You'd think大川さんともこんなにしゃべったときないんで結構", 5],
    ["カタカナ", 5], ["漢字漢字", 5], ["ｶﾀｶﾅ", 5],
  ] as const) {
    assert.deepEqual(detectDegradedRegions(
      Array.from({ length: count }, (_, i) => segment(i * 2, text, 0.5)),
    ), { regions: [], oversized: [] });
  }
});

test("mixed windows count English repetitions only", () => {
  const japanese = [0, 1, 2, 3, 4].map((t) => segment(t, "ありがとうございます", 0.5));
  const english = [5, 6, 7, 8].map((t) => segment(t, "Thank you very much", 0.5));
  assert.deepEqual(detectDegradedRegions([...japanese, ...english.slice(0, 3)]).regions, []);
  assert.deepEqual(detectDegradedRegions([...japanese, ...english], { paddingSeconds: 0 }),
    detectDegradedRegions(english, { paddingSeconds: 0 }));
});

test("fragmentation only extends nearby repeat regions, never seeds or chains them", () => {
  const repeat = [20, 21, 22, 23].map((t) => segment(t, "repeat text", 0.5));
  const fragments = Array.from({ length: 12 }, (_, i) => segment(12 + i / 10, `unique ${i}`));
  assert.equal(detectDegradedRegions(fragments).regions.length, 0);
  const combined = detectDegradedRegions([...repeat, ...fragments]).regions;
  assert.equal(combined.length, 1);
  assert.equal(combined[0].startSec, 12);
  assert.ok(combined[0].reasons.includes("fragmentation"));
  const distant = fragments.map((s) => ({ ...s, startSec: s.startSec + 100, endSec: s.endSec + 100 }));
  assert.deepEqual(detectDegradedRegions([...repeat, ...distant]).regions[0].reasons, ["repeat"]);
  const exact = fragments.map((s) => ({ ...s, endSec: s.startSec + 0.3 }));
  assert.deepEqual(detectDegradedRegions([...repeat, ...exact]).regions[0].reasons, ["repeat"]);
});

test("padding expands whole overlapping segments and clamps to chunk segments", () => {
  const input = [segment(0, "before", 1), segment(7, "crossing", 2),
    ...[10, 11, 12, 13].map((t) => segment(t)), segment(14, "after", 4), segment(30, "outside", 2)];
  const { regions } = detectDegradedRegions(input);
  assert.deepEqual(regions, [{ startSec: 7, endSec: 18, reasons: ["repeat"] }]);
  assert.equal(detectDegradedRegions(fixture).regions[0].endSec, fixture.at(-1)!.endSec);
});

test("adjacent windows merge, distant regions stay separate, over 90 seconds are excluded", () => {
  const run = (offset: number) => [0, 1, 2, 3].map((t) => segment(t + offset));
  assert.equal(detectDegradedRegions([...run(0), ...run(6)]).regions.length, 1);
  assert.equal(detectDegradedRegions([...run(0), ...run(30)]).regions.length, 2);
  const long = detectDegradedRegions(Array.from({ length: 100 }, (_, i) => segment(i)));
  assert.equal(long.regions.length, 0);
  assert.equal(long.oversized.length, 1);
  assert.equal(detectDegradedRegions([segment(0), segment(30), segment(60), segment(89.8)], { windowSeconds: 90 }).regions.length, 1);
});

test("replacement sorts and renumbers without changing outside content; empty repair removes originals", () => {
  const before = segment(0, "before", 1, 8);
  const after = segment(30, "after", 2, 40);
  const original = [after, segment(10, "bad", 1, 20), before];
  const region = { startSec: 10, endSec: 11, reasons: ["repeat" as const] };
  const result = replaceDegradedRegions(original, [{ region, segments: [segment(10, "fixed", 1, 999)] }], 4);
  assert.deepEqual(result.map((s) => s.segmentIndex), [0, 1, 2]);
  assert.deepEqual(result.map((s) => s.text), ["before", "fixed", "after"]);
  assert.deepEqual(result[0], { ...before, segmentIndex: 0 });
  assert.deepEqual(result[2], { ...after, segmentIndex: 2 });
  assert.equal(original[0].segmentIndex, 40);
  assert.deepEqual(replaceDegradedRegions(original, [{ region, segments: [] }], 4).map((s) => s.text), ["before", "after"]);
  assert.equal(replaceDegradedRegions(original, [], 4), original);
});
