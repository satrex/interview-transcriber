"use client";

import { useActionState, useState } from "react";
import {
  saveSpeakerNames,
  type SpeakerNamesActionState,
} from "@/app/actions";
import { ExpectedSpeakerCountForm } from "@/components/expected-speaker-count-form";
import type { SpeakerAnalysis } from "@/lib/speaker-analysis";
import { formatTimestamp, type SpeakerNameMap } from "@/lib/transcript";

export type SpeakerNameFormRow = {
  speakerLabel: string;
  displayName: string;
};

export type SpeakerAnalysisPanelProps = {
  analysis: SpeakerAnalysis;
  jobId: string;
  mixSuspects?: Array<{
    id: string;
    speakerLabel: string;
    startSec: number;
    boundarySec: number;
    intruderSpeakerLabel: string | null;
    text: string;
  }>;
  onReturnToPreviewPosition?: () => void;
  speakerReturnSegmentId?: string | null;
  speakerNames?: SpeakerNameMap;
  speakers: SpeakerNameFormRow[];
};

const initialState: SpeakerNamesActionState = {
  error: null,
  success: false,
};

export function SpeakerAnalysisPanel({
  analysis,
  jobId,
  mixSuspects = [],
  onReturnToPreviewPosition,
  speakerReturnSegmentId = null,
  speakerNames = {},
  speakers,
}: SpeakerAnalysisPanelProps) {
  const [state, formAction, pending] = useActionState(
    saveSpeakerNames,
    initialState,
  );
  const [addedLabels, setAddedLabels] = useState<string[]>([]);
  const savedLabels = new Set(speakers.map((speaker) => speaker.speakerLabel));
  const usedLabels = new Set([...savedLabels, ...addedLabels]);
  const nextLabel = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").find(
    (label) => !usedLabels.has(label),
  );
  const visibleSpeakers = [
    ...speakers,
    ...addedLabels
      .filter((label) => !savedLabels.has(label))
      .map((speakerLabel) => ({ speakerLabel, displayName: "" })),
  ];
  const rows = visibleSpeakers.map((speaker) => {
    const stats = analysis.stats.find(
      (item) => item.speakerLabel === speaker.speakerLabel,
    );
    const candidate = analysis.noiseSpeakerCandidates.find(
      (item) => item.speakerLabel === speaker.speakerLabel,
    );

    return {
      candidate,
      speaker,
      stats,
    };
  });

  return (
    <section className="mt-8 border-t border-zinc-200 pt-8">
      <div>
        <h2 className="text-xl font-semibold text-zinc-950">話者設定</h2>
        <p className="mt-1 text-sm text-zinc-500">
          speaker_label と表示名、発話量、要確認判定を同じ表で確認します。
        </p>
      </div>

      {speakerReturnSegmentId ? (
        <div className="sticky top-0 z-20 mt-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-3 shadow-sm sm:static sm:px-4">
          <button
            type="button"
            onClick={onReturnToPreviewPosition}
            className="inline-flex min-h-11 w-full items-center justify-center rounded-md bg-zinc-950 px-4 text-sm font-semibold text-white transition hover:bg-zinc-800 sm:w-auto"
          >
            読んでいた場所へ戻る
          </button>
        </div>
      ) : null}

      <ExpectedSpeakerCountForm
        expectedSpeakerCount={analysis.expectedSpeakerCount}
        jobId={jobId}
      />

      <div className="mt-5 grid gap-3 text-sm sm:grid-cols-2">
        <div className="rounded-md bg-zinc-50 p-3">
          <p className="text-zinc-500">検出された話者数</p>
          <p className="mt-1 font-medium text-zinc-950">
            {analysis.speakerCount} / 想定 {analysis.expectedSpeakerCount}
          </p>
        </div>
        <div className="rounded-md bg-zinc-50 p-3">
          <p className="text-zinc-500">将来の統合先候補</p>
          <p className="mt-1 break-all font-mono text-xs text-zinc-800">
            {analysis.mergeTargetOptions.length > 0
              ? analysis.mergeTargetOptions.join(", ")
              : "未検出"}
          </p>
        </div>
      </div>

      {analysis.speakerCount > analysis.expectedSpeakerCount ? (
        <p className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          想定より多い話者ラベルが検出されています。超過分は「要確認」として表示します。
        </p>
      ) : null}

      <div className="mt-5 rounded-md border border-zinc-200 bg-white p-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-sm font-semibold text-zinc-950">
              語尾かぶり疑い {mixSuspects.length}件
            </h3>
            <p className="mt-1 text-xs text-zinc-500">
              パン位置から別話者の声が重なった可能性があるsegmentです。
            </p>
          </div>
        </div>

        {mixSuspects.length > 0 ? (
          <div className="mt-3 space-y-2">
            {mixSuspects.map((suspect) => (
              <button
                key={suspect.id}
                type="button"
                onClick={() => {
                  document
                    .getElementById(`segment-edit-${suspect.id}`)
                    ?.scrollIntoView({ behavior: "smooth", block: "center" });
                }}
                className="block w-full rounded-md border border-rose-100 bg-rose-50 px-3 py-2 text-left text-sm transition hover:border-rose-200 hover:bg-rose-100"
              >
                <span className="font-medium text-rose-950">
                  {formatTimestamp(suspect.startSec)} /{" "}
                  {speakerNames[suspect.speakerLabel] || suspect.speakerLabel}
                </span>
                <span className="ml-2 text-xs text-rose-800">
                  混入:
                  {suspect.intruderSpeakerLabel
                    ? speakerNames[suspect.intruderSpeakerLabel] ||
                      suspect.intruderSpeakerLabel
                    : "不明"}
                  {" "}
                  {formatTimestamp(suspect.boundarySec)}-
                </span>
                <span className="mt-1 block truncate text-xs text-zinc-700">
                  {suspect.text}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-sm text-zinc-500">検出された疑いはありません。</p>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="mt-5 rounded-md bg-zinc-50 p-4 text-sm text-zinc-600">
          話者ラベルはまだ検出されていません。
        </div>
      ) : null}
      <form action={formAction} className="mt-5 space-y-4">
        <input type="hidden" name="jobId" value={jobId} />

        <div className="overflow-x-auto rounded-md border border-zinc-200">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="bg-zinc-50 text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">label / display_name</th>
                <th className="px-3 py-2 font-medium">segments</th>
                <th className="px-3 py-2 font-medium">合計発話秒数</th>
                <th className="px-3 py-2 font-medium">文字数</th>
                <th className="px-3 py-2 font-medium">判定</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 bg-white">
              {rows.map(({ candidate, speaker, stats }) => (
                <tr key={speaker.speakerLabel}>
                  <td className="px-3 py-2">
                    <div className="grid grid-cols-[max-content_minmax(10rem,1fr)] items-center gap-2">
                      {(() => {
                        const speakerSettingId = `speaker-setting-${speaker.speakerLabel}`;

                        return (
                          <>
                            <label
                              htmlFor={speakerSettingId}
                              className="min-w-8 break-all font-mono text-sm font-semibold text-zinc-900"
                            >
                              {speaker.speakerLabel}
                            </label>
                            <input
                              id={speakerSettingId}
                              name="displayName"
                              type="text"
                              defaultValue={speaker.displayName}
                              placeholder="表示名"
                              className="min-h-9 w-full rounded-md border border-zinc-300 bg-white px-3 text-sm text-zinc-900"
                            />
                            <input
                              type="hidden"
                              name="speakerLabel"
                              value={speaker.speakerLabel}
                            />
                          </>
                        );
                      })()}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-zinc-800">
                    {stats?.segmentCount ?? 0}
                  </td>
                  <td className="px-3 py-2 text-zinc-800">
                    {stats ? `${stats.totalDurationSec.toFixed(1)} 秒` : "0.0 秒"}
                  </td>
                  <td className="px-3 py-2 text-zinc-800">
                    {stats?.characterCount ?? 0}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-2">
                      {stats?.requiresReview ? (
                        <span className="rounded-md bg-rose-100 px-2 py-1 text-xs font-medium text-rose-900">
                          要確認
                        </span>
                      ) : null}
                      {candidate ? (
                        <span
                          className="rounded-md bg-amber-100 px-2 py-1 text-xs font-medium text-amber-900"
                          title={candidate.reasons.join("、")}
                        >
                          ノイズ候補
                        </span>
                      ) : null}
                      {(stats?.segmentCount ?? 0) === 0 ? (
                        <span className="text-zinc-500">未使用</span>
                      ) : !stats?.requiresReview && !candidate ? (
                        <span className="text-zinc-500">通常</span>
                      ) : null}
                      {candidate ? (
                        <span className="text-xs text-zinc-500">
                          {candidate.reasons.join("、")}
                        </span>
                      ) : null}
                      {!savedLabels.has(speaker.speakerLabel) ? (
                        <button
                          type="button"
                          disabled={pending}
                          aria-label={`話者 ${speaker.speakerLabel} の追加を取り消す`}
                          onClick={() =>
                            setAddedLabels((labels) =>
                              labels.filter((label) => label !== speaker.speakerLabel),
                            )
                          }
                          className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md border border-zinc-300 text-zinc-600 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {state.error ? (
          <p
            aria-live="polite"
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {state.error}
          </p>
        ) : null}

        {state.success ? (
          <p className="text-sm text-emerald-700" aria-live="polite">
            話者名を保存しました。
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={pending || !nextLabel}
            onClick={() => {
              if (nextLabel) {
                setAddedLabels((labels) => [...labels, nextLabel]);
              }
            }}
            className="inline-flex min-h-10 items-center justify-center rounded-md border border-zinc-300 px-4 text-sm font-semibold text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            話者を追加
          </button>
          <button
            type="submit"
            disabled={pending || rows.length === 0}
            className="inline-flex min-h-10 items-center justify-center rounded-md bg-zinc-950 px-4 text-sm font-semibold text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
          >
            {pending ? "保存中..." : "話者名を保存"}
          </button>
        </div>
      </form>
    </section>
  );
}
