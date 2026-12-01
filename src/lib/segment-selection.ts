export function selectSegmentRange(
  visibleIds: readonly string[],
  anchorId: string | null,
  clickedId: string,
): { segmentIds: string[]; anchorId: string | null } {
  const end = visibleIds.indexOf(clickedId);
  if (end < 0) return { segmentIds: [], anchorId };
  const start = anchorId === null ? -1 : visibleIds.indexOf(anchorId);
  if (start < 0) return { segmentIds: [clickedId], anchorId: clickedId };
  return {
    segmentIds: visibleIds.slice(Math.min(start, end), Math.max(start, end) + 1),
    anchorId,
  };
}
