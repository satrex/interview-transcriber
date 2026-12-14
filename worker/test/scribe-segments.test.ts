import assert from "node:assert/strict";
import test from "node:test";
import { cleanScribeText, normalizeScribeWords, type ScribeWord } from "../src/scribe-segments.js";
const w = (text: string, start: number | null = 0, end: number | null = start, speaker_id: string | null = "s1"): ScribeWord => ({ text, start, end, speaker_id, type: "word" });
const segments = (words: ScribeWord[], chunk = 300) => normalizeScribeWords(words, chunk).segments;

test("speaker changes use first appearance A/B/C, with no speaker-count cap", () => {
  assert.deepEqual(segments([w("春", 0, 1, "z"), w("夏", 1, 2, "a"), w("秋", 2, 3, "b"), w("冬", 3, 4, "z")]).map(s => s.speakerLabel), ["A", "B", "C", "A"]);
  const many = segments(Array.from({ length: 28 }, (_, i) => w("声", i, i + 1, `s${i}`)));
  assert.equal(many[25].speakerLabel, "Z");
  assert.equal(many[26].speakerLabel, "unknown");
  assert.equal(many[27].speakerLabel, "unknown");
});

test("silence and sentence boundaries use exact thresholds", () => {
  assert.equal(segments([w("朝", 0, 1), w("昼", 2.499, 3)]).length, 1);
  assert.equal(segments([w("朝", 0, 1), w("昼", 2.5, 3)]).length, 2);
  for (const text of ["あ".repeat(39) + "。", "あ".repeat(39) + "?", "あ".repeat(39) + "！"]) {
    assert.equal(segments([w(text, 0, 1), w("続き", 1, 2)]).length, 2);
  }
  assert.equal(segments([w("短い。", 0, 7.999), w("続き", 8, 9)]).length, 1);
  assert.equal(segments([w("短い。", 0, 8), w("続き", 8, 9)]).length, 2);
});

test("long passages split at comma, duration, or unconditional 200 characters", () => {
  assert.equal(segments([w("あ".repeat(119) + "、", 0, 1), w("続き", 1, 2)]).length, 2);
  assert.equal(segments([w("あ".repeat(120), 0, 1), w("続き", 1, 2)]).length, 1);
  assert.equal(segments([w("途中、", 0, 30), w("続き", 30, 31)]).length, 2);
  assert.equal(segments([w("あ".repeat(200), 0, 1), w("続き", 1, 2)]).length, 2);
});

test("chunk boundary resets segmentIndex, including rounding and skipped chunks", () => {
  const result = segments([w("朝", 0, 1), w("昼", 3, 4), w("夜", 299.9996, 301), w("次", 303, 304), w("翌日", 900, 901)]);
  assert.deepEqual(result.map(s => [s.chunkIndex, s.segmentIndex]), [[0, 0], [0, 1], [1, 0], [1, 1], [3, 0]]);
});

test("punctuation attaches even across speaker, silence, and chunk boundaries", () => {
  const result = segments([w("話", 299, 299.5), w("。", 301, 301, "stray"), w("続き", 301, 302, "s2")]);
  assert.deepEqual(result.map(s => [s.text, s.speakerLabel]), [["話。", "A"], ["続き", "B"]]);
});

test("open brackets suppress silence, sentence, and length splits; speaker and chunk win", () => {
  assert.equal(segments([w("（聞き取り", 0, 1), w("不能）", 4, 5)]).length, 1);
  assert.equal(segments([w("（" + "あ".repeat(200) + "。", 0, 31), w("続き）", 35, 36)]).length, 1);
  assert.equal(segments([w("（声", 0, 1), w("別の声）", 1, 2, "s2")]).length, 2);
  assert.equal(segments([w("（声", 299, 299.5), w("続き）", 300, 301)]).length, 2);
});

test("null/invalid timestamps and missing speakers are nonnegative, monotonic and inherited", () => {
  const result = segments([w("前", null, null, null), w("声", -1, -2, "other"), w("次", 1.23456, null, null), w("後", 0, 0, "third")]);
  assert.deepEqual(result.map(s => [s.startSec, s.endSec, s.speakerLabel]), [[0, 1.235, "A"], [1.235, 1.235, "B"]]);
  assert.equal(segments([w("誰か", null, null, null)])[0].speakerLabel, "unknown");
});

test("spacing affects only text; events discarded; empty/punctuation counted", () => {
  const result = segments([w("hello", 1, 2), { ...w(" ", 500, 501, "stray"), type: "spacing" },
    { ...w("音", 600, 601, "stray"), type: "audio_event" }, w("world", 2, 3)]);
  assert.deepEqual(result.map(s => [s.text, s.startSec, s.endSec]), [["hello world", 1, 3]]);
  assert.equal(normalizeScribeWords([w("...--")], 300).skippedSegmentsCount, 1);
  assert.equal(normalizeScribeWords([], 300).skippedSegmentsCount, 0);
  assert.equal(cleanScribeText(" ... 日 本 1 2 語 -- 続き -- "), "日本12語…続き");
  assert.equal(cleanScribeText(" ... hello world - "), "hello world");
  assert.equal(cleanScribeText("ギター ベース 2 本"), "ギターベース2本");
  assert.throws(() => segments([], 0));
});

test("standalone openers follow the next word's speaker and timestamps", () => {
  for (const opener of ["「", "（", "(", "『", "[", "【", "{", "「（"]) {
    const result = segments([w("はい。", 0, 1), w(opener, 500, 501, "stray"), w("貸すから、", 2, 3, "s2")]);
    assert.deepEqual(result.map(s => [s.text, s.speakerLabel, s.startSec, s.endSec]),
      [["はい。", "A", 0, 1], [opener + "貸すから、", "B", 2, 3]]);
  }
  assert.deepEqual(segments([w("「", 500, 501, "stray"), w("声", 2, 3, null), w("続き", 3, 4, "s2")])
    .map(s => [s.text, s.startSec, s.speakerLabel]), [["「声続き", 2, "A"]]);
});

test("pending openers preserve spacing and nesting but do not suppress the next boundary", () => {
  const result = segments([w("前", 299, 299.5), w("「", 299.5),
    { ...w(" "), type: "spacing" }, { ...w("音"), type: "audio_event" }, w("（"),
    w("声", 300, 301), w("続き", 304, 305), w("）」", 305, 305, "stray"), w("次", 307, 308)]);
  assert.deepEqual(result.map(s => [s.text, s.chunkIndex, s.segmentIndex]),
    [["前", 0, 0], ["「 （声続き）」", 1, 0], ["次", 1, 1]]);
  assert.deepEqual(segments([w("前", 0, 1), w("「", 1), w("次", 3, 4)]).map(s => s.text), ["前", "「次"]);
});

test("trailing standalone openers are discarded without changing the preceding segment", () => {
  assert.deepEqual(segments([w("声", 0, 1), w("「", 50, 60)]), segments([w("声", 0, 1)]));
  assert.deepEqual(segments([w("（"), w("「")]), []);
});

test("word continuations suppress only silence, sentence and length boundaries", () => {
  for (const prefix of "ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮんン") {
    for (const [text, end, start] of [["え", 1, 3], ["あ".repeat(39) + "。", 1, 1],
      ["短い。", 8, 8], ["あ".repeat(119) + "、", 1, 1], ["途中、", 30, 30],
      ["あ".repeat(200), 1, 1]] as const) {
      assert.deepEqual(segments([w(text, 0, end), w(prefix + "と、", start, start + 1)]).map(s => s.text), [text + prefix + "と、"]);
    }
    assert.deepEqual(segments([w("え", 0, 1), w(prefix + "と", 3, 4, "s2")]).map(s => s.speakerLabel), ["A", "B"]);
    assert.deepEqual(segments([w("え", 299, 299.5), w(prefix + "と", 300, 301)]).map(s => s.chunkIndex), [0, 1]);
  }
});
