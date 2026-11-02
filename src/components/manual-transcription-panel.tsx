"use client";

import { type KeyboardEvent as ReactKeyboardEvent, useRef, useState } from "react";
import { saveSegmentEdit, type SegmentEditActionState } from "@/app/actions";
import {
  formatTimestamp,
  type SegmentEditMap,
  type SpeakerNameMap,
  type TranscriptSegment,
} from "@/lib/transcript";
import { useSegmentAudioPlayback } from "./use-segment-audio-playback";

type ManualTranscriptionPanelProps = {
  audioChunkDurationSec?: number | null;
  audioLoadError?: string | null;
  audioUrl: string | null;
  jobId: string;
  segmentEdits?: SegmentEditMap;
  segments: TranscriptSegment[];
  speakerNames?: SpeakerNameMap;
  speakerOptions: string[];
};

const PLAYBACK_RATES = [0.75, 1] as const;
const REWIND_SEC = 5;
const initialSegmentEditState: SegmentEditActionState = {
  error: null,
  success: false,
};

export function ManualTranscriptionPanel({
  audioChunkDurationSec = null,
  audioLoadError = null,
  audioUrl,
  jobId,
  segmentEdits = {},
  segments,
  speakerNames = {},
  speakerOptions,
}: ManualTranscriptionPanelProps) {
  const manualSegments = segments.filter(
    (segment) => segment.needsManualTranscription,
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
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const playbackRateRef = useRef(1);
  const [doneSegmentIds, setDoneSegmentIds] = useState<Record<string, boolean>>(
    () => buildInitialDoneMap(manualSegments, segmentEdits),
  );

  if (manualSegments.length === 0) {
    return null;
  }

  function applyPlaybackRate() {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRateRef.current;
    }
  }

  function changePlaybackRate(rate: number) {
    playbackRateRef.current = rate;
    setPlaybackRate(rate);
    applyPlaybackRate();
  }

  function rewind() {
    const audio = audioRef.current;

    if (audio) {
      audio.currentTime = Math.max(0, audio.currentTime - REWIND_SEC);
    }
  }

  function markDone(segmentId: string, isDone: boolean) {
    setDoneSegmentIds((current) => {
      if (Boolean(current[segmentId]) === isDone) {
        return current;
      }

      const next = { ...current };

      if (isDone) {
        next[segmentId] = true;
      } else {
        delete next[segmentId];
      }

      return next;
    });
  }

  const doneCount = manualSegments.filter(
    (segment) => doneSegmentIds[segment.id],
  ).length;

  return (
    <section className="mt-8 rounded-md border border-amber-300 bg-amber-50/60 p-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold text-amber-950">
            要手起こし区間
          </h2>
          <p className="mt-1 text-sm text-amber-900">
            自動文字起こしができなかった区間です。該当箇所を聴いて入力してください。
          </p>
        </div>
        <span className="w-fit rounded-md border border-amber-300 bg-white px-3 py-1 text-sm font-medium text-amber-900">
          {doneCount} / {manualSegments.length} 手起こし済み
        </span>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <span className="text-sm text-amber-900">再生速度</span>
        {PLAYBACK_RATES.map((rate) => (
          <button
            key={rate}
            type="button"
            onClick={() => changePlaybackRate(rate)}
            className={`inline-flex min-h-9 items-center justify-center rounded-md border px-3 text-sm font-semibold transition ${
              playbackRate === rate
                ? "border-amber-600 bg-amber-600 text-white"
                : "border-amber-300 bg-white text-amber-900 hover:bg-amber-100"
            }`}
          >
            {rate}x
          </button>
        ))}
      </div>

      <audio
        ref={audioRef}
        preload="none"
        onError={handleAudioError}
        onLoadedMetadata={() => {
          setAudioErrorMessage(null);
          applyPlaybackRate();
        }}
        onPlay={applyPlaybackRate}
        onTimeUpdate={stopAtSegmentEnd}
        onEnded={clearActiveSegment}
        onPause={handleAudioPause}
      />

      {audioErrorMessage ? (
        <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {audioErrorMessage}
        </p>
      ) : null}

      <div className="mt-5 space-y-4">
        {manualSegments.map((segment) => {
          const segmentPlaybackStatus =
            playbackState?.segmentId === segment.id
              ? playbackState.status
              : null;

          return (
            <ManualSegmentCard
              key={segment.id}
              edit={segmentEdits[segment.id]}
              isDone={Boolean(doneSegmentIds[segment.id])}
              jobId={jobId}
              onMarkDone={markDone}
              onPlay={() => void playSegment(segment)}
              onRewind={rewind}
              playbackStatus={segmentPlaybackStatus}
              segment={segment}
              speakerNames={speakerNames}
              speakerOptions={speakerOptions}
            />
          );
        })}
      </div>
    </section>
  );
}

type ManualSegmentCardProps = {
  edit: SegmentEditMap[string] | undefined;
  isDone: boolean;
  jobId: string;
  onMarkDone: (segmentId: string, isDone: boolean) => void;
  onPlay: () => void;
  onRewind: () => void;
  playbackStatus: "preparing" | "playing" | null;
  segment: TranscriptSegment;
  speakerNames: SpeakerNameMap;
  speakerOptions: string[];
};

function ManualSegmentCard({
  edit,
  isDone,
  jobId,
  onMarkDone,
  onPlay,
  onRewind,
  playbackStatus,
  segment,
  speakerNames,
  speakerOptions,
}: ManualSegmentCardProps) {
  const [textValue, setTextValue] = useState(edit?.editedText ?? "");
  const [speakerValue, setSpeakerValue] = useState(
    edit?.speakerOverride ?? segment.speakerLabel,
  );
  const [pending, setPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const isPlaying = playbackStatus !== null;
  const isPreparing = playbackStatus === "preparing";
  const durationSec = Math.max(0, segment.endSec - segment.startSec);

  async function save() {
    if (pending) {
      return;
    }

    setPending(true);
    setErrorMessage(null);

    const formData = new FormData();
    formData.set("jobId", jobId);
    formData.set("segmentId", segment.id);
    formData.set("editedText", textValue);
    formData.set("editedSpeakerLabel", speakerValue);

    const result = await saveSegmentEdit(initialSegmentEditState, formData);

    setPending(false);

    if (!result.success) {
      setErrorMessage(result.error || "保存に失敗しました。");
      return;
    }

    setSavedAt(new Date().toLocaleTimeString());
    onMarkDone(segment.id, Boolean(textValue.trim()));
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void save();
    }
  }

  return (
    <article
      className={`rounded-md border p-4 transition ${
        isDone
          ? "border-emerald-300 bg-emerald-50"
          : "border-amber-200 bg-white"
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          onClick={onPlay}
          disabled={isPreparing}
          className={`inline-flex min-h-9 items-center justify-center rounded-md px-4 text-sm font-semibold transition ${
            isPlaying
              ? "bg-emerald-700 text-white hover:bg-emerald-800"
              : "bg-zinc-950 text-white hover:bg-zinc-800"
          } disabled:cursor-not-allowed disabled:bg-zinc-400`}
        >
          {isPreparing ? "準備中..." : isPlaying ? "停止" : "再生"}
        </button>
        <button
          type="button"
          onClick={onRewind}
          className="inline-flex min-h-9 items-center justify-center rounded-md border border-zinc-300 bg-white px-3 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-50"
        >
          5秒戻る
        </button>
        <span className="font-mono text-xs text-zinc-500">
          [{formatTimestamp(segment.startSec)} - {formatTimestamp(segment.endSec)}]（
          {Math.round(durationSec)}秒）
        </span>
        {isDone ? (
          <span className="rounded-md bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-800">
            手起こし済み
          </span>
        ) : (
          <span className="rounded-md bg-amber-100 px-2 py-1 text-xs font-medium text-amber-900">
            未手起こし
          </span>
        )}
      </div>

      <label className="mt-4 block text-sm font-medium text-zinc-700">
        話者
        <select
          value={speakerValue}
          onChange={(event) => setSpeakerValue(event.target.value)}
          className="mt-2 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200 sm:w-auto"
        >
          {speakerOptions.map((speakerLabel) => (
            <option key={speakerLabel} value={speakerLabel}>
              {speakerNames[speakerLabel]
                ? `${speakerNames[speakerLabel]} (${speakerLabel})`
                : speakerLabel}
            </option>
          ))}
        </select>
      </label>

      {/* Web standards do not allow forcing Japanese IME on; these hints keep manual entry Japanese-input friendly. */}
      <textarea
        lang="ja"
        inputMode="text"
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        value={textValue}
        onChange={(event) => setTextValue(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="聴きながらここに入力（Ctrl/Cmd+Enter で保存）"
        rows={Math.min(10, Math.max(3, Math.ceil(textValue.length / 90)))}
        className="mt-4 w-full rounded-md border border-zinc-300 bg-white p-3 text-sm leading-6 text-zinc-900 shadow-inner outline-none transition focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200"
      />

      {errorMessage ? (
        <p className="mt-3 text-sm text-red-700" aria-live="polite">
          {errorMessage}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void save()}
          disabled={pending}
          className="inline-flex min-h-10 items-center justify-center rounded-md bg-zinc-950 px-4 text-sm font-semibold text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
        >
          {pending ? "保存中..." : "保存"}
        </button>
        {savedAt ? (
          <span className="text-xs text-emerald-700">最終保存 {savedAt}</span>
        ) : null}
      </div>
    </article>
  );
}

function buildInitialDoneMap(
  segments: TranscriptSegment[],
  segmentEdits: SegmentEditMap,
) {
  const doneMap: Record<string, boolean> = {};

  for (const segment of segments) {
    if (segmentEdits[segment.id]?.editedText?.trim()) {
      doneMap[segment.id] = true;
    }
  }

  return doneMap;
}
