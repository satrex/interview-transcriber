import type { SegmentEditMap, TranscriptSegment } from "./transcript";

export const MIN_SORT_KEY_GAP = 1e-6;
export const SORT_KEY_APPEND_STEP = 1e-4;

export function orderSegmentsForDisplay<T extends TranscriptSegment>(
  segments: T[],
  segmentEdits: SegmentEditMap,
): T[] {
  if (!segments.some((segment) => segmentEdits[segment.id]?.sortKey != null)) {
    return segments;
  }
  return [...segments].sort(
    (a, b) =>
      (segmentEdits[a.id]?.sortKey ?? a.startSec) -
      (segmentEdits[b.id]?.sortKey ?? b.startSec),
  );
}

export function computeSegmentMove({
  segments,
  segmentEdits,
  movedSegmentId,
  targetSegmentId,
  placement,
}: {
  segments: TranscriptSegment[];
  segmentEdits: SegmentEditMap;
  movedSegmentId: string;
  targetSegmentId: string;
  placement: "before" | "after";
}): Array<{ segmentId: string; sortKey: number }> {
  const from = segments.findIndex((s) => s.id === movedSegmentId);
  if (from < 0 || movedSegmentId === targetSegmentId) {
    return [];
  }
  const desired = segments.filter((s) => s.id !== movedSegmentId);
  const target = desired.findIndex((s) => s.id === targetSegmentId);
  if (target < 0) {
    return [];
  }
  const to = target + (placement === "after" ? 1 : 0);
  if (from === to) {
    return [];
  }
  desired.splice(to, 0, segments[from]);
  const key = (index: number) =>
    segmentEdits[desired[index].id]?.sortKey ?? desired[index].startSec;
  const hasSortKey = (index: number) =>
    segmentEdits[desired[index].id]?.sortKey != null;
  let left = to;
  let right = to;
  while (true) {
    const count = right - left + 1;
    const lower =
      left > 0
        ? key(left - 1)
        : right + 1 < desired.length
          ? key(right + 1) - (count + 1)
          : -1;
    const upper =
      right + 1 < desired.length ? key(right + 1) : lower + count + 1;
    let gap = (upper - lower) / (count + 1);
    const reserveAtEnd = count > 1 && to === right;
    const reserveAtStart = count > 1 && to === left;
    if (reserveAtEnd || reserveAtStart) {
      // Leave half the available space on the insertion side of the run.
      // Shrink that reserve when necessary to preserve the minimum spacing.
      gap = Math.min(
        gap,
        Math.max(MIN_SORT_KEY_GAP, (upper - lower) / (2 * count)),
      );
    }
    const values = Array.from({ length: count }, (_, i) =>
      reserveAtStart
        ? upper - gap * (count - i)
        : lower + gap * (i + 1),
    );
    if (count === 1 && left > 0 && right + 1 < desired.length) {
      const leftMoved = hasSortKey(left - 1);
      const rightMoved = hasSortKey(right + 1);
      // A topic moved one segment at a time must not halve the remaining
      // space on every append (or prepend) to the moved run.
      if (leftMoved !== rightMoved) {
        const step = Math.min(gap, SORT_KEY_APPEND_STEP);
        values[0] = leftMoved ? lower + step : upper - step;
      }
    }
    // Large floating-point keys can round even a positive step to a boundary.
    if (
      upper - lower >= MIN_SORT_KEY_GAP &&
      (count === 1 || gap >= MIN_SORT_KEY_GAP) &&
      values.every(
        (value, i) =>
          Number.isFinite(value) &&
          value > (i ? values[i - 1] : lower) &&
          value < upper,
      )
    ) {
      return values.map((sortKey, i) => ({
        segmentId: desired[left + i].id,
        sortKey,
      }));
    }
    const canLeft = left > 0;
    const canRight = right + 1 < desired.length;
    if (!canLeft && !canRight) {
      throw new Error("並び順のキーを計算できませんでした。");
    }
    // Redistribute the entire moved run so the next insertion has room too.
    // Keep untouched neighbors chronological unless that space is insufficient.
    const previousLeft = left;
    const previousRight = right;
    while (left > 0 && hasSortKey(left - 1)) {
      left--;
    }
    while (right + 1 < desired.length && hasSortKey(right + 1)) {
      right++;
    }
    if (left !== previousLeft || right !== previousRight) {
      continue;
    }
    if (canLeft) {
      left--;
    } else {
      right++;
    }
  }
}
