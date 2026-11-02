# 実装指示書: 話者設定の表に「話者を追加」行を足せるようにする

## 背景(必読)

- ジョブ `40305a3f-ad01-49ea-9849-5a6baba516b9` は実際の話者が **3名**だが、ダイアライゼーションは **2名**(A, B)としか検出しなかった。
  ユーザーは「想定話者数」を 3 に直したが、**話者設定の表には A, B の2行しかなく、3人目の名前を入力する場所がない**。
- 原因: 表の行は `src/app/jobs/[jobId]/page.tsx` の `speakerFormRows` で作られ、
  「セグメントに現れるラベル ∪ セグメント編集で上書きされたラベル ∪ `transcription_job_speaker_names` に保存済みのラベル」だけで構成される。
  つまり**検出されなかった話者には行が存在しない**。想定話者数(`expected_speaker_count`)は行数に影響しない。
- 3人目は音声側では検出されなくても、**セグメント単位の話者上書き(`edited_speaker_label`)で割り当てる**運用になる。
  割り当て先の選択肢は `src/components/transcript-markdown.tsx` の `buildSpeakerLabelOptions` が作り、
  `speakerNames` のキー(= **表示名が空でない保存済みラベル**)も含める。よって**3人目に名前を付けて保存すれば、各セグメントの話者プルダウンに出る**。
  この経路は既に動くので触らない。

## やること

`src/components/speaker-analysis-panel.tsx` の話者表(`話者名を保存` のフォーム)に、**「話者を追加」ボタン**を足す。

1. 表の下(保存ボタンの近く)に `type="button"` の「話者を追加」ボタンを置く。押すと表に**新しい行が1つ増える**。
2. 追加行のラベル(`speaker_label`)は**自動採番**する: 既存ラベル(`speakers` props と追加済みの行)に無い、
   `A`〜`Z` の**最初の未使用の大文字1字**。ワーカーが付ける通常のラベルは `A`, `B`, ... なので、これと揃える。
   26個すべて使用済みならボタンを無効化する。ラベルを自由入力にはしない(重複・空・不正ラベルの検証が増えるため)。
3. 追加行も既存行と**同じ見た目・同じ name 属性**(`displayName` / `speakerLabel` の hidden)にする。
   既存の `saveSpeakerNames`(`src/app/actions.ts`)は任意のラベルを `upsert` するので、**サーバー側は変更しない**。
   統計列(segments / 合計発話秒数 / 文字数)は既存の `stats ?? 0` の分岐でそのまま 0 になる。判定列は「通常」ではなく
   **「未使用」**(セグメントが1つも無い行)と表示する。これは追加行だけでなく、保存済みだが現在セグメントが無いラベルにも自然に当てはまる。
4. 追加した行は、**保存前なら×ボタンで取り消せる**ようにする(誤クリックで空ラベルが保存されるのを避ける)。
   既に保存済みの行(`speakers` props 由来)には×を出さない。
5. 状態管理: 追加行は `useState<string[]>`(追加したラベルの配列)で持つ。
   保存後に `revalidatePath` で `speakers` props が更新されると、その中に同じラベルが入ってくるので、
   **表示用の行 = `speakers` + (追加ラベルのうち `speakers` に無いもの)** として重複させない。
6. 保存後(`state.success`)は追加ラベルの state を放置してよいが、(5) の重複排除で二重表示にならないこと。

## やらないこと

- DB のマイグレーション、`actions.ts`、`page.tsx`、`transcript-markdown.tsx` の変更はしない。
- ラベルの自由入力、行の並べ替え、保存済みラベルの削除機能は作らない(要望外。AGENTS.md の「複雑なエディタは作らない」に従う)。
- `src/components/speaker-names-form.tsx` は現在使われていない可能性が高い。**触らない**(使われているか確認だけして報告すること)。

## 参照すべき既存実装

- `src/components/speaker-analysis-panel.tsx` 自体(行の描画は `rows.map` の中。`name="displayName"` と `name="speakerLabel"` の対応を壊さない)
- `src/app/actions.ts` の `saveSpeakerNames`(`speakerLabel` と `displayName` を `getAll` で配列として受け、**同じ長さ・同じ順序**を要求する)
  → 追加行も `displayName` input と `speakerLabel` hidden を**必ず1対**で出すこと。片方だけだと「話者名フォームの内容が不正です」で保存が失敗する。

## 完了の定義

- `npx tsc --noEmit` と `npm run lint` が通る。`npm run build` も通る。
- Next.js はこのリポジトリの AGENTS.md の通り、通常と異なる。使う API に迷ったら `node_modules/next/dist/docs/` を読む
  (本タスクは React の `useState` と既存の `useActionState` だけで足りるはず)。
- 変更は `speaker-analysis-panel.tsx` のみ(必要ならテスト追加は可)。
- 完了報告には、**実際に確かめたこと**と**確かめていないこと**を分けて書く。
