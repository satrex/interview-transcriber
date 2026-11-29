# 実装指示書: プレビューのセグメントをドラッグ＆ドロップで並び替える

## 背景(必読)

- 雑誌用のインタビュー原稿では、話題ごとに発言をまとめ直すため、**セグメントの並び順を時系列から入れ替えたい**。
  ユーザーは以前この機能を「データ構造の変更が大きい」として見送っている。今回は**構造の変更を最小にする設計**で実現する。
- 現状、並び順はどこにも保存されていない。`src/lib/transcript-segments.ts` の `fetchAllSegments` が
  `start_sec, end_sec, chunk_index, segment_index` の昇順で読むだけで、**「時系列順 = 表示順」が暗黙の前提**になっている。
- このアプリの原則は「原文の `transcription_segments` は書き換えず、ユーザーの編集は `transcription_segment_edits` に持つ」
  (1セグメント1行、`unique (segment_id)`、RLS 済み、セグメント削除で cascade)。並び順もこの原則に乗せる。
- 実データの規模(本番DBで確認済み): 1ジョブ最大 **3,957 セグメント**、平均 840。
  **`start_sec` が完全に同一のセグメントが実在する**(5ジョブで6組)。後述の「同値・隙間不足」の扱いは机上の話ではない。

## 設計(この通りに作る)

### データ: `transcription_segment_edits.sort_key`(NULL 可)を1列足すだけ

- **表示順のキー = `edit.sort_key ?? segment.start_sec`**。動かしていないセグメントは `sort_key` が NULL のままで、
  従来どおり時系列の位置にいる。**動かしたセグメントだけ**が「移動先の前後のキーの間の値」を `sort_key` に持つ。
- なぜこの形か:
  - 全セグメントに連番を振る方式は、1回のドラッグで最大数千行の更新になり、バックフィルも要る。順序配列をジョブに持つ方式は
    1回のドラッグごとに 100KB 超を書き直す。**疎なキーなら通常は1行の upsert で済み、バックフィルも不要**。
  - `start_sec` を既定キーにすれば、ワーカーの再実行でセグメントが作り直されても(edits は cascade で消える)整合が崩れない。
- キーはジョブ内ローカル秒(`start_sec` と同じ座標系)。型は `double precision`。

### マイグレーション

`supabase/migrations/0028_segment_sort_key.sql` を追加:

- `alter table public.transcription_segment_edits add column if not exists sort_key double precision;`
- 列コメント(「表示順の上書き。NULL なら transcription_segments.start_sec の位置」)と、テーブルコメントの追記。
- インデックスは不要(並び替えはアプリ側で行う)。RLS の変更も不要(既存ポリシーが行単位で効く)。
- **マイグレーションは適用しないこと。** このプロジェクトは手動適用の運用で、本番DBへの適用はレビュー後に人が判断する。

### 純粋関数モジュール: `src/lib/segment-order.ts`(新規)

`"server-only"` も `"use client"` も付けない(サーバーとクライアントの両方から使う)。型の import は `import type` のみ。

1. `orderSegmentsForDisplay<T extends TranscriptSegment>(segments: T[], segmentEdits: SegmentEditMap): T[]`
   - 入力は `fetchAllSegments` の時系列順。キー(`edit.sortKey ?? segment.startSec`)の昇順に**安定ソート**する。
     キーが同値のものは入力順(時系列順)を保つ。
   - `sortKey` を持つ edit が1つも無いときは、**入力配列をそのまま(同じ参照で)返す**(大半のジョブで無駄な再計算と再描画を避けるため)。
2. `computeSegmentMove(input): Array<{ segmentId: string; sortKey: number }>`
   - 入力: 現在の表示順の**全セグメント**(skip 済みも含む)、`segmentEdits`、`movedSegmentId`、`targetSegmentId`、
     `placement: "before" | "after"`。
   - 意味: 動かすセグメントを、**全セグメントの表示順の中で** target の直前/直後に置く。
     プレビューに見えていないセグメント(skip 済み、相槌モードで畳まれたもの)が間にあっても、target に隣接する位置に入れる。
   - 返り値: 保存すべき `sort_key` の更新。**位置が変わらないなら空配列**。
   - 通常ケースは**動かしたセグメント1件だけ**を返す(新しい位置の前後のキーの中点。先頭なら「先頭のキー − 1」、末尾なら「末尾のキー + 1」)。
   - **隙間不足の扱い(必須)**: 前後のキーの差が最小間隔(定数 `MIN_SORT_KEY_GAP = 1e-6` を置く)を割り込む、または同値のとき、
     中点では順序を作れない。そのときは窓を広げ、窓内のセグメントに下限と上限の間で等間隔のキーを振り直す。
     - 窓を広げるときは、**すでに `sortKey` を持つ隣(=過去に動かしたもの)を優先して取り込む**。
       それでも足りないときに限り、`sortKey` を持たない隣も取り込む(`start_sec` が同値の組の間に落とした場合など)。
       理由: 動かしていないセグメントに `sort_key` が付くと、UI 上「移動済み」に見えてしまうので、巻き込みは最小にする。
     - 同じ場所に連続して挿入し続ける使い方(話題のかたまりを1件ずつ運ぶ)は現実にある。中点の取り直しで隙間が半減していくので、
       20〜40回で必ずこの分岐に入る。**この経路を必ずテストすること。**
   - **不変条件(テストで担保する)**: 返り値を edits に適用して `orderSegmentsForDisplay` に通した結果の ID 列が、
     「元の表示順から moved を抜き、target の直前/直後に挿した配列」と**完全に一致**する。
3. `SegmentEdit` 型(`src/lib/transcript.ts`)に **`sortKey: number | null` を必須フィールド**として足す。
   必須にする理由: `SegmentEdit` を組み立てている箇所をコンパイラに全部挙げさせるため(後述の罠)。

### サーバー側

- `fetchAllSegmentEdits`(`src/lib/transcript-segments.ts`): `sort_key` を select し、`sortKey` に詰める(有限の数値のみ、他は null)。
  **列が無いDB(マイグレーション未適用)でも落ちないこと。** 既存の `edited_speaker_label` 欠落時のフォールバック
  (`isMissingEditedSpeakerLabelColumn` → 列を外して再取得)と同じ考え方で、`sort_key` 欠落時は `sort_key` を外して読み直す。
  理由: マイグレーションは手動適用なので、コードが先にデプロイされても**ジョブ詳細ページ全体が 500 にならない**ようにする。
- 新しい server action `saveSegmentOrder`(`src/app/actions.ts`)。フォームではなくオブジェクト引数で受ける
  (前例: `punctuateProjectSegments`)。
  - 入力 `{ jobId: string; updates: Array<{ segmentId: string; sortKey: number | null }> }`、
    返り値 `{ error: string | null; success: boolean }`。
  - 検証: ログイン必須。`updates` は 1〜200 件、`segmentId` の重複なし、`sortKey` は `null` か有限の数値。
    **全 `segmentId` が `jobId` のセグメントであること**を `transcription_segments` への問い合わせで確かめる
    (`in` に渡す ID は 100 件ずつに分ける。URL 長対策)。
  - 保存: `{ segment_id, job_id, user_id, sort_key }` を `onConflict: "segment_id"` で一括 upsert。
    既存の `saveSegmentSkip` と同じく、**指定した列だけ**が更新され、`edited_text` などは変わらない。
  - `sort_key` 列が無い場合は「マイグレーション 0028 が未適用です」と分かるエラーを返す(例外で落とさない)。
  - **`revalidatePath` は呼ばない。** 既存の `saveSegmentEdit` / `saveSegmentSkip` と同じ方針(数千セグメントのページを
    ドラッグのたびに再送しない)。クライアントが状態を持つ。
- プロジェクト全体エクスポート(`src/lib/project-export.ts` の `loadEffectiveSegments`)でも並び順を反映する。
  **罠: ここは `startSec` に `partStartSec` を足している。`sort_key` はジョブ内ローカル秒なので、
  並び替えは必ずオフセットを足す前の値で行うこと。** 足した後に `sortKey ?? startSec` で比べると座標系が混ざり、
  2パート目以降で動かしたセグメントが先頭に飛ぶ。

### 相槌判定(`src/lib/backchannel.ts`)

- `classifyBackchannels` は渡された配列の隣接関係で判定する。呼び出し側は**表示順**の配列を渡す。
- **`sortKey` を持つセグメントは相槌と判定しない**(`editedText` や `speakerOverride` がある場合に除外している既存ルールと同じ扱い)。
  理由: ユーザーが意図して置いたセグメントが、移動先でたまたま同一話者に挟まれて畳まれたり隠れたりするのを防ぐ。

### クライアント(`src/components/transcript-markdown.tsx`)

表示順:

- `effectiveSegmentEditMap` から表示順を導出し、**プレビューと、下の編集フォームの一覧(`segments.map(...)` の `SegmentEditForm`)の両方**を
  その順に並べる。プレビューと編集一覧の対応が崩れると、編集先を探せなくなる。
- コピー/ダウンロード(`buildExportBlocks`)は `committedSegmentEditMapRef` の順序を使う(保存済みの状態だけを出力する既存方針どおり)。
- プレビューのブロックの React key は現在 `${block.speakerLabel}-${block.startSec}`。並び替え後は重複し得るので、
  ブロック先頭セグメントの `id` を使う。

ドラッグ＆ドロップ(ネイティブの HTML5 Drag and Drop。**ライブラリは足さない**。インラインの文章片が相手で、dnd 系ライブラリの
ブロック前提のソートと相性が悪いのと、依存を増やさないため):

- プレビューの各セグメントの `<span id="preview-segment-…">` を `draggable` にする。中の `<a>` は既定でリンクとしてドラッグされるので
  `draggable={false}` にして、**セグメント単位**で掴めるようにする。クリックで編集へジャンプする既存動作は変えない。
- ドロップ先:
  - セグメントの上: ポインタがそのセグメントの**読み順で前半なら before、後半なら after**。インライン要素は複数行に折り返すので、
    外接矩形の左右半分では判定しないこと(`getClientRects()` の行ごとの矩形から読み順の進み具合を出す)。
  - ブロック先頭の話者名ボタンの上: そのブロックの最初のセグメントの before。
- **`dragover` のたびに React の state を更新しないこと。** プレビューは最大約 4,000 セグメントを1コンポーネントで描いており、
  state 更新は全体の再描画になる。イベントはプレビューのコンテナ1か所で受け(イベント委譲、`closest("[data-…]")`)、
  挿入位置の目印とドラッグ中の見た目は **DOM の data 属性を直接付け外し**して CSS で出す
  (目印はセグメントの読み始め/読み終わりに出る縦線。インライン要素の左/右ボーダーは最初/最後の行片にだけ出るので、それで足りる)。
  ドラッグ終了・キャンセル・ドロップで目印を必ず消す。
- ドロップ時: `computeSegmentMove` → 空なら何もしない → `effectiveSegmentEditMap` を楽観的に更新 → `saveSegmentOrder`。
  - 成功: `committedSegmentEditMapRef` にも反映。「セグメントを移動しました / 元に戻す」のトーストを出す
    (既存の `skipToast` と同じ作法。「元に戻す」は、変更した全行の `sortKey` を直前の値(null を含む)に戻して保存する)。
  - 失敗: 楽観更新を巻き戻し、エラーをトーストで出す。
  - 保存中に次のドロップが来ても順序が壊れないこと(保存中はドラッグを受け付けない、で良い)。
- 動かしたセグメント(`sortKey !== null`)は、プレビューで控えめに見分けられるようにする(下線色を変える程度。バッジは増やさない)。
- 編集フォーム(`SegmentEditForm`)に、`sortKey !== null` のときだけ「移動済み」の表示と **「時系列の位置に戻す」ボタン**を出す
  (`sortKey` を null にして保存。トーストと「元に戻す」は移動と同じ)。

**罠(必ず確認すること): 既存の編集保存が `sortKey` を消さないこと。**
`SegmentEditForm` は `onLocalEditChange(segment.id, () => ({ editedText, speakerOverride, isSkipped }))` や
`onSaveCommit(segment.id, {...})` で **`SegmentEdit` を丸ごと作り直して**親の map に入れている(テキスト保存・話者変更・skip・巻き戻しの各経路、
および `setSegmentSkipInEditMap`、句読点補正の反映)。ここで `sortKey` を落とすと、**並び替えたセグメントの文面を直した瞬間に、
画面上だけ元の位置へ戻る**(DB には残っているので、リロードで直るという厄介な不整合になる)。
親側の `updateLocalSegmentEdit` / `commitLocalSegmentEdit` で現在の `sortKey` を必ず引き継ぐなど、**フォーム側の書き忘れに依存しない形**にすること。
`setSegmentSkipInEditMap` の「空になったら edit を消す」分岐も、`sortKey` があるなら消さない。

## やらないこと

- 複数セグメントの一括移動、話者ブロック単位の移動、キーボードでの並び替え、タッチ端末向けの独自ドラッグ実装
  (要望外。AGENTS.md の「複雑なエディタは作らない」に従う)。
- ワーカー(`worker/`)の変更。ワーカーは時系列で処理を続ける。
- `transcription_segments` への列追加や書き込み。
- 並び替えのためのリアルタイム同期や `revalidatePath`。
- 新しい npm 依存の追加(テスト用の `tsx` はルートの devDependencies に追加済み)。

## 参照すべき既存実装(生きた仕様書)

- `src/components/transcript-markdown.tsx` の `skipPreviewSegment` / `undoPreviewSkip` / `skipToast`:
  楽観更新 → server action → 失敗時の巻き戻し → 「元に戻す」トースト。**移動のトーストはこれに揃える。**
- `src/app/actions.ts` の `saveSegmentSkip`(認証 → セグメント所有確認 → `onConflict: "segment_id"` の upsert)と
  `punctuateProjectSegments`(オブジェクト引数の action)。
- `src/lib/transcript-segments.ts` の `isMissingEditedSpeakerLabelColumn` まわり(列が無いDBへのフォールバック)。
- `worker/test/*.test.ts` と `worker/package.json` の `"test": "tsx --test test/*.test.ts"`(テストの書き方)。

## テスト

ルートに `npm test`(`tsx --test test/*.test.ts`)を用意済み。`test/segment-order.test.ts` を追加し、最低限:

- `orderSegmentsForDisplay`: `sortKey` なしで入力と同じ参照を返す / `sortKey` ありで期待順 / 同値キーは入力順を保つ。
- `computeSegmentMove`: 前へ・後ろへ・先頭へ・末尾へ・同じ位置(空配列)・すでに動かしたものを再移動・
  **`start_sec` 同値の2件の間に挿す**・**同じ場所へ 100 回連続で挿す**(毎回、上の不変条件を満たすこと。
  通常ケースの更新は1件であること)。
- `classifyBackchannels`: `sortKey` を持つセグメントは判定対象外。

## 完了の定義

- `npx tsc --noEmit`、`npm run lint`、`npm test`、`npm run build` が通る。
- Next.js はこのリポジトリの AGENTS.md の通り、通常と異なる。server action やクライアントコンポーネントの書き方に迷ったら
  `node_modules/next/dist/docs/` を読む。
- 環境変数の追加は無い想定。追加した場合は `.env.example` と README に書く。
- **コミットしない。** 変更は作業ツリーに残す。
- 完了報告には、**実際に確かめたこと**と**確かめていないこと**を分けて書く。
  ブラウザでのドラッグ操作を確かめていないなら、確かめていないと書く(「たぶん動く」を「動く」と書かない)。
