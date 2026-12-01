# Codex task: プレビューで複数セグメントを選んで一括で話者変更・スキップ

## 何を作るか

Markdown preview で複数のセグメントを選択し、右クリックメニューから
**まとめて話者変更**・**まとめてスキップ**できるようにする。

- 選択: **Cmd+クリック（Windows/Linux は Ctrl+クリック）で 1 件ずつ追加・解除**、
  **Shift+クリックで範囲選択**（Finder やスプレッドシートと同じ作法）。
- 実行: 選択中のセグメントを右クリック → 既存のメニューが「N 件」向けになる。
- 保存は一括用のサーバーアクション（新設）で 1 リクエスト。成功したら取り消しトースト。

対象: `src/components/transcript-markdown.tsx`、`src/app/actions.ts`、
新規 `src/lib/segment-selection.ts` と `test/segment-selection.test.ts`。
DB マイグレーションと worker の変更は不要。

## なぜ

話者分離の誤りは「この 10 発言ぶん丸ごと別人」のように**連続したかたまり**で起きる。
相槌の連発も同じ。直前のコミット cb2edf6 で 1 件ずつ右クリックで直せるようにしたが、
かたまりを 1 件ずつ直すのは手数が多い。利用者（本人ひとり）からの要望。

前回の経緯として、利用者は「x を押したつもりが隣のセグメントだった」誤操作を経験しており、
**操作を確定する前に、どれが対象なのかが目で見えること**を重視している。
一括操作は影響範囲が広いので、これは今回さらに重要。

## 参照すべき既存実装（生きた仕様書）

- `src/components/transcript-markdown.tsx`
  - `handlePreviewContextMenu` / `previewSpeakerMenuId` / `previewMenuSegment` /
    メニューの JSX（`role="menu"`）: 直前に入れた右クリックメニュー。これを拡張する。
  - セグメント `<span>` の className（`previewSpeakerMenuId === segment.id` で
    `bg-sky-100 ring-2 ring-sky-400`）: ハイライトの付け方。
  - `savePreviewSpeaker` / `skipPreviewSegment` / `undoPreviewSkip` / `speakerToast` / `skipToast`:
    楽観更新 → 保存 → 確定 or ロールバック → 取り消しトーストの流れ。
  - `updateLocalSegmentEdit` / `commitLocalSegmentEdit` / `updateSegmentSkipState` /
    `committedSegmentEditMapRef`: 親の edit map を更新する入口。`sortKey` はここで引き継がれる。
  - `SegmentEditForm` の `previousIsSkipped` / `previousSpeakerOverride` による追従:
    親の edit map が変わればフォームは remount なしで追従する。**ここは変えない。**
  - `handleOrderDrop` と `saveSegmentOrder` の呼び出し: 複数セグメントをまとめて保存して
    失敗時に戻す、既存の一括保存の例。
- `src/app/actions.ts`
  - `saveSegmentOrder`: **一括サーバーアクションの手本**（入力検証、1〜200 件、重複なし、
    ジョブ所属の確認、1 回の upsert）。新しいアクションはこれを写す。
  - `saveSegmentSpeaker` / `saveSegmentSkip`: 1 件版。`edited_speaker_label` は
    「元の `speaker_label` と同じなら `null`」にする規則がある。**この 2 つは変えない**
    （編集フォームが使っている）。
- `src/lib/segment-order.ts` と `test/segment-order.test.ts`: 純粋関数とそのテストの置き方。

## 仕様

### 選択

- 選択状態は親コンポーネントの state（選択中 ID の集合 + 範囲選択の起点 ID）。
- プレビュー枠で `click` を 1 か所で受ける（capture でよい）。
  `closest("[data-order-segment]")` でセグメントを引き、
  - `metaKey` または `ctrlKey` が押されている → そのセグメントの選択を反転。起点をそこにする。
    `preventDefault` + `stopPropagation` して、**編集へのジャンプを起こさない**。
  - `shiftKey` が押されている → 起点からクリックしたセグメントまでを、**プレビューの表示順**
    （`previewBlocks` を平らにした順。並び替え・スキップ後の見た目どおり）で範囲選択し、
    既存の選択に**追加**する。起点が無い（または表示から消えた）ときは、そのセグメント 1 件を
    選択して起点にする。ジャンプは起こさない。
  - 修飾キーなし → 今までどおり編集へジャンプ。選択は変えない。
- 範囲の計算は純粋関数として `src/lib/segment-selection.ts` に切り出し、テストを書く
  （起点とクリックが逆順、同一、起点が無い、リストに無い ID、など）。
- 選択中のセグメントは、メニューの対象と**同じ sky のハイライト**を常時付ける。
- 選択が 1 件以上あるとき、プレビュー枠の上端に `sticky` の小さなバーを出す:
  「N 件選択中 — 右クリックで話者変更・スキップ」+「選択を解除」ボタン。
- 選択の解除: 「選択を解除」ボタン / メニューが開いていないときの Escape /
  一括操作が成功したとき。
- 表示から消えたセグメント（他の操作でスキップされた等）は、選択から外れた扱いにする
  （`previewMenuSegment` が無くなったらメニューを閉じている既存処理と同じ考え方）。

### 右クリックメニュー

- **選択中のセグメント**を右クリック → 対象は選択中の全セグメント。
- **選択されていないセグメント**を右クリック → 選択を解除し、そのセグメント 1 件が対象
  （Finder と同じ）。選択が空のときは今までと同じ挙動。
- 対象が 2 件以上のとき:
  - メニューの先頭に「N 件のセグメント」と見出しを出す。
  - 話者項目: 対象が**全員その話者**のときだけ ✓ + disabled。それ以外は選べる。
  - 最後の項目は「N 件をスキップ」。
- 対象が 1 件のときの見た目・文言は今のまま。
- メニューが開いている間、対象の全セグメントがハイライトされる（選択中は元々付いている）。

### 保存

- 新しいサーバーアクション 2 つを `src/app/actions.ts` に足す（`saveSegmentOrder` を手本に）:
  - `saveSegmentSpeakers({ jobId, updates: Array<{ segmentId, speakerLabel }> })`
    → `{ success, error, savedSpeakerOverrides?: Record<segmentId, string | null> }`。
    各セグメントの元の `speaker_label` を引き、同じなら `edited_speaker_label = null`。
    取り消し時はセグメントごとに戻す話者が違うので、`updates` は 1 件ずつ話者を持つ。
  - `saveSegmentSkips({ jobId, segmentIds, isSkipped })` → `{ success, error }`。
  - どちらも 1〜200 件・重複なし・全 ID がそのジョブのものであることを検証し、
    **1 回の upsert**（`onConflict: "segment_id"`）で保存する。
- プレビュー側は、楽観更新 → 一括アクション → 成功なら確定、失敗なら**全件を元に戻して**
  エラーをトーストに出す。部分成功の状態を作らない。
- 200 件を超える選択で実行しようとしたら、保存せずにトーストで
  「一度に変更できるのは 200 件までです。」と伝える。
- 成功時のトースト: 1 件なら今までの文言、2 件以上なら
  「N 件の話者を変更しました」/「N 件をスキップしました」+「元に戻す」。
  「元に戻す」は全件を変更前の値（話者はセグメントごとの変更前ラベル）へ一括で戻す。
- 一括処理の実行中は、次の一括処理を始められないようにする（メニュー項目を disabled）。
- **プレビュー側の保存経路は一本にする**: 1 件の右クリックも「対象 1 件の一括処理」として
  同じ関数を通し、不要になった 1 件専用のプレビュー用ハンドラ・state は削除する
  （経路が 2 本あると片方だけ直す事故が起きる）。編集フォーム側の保存経路は触らない。

### 案内文

- 見出し下の説明を、右クリックに加えて「⌘/Ctrl+クリック・Shift+クリックで複数選択」の
  趣旨が伝わる文にする。

## 罠（ここを間違えやすい）

1. **upsert の列をそろえる。** PostgREST の一括 upsert は、行ごとにキーが違うと
   足りない列を NULL / 既定値で上書きする。1 回の upsert に渡す全行は**同じ列だけ**を持たせ、
   関係ない列（`edited_text`、`sort_key`、もう一方の `is_skipped` / `edited_speaker_label`）は
   **含めない**（含めなければ既存値は保たれる。`saveSegmentOrder` がそうしている）。
2. **Shift+クリックでテキストが選択される。** ブラウザは Shift+クリックで選択範囲を伸ばす。
   そのままだとテキスト選択ができてしまい、既存の「選択中は標準メニュー」判定に引っかかって
   右クリックメニューが出なくなる。`mousedown` で Shift / Cmd / Ctrl のとき `preventDefault`
   する等で防ぐ。
3. **macOS の Ctrl+クリックは右クリック**（`contextmenu`）。`click` は来ないので
   Ctrl は Windows/Linux 用として扱えば足りるが、直前のコミットで `<a>` の `onClick` に入れた
   `if (event.ctrlKey || event.button !== 0) return;` と矛盾しないよう整理する
   （選択処理を枠の capture で先に済ませるなら、あのガードはそのままでよい）。
4. **性能。** 2,000 セグメント超のジョブがある。`SegmentEditForm` は `memo`。
   選択状態・処理中フラグを**フォームに props で渡さない**。
   マウス移動で親の state を更新しない。選択の切り替えで再描画されるのは親だけにする。
   セグメントごとに「選択されているか」を引くのは `Set#has` で O(1) に。
5. **楽観更新では他のフィールドを保つ。** 話者変更では `editedText` / `isSkipped` を、
   スキップでは `editedText` / `speakerOverride` を `current` から引き継ぐ。
   確定時は `committedSegmentEditMapRef` を基に（`savePreviewSpeaker` の書き方を参照）。
6. **未保存の本文を消さない。** フォームを remount しない（`segmentFormRevisions` を触らない）。
7. **ドラッグ＆ドロップは今のまま。** 選択中のセグメントをドラッグしても、動くのは
   つかんだ 1 件だけでよい（複数まとめての移動は作らない）。ドラッグ開始でメニューは閉じる。
8. **話者変更でブロックが組み変わる。** メニューを閉じてから更新する。
9. **eslint の `react-hooks` 新ルール**に通る形で書く。

## やらないこと

- 選択した複数セグメントをまとめてドラッグで移動する機能
- チェックボックスや「選択モード」切り替えなど、別の選択 UI
- ドラッグで囲んで選択（セグメントは `draggable` なので衝突する）
- 新しい話者の追加
- 編集フォーム側（1 件ずつの保存）の変更、DB・worker の変更
- 無関係なリファクタリング

## 完了の定義

- `npx tsc --noEmit` が通る
- `npx eslint src test` が 0 errors（既存の warning 1 件は可）
- `node --import tsx --test test/*.test.ts` が全部通る（既存 20 件 + 新規）
- `npm run build` が通る（サンドボックスで実行できない場合は、その旨を最終報告に書く）

## 最終報告に書くこと

- 変更したファイルと要点
- 罠 1（upsert の列）と罠 2（Shift+クリック）をどう実装したか
- プレビュー側の保存経路をどう一本化したか、削除したもの
- 実行した確認コマンドと結果、**実行できなかった確認**
- 仕様と違う判断をした箇所があればその理由
