"use client";

import {
  type CSSProperties,
  type FormEvent,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  punctuateProjectSegments,
  saveSegmentEdit,
  saveSegmentOrder,
  saveSegmentSpeakers,
  saveSegmentSkips,
  saveSegmentSpeaker,
  saveSegmentSkip,
  type SegmentEditActionState,
  type SegmentSpeakerActionState,
  type SegmentSkipActionState,
} from "@/app/actions";
import {
  buildTranscriptBlocks,
  buildTranscriptMarkdown,
  buildTranscriptText,
  formatTimestamp,
  getEffectiveSegmentText,
  type SegmentEdit,
  type SegmentEditMap,
  type SpeakerNameMap,
  type TranscriptSegment,
} from "@/lib/transcript";
import {
  classifyBackchannels,
  type BackchannelMode,
} from "@/lib/backchannel";
import { useSegmentAudioPlayback } from "./use-segment-audio-playback";

import { computeSegmentMove, orderSegmentsForDisplay } from "@/lib/segment-order";

import { selectSegmentRange } from "@/lib/segment-selection";

type PreviewOperation =
  | { kind: "speaker"; updates: Array<{ segmentId: string; speakerLabel: string }> }
  | { kind: "skip"; segmentIds: string[]; isSkipped: boolean };

type ContentEdit = Omit<SegmentEdit, "sortKey">;
type OrderUpdate = { segmentId: string; sortKey: number | null };

export type TranscriptMarkdownProps = {
  activeReturnHighlightSegmentId?: string | null;
  audioChunkDurationSec?: number | null;
  audioLoadError?: string | null;
  audioUrl: string | null;
  exportBaseName?: string;
  jobId: string;
  onSpeakerLabelClick?: (segmentId: string, speakerLabel: string) => void;
  projectId?: string | null;
  segmentEdits?: SegmentEditMap;
  segments: TranscriptSegment[];
  speakerNames?: SpeakerNameMap;
};

export function TranscriptMarkdown({
  activeReturnHighlightSegmentId = null,
  audioChunkDurationSec = null,
  audioLoadError = null,
  audioUrl,
  exportBaseName = "transcript",
  jobId,
  onSpeakerLabelClick,
  projectId = null,
  segmentEdits = {},
  segments,
  speakerNames = {},
}: TranscriptMarkdownProps) {
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastUnsavedJumpIndexRef = useRef(-1);
  const punctuationToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const {
    audioErrorMessage,
    audioRef,
    clearActiveSegment,
    handleAudioError,
    handleAudioPause,
    playSegment,
    playbackState,
    setAudioErrorMessage,
    stopAtSegmentEnd,
  } = useSegmentAudioPlayback(audioUrl, {
    chunkDurationSec: audioChunkDurationSec,
    initialAudioError: audioLoadError,
    jobId,
  });
  const [highlightedEditSegmentId, setHighlightedEditSegmentId] = useState<
    string | null
  >(null);
  const [highlightedPreviewSegmentId, setHighlightedPreviewSegmentId] = useState<
    string | null
  >(null);
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [backchannelMode, setBackchannelMode] = useState<BackchannelMode>(() => {
    if (typeof window === "undefined") {
      return "inline";
    }

    const stored = window.localStorage.getItem("transcriptBackchannelMode");

    return stored === "keep" || stored === "inline" || stored === "hide"
      ? stored
      : "inline";
  });
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [unsavedSegments, setUnsavedSegments] = useState<Record<string, boolean>>(
    {},
  );
  const [effectiveSegmentEditMap, setEffectiveSegmentEditMap] =
    useState<SegmentEditMap>(segmentEdits);
  // Export (copy/download) only needs the committed edits at click time, so a
  // ref avoids re-rendering every segment form on each save completion.
  const committedSegmentEditMapRef = useRef<SegmentEditMap>(segmentEdits);
  const [selectedPreviewIds, setSelectedPreviewIds] = useState<Set<string>>(new Set());
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null);
  const [previewSpeakerMenuId, setPreviewSpeakerMenuId] = useState<string | null>(null);
  const previewSpeakerMenuRef = useRef<HTMLDivElement | null>(null);
  const [previewMenuPosition, setPreviewMenuPosition] = useState({ x: 0, y: 0 });
  const previewPendingRef = useRef(false);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewToast, setPreviewToast] = useState<{
    message: string; undo?: PreviewOperation;
  } | null>(null);
  const previewToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (previewToastTimeoutRef.current) clearTimeout(previewToastTimeoutRef.current);
  }, []);

  function clearPreviewSelection() {
    setSelectedPreviewIds(new Set());
    setSelectionAnchorId(null);
  }

  useEffect(() => {
    if (previewSpeakerMenuId) return;
    function clearOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") clearPreviewSelection();
    }
    document.addEventListener("keydown", clearOnEscape);
    return () => document.removeEventListener("keydown", clearOnEscape);
  }, [previewSpeakerMenuId]);

  useEffect(() => {
    if (!previewSpeakerMenuId) return;
    const menu = previewSpeakerMenuRef.current;
    if (!menu) return;

    menu.style.maxHeight = `${Math.max(0, window.innerHeight - 16)}px`;
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(previewMenuPosition.x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(previewMenuPosition.y, window.innerHeight - rect.height - 8))}px`;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    function closeMenu() {
      setPreviewSpeakerMenuId(null);
    }
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !menu?.contains(event.target)) closeMenu();
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        document.getElementById(getSegmentPreviewDomId(previewSpeakerMenuId!))
          ?.querySelector<HTMLAnchorElement>("a")?.focus({ preventScroll: true });
      }
    }
    function closeOnScroll(event: Event) {
      // Keep a long speaker list scrollable without closing its own menu.
      if (event.target instanceof Node && menu?.contains(event.target)) return;
      closeMenu();
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("scroll", closeOnScroll, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("scroll", closeOnScroll, true);
    };
  }, [previewSpeakerMenuId, previewMenuPosition]);

  function handlePreviewContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    const selection = window.getSelection();
    const segment = event.target instanceof Element
      ? event.target.closest<HTMLElement>("[data-order-segment]") : null;
    if ((selection && !selection.isCollapsed) || !segment || !event.currentTarget.contains(segment)) return;
    event.preventDefault();
    const rect = segment.getBoundingClientRect();
    const keyboardPosition = event.clientX === 0 && event.clientY === 0;
    setPreviewMenuPosition({
      x: keyboardPosition ? rect.left : event.clientX,
      y: keyboardPosition ? rect.bottom : event.clientY,
    });
    if (!selectedPreviewIds.has(segment.dataset.orderSegment!)) clearPreviewSelection();
    setPreviewSpeakerMenuId(segment.dataset.orderSegment!);
  }

  const [isPunctuating, setIsPunctuating] = useState(false);
  const [punctuationProgress, setPunctuationProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [punctuationToast, setPunctuationToast] = useState<{
    error: boolean;
    message: string;
  } | null>(null);
  const [segmentFormRevisions, setSegmentFormRevisions] = useState<
    Record<string, number>
  >({});

  const displaySegments = useMemo(() => orderSegmentsForDisplay(segments, effectiveSegmentEditMap), [segments, effectiveSegmentEditMap]);

  const orderPendingRef = useRef(false);
  const [orderPending, setOrderPending] = useState(false);
  const [orderToast, setOrderToast] = useState<{ error: string | null; undo: OrderUpdate[]; message: string } | null>(null);
  const orderToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const orderDragRef = useRef<HTMLElement | null>(null);
  const orderMarkerRef = useRef<HTMLElement | null>(null);

  useEffect(() => () => {
    if (orderToastTimeoutRef.current) clearTimeout(orderToastTimeoutRef.current);
  }, []);

  function showOrderToast(error: string | null, undo: OrderUpdate[] = [], message = "セグメントを移動しました") {
    if (orderToastTimeoutRef.current) clearTimeout(orderToastTimeoutRef.current);
    setOrderToast({ error, undo, message });
    setPreviewToast(null);
    orderToastTimeoutRef.current = setTimeout(() => setOrderToast(null), 5000);
  }

  async function persistSegmentOrder(updates: OrderUpdate[], isUndo = false) {
    if (orderPendingRef.current || updates.length === 0) return;
    // Do not split an oversized rebalance into writes that could partially succeed.
    if (updates.length > 200) {
      showOrderToast("並び替えに200件を超える更新が必要です。別の位置へ移動してください。");
      return;
    }
    const previous = updates.map(({ segmentId }) => ({ segmentId, sortKey: effectiveSegmentEditMap[segmentId]?.sortKey ?? null }));
    orderPendingRef.current = true;
    setOrderPending(true);
    setOrderToast(null);
    setEffectiveSegmentEditMap((current) => applySegmentOrder(current, updates));
    try {
      const result = await saveSegmentOrder({ jobId, updates });
      if (!result.success) throw new Error(result.error || "並び順の保存に失敗しました。");
      committedSegmentEditMapRef.current = applySegmentOrder(committedSegmentEditMapRef.current, updates);
      if (!isUndo) showOrderToast(null, previous, updates.length === 1 && updates[0].sortKey === null ? "時系列の位置に戻しました" : "セグメントを移動しました");
    } catch (error) {
      // Only roll back order: text/skip/speaker saves may have finished while awaiting the request.
      setEffectiveSegmentEditMap((current) => applySegmentOrder(current, previous));
      showOrderToast(error instanceof Error ? error.message : "並び順の保存に失敗しました。");
    } finally {
      orderPendingRef.current = false;
      setOrderPending(false);
    }
  }

  const persistSegmentOrderRef = useRef(persistSegmentOrder);
  useEffect(() => { persistSegmentOrderRef.current = persistSegmentOrder; });
  const resetSegmentOrder = useCallback((segmentId: string) => {
    void persistSegmentOrderRef.current([{ segmentId, sortKey: null }]);
  }, []);

  function clearOrderMarker() {
    if (orderMarkerRef.current) delete orderMarkerRef.current.dataset.orderPlacement;
    orderMarkerRef.current = null;
  }

  function clearOrderDrag() {
    clearOrderMarker();
    if (orderDragRef.current) delete orderDragRef.current.dataset.orderDragging;
    orderDragRef.current = null;
  }

  function handleOrderDragStart(event: ReactDragEvent<HTMLDivElement>) {
    const source = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-order-segment]") : null;
    if (orderPendingRef.current || !source) {
      event.preventDefault();
      return;
    }
    setPreviewSpeakerMenuId(null);
    clearOrderDrag();
    orderDragRef.current = source;
    source.dataset.orderDragging = "true";
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", source.dataset.orderSegment!);
  }

  function getOrderDropTarget(event: ReactDragEvent<HTMLDivElement>) {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-order-segment], [data-order-before]") : null;
    if (!target || !event.currentTarget.contains(target)) return null;
    return { element: target, segmentId: target.dataset.orderBefore ?? target.dataset.orderSegment!,
      placement: target.dataset.orderBefore ? "before" as const : getInlineDropPlacement(target, event.clientX, event.clientY) };
  }

  function handleOrderDragOver(event: ReactDragEvent<HTMLDivElement>) {
    if (orderPendingRef.current || !orderDragRef.current) return;
    const target = getOrderDropTarget(event);
    clearOrderMarker();
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    target.element.dataset.orderPlacement = target.placement;
    orderMarkerRef.current = target.element;
  }

  function handleOrderDrop(event: ReactDragEvent<HTMLDivElement>) {
    const movedSegmentId = orderDragRef.current?.dataset.orderSegment;
    const target = getOrderDropTarget(event);
    clearOrderDrag();
    if (orderPendingRef.current || !movedSegmentId || !target) return;
    event.preventDefault();
    try {
      const updates = computeSegmentMove({ segments: displaySegments, segmentEdits: effectiveSegmentEditMap, movedSegmentId, targetSegmentId: target.segmentId, placement: target.placement });
      void persistSegmentOrder(updates);
    } catch (error) {
      showOrderToast(error instanceof Error ? error.message : "並び順を計算できませんでした。");
    }
  }

  const effectiveSegments = useMemo(
    () => buildEffectiveSegments(segments, effectiveSegmentEditMap),
    [effectiveSegmentEditMap, segments],
  );
  const effectiveBackchannelIds = useMemo(
    () => classifyBackchannels(effectiveSegments, effectiveSegmentEditMap),
    [effectiveSegmentEditMap, effectiveSegments],
  );
  const previewBlocks = useMemo(
    () =>
      buildPreviewBlocks(
        effectiveSegments,
        speakerNames,
        effectiveBackchannelIds,
        backchannelMode,
      ),
    [backchannelMode, effectiveBackchannelIds, effectiveSegments, speakerNames],
  );
  const visiblePreviewSegments = useMemo(() => previewBlocks.flatMap((block) => block.segments), [previewBlocks]);
  const visiblePreviewIds = useMemo(() => visiblePreviewSegments.map((segment) => segment.id), [visiblePreviewSegments]);
  const visiblePreviewIdSet = useMemo(() => new Set(visiblePreviewIds), [visiblePreviewIds]);
  // Reconcile hidden IDs so they cannot silently become selected again when restored.
  if ([...selectedPreviewIds].some((id) => !visiblePreviewIdSet.has(id))) {
    setSelectedPreviewIds(new Set([...selectedPreviewIds].filter((id) => visiblePreviewIdSet.has(id))));
  }
  if (selectionAnchorId && !visiblePreviewIdSet.has(selectionAnchorId)) setSelectionAnchorId(null);
  const previewMenuSegment = visiblePreviewSegments.find((segment) => segment.id === previewSpeakerMenuId);
  if (previewSpeakerMenuId && !previewMenuSegment) setPreviewSpeakerMenuId(null);
  const previewMenuSegments = previewMenuSegment
    ? selectedPreviewIds.has(previewMenuSegment.id)
      ? visiblePreviewSegments.filter((segment) => selectedPreviewIds.has(segment.id))
      : [previewMenuSegment]
    : [];

  function handlePreviewClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey) return;
    const segment = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-order-segment]") : null;
    if (!segment || !event.currentTarget.contains(segment)) return;
    event.preventDefault();
    event.stopPropagation();
    const id = segment.dataset.orderSegment!;
    setPreviewSpeakerMenuId(null);
    if (event.metaKey || event.ctrlKey) {
      setSelectedPreviewIds((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
      setSelectionAnchorId(id);
    } else {
      const range = selectSegmentRange(visiblePreviewIds, selectionAnchorId, id);
      setSelectedPreviewIds((current) => new Set([...current, ...range.segmentIds]));
      setSelectionAnchorId(range.anchorId);
    }
  }


  const safeExportBaseName = buildSafeFileName(exportBaseName);
  const unsavedSegmentIds = useMemo(
    () =>
      Object.keys(unsavedSegments).filter(
        (segmentId) => unsavedSegments[segmentId],
      ),
    [unsavedSegments],
  );
  const unsavedSegmentCount = unsavedSegmentIds.length;
  // Keep the array identity stable while its contents are unchanged so that
  // memoized segment forms do not re-render on every edit-map update.
  const speakerLabels = useStableStringArray(
    useMemo(
      () =>
        buildSpeakerLabelOptions(segments, speakerNames, effectiveSegmentEditMap),
      [effectiveSegmentEditMap, segments, speakerNames],
    ),
  );
  const playSegmentRef = useRef(playSegment);

  useEffect(() => {
    playSegmentRef.current = playSegment;
  });

  const handlePlaySegment = useCallback((segment: TranscriptSegment) => {
    void playSegmentRef.current(segment);
  }, []);

  useEffect(() => {
    window.localStorage.setItem("transcriptBackchannelMode", backchannelMode);
  }, [backchannelMode]);

  useEffect(() => {
    if (unsavedSegmentCount === 0) {
      return;
    }

    function warnBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }

    function warnBeforeLinkNavigation(event: MouseEvent) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }

      const target =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      const href = target?.getAttribute("href") || "";

      if (!target || href.startsWith("#")) {
        return;
      }

      if (!window.confirm("未保存の変更があります。ページを移動しますか？")) {
        event.preventDefault();
      }
    }

    window.addEventListener("beforeunload", warnBeforeUnload);
    document.addEventListener("click", warnBeforeLinkNavigation, true);

    return () => {
      window.removeEventListener("beforeunload", warnBeforeUnload);
      document.removeEventListener("click", warnBeforeLinkNavigation, true);
    };
  }, [unsavedSegmentCount]);

  useEffect(() => {
    return () => {
      if (punctuationToastTimeoutRef.current) {
        clearTimeout(punctuationToastTimeoutRef.current);
      }
    };
  }, []);

  function buildExportBlocks() {
    const committedSegments = buildEffectiveSegments(
      segments,
      committedSegmentEditMapRef.current,
    );
    const committedBackchannelIds = classifyBackchannels(
      committedSegments,
      committedSegmentEditMapRef.current,
    );

    return buildTranscriptBlocks(committedSegments, speakerNames, {
      backchannelIds: committedBackchannelIds,
      backchannelMode,
    });
  }

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(
        buildTranscriptMarkdown(buildExportBlocks(), { showTimestamps }),
      );
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }

  function downloadMarkdown() {
    downloadTextFile(
      `${safeExportBaseName}.md`,
      buildTranscriptMarkdown(buildExportBlocks(), { showTimestamps }),
      "text/markdown",
    );
  }

  function downloadPlainText() {
    downloadTextFile(
      `${safeExportBaseName}.txt`,
      buildTranscriptText(buildExportBlocks(), { showTimestamps }),
      "text/plain",
    );
  }

  const updateSegmentUnsaved = useCallback(
    (segmentId: string, isUnsaved: boolean) => {
      setUnsavedSegments((current) => {
        if (Boolean(current[segmentId]) === isUnsaved) {
          return current;
        }

        const next = { ...current };

        if (isUnsaved) {
          next[segmentId] = true;
        } else {
          delete next[segmentId];
        }

        return next;
      });
    },
    [],
  );

  const updateLocalSegmentEdit = useCallback(
    (
      segmentId: string,
      updater: (current: SegmentEdit | undefined) => ContentEdit,
    ) => {
      setEffectiveSegmentEditMap((current) => ({
        ...current,
        [segmentId]: { ...updater(current[segmentId]), sortKey: current[segmentId]?.sortKey ?? null },
      }));
    },
    [],
  );

  const commitLocalSegmentEdit = useCallback(
    (segmentId: string, edit: ContentEdit) => {
      committedSegmentEditMapRef.current = {
        ...committedSegmentEditMapRef.current,
        [segmentId]: { ...edit, sortKey: committedSegmentEditMapRef.current[segmentId]?.sortKey ?? null },
      };
    },
    [],
  );

  function showPunctuationToast(message: string, error = false) {
    if (punctuationToastTimeoutRef.current) {
      clearTimeout(punctuationToastTimeoutRef.current);
    }

    setPunctuationToast({ error, message });
    punctuationToastTimeoutRef.current = setTimeout(() => {
      setPunctuationToast(null);
      punctuationToastTimeoutRef.current = null;
    }, 5000);
  }

  async function punctuateSegments() {
    if (isPunctuating) {
      return;
    }

    if (unsavedSegmentCount > 0) {
      showPunctuationToast(
        "未保存の本文編集を保存してから句読点を整えてください。",
        true,
      );
      return;
    }

    setIsPunctuating(true);
    setPunctuationProgress(null);
    setPunctuationToast(null);

    let completed = 0;
    let total = 0;
    let savedCount = 0;

    try {
      while (true) {
        const result = await punctuateProjectSegments({ jobId, projectId });

        if (!result.success) {
          throw new Error(
            result.error || "句読点補正処理に失敗しました。",
          );
        }

        if (result.noTargets) {
          if (completed === 0) {
            showPunctuationToast(
              "整形できる未編集セグメントがありません",
            );
          }
          break;
        }

        if (total === 0) {
          total = result.processedCount + result.remainingCount;
        }

        completed += result.processedCount;
        savedCount += result.savedSegments.length;
        setPunctuationProgress({ completed, total });

        if (result.savedSegments.length > 0) {
          const savedBySegmentId = new Map(
            result.savedSegments.map((segment) => [
              segment.segmentId,
              segment.editedText,
            ]),
          );
          const applySavedText = (current: SegmentEditMap) => {
            const next = { ...current };

            for (const [segmentId, editedText] of savedBySegmentId) {
              const currentEdit = current[segmentId];

              next[segmentId] = {
                editedText,
                isSkipped: currentEdit?.isSkipped || false,
                sortKey: currentEdit?.sortKey ?? null,
                speakerOverride: currentEdit?.speakerOverride || null,
              };
            }

            return next;
          };

          setEffectiveSegmentEditMap(applySavedText);
          committedSegmentEditMapRef.current = applySavedText(
            committedSegmentEditMapRef.current,
          );
          setSegmentFormRevisions((current) => {
            const next = { ...current };

            for (const segmentId of savedBySegmentId.keys()) {
              next[segmentId] = (next[segmentId] || 0) + 1;
            }

            return next;
          });
        }

        if (!result.hasMore) {
          break;
        }
      }

      if (completed > 0 || savedCount > 0) {
        showPunctuationToast("句読点を整えました");
      }
    } catch (error) {
      showPunctuationToast(
        error instanceof Error
          ? error.message
          : "句読点補正処理に失敗しました。",
        true,
      );
    } finally {
      setIsPunctuating(false);
    }
  }

  function showPreviewToast(message: string, undo?: PreviewOperation) {
    if (previewToastTimeoutRef.current) clearTimeout(previewToastTimeoutRef.current);
    setOrderToast(null);
    setPreviewToast({ message, undo });
    previewToastTimeoutRef.current = setTimeout(() => setPreviewToast(null), 5000);
  }

  async function persistPreviewOperation(operation: PreviewOperation, isUndo = false) {
    if (previewPendingRef.current) return;
    setPreviewSpeakerMenuId(null);
    const ids = operation.kind === "speaker" ? operation.updates.map((update) => update.segmentId) : operation.segmentIds;
    if (!ids.length) return;
    if (ids.length > 200) {
      showPreviewToast("一度に変更できるのは 200 件までです。");
      return;
    }
    const originals = new Map(segments.map((segment) => [segment.id, segment]));
    const previous = ids.map((id) => ({ id,
      speakerOverride: effectiveSegmentEditMap[id]?.speakerOverride ?? null,
      isSkipped: effectiveSegmentEditMap[id]?.isSkipped ?? false,
    }));
    const undo: PreviewOperation = operation.kind === "speaker"
      ? { kind: "speaker", updates: previous.map((item) => ({ segmentId: item.id,
          speakerLabel: item.speakerOverride ?? originals.get(item.id)!.speakerLabel })) }
      // Only visible (unskipped) segments can enter a skip operation.
      : { kind: "skip", segmentIds: ids, isSkipped: !operation.isSkipped };
    const changes = operation.kind === "speaker"
      ? operation.updates.map(({ segmentId, speakerLabel }) => ({ id: segmentId,
          speakerOverride: speakerLabel === originals.get(segmentId)?.speakerLabel ? null : speakerLabel }))
      : ids.map((id) => ({ id, isSkipped: operation.isSkipped }));
    const apply = (map: SegmentEditMap, values: Array<{ id: string; speakerOverride?: string | null; isSkipped?: boolean }>) => {
      const next = { ...map };
      for (const { id, ...value } of values) {
        next[id] = { ...(map[id] ?? { editedText: null, speakerOverride: null, isSkipped: false, sortKey: null }), ...value };
      }
      return next;
    };
    previewPendingRef.current = true;
    setPreviewPending(true);
    setPreviewToast(null);
    setEffectiveSegmentEditMap((current) => apply(current, changes));
    try {
      let savedChanges = changes;
      if (operation.kind === "speaker") {
        const result = await saveSegmentSpeakers({ jobId, updates: operation.updates });
        if (!result.success || !result.savedSpeakerOverrides) throw new Error(result.error || "話者の保存に失敗しました。");
        const overrides = result.savedSpeakerOverrides;
        savedChanges = ids.map((id) => ({ id, speakerOverride: overrides[id] }));
      } else {
        const result = await saveSegmentSkips({ jobId, segmentIds: ids, isSkipped: operation.isSkipped });
        if (!result.success) throw new Error(result.error || "スキップの保存に失敗しました。");
      }
      setEffectiveSegmentEditMap((current) => apply(current, savedChanges));
      committedSegmentEditMapRef.current = apply(committedSegmentEditMapRef.current, savedChanges);
      clearPreviewSelection();
      if (!isUndo) showPreviewToast(operation.kind === "speaker"
        ? ids.length === 1 ? "話者を変更しました" : `${ids.length} 件の話者を変更しました`
        : ids.length === 1 ? "セグメントをスキップしました" : `${ids.length} 件をスキップしました`, undo);
    } catch (error) {
      // Roll back only this operation's field; preserve text, order, and other edits made while awaiting save.
      const rollback = previous.map((item) => operation.kind === "speaker"
        ? { id: item.id, speakerOverride: item.speakerOverride }
        : { id: item.id, isSkipped: item.isSkipped });
      setEffectiveSegmentEditMap((current) => apply(current, rollback));
      showPreviewToast(error instanceof Error ? error.message : "保存に失敗しました。");
    } finally {
      previewPendingRef.current = false;
      setPreviewPending(false);
    }
  }

  const jumpToSegment = useCallback(
    (segmentId: string, target: "edit" | "preview") => {
      const element = document.getElementById(
        target === "edit"
          ? getSegmentEditDomId(segmentId)
          : getSegmentPreviewDomId(segmentId),
      );

      if (!element) {
        return;
      }

      if (highlightTimeoutRef.current) {
        clearTimeout(highlightTimeoutRef.current);
      }

      setHighlightedEditSegmentId(target === "edit" ? segmentId : null);
      setHighlightedPreviewSegmentId(target === "preview" ? segmentId : null);
      element.scrollIntoView({ behavior: "smooth", block: "center" });

      highlightTimeoutRef.current = setTimeout(() => {
        setHighlightedEditSegmentId(null);
        setHighlightedPreviewSegmentId(null);
        highlightTimeoutRef.current = null;
      }, 3000);
    },
    [],
  );

  const handleJumpToPreview = useCallback(
    (segmentId: string) => {
      jumpToSegment(segmentId, "preview");
    },
    [jumpToSegment],
  );

  function jumpToSpeakerSetting(speakerLabel: string) {
    const speakerSettingElement = document.getElementById(
      `speaker-setting-${speakerLabel}`,
    );

    if (!speakerSettingElement) {
      return;
    }

    speakerSettingElement.scrollIntoView({ behavior: "smooth", block: "center" });

    if (speakerSettingElement instanceof HTMLInputElement) {
      speakerSettingElement.focus({ preventScroll: true });
    }
  }

  function jumpToUnsavedSegment(segmentId?: string) {
    const targetSegmentId = segmentId || unsavedSegmentIds[0];

    if (targetSegmentId) {
      lastUnsavedJumpIndexRef.current =
        unsavedSegmentIds.indexOf(targetSegmentId);
      jumpToSegment(targetSegmentId, "edit");
    }
  }

  function jumpToNextUnsavedSegment() {
    if (unsavedSegmentIds.length === 0) {
      return;
    }

    const currentIndex = lastUnsavedJumpIndexRef.current;
    const nextIndex = (currentIndex + 1) % unsavedSegmentIds.length;

    jumpToUnsavedSegment(unsavedSegmentIds[nextIndex]);
  }

  if (segments.length === 0) {
    return (
      <div className="mt-8 rounded-md bg-zinc-50 p-4 text-sm text-zinc-600">
        文字起こし segment はまだ保存されていません。
      </div>
    );
  }

  return (
    <section className="mt-8 border-t border-zinc-200 pt-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold text-zinc-950">
            transcript編集
          </h2>
          <p className="mt-1 text-sm text-zinc-500">
            segment単位で編集できます。原文の transcription_segments は変更しません。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void punctuateSegments()}
            disabled={isPunctuating}
            className="inline-flex min-h-10 items-center justify-center rounded-md border border-zinc-300 bg-white px-4 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:bg-zinc-100 disabled:text-zinc-500"
          >
            {isPunctuating
              ? punctuationProgress
                ? `句読点を整えています... ${punctuationProgress.completed} / ${punctuationProgress.total}`
                : "句読点を整えています..."
              : "句読点を整える"}
          </button>
          <label className="inline-flex items-center gap-2 text-sm text-zinc-700">
            <input
              type="checkbox"
              checked={showTimestamps}
              onChange={(event) => setShowTimestamps(event.target.checked)}
              className="size-4 rounded border-zinc-300"
            />
            タイムスタンプ
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-zinc-700">
            相槌
            <select
              value={backchannelMode}
              onChange={(event) =>
                setBackchannelMode(event.target.value as BackchannelMode)
              }
              className="min-h-10 rounded-md border border-zinc-300 bg-white px-3 text-sm text-zinc-900"
            >
              <option value="keep">通常</option>
              <option value="inline">インライン表示</option>
              <option value="hide">隠す</option>
            </select>
          </label>
          <button
            type="button"
            onClick={copyMarkdown}
            className="inline-flex min-h-10 items-center justify-center rounded-md bg-zinc-950 px-4 text-sm font-semibold text-white transition hover:bg-zinc-800"
          >
            Markdownをコピー
          </button>
          <button
            type="button"
            onClick={downloadMarkdown}
            className="inline-flex min-h-10 items-center justify-center rounded-md border border-zinc-300 bg-white px-4 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-50"
          >
            .md保存
          </button>
          <button
            type="button"
            onClick={downloadPlainText}
            className="inline-flex min-h-10 items-center justify-center rounded-md border border-zinc-300 bg-white px-4 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-50"
          >
            .txt保存
          </button>
        </div>
      </div>

      {copyStatus === "copied" ? (
        <p className="mt-3 text-sm text-emerald-700" aria-live="polite">
          コピーしました。
        </p>
      ) : null}
      {copyStatus === "failed" ? (
        <p className="mt-3 text-sm text-red-700" aria-live="polite">
          コピーに失敗しました。
        </p>
      ) : null}
      {unsavedSegmentCount > 0 ? (
        <div className="sticky top-0 z-20 mt-4 rounded-md border border-orange-300 bg-orange-50 px-4 py-3 text-sm text-orange-950 shadow-sm">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <button
              type="button"
              onClick={() => jumpToUnsavedSegment()}
              className="text-left font-semibold underline decoration-orange-300 underline-offset-4 transition hover:decoration-orange-700"
            >
              未保存の編集が{unsavedSegmentCount}件あります
            </button>
            <button
              type="button"
              onClick={jumpToNextUnsavedSegment}
              className="inline-flex min-h-9 w-fit items-center justify-center rounded-md border border-orange-300 bg-white px-3 text-sm font-semibold text-orange-950 transition hover:bg-orange-100"
            >
              次の未保存へ
            </button>
          </div>
        </div>
      ) : null}

      <audio
        ref={audioRef}
        preload="none"
        onError={handleAudioError}
        onLoadedMetadata={() => setAudioErrorMessage(null)}
        onTimeUpdate={stopAtSegmentEnd}
        onEnded={clearActiveSegment}
        onPause={handleAudioPause}
      />

      {audioErrorMessage ? (
        <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {audioErrorMessage}
        </p>
      ) : null}

      <div
        id="transcript-overall-preview"
        className="mt-8 scroll-mt-6 border-t border-zinc-200 pt-8"
      >
        <h3 className="text-lg font-semibold text-zinc-950">Markdown preview</h3>
        <p className="mt-1 text-sm text-zinc-500">
          skipされたsegmentは出力から省略し、編集済みsegmentはedited_textを使います。
          セグメントを右クリックすると話者変更・スキップができます。⌘/Ctrl+クリック・Shift+クリックで複数選択できます。
        </p>
      </div>

      <div
        className="mt-6 min-h-64 rounded-md border border-zinc-200 bg-white p-4 text-sm leading-7 text-zinc-900"
        aria-label="Markdown preview"
        onContextMenu={handlePreviewContextMenu}
        onClickCapture={handlePreviewClick}
        onMouseDownCapture={(event) => {
          // Prevent native text selection from hiding the custom context menu after a range click.
          if ((event.shiftKey || event.metaKey || event.ctrlKey) && event.target instanceof Element &&
              event.target.closest("[data-order-segment]")) event.preventDefault();
        }}
        onDragStart={handleOrderDragStart}
        onDragOver={handleOrderDragOver}
        onDrop={handleOrderDrop}
        onDragEnd={clearOrderDrag}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) clearOrderMarker();
        }}
      >
        {selectedPreviewIds.size > 0 ? (
          // Fixed, not in flow: inserting it must not shift the text under the pointer mid-selection.
          <div className="fixed left-1/2 top-3 z-40 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 items-center justify-between gap-3 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-950 shadow-lg">
            <span>{selectedPreviewIds.size} 件選択中 — 右クリックで話者変更・スキップ</span>
            <button type="button" className="shrink-0 underline" onClick={clearPreviewSelection}>選択を解除</button>
          </div>
        ) : null}
        {previewBlocks.map((block) => (
          <div key={block.segments[0].id} className="mb-4">
            <p className="mt-2 text-sm leading-8 text-zinc-700">
              <button
                type="button"
                data-order-before={block.segments[0].id}
                onClick={() => {
                  const firstSegmentId = block.segments[0]?.id;

                  if (firstSegmentId && onSpeakerLabelClick) {
                    onSpeakerLabelClick(firstSegmentId, block.speakerLabel);
                    return;
                  }

                  jumpToSpeakerSetting(block.speakerLabel);
                }}
                className="inline font-semibold text-zinc-900 underline decoration-zinc-300 underline-offset-2 focus:outline-none focus:ring-2 focus:ring-amber-300"
              >
                {block.speakerName}
              </button>
              {block.speakerName !== block.speakerLabel ? (
                <span className="ml-1 text-xs text-zinc-500">({block.speakerLabel})</span>
              ) : null}
              <span className="mx-1">：</span>
              <span className="prose prose-sm max-w-none text-zinc-900">
                {block.segments.map((segment) => (
                  <span
                    key={segment.id}
                    id={getSegmentPreviewDomId(segment.id)}
                    draggable
                    data-order-segment={segment.id}
                    data-order-moved={effectiveSegmentEditMap[segment.id]?.sortKey != null ? "true" : undefined}
                    className={`inline box-decoration-clone scroll-mt-6 rounded-sm transition ${
                      selectedPreviewIds.has(segment.id) || previewSpeakerMenuId === segment.id
                        ? "bg-sky-100 ring-2 ring-sky-400"
                        : activeReturnHighlightSegmentId === segment.id ||
                      highlightedPreviewSegmentId === segment.id
                        ? "bg-amber-100 ring-2 ring-amber-300 hover:bg-amber-100"
                        : "hover:bg-sky-50"
                    }`}
                  >
                    {splitPreviewSentences(segment.text).map((sentence, idx) => (
                      <a
                        key={`${segment.id}-${idx}`}
                        draggable={false}
                        href={`#${getSegmentEditDomId(segment.id)}`}
                        onClick={(event) => {
                          event.preventDefault();
                          if (event.ctrlKey || event.button !== 0) return;
                          jumpToSegment(segment.id, "edit");
                        }}
                        className="underline decoration-zinc-300 decoration-1 underline-offset-2 text-zinc-900 hover:bg-amber-50"
                        title={`編集へ移動 (${formatTimestamp(segment.startSec)})`}
                      >
                        {sentence}
                        {" "}
                      </a>
                    ))}
                    {effectiveBackchannelIds.has(segment.id) ? (
                      <span className="mr-1 rounded-sm bg-violet-100 px-1.5 py-0.5 text-xs font-medium text-violet-800">
                        相槌
                      </span>
                    ) : null}
                    {segment.mixSuspectBoundarySec !== null &&
                    segment.mixSuspectBoundarySec !== undefined ? (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.preventDefault();
                          if (event.ctrlKey || event.button !== 0) return;
                          jumpToSegment(segment.id, "edit");
                        }}
                        className="mr-1 rounded-sm bg-rose-100 px-1.5 py-0.5 text-xs font-medium text-rose-900"
                        title="語尾かぶり疑いを編集フォームで確認"
                      >
                        語尾かぶり疑い
                      </button>
                    ) : null}
                    {" "}
                  </span>
                ))}
                {block.absorbedBackchannels.map((backchannel) => (
                  <button
                    key={backchannel.segmentId}
                    type="button"
                    onClick={(event) => {
                      event.preventDefault();
                      jumpToSegment(backchannel.segmentId, "edit");
                    }}
                    className="mx-1 inline rounded-sm bg-zinc-100 px-1.5 py-0.5 text-xs text-zinc-500 transition hover:bg-amber-50 hover:text-zinc-800"
                    title={`相槌セグメントへ移動 (${formatTimestamp(backchannel.startSec)})`}
                  >
                    ({backchannel.speakerName}: {backchannel.text})
                  </button>
                ))}
              </span>
            </p>
          </div>
        ))}
      </div>

      {previewMenuSegment ? (
        <div
          ref={previewSpeakerMenuRef}
          role="menu"
          aria-label="セグメントの操作"
          style={{ left: previewMenuPosition.x, top: previewMenuPosition.y }}
          className="fixed z-50 w-56 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-zinc-200 bg-white p-1 text-sm leading-6 text-zinc-900 shadow-lg"
        >
          {previewMenuSegments.length > 1 ? <div className="px-2 py-1 font-semibold">{previewMenuSegments.length} 件のセグメント</div> : null}
          {speakerLabels.map((label) => (
            <button
              key={label}
              type="button"
              role="menuitemradio"
              aria-checked={previewMenuSegments.every((segment) => segment.speakerLabel === label)}
              disabled={previewMenuSegments.every((segment) => segment.speakerLabel === label) || previewPending}
              onClick={() => void persistPreviewOperation({ kind: "speaker", updates: previewMenuSegments.map((segment) => ({ segmentId: segment.id, speakerLabel: label })) })}
              className="block w-full rounded-sm px-2 py-1 text-left break-words hover:bg-amber-50 focus:bg-amber-50 focus:outline-none focus:ring-2 focus:ring-amber-300 disabled:text-zinc-400"
            >
              {previewMenuSegments.every((segment) => segment.speakerLabel === label) ? "✓ " : ""}
              {speakerNames[label] ? `${speakerNames[label]} (${label})` : label}
            </button>
          ))}
          <div role="separator" className="my-1 border-t border-zinc-200" />
          <button
            type="button"
            role="menuitem"
            disabled={previewPending}
            onClick={() => {
              setPreviewSpeakerMenuId(null);
              void persistPreviewOperation({ kind: "skip", segmentIds: previewMenuSegments.map((segment) => segment.id), isSkipped: true });
            }}
            className="block w-full rounded-sm px-2 py-1 text-left text-red-700 hover:bg-red-50 focus:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-300 disabled:text-zinc-400"
          >
            {previewMenuSegments.length > 1 ? `${previewMenuSegments.length} 件をスキップ` : "このセグメントをスキップ"}
          </button>
        </div>
      ) : null}

      {previewToast ? (
        <div role="status" aria-live="polite" className="fixed bottom-5 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 items-center justify-between gap-3 rounded-md bg-zinc-950 px-4 py-3 text-sm text-white shadow-lg">
          <span>{previewToast.message}</span>
          {previewToast.undo ? <button type="button" disabled={previewPending} className="shrink-0 underline disabled:opacity-50" onClick={() => void persistPreviewOperation(previewToast.undo!, true)}>元に戻す</button> : null}
        </div>
      ) : null}

      {orderToast ? (
        <div role="status" aria-live="polite" className="fixed bottom-5 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 items-center justify-between gap-3 rounded-md bg-zinc-950 px-4 py-3 text-sm text-white shadow-lg">
          <span>{orderToast.error || orderToast.message}</span>
          {!orderToast.error && orderToast.undo.length > 0 ? <button type="button" disabled={orderPending} className="shrink-0 underline disabled:opacity-50" onClick={() => void persistSegmentOrder(orderToast.undo, true)}>元に戻す</button> : null}
        </div>
      ) : null}

      {punctuationToast ? (
        <div
          className={`fixed bottom-20 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 rounded-md border px-4 py-3 text-sm shadow-lg ${
            punctuationToast.error
              ? "border-red-200 bg-red-950 text-white"
              : "border-zinc-200 bg-zinc-950 text-white"
          }`}
          role={punctuationToast.error ? "alert" : "status"}
          aria-live="polite"
        >
          {punctuationToast.message}
        </div>
      ) : null}

      <div className="mt-8 space-y-3">
        {displaySegments.map((segment) => (
          <SegmentEditForm
            key={`${segment.id}-${segmentFormRevisions[segment.id] || 0}`}
            edit={effectiveSegmentEditMap[segment.id]}
            playbackStatus={
              playbackState?.segmentId === segment.id
                ? playbackState.status
                : null
            }
            isHighlighted={highlightedEditSegmentId === segment.id}
            isBackchannel={effectiveBackchannelIds.has(segment.id)}
            jobId={jobId}
            onResetOrder={resetSegmentOrder}
            onJumpToPreview={handleJumpToPreview}
            onLocalEditChange={updateLocalSegmentEdit}
            onPlay={handlePlaySegment}
            onSaveCommit={commitLocalSegmentEdit}
            onUnsavedChange={updateSegmentUnsaved}
            segment={segment}
            speakerLabels={speakerLabels}
            speakerNames={speakerNames}
          />
        ))}
      </div>
    </section>
  );
}

const initialSegmentEditState: SegmentEditActionState = {
  error: null,
  success: false,
};

const SEGMENT_SWIPE_THRESHOLD_PX = 72;
const SEGMENT_SWIPE_MAX_OFFSET_PX = 100;

type SegmentEditFormProps = {
  onResetOrder: (segmentId: string) => void;
  edit?: SegmentEdit;
  isBackchannel: boolean;
  isHighlighted: boolean;
  jobId: string;
  onJumpToPreview: (segmentId: string) => void;
  onLocalEditChange: (
    segmentId: string,
    updater: (current: SegmentEdit | undefined) => ContentEdit,
  ) => void;
  onPlay: (segment: TranscriptSegment) => void;
  onSaveCommit: (segmentId: string, savedEdit: ContentEdit) => void;
  onUnsavedChange: (segmentId: string, isUnsaved: boolean) => void;
  playbackStatus: "preparing" | "playing" | null;
  segment: TranscriptSegment;
  speakerLabels: string[];
  speakerNames: SpeakerNameMap;
};

const SegmentEditForm = memo(function SegmentEditForm({
  onResetOrder,
  edit,
  isBackchannel,
  isHighlighted,
  jobId,
  onJumpToPreview,
  onLocalEditChange,
  onPlay,
  onSaveCommit,
  onUnsavedChange,
  playbackStatus,
  segment,
  speakerLabels,
  speakerNames,
}: SegmentEditFormProps) {
  const editedText = edit?.editedText ?? null;
  const speakerOverride = edit?.speakerOverride ?? null;
  const isSkipped = edit?.isSkipped || false;
  const effectiveText = editedText ?? segment.text;
  const effectiveSpeakerLabel = speakerOverride ?? segment.speakerLabel;
  const [actionState, setActionState] = useState(initialSegmentEditState);
  const [skipActionState, setSkipActionState] =
    useState<SegmentSkipActionState>({
      error: null,
      success: false,
    });
  const [speakerActionState, setSpeakerActionState] =
    useState<SegmentSpeakerActionState>({
      error: null,
      success: false,
    });
  const [pending, setPending] = useState(false);
  const [skipPending, setSkipPending] = useState(false);
  const [speakerPending, setSpeakerPending] = useState(false);
  const [recentSaveStatus, setRecentSaveStatus] = useState<string | null>(null);
  const editRequestIdRef = useRef(0);
  const skipRequestIdRef = useRef(0);
  const speakerRequestIdRef = useRef(0);
  const committedSpeakerLabelRef = useRef(effectiveSpeakerLabel);
  const recentSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [savedEditedText, setSavedEditedText] = useState<string | null>(
    editedText,
  );
  const [savedSpeakerOverride, setSavedSpeakerOverride] = useState<string | null>(
    speakerOverride,
  );
  const [textValue, setTextValue] = useState(effectiveText);
  const [speakerValue, setSpeakerValue] = useState(effectiveSpeakerLabel);
  const [skippedValue, setSkippedValue] = useState(isSkipped);
  const [previousSpeakerOverride, setPreviousSpeakerOverride] = useState(speakerOverride);
  const [previousIsSkipped, setPreviousIsSkipped] = useState(isSkipped);
  const speakerName = speakerNames[speakerValue] || speakerValue;
  const hasSavedEdit = savedEditedText !== null || savedSpeakerOverride !== null;
  const savedText = savedEditedText ?? segment.text;
  const hasUnsavedChanges = textValue !== savedText;
  const isPlayingOrPreparing = playbackStatus !== null;
  const isPreparing = playbackStatus === "preparing";
  const isSaving = pending || skipPending || speakerPending;
  const swipe = useSwipeSegmentAction({
    onSwipeLeft: () => onPlay(segment),
    onSwipeRight: () => {
      if (!skipPending) {
        void updateSkippedValue(!skippedValue);
      }
    },
  });

  useEffect(() => {
    return () => {
      if (recentSaveTimeoutRef.current) {
        clearTimeout(recentSaveTimeoutRef.current);
      }
    };
  }, []);

  // Skip state can also change from the preview's x button; follow the parent
  // edit map instead of remounting the whole form.
  if (previousIsSkipped !== isSkipped) {
    setPreviousIsSkipped(isSkipped);
    setSkippedValue(isSkipped);
  }

  // A form's optimistic edit must not replace its committed rollback baseline.
  // Effects also keep ref writes out of render while following preview changes.
  useEffect(() => {
    if (!speakerPending) committedSpeakerLabelRef.current = effectiveSpeakerLabel;
  }, [effectiveSpeakerLabel, speakerPending]);

  // Follow preview changes without remounting: the textarea may contain a draft.
  if (previousSpeakerOverride !== speakerOverride) {
    setPreviousSpeakerOverride(speakerOverride);
    setSpeakerValue(effectiveSpeakerLabel);
    if (!speakerPending) setSavedSpeakerOverride(speakerOverride);
  }

  function updateTextValue(nextText: string) {
    setTextValue(nextText);
    onUnsavedChange(segment.id, nextText !== savedText);
  }

  function markRecentlySaved(label: string) {
    if (recentSaveTimeoutRef.current) {
      clearTimeout(recentSaveTimeoutRef.current);
    }

    setRecentSaveStatus(label);
    recentSaveTimeoutRef.current = setTimeout(() => {
      setRecentSaveStatus(null);
      recentSaveTimeoutRef.current = null;
    }, 1400);
  }

  async function updateSpeakerValue(nextSpeakerLabel: string) {
    if (nextSpeakerLabel === speakerValue) {
      return;
    }

    const requestId = speakerRequestIdRef.current + 1;
    speakerRequestIdRef.current = requestId;
    const clientStartedAt = performance.now();
    const previousSpeakerLabel = speakerValue;
    const previousEdit: ContentEdit = {
      editedText: savedEditedText,
      speakerOverride: savedSpeakerOverride,
      isSkipped: skippedValue,
    };

    debugSegmentSaveMetric("speaker:start", {
      requestId,
      segmentId: segment.id,
    });
    setSpeakerValue(nextSpeakerLabel);
    setSpeakerPending(true);
    setSpeakerActionState({ error: null, success: false });
    setRecentSaveStatus(null);
    onLocalEditChange(segment.id, (current) => ({
      editedText: current ? current.editedText : savedEditedText,
      speakerOverride:
        nextSpeakerLabel !== segment.speakerLabel ? nextSpeakerLabel : null,
      isSkipped: current ? current.isSkipped : skippedValue,
    }));

    const formData = new FormData();
    formData.set("jobId", jobId);
    formData.set("segmentId", segment.id);
    formData.set("speakerLabel", nextSpeakerLabel);

    const result = await saveSegmentSpeaker(formData);

    if (speakerRequestIdRef.current !== requestId) {
      debugSegmentSaveMetric("speaker:stale-response", {
        requestId,
        segmentId: segment.id,
      });
      return;
    }

    setSpeakerPending(false);
    setSpeakerActionState(result);

    if (!result.success) {
      const rollbackSpeakerLabel = committedSpeakerLabelRef.current;

      setSpeakerValue(rollbackSpeakerLabel);
      onLocalEditChange(segment.id, () => previousEdit);
      debugSegmentSaveMetric("speaker:error", {
        clientElapsedMs: Math.round(performance.now() - clientStartedAt),
        requestId,
        segmentId: segment.id,
        serverMetrics: result.metrics,
      });
      return;
    }

    const nextSavedEditedText = savedEditedText;
    const nextSavedSpeakerOverride =
      result.savedSpeakerOverride === undefined
        ? savedSpeakerOverride
        : result.savedSpeakerOverride;
    const nextSavedSpeakerLabel =
      nextSavedSpeakerOverride ?? segment.speakerLabel;
    const nextSavedSkipped =
      result.savedIsSkipped === undefined ? skippedValue : result.savedIsSkipped;

    committedSpeakerLabelRef.current = nextSavedSpeakerLabel;
    setSavedEditedText(nextSavedEditedText);
    setSavedSpeakerOverride(nextSavedSpeakerOverride);
    setSpeakerValue(nextSavedSpeakerLabel);
    setSkippedValue(nextSavedSkipped);
    onLocalEditChange(segment.id, () => ({
      editedText: nextSavedEditedText,
      speakerOverride: nextSavedSpeakerOverride,
      isSkipped: nextSavedSkipped,
    }));
    onSaveCommit(segment.id, {
      editedText: nextSavedEditedText,
      speakerOverride: nextSavedSpeakerOverride,
      isSkipped: nextSavedSkipped,
    });
    markRecentlySaved("話者変更を保存しました。");
    debugSegmentSaveMetric("speaker:done", {
      clientElapsedMs: Math.round(performance.now() - clientStartedAt),
      previousSpeakerLabel,
      requestId,
      segmentId: segment.id,
      serverMetrics: result.metrics,
    });
  }

  async function updateSkippedValue(nextSkipped: boolean) {
    const requestId = skipRequestIdRef.current + 1;
    skipRequestIdRef.current = requestId;
    const clientStartedAt = performance.now();
    const previousSkipped = skippedValue;
    const previousEdit: ContentEdit = {
      editedText: savedEditedText,
      speakerOverride: savedSpeakerOverride,
      isSkipped: previousSkipped,
    };

    debugSegmentSaveMetric("skip:start", {
      requestId,
      segmentId: segment.id,
    });
    setSkippedValue(nextSkipped);
    setSkipPending(true);
    setSkipActionState({ error: null, success: false });
    setRecentSaveStatus(null);
    onLocalEditChange(segment.id, (current) => ({
      editedText: current ? current.editedText : savedEditedText,
      speakerOverride: current ? current.speakerOverride : savedSpeakerOverride,
      isSkipped: nextSkipped,
    }));

    const formData = new FormData();
    formData.set("jobId", jobId);
    formData.set("segmentId", segment.id);
    formData.set("isSkipped", String(nextSkipped));

    const result = await saveSegmentSkip(
      { error: null, success: false },
      formData,
    );

    if (skipRequestIdRef.current !== requestId) {
      debugSegmentSaveMetric("skip:stale-response", {
        requestId,
        segmentId: segment.id,
      });
      return;
    }

    setSkipPending(false);
    setSkipActionState(result);

    if (!result.success) {
      setSkippedValue(previousSkipped);
      onLocalEditChange(segment.id, () => previousEdit);
      debugSegmentSaveMetric("skip:error", {
        clientElapsedMs: Math.round(performance.now() - clientStartedAt),
        requestId,
        segmentId: segment.id,
        serverMetrics: result.metrics,
      });
      return;
    }

    const nextSavedEditedText = savedEditedText;
    const nextSavedSpeakerOverride = savedSpeakerOverride;
    const nextSavedSkipped =
      result.savedIsSkipped === undefined ? nextSkipped : result.savedIsSkipped;
    const nextSavedSpeakerLabel =
      nextSavedSpeakerOverride ?? segment.speakerLabel;

    committedSpeakerLabelRef.current = nextSavedSpeakerLabel;
    setSavedEditedText(nextSavedEditedText);
    setSavedSpeakerOverride(nextSavedSpeakerOverride);
    setSpeakerValue(nextSavedSpeakerLabel);
    setSkippedValue(nextSavedSkipped);
    onLocalEditChange(segment.id, () => ({
      editedText: nextSavedEditedText,
      speakerOverride: nextSavedSpeakerOverride,
      isSkipped: nextSavedSkipped,
    }));
    onSaveCommit(segment.id, {
      editedText: nextSavedEditedText,
      speakerOverride: nextSavedSpeakerOverride,
      isSkipped: nextSavedSkipped,
    });
    markRecentlySaved("skip状態を保存しました。");
    debugSegmentSaveMetric("skip:done", {
      clientElapsedMs: Math.round(performance.now() - clientStartedAt),
      requestId,
      segmentId: segment.id,
      serverMetrics: result.metrics,
    });
  }

  async function submitSegmentEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const nativeEvent = event.nativeEvent as SubmitEvent;
    const submitter = nativeEvent.submitter;
    const formData = new FormData(event.currentTarget);
    const intent =
      submitter instanceof HTMLButtonElement ? submitter.value : "save";

    formData.set("intent", intent);
    const requestId = editRequestIdRef.current + 1;
    editRequestIdRef.current = requestId;
    const clientStartedAt = performance.now();
    const previousTextValue = textValue;
    const previousSpeakerLabel = speakerValue;
    const previousSkipped = skippedValue;
    const previousSavedEditedText = savedEditedText;
    const previousSavedSpeakerOverride = savedSpeakerOverride;
    const previousEdit: ContentEdit = {
      editedText: previousSavedEditedText,
      speakerOverride: previousSavedSpeakerOverride,
      isSkipped: previousSkipped,
    };
    const optimisticEditedText =
      intent === "reset" ? null : textValue.trim() ? textValue : null;
    const optimisticSpeakerOverride =
      intent === "reset"
        ? null
        : speakerValue !== segment.speakerLabel
          ? speakerValue
          : null;
    const optimisticText = optimisticEditedText ?? segment.text;
    const optimisticSpeakerLabel =
      optimisticSpeakerOverride ?? segment.speakerLabel;

    debugSegmentSaveMetric("text:start", {
      intent,
      requestId,
      segmentId: segment.id,
    });
    setPending(true);
    setActionState({ error: null, success: false });
    setRecentSaveStatus(null);
    setSavedEditedText(optimisticEditedText);
    setSavedSpeakerOverride(optimisticSpeakerOverride);
    setTextValue(optimisticText);
    setSpeakerValue(optimisticSpeakerLabel);
    committedSpeakerLabelRef.current = optimisticSpeakerLabel;
    onLocalEditChange(segment.id, () => ({
      editedText: optimisticEditedText,
      speakerOverride: optimisticSpeakerOverride,
      isSkipped: skippedValue,
    }));
    onUnsavedChange(segment.id, false);

    const result = await saveSegmentEdit(initialSegmentEditState, formData);

    if (editRequestIdRef.current !== requestId) {
      debugSegmentSaveMetric("text:stale-response", {
        requestId,
        segmentId: segment.id,
      });
      return;
    }

    setActionState(result);
    setPending(false);

    if (!result.success) {
      setTextValue(previousTextValue);
      setSpeakerValue(previousSpeakerLabel);
      setSkippedValue(previousSkipped);
      setSavedEditedText(previousSavedEditedText);
      setSavedSpeakerOverride(previousSavedSpeakerOverride);
      committedSpeakerLabelRef.current = previousSpeakerLabel;
      onLocalEditChange(segment.id, () => previousEdit);
      onUnsavedChange(segment.id, previousTextValue !== savedText);
      debugSegmentSaveMetric("text:error", {
        clientElapsedMs: Math.round(performance.now() - clientStartedAt),
        requestId,
        segmentId: segment.id,
        serverMetrics: result.metrics,
      });
      return;
    }

    const nextSavedEditedText =
      result.savedEditedText === undefined ? optimisticEditedText : result.savedEditedText;
    const nextSavedSpeakerOverride =
      result.savedSpeakerOverride === undefined
        ? optimisticSpeakerOverride
        : result.savedSpeakerOverride;
    const nextSavedSkipped =
      result.savedIsSkipped === undefined ? skippedValue : result.savedIsSkipped;
    const nextSavedText = nextSavedEditedText ?? segment.text;
    const nextSavedSpeakerLabel = nextSavedSpeakerOverride ?? segment.speakerLabel;

    committedSpeakerLabelRef.current = nextSavedSpeakerLabel;
    setSavedEditedText(nextSavedEditedText);
    setSavedSpeakerOverride(nextSavedSpeakerOverride);
    setTextValue(nextSavedText);
    setSpeakerValue(nextSavedSpeakerLabel);
    setSkippedValue(nextSavedSkipped);
    onLocalEditChange(segment.id, () => ({
      editedText: nextSavedEditedText,
      speakerOverride: nextSavedSpeakerOverride,
      isSkipped: nextSavedSkipped,
    }));
    onSaveCommit(segment.id, {
      editedText: nextSavedEditedText,
      speakerOverride: nextSavedSpeakerOverride,
      isSkipped: nextSavedSkipped,
    });
    onUnsavedChange(segment.id, false);
    markRecentlySaved(intent === "reset" ? "元に戻しました。" : "本文編集を保存しました。");
    debugSegmentSaveMetric("text:done", {
      clientElapsedMs: Math.round(performance.now() - clientStartedAt),
      intent,
      requestId,
      segmentId: segment.id,
      serverMetrics: result.metrics,
    });
  }

  return (
    <form
      id={getSegmentEditDomId(segment.id)}
      onSubmit={(event) => void submitSegmentEdit(event)}
      {...swipe.handlers}
      style={swipe.style}
      className={`rounded-md border p-4 transition ${
        hasUnsavedChanges
          ? "border-orange-300 bg-orange-50"
          : isSaving
          ? "border-sky-300 bg-sky-50"
          : isPlayingOrPreparing
          ? "border-emerald-300 bg-emerald-50"
          : isHighlighted
            ? "border-amber-300 bg-amber-50"
          : skippedValue
          ? "border-zinc-200 bg-zinc-50"
          : "border-zinc-200 bg-white"
      } ${skippedValue ? "opacity-60" : ""} ${isSaving ? "shadow-sm ring-1 ring-sky-200" : ""}`}
    >
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="segmentId" value={segment.id} />
      <input type="hidden" name="editedSpeakerLabel" value={speakerValue} />

      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <button
              type="button"
              onClick={() => onPlay(segment)}
              disabled={isPreparing}
              className={`inline-flex min-h-9 items-center justify-center rounded-md px-3 text-sm font-semibold transition ${
                isPlayingOrPreparing
                  ? "bg-emerald-700 text-white hover:bg-emerald-800"
                  : "bg-zinc-950 text-white hover:bg-zinc-800"
              } disabled:cursor-not-allowed disabled:bg-zinc-400`}
            >
              {isPreparing ? "準備中..." : isPlayingOrPreparing ? "停止" : "再生"}
            </button>
            <a
              href={`#${getSegmentPreviewDomId(segment.id)}`}
              aria-disabled={skippedValue}
              onClick={(event) => {
                event.preventDefault();

                if (!skippedValue) {
                  onJumpToPreview(segment.id);
                }
              }}
              className={`inline-flex min-h-9 items-center justify-center rounded-md border px-3 text-sm font-semibold transition ${
                skippedValue
                  ? "cursor-not-allowed border-zinc-200 bg-zinc-100 text-zinc-400"
                  : "border-zinc-300 bg-white text-zinc-900 hover:bg-zinc-50"
              }`}
            >
              プレビューへ
            </a>
            <span className="font-mono text-xs text-zinc-500">
              [{formatTimestamp(segment.startSec)} - {formatTimestamp(segment.endSec)}]
            </span>
            <span className="font-semibold text-zinc-950">{speakerName}</span>
            {segment.needsManualTranscription ? (
              <span className="rounded-md bg-amber-100 px-2 py-1 text-xs font-medium text-amber-900">
                要手起こし
              </span>
            ) : null}
            {hasSavedEdit ? (
              <span className="rounded-md bg-sky-100 px-2 py-1 text-xs font-medium text-sky-800">
                編集済み
              </span>
            ) : null}
            {hasUnsavedChanges ? (
              <span className="rounded-md bg-orange-100 px-2 py-1 text-xs font-medium text-orange-800">
                未保存
              </span>
            ) : null}
            {isSaving ? (
              <span className="rounded-md bg-sky-100 px-2 py-1 text-xs font-medium text-sky-800">
                保存中
              </span>
            ) : null}
            {recentSaveStatus ? (
              <span className="rounded-md bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-800">
                保存済み
              </span>
            ) : null}
            {skippedValue ? (
              <span className="rounded-md bg-zinc-200 px-2 py-1 text-xs font-medium text-zinc-700">
                skip
              </span>
            ) : null}
            {isBackchannel ? (
              <span className="rounded-md bg-violet-100 px-2 py-1 text-xs font-medium text-violet-800">
                相槌
              </span>
            ) : null}
            {segment.mixSuspectBoundarySec !== null &&
            segment.mixSuspectBoundarySec !== undefined ? (
              <span className="rounded-md bg-rose-100 px-2 py-1 text-xs font-medium text-rose-900">
                語尾かぶり疑い
                {segment.mixSuspectSpeakerLabel
                  ? `: ${speakerNames[segment.mixSuspectSpeakerLabel] || segment.mixSuspectSpeakerLabel}`
                  : ""}
                {" / "}
                {formatTimestamp(segment.mixSuspectBoundarySec)}-
              </span>
            ) : null}
          </div>
          <p className="mt-1 break-all font-mono text-xs text-zinc-500">
            original: {segment.speakerLabel}
            {speakerValue !== segment.speakerLabel
              ? ` / override: ${speakerValue}`
              : ""}
          </p>
        </div>

        <label className="inline-flex w-fit items-center gap-2 rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700">
          <input
            type="checkbox"
            name="isSkipped"
            checked={skippedValue}
            disabled={skipPending}
            onChange={(event) => void updateSkippedValue(event.target.checked)}
            className="peer sr-only"
          />
          <span className="relative h-5 w-9 rounded-full bg-zinc-300 transition peer-checked:bg-zinc-950 after:absolute after:left-0.5 after:top-0.5 after:size-4 after:rounded-full after:bg-white after:transition peer-checked:after:translate-x-4" />
          このセグメントをスキップする
        </label>
      </div>

      <label className="mt-4 block text-sm font-medium text-zinc-700">
        話者
        <select
          value={speakerValue}
          onChange={(event) => void updateSpeakerValue(event.target.value)}
          className="mt-2 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200"
          aria-busy={speakerPending}
        >
          {speakerLabels.map((speakerLabel) => (
            <option key={speakerLabel} value={speakerLabel}>
              {speakerNames[speakerLabel]
                ? `${speakerNames[speakerLabel]} (${speakerLabel})`
                : speakerLabel}
            </option>
          ))}
        </select>
      </label>

      {/* Web standards do not allow forcing Japanese IME on; these hints keep segment text editing Japanese-input friendly. */}
      <textarea
        lang="ja"
        name="editedText"
        inputMode="text"
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        value={textValue}
        onChange={(event) => updateTextValue(event.target.value)}
        rows={Math.min(10, Math.max(4, Math.ceil(textValue.length / 90)))}
        className="mt-4 w-full rounded-md border border-zinc-300 bg-white p-3 text-sm leading-6 text-zinc-900 shadow-inner outline-none transition focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200"
      />

      {hasSavedEdit ? (
        <details className="mt-3 rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700">
          <summary className="cursor-pointer font-medium text-zinc-800">
            元の解析テキストを表示
          </summary>
          <p className="mt-2 whitespace-pre-wrap leading-6">{segment.text}</p>
        </details>
      ) : null}

      {actionState.error ? (
        <p className="mt-3 text-sm text-red-700" aria-live="polite">
          {actionState.error}
        </p>
      ) : null}
      {actionState.success ? (
        <p className="mt-3 text-sm text-emerald-700" aria-live="polite">
          {recentSaveStatus || "本文編集を保存しました。"}
        </p>
      ) : null}
      {recentSaveStatus && !actionState.success ? (
        <p className="mt-3 text-sm text-emerald-700" aria-live="polite">
          {recentSaveStatus}
        </p>
      ) : null}
      {skipPending ? (
        <p className="mt-3 text-xs text-zinc-500" aria-live="polite">
          skip状態を保存中...
        </p>
      ) : null}
      {speakerPending ? (
        <p className="mt-3 text-xs text-zinc-500" aria-live="polite">
          話者変更を保存中...
        </p>
      ) : null}
      {speakerActionState.error ? (
        <p className="mt-3 text-sm text-red-700" aria-live="polite">
          {speakerActionState.error}
        </p>
      ) : null}
      {skipActionState.error ? (
        <p className="mt-3 text-sm text-red-700" aria-live="polite">
          {skipActionState.error}
        </p>
      ) : null}

      {edit?.sortKey != null ? (
        <div className="mt-3 flex items-center gap-3 text-sm text-teal-700">
          <span>移動済み</span>
          <button type="button" onClick={() => onResetOrder(segment.id)} className="underline disabled:opacity-50">時系列の位置に戻す</button>
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          name="intent"
          value="save"
          disabled={pending}
          className="inline-flex min-h-10 items-center justify-center rounded-md bg-zinc-950 px-4 text-sm font-semibold text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
        >
          {pending ? "保存中..." : "本文の変更を保存"}
        </button>
        <button
          type="submit"
          name="intent"
          value="reset"
          disabled={pending || !hasSavedEdit}
          className="inline-flex min-h-10 items-center justify-center rounded-md border border-zinc-300 bg-white px-4 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:border-zinc-200 disabled:text-zinc-400"
        >
          本文・話者を元に戻す
        </button>
      </div>
    </form>
  );
});

function useSwipeSegmentAction({
  onSwipeLeft,
  onSwipeRight,
}: {
  onSwipeLeft: () => void;
  onSwipeRight: () => void;
}) {
  const pointerStartRef = useRef<{
    id: number;
    x: number;
    y: number;
  } | null>(null);
  const didTriggerSwipeRef = useRef(false);
  const [translateX, setTranslateX] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isMobileSwipeEnabled, setIsMobileSwipeEnabled] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  useEffect(() => {
    const mobileQuery = window.matchMedia(
      "(pointer: coarse) and (max-width: 767px)",
    );
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

    function syncQueries() {
      setIsMobileSwipeEnabled(mobileQuery.matches);
      setPrefersReducedMotion(motionQuery.matches);
    }

    syncQueries();
    mobileQuery.addEventListener("change", syncQueries);
    motionQuery.addEventListener("change", syncQueries);

    return () => {
      mobileQuery.removeEventListener("change", syncQueries);
      motionQuery.removeEventListener("change", syncQueries);
    };
  }, []);

  function resetPosition() {
    pointerStartRef.current = null;
    setIsDragging(false);
    setTranslateX(0);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (
      !isMobileSwipeEnabled ||
      event.button !== 0 ||
      isInteractiveSwipeTarget(event.target)
    ) {
      return;
    }

    pointerStartRef.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    didTriggerSwipeRef.current = false;
    setIsDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLElement>) {
    const start = pointerStartRef.current;

    if (!start || start.id !== event.pointerId) {
      return;
    }

    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;

    if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 12) {
      resetPosition();
      return;
    }

    if (Math.abs(deltaX) < 8) {
      return;
    }

    event.preventDefault();
    setTranslateX(
      Math.max(
        -SEGMENT_SWIPE_MAX_OFFSET_PX,
        Math.min(SEGMENT_SWIPE_MAX_OFFSET_PX, deltaX),
      ),
    );
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLElement>) {
    const start = pointerStartRef.current;

    if (!start || start.id !== event.pointerId) {
      return;
    }

    const deltaX = event.clientX - start.x;

    if (deltaX >= SEGMENT_SWIPE_THRESHOLD_PX) {
      didTriggerSwipeRef.current = true;
      onSwipeRight();
    } else if (deltaX <= -SEGMENT_SWIPE_THRESHOLD_PX) {
      didTriggerSwipeRef.current = true;
      onSwipeLeft();
    }

    resetPosition();

    if (didTriggerSwipeRef.current) {
      window.setTimeout(() => {
        didTriggerSwipeRef.current = false;
      }, 250);
    }
  }

  function handlePointerCancel() {
    resetPosition();
  }

  function handleClickCapture(event: ReactMouseEvent<HTMLElement>) {
    if (!didTriggerSwipeRef.current) {
      return;
    }

    didTriggerSwipeRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }

  const style: CSSProperties = isMobileSwipeEnabled
    ? {
        touchAction: "pan-y",
        transform: translateX ? `translateX(${translateX}px)` : undefined,
        transition:
          isDragging || prefersReducedMotion
            ? undefined
            : "transform 160ms ease-out",
      }
    : {};

  return {
    handlers: {
      onClickCapture: handleClickCapture,
      onPointerCancel: handlePointerCancel,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
    },
    style,
  };
}

function useStableStringArray(value: string[]) {
  const [stable, setStable] = useState(value);
  if (stable !== value && (stable.length !== value.length ||
      value.some((item, index) => item !== stable[index]))) {
    setStable(value);
    return value;
  }
  return stable;
}

function isInteractiveSwipeTarget(target: EventTarget) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        "a, button, input, label, select, summary, textarea, [contenteditable='true']",
      ),
    )
  );
}

function buildEffectiveSegments(
  segments: TranscriptSegment[],
  segmentEdits: SegmentEditMap,
) {
  return orderSegmentsForDisplay(segments, segmentEdits).flatMap((segment) => {
    const edit = segmentEdits[segment.id];

    if (edit?.isSkipped) {
      return [];
    }

    return [
      {
        ...segment,
        speakerLabel: edit?.speakerOverride ?? segment.speakerLabel,
        text: getEffectiveSegmentText(segment, edit),
      },
    ];
  });
}

function buildSpeakerLabelOptions(
  segments: TranscriptSegment[],
  speakerNames: SpeakerNameMap,
  segmentEdits: SegmentEditMap,
) {
  const speakerLabels = new Set<string>();

  for (const segment of segments) {
    speakerLabels.add(segment.speakerLabel);
  }

  for (const speakerLabel of Object.keys(speakerNames)) {
    speakerLabels.add(speakerLabel);
  }

  for (const edit of Object.values(segmentEdits)) {
    if (edit.speakerOverride) {
      speakerLabels.add(edit.speakerOverride);
    }
  }

  return Array.from(speakerLabels).sort((left, right) =>
    left.localeCompare(right),
  );
}

function buildPreviewBlocks(
  segments: TranscriptSegment[],
  speakerNames: SpeakerNameMap,
  backchannelIds: Set<string>,
  backchannelMode: BackchannelMode,
) {
  const blocks: Array<{
    absorbedBackchannels: Array<{
      segmentId: string;
      speakerLabel: string;
      speakerName: string;
      startSec: number;
      text: string;
    }>;
    speakerLabel: string;
    speakerName: string;
    startSec: number;
    segments: TranscriptSegment[];
  }> = [];
  const pendingBackchannels: Array<{
    segmentId: string;
    speakerLabel: string;
    speakerName: string;
    startSec: number;
    text: string;
  }> = [];

  for (const segment of segments) {
    if (backchannelMode !== "keep" && backchannelIds.has(segment.id)) {
      if (backchannelMode === "inline") {
        pendingBackchannels.push({
          segmentId: segment.id,
          speakerLabel: segment.speakerLabel,
          speakerName: speakerNames[segment.speakerLabel] || segment.speakerLabel,
          startSec: segment.startSec,
          text: segment.text.replace(/\s+/g, " ").trim(),
        });
      }

      continue;
    }

    const previous = blocks.at(-1);

    if (previous && previous.speakerLabel === segment.speakerLabel) {
      previous.segments.push(segment);
      previous.absorbedBackchannels.push(...pendingBackchannels);
      pendingBackchannels.length = 0;
      continue;
    }

    blocks.push({
      absorbedBackchannels: pendingBackchannels.splice(0),
      speakerLabel: segment.speakerLabel,
      speakerName: speakerNames[segment.speakerLabel] || segment.speakerLabel,
      startSec: segment.startSec,
      segments: [segment],
    });
  }

  return blocks;
}

function splitPreviewSentences(text: string) {
  const normalized = text.replace(/\s+/g, " ").trim();

  if (!normalized) {
    return [];
  }

  return normalized.match(/[^。！？!?]+[。！？!?」』）)]*|.+$/g) || [normalized];
}

function downloadTextFile(fileName: string, text: string, type: string) {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");

  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

function buildSafeFileName(fileName: string) {
  const baseName = fileName.replace(/\.[^/.]+$/, "");
  return baseName.replace(/[\\/:*?"<>|]+/g, "_").trim() || "transcript";
}

function getSegmentEditDomId(segmentId: string) {
  return `segment-edit-${segmentId}`;
}

function debugSegmentSaveMetric(
  event: string,
  payload: Record<string, unknown>,
) {
  const debugEnabled =
    process.env.NODE_ENV !== "production" ||
    (typeof window !== "undefined" &&
      window.localStorage.getItem("debugSegmentSave") === "1");

  if (!debugEnabled) {
    return;
  }

  console.debug("[save-segment]", {
    event,
    ...payload,
  });
}

function getSegmentPreviewDomId(segmentId: string) {
  return `preview-segment-${segmentId}`;
}

function applySegmentOrder(current: SegmentEditMap, updates: OrderUpdate[]): SegmentEditMap {
  const next = { ...current };
  for (const { segmentId, sortKey } of updates) {
    next[segmentId] = { ...(current[segmentId] ?? { editedText: null, speakerOverride: null, isSkipped: false }), sortKey };
  }
  return next;
}

function getInlineDropPlacement(element: HTMLElement, x: number, y: number): "before" | "after" {
  const rects = Array.from(element.getClientRects()).filter((rect) => rect.width > 0);
  if (!rects.length) return "before";
  // Accumulate line-fragment widths, since a wrapping inline's bounding box includes empty space.
  let nearest = 0;
  let distance = Infinity;
  rects.forEach((rect, index) => {
    const delta = Math.max(rect.top - y, y - rect.bottom, 0);
    if (delta < distance) { nearest = index; distance = delta; }
  });
  const total = rects.reduce((sum, rect) => sum + rect.width, 0);
  const preceding = rects.slice(0, nearest).reduce((sum, rect) => sum + rect.width, 0);
  const progress = preceding + Math.max(0, Math.min(rects[nearest].width, x - rects[nearest].left));
  return progress < total / 2 ? "before" : "after";
}
