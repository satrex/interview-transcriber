# 設計書: 聴き取り不能区間の手起こしUI

サブチャンク分割(75秒)+ whisper-1 フォールバックでも文字起こしできない区間は、
機械での復旧を諦め、**ユーザーが自分で聴いて手起こしする**。本書はそのための
最小限の仕組み(プレースホルダーsegment + 再生付きの簡易エディタ)の設計。

前提: `docs/diarize-500-fallback-design.md` のフォールバック実装は導入済み。
現状は whisper-1 まで失敗すると例外が throw され、attempt を使い切った時点で
**ジョブ全体が failed になる**。2時間の音源が75秒の不良区間1つで全損するため、
まず失敗を「データ」として着地させ、その上にUIを載せる。

## 全体方針

```
ワーカー: diarize 500 → サブチャンク再分割 → whisper-1 → それでも 500/timeout
                                                              ↓ (現状: ジョブ失敗)
                                                    プレースホルダーsegmentを保存
                                                    (text="", needs_manual_transcription=true)
                                                    ジョブは続行 → completed

Web: job詳細ページに「要手起こし」パネルを新設
     ├─ 該当区間だけをチャンク音声から再生(既存の segment 再生基盤を再利用)
     ├─ textarea で手起こし → 既存 saveSegmentEdit で transcription_segment_edits に保存
     └─ プレビュー/エクスポートでは未手起こし区間を【要手起こし mm:ss–mm:ss】と明示
```

## 設計判断

| # | 論点 | 判断 | 理由 |
|---|---|---|---|
| D1 | 失敗の着地点 | whisper-1 も `isDiarizeContentFailure`(5xx/timeout)で失敗したサブチャンクは、**その時間範囲を表す空segmentを保存してジョブを続行**する | ジョブ全損を防ぎ、残り全区間の機械起こしを生かす。手起こしには時間範囲と再生さえあればよい |
| D2 | 握りつぶす例外の範囲 | `isDiarizeContentFailure` のみ。quota/rate limit/その他は従来どおり throw | コンテンツ起因の決定的失敗だけを諦める。課金・一時障害は再試行が正 |
| D3 | フラグの持ち方 | `transcription_segments.needs_manual_transcription boolean not null default false` を追加。ジョブ側へのカウンタ列は**追加しない** | job詳細ページは segments を全件読んでおり件数はUI側で導出できる。スキーマ変更は最小に |
| D4 | プレースホルダーの中身 | `text = ""`、`speaker_label = "unknown"`、start/end はサブチャンクの絶対時刻範囲 | 空文字は句読点補正(`!segment.text.trim()` で除外)と相槌スキップ判定(空文字は対象外)に影響しない。"unknown" は whisper 経路の既存慣例 |
| D5 | 手起こしの保存先 | 既存 `transcription_segment_edits`(`edited_text` / `edited_speaker_label`)+ 既存 server action `saveSegmentEdit` をそのまま使う | 「原文 = 機械起こし、編集はオーバーレイ」の既存原則を維持。新規テーブル・API不要。楽観更新やメトリクスも既製 |
| D6 | 再生 | 既存の `useSegmentAudioPlayback`(ブラウザ用チャンク音声 + 範囲再生)を再利用。新規音声インフラなし | プレースホルダーは startSec/endSec を持つ普通の segment なので、既存の範囲再生がそのまま効く |
| D7 | UIの置き場所 | job詳細ページに専用パネル `ManualTranscriptionPanel` を新設(該当segmentが0件なら非表示)。transcript編集リスト側には「要手起こし」バッジのみ | 手起こしは「該当区間を繰り返し聴きながら書く」集中作業で、通常の編集リストに埋めると探しにくい。ユーザー要件は「シンプルなエディタとプレイバック」 |
| D8 | pan relabel / mix suspect | `needsManualTranscription` の segment は pan relabel・mix suspect 検出の対象外(unknown のまま) | 発話内容ゼロの75秒にパンから話者を割り当てても誤りしか生まない。whisper 経路の実文あり segment は従来どおり relabel 対象 |
| D9 | 全滅時の挙動 | 全チャンクがプレースホルダーでも completed にする(既存の「0 usable segments で失敗」判定にプレースホルダーも数える) | ユーザーが全編手起こしする、という状態として有効。failed のままではUIに到達できない |

## タスク1: マイグレーション 0027

新規 `supabase/migrations/0027_manual_transcription_segments.sql`:

```sql
alter table public.transcription_segments
add column if not exists needs_manual_transcription boolean not null default false;
```

- インデックス不要(参照は常に job_id 単位の全件読みに同乗する)。
- RLS は既存の segments/segment_edits のポリシーで足りる(新規テーブルなし)。
- 適用は従来どおり手動(SQLエディタ or MCP)。**web/worker のデプロイより先に適用する**
  (タスク3の select がこの列を無条件参照するため)。

## タスク2: ワーカー — プレースホルダー保存

### transcribe.ts

`NormalizedSegment` に追加:

```ts
export type NormalizedSegment = {
  ...
  needsManualTranscription?: boolean;   // 追加(省略時 false)
};
```

### diarize-fallback.ts

`transcribeSubChunk` の whisper 呼び出しを try/catch し、
`isDiarizeContentFailure(error)` のときだけプレースホルダーを返す
(それ以外は従来どおり throw):

```ts
try {
  return await transcribeChunkWithWhisper({ ... });
} catch (error) {
  if (!isDiarizeContentFailure(error)) {
    throw error;
  }
  console.warn(
    `[worker] sub-chunk ${options.chunk.chunkIndex} failed all transcription fallbacks; saving manual-transcription placeholder`,
  );
  return buildManualPlaceholder(options);
}
```

`buildManualPlaceholder` は次の `TranscribedChunk` を返す:

- `segments`: 1件。
  `speakerLabel: "unknown"`, `text: ""`, `needsManualTranscription: true`,
  `startSec: subChunkStartSec`(絶対時刻),
  `endSec: startSec + サブチャンク実長`。
  実長は `probeAudio`(既存 `ffprobe.ts`)で取得し、失敗時は公称
  `diarizeFallbackSubchunkSeconds` にフォールバック(最終サブチャンクは公称より
  短いことがあるが、再生側は chunkDurationSec でクランプ済みのため過大でも無害)。
- `chunkIndex` / `segmentIndex` は呼び出し元(`transcribeChunkWithDiarizeFallback`)が
  時刻順マージ後に振り直すので、他の segment と同じ扱いで混ぜてよい。
- `skippedSegmentsCount: 0`, `sourceSegmentsCount: 0`。

### segments.ts

- `saveSegments` の upsert に `needs_manual_transcription: segment.needsManualTranscription ?? false` を追加。
- `loadJobSegments` の select と mapping に同列を追加し、`SavedJobSegment` にフィールドを追加する。
  **これを忘れるとレジューム後の pan relabel 再保存でフラグが false に洗い流される**(最重要の落とし穴)。

### processor.ts

- チャンクループ本体は無変更(プレースホルダーは通常の `TranscribedChunk` として合流し、
  `assignDisplayLabels` は `__new_speaker__` プレフィックスがないため "unknown" を素通しする)。
- pan relabel(D8): `relabelSegmentsByPan` へ渡す前に `needsManualTranscription` の segment を
  除外するか、関数内で unchanged 扱いにする。`changedSegments` の index 突き合わせが
  ズレない方法を選ぶ(推奨: relabel 関数内で flagged segment をそのまま返す)。
  mix suspect 付与(`detectTailMix` の map)も flagged segment はスキップ。
- `totalSavedSegmentsCount` にはプレースホルダーも数える(D9)。

## タスク3: Web — 取得系

### src/lib/transcript.ts

`TranscriptSegment` に `needsManualTranscription?: boolean` を追加。

### src/lib/transcript-segments.ts

`fetchAllSegments` の select に `needs_manual_transcription` を追加し、
mapping で `needsManualTranscription: Boolean(segment.needs_manual_transcription)`。
(mix_suspect 列と同様に無条件 select。だからマイグレーション先行が必須。)

## タスク4: Web — 手起こしパネル

新規 `src/components/manual-transcription-panel.tsx`("use client")。
`InterviewEditor` から `TranscriptMarkdown` の直前に配置し、
`segments.filter((s) => s.needsManualTranscription)` が空なら `null` を返す。

props(すべて job 詳細ページで既に手元にあるデータ):

```ts
type ManualTranscriptionPanelProps = {
  audioChunkDurationSec: number | null;
  audioUrl: string | null;          // チャンク欠損時の source フォールバック用
  jobId: string;
  segments: TranscriptSegment[];    // flagged のみ渡す
  segmentEdits: SegmentEditMap;
  speakerOptions: string[];         // 既存の speakerLabels(unknown 含む)
  speakerNames: SpeakerNameMap;
};
```

### レイアウト(1区間 = 1カード)

```
┌ 要手起こし区間 ──────────────────────────── 2/3 件 手起こし済み ┐
│ ┌───────────────────────────────────────────────────────────┐ │
│ │ [12:30 - 13:45] (75秒)                    ● 未手起こし     │ │
│ │ [▶ 再生] [↩ 5秒戻る] [速度 1.0x ▾]                        │ │
│ │ 話者: [A ▾]                                               │ │
│ │ ┌───────────────────────────────────────────────────────┐ │ │
│ │ │ (textarea: 聴きながらここに入力)                       │ │ │
│ │ └───────────────────────────────────────────────────────┘ │ │
│ │ [保存]                                  最終保存 12:03    │ │
│ └───────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────┘
```

### 挙動

- **再生**: パネル専有の `<audio>` 1本 + `useSegmentAudioPlayback(audioUrl, { chunkDurationSec, jobId })`。
  `playSegment(segment)` で該当範囲のみ再生、再クリックで停止(既存挙動)。
  カードの再生状態は `playbackState.segmentId` で判定(SegmentAudioPlayer と同型)。
- **5秒戻る**: `audioRef.current.currentTime = Math.max(0, currentTime - 5)`。
  範囲開始より手前に戻っても文脈確認として有用なので特別なクランプはしない
  (終端は既存 `stopAtSegmentEnd` が守る)。
- **再生速度**: 0.75x / 1.0x の select。`audioRef.current.playbackRate` を直接設定し、
  再生開始時にも適用(`playSegment` 後に設定)。フックの変更は不要。
- **エディタ**: textarea 初期値は `segmentEdits[id]?.editedText ?? ""`(原文 text は常に空なので
  実質「編集があればそれ、なければ空」)。話者 select 初期値は
  `speakerOverride ?? segment.speakerLabel`("unknown")。
- **保存**: 既存 `saveSegmentEdit` を FormData(`jobId`, `segmentId`, `editedText`,
  `editedSpeakerLabel`)で直接 await 呼び出し(transcript-markdown と同じ方式)。
  成功で「手起こし済み」バッジに切り替え(ローカル state 更新。ページ再読込でも
  `segmentEdits` から復元される)。
- **済み判定**: `editedText` が非 null。済みカードは枠色を amber → emerald に変え、
  リスト末尾には移動しない(位置が変わると聴き直しに戻りにくいため)。
- キーボード: textarea フォーカス中の `Ctrl/Cmd+Enter` で保存(任意。あると往復が減る)。

### transcript編集リスト側(transcript-markdown.tsx)

- flagged segment の編集行に amber の「要手起こし」バッジを表示
  (`edited済み` 表示の隣。既存の mix suspect バッジと同じ流儀)。
- それ以外の編集動線は既存のまま(パネルで書いた内容は同じ edit なので
  リスト側の textarea にもそのまま現れる)。

## タスク5: プレビュー / エクスポートの表示

未手起こしのプレースホルダーは text が空のため、現状のままだと
「**unknown**：」という空ブロックが出力される。effective text を組む2箇所
(transcript-markdown.tsx の preview 用 mapping と `src/lib/project-export.ts`)で
共通ヘルパーを使う:

```ts
// src/lib/transcript.ts に追加
export function getEffectiveSegmentText(
  segment: TranscriptSegment,
  edit: SegmentEdit | undefined,
) {
  const text = edit?.editedText ?? segment.text;
  if (!text.trim() && segment.needsManualTranscription) {
    return `【要手起こし ${formatTimestamp(segment.startSec)}-${formatTimestamp(segment.endSec)}】`;
  }
  return text;
}
```

- 手起こし済みなら `editedText` が使われ、マーカーは自然に消える。
- 雑誌編集者がエクスポートを見たときに「ここは未処理」と分かることが目的。

## 変更しないもの

- `transcription_segment_edits` スキーマ・`saveSegmentEdit` / `saveSegmentSkip` アクション
- error_code の値集合、ジョブの status 遷移、attempt/requeue の仕組み
- upsert キー(`job_id, chunk_index, segment_index`)と時刻順マージのロジック
- 正常系(フォールバック非発動)の処理経路・リクエスト内容
- 既存の segment 再生フック(パネルは利用するだけ。速度・巻き戻しは audioRef 直接操作)

## 適用順序

1. マイグレーション 0027 を適用(手動。`supabase/migrations/` 慣例どおり)
2. web(Vercel)デプロイ — fetchAllSegments が新列を参照するため 0027 より後
3. worker を VPS へデプロイ(`transcription-worker` を再起動)
   - ※ 0026 の worker デプロイが未了なら同時に反映する

worker 反映前でも web は動く(flagged segment が存在しないだけでパネル非表示)。

## 検証計画

1. `cd worker && npx tsc --noEmit && npm test`。
   `worker/test/transcribe.test.ts` に追加: whisper が 5xx で失敗する
   サブチャンクがプレースホルダー1件(空text・unknown・フラグtrue・正しい時刻範囲)に
   なること、quota エラーは従来どおり throw されること。
2. web: `npx tsc --noEmit && npm run build`。
3. UI手動確認(worker反映を待たずに可能): 完了済みジョブの任意 segment に
   `update transcription_segments set needs_manual_transcription = true, text = '' where id = ...`
   を流し、job詳細で
   - パネルが表示され、再生が該当範囲だけ鳴る(チャンク音声欠損ジョブでは
     source フォールバックで鳴る)
   - 5秒戻る・速度変更が効く
   - 保存 → リロードで textarea・済みバッジが復元される
   - プレビュー/エクスポートに【要手起こし …】が出て、手起こし後は本文に置き換わる
4. E2E(worker反映後): 既知の再現ジョブ(f2836771 系の overlap 音源)を requeue し、
   whisper まで失敗した場合にジョブが completed になり flagged segment が残ること。
   ログで `saving manual-transcription placeholder` を確認。
5. 退行確認: 正常音源でフォールバック非発動・出力不変。レジューム
   (途中で worker 再起動)後も flagged segment のフラグが保持されること(segments.ts の
   loadJobSegments 対応の確認)。
