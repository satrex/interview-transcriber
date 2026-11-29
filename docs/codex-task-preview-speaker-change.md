# Codex task: プレビューからセグメントの話者を変更する

## 何を作るか

Markdown preview の各セグメントにカーソルを乗せると出る「x」（スキップ）ボタンの
**左隣に「話者」ボタン**を足す。押すと話者の一覧が小さなメニューで出て、選ぶと
そのセグメントの話者が即保存される。保存後は取り消しトーストを出す。

対象ファイルは基本的に `src/components/transcript-markdown.tsx` だけ。
DB・マイグレーション・サーバーアクションの変更は不要（既存の `saveSegmentSpeaker` を使う）。

## なぜ

話者の付け間違いはプレビューを読んでいて初めて気づく。今は気づいた場所から
編集一覧の該当フォームまで移動して `<select>` を変える必要があり、その往復が手間。
右クリックメニューも検討したが、ブラウザ標準メニュー（選択コピー等）を潰す・
気づけない・タッチで使えない、の3点で見送り、既にある「乗せると操作が出る」作法
（x ボタン）に揃えることにした。

## 参照すべき既存実装（生きた仕様書）

すべて `src/components/transcript-markdown.tsx` 内。

- **プレビューの x ボタン**（`aria-label="このセグメントをスキップ"`）: 見た目・出し方
  （`group-hover/preview-segment:opacity-100` など）・`event.preventDefault()` /
  `stopPropagation()` の作法。
- **`skipPreviewSegment` / `undoPreviewSkip` / `previewSkipPendingIds` / `skipToast`**:
  楽観更新 → サーバーアクション → 失敗時ロールバック → 取り消しトースト、の流れ。
  今回の保存処理はこれを写す。
- **`SegmentEditForm` の `updateSpeakerValue`**: 話者保存の正しい手順。
  `saveSegmentSpeaker(formData)`（`jobId` / `segmentId` / `speakerLabel`）を呼び、
  `result.savedSpeakerOverride` を確定値として扱う。元の話者に戻したときは
  override が `null` になる。
- **`SegmentEditForm` の `previousIsSkipped` による同期**（「Skip state can also change
  from the preview's x button」のコメントの箇所）: 親の edit map が外から変わったとき、
  フォームを remount せずに追従させるやり方。
- **`speakerLabels`（`buildSpeakerLabelOptions`）と `<select>` の option 表示**:
  メニューに出す話者と表示名（`名前 (ラベル)`）はこれと同じにする。
- **`updateLocalSegmentEdit` / `commitLocalSegmentEdit`**: 親の edit map を更新する
  入口。`sortKey` はここで引き継がれるので、必ずこれを通す。

## 仕様

### ボタン

- x ボタンの左隣（例: `right-6 top-0`）に置く。表示条件は x と同じ
  （hover / focus-within で出る）。メニューを開いているセグメントでは出たままにする。
- ラベルは「話者」。`aria-label="このセグメントの話者を変更"`、`aria-haspopup="menu"`、
  `aria-expanded`。x と並べて違和感のない高さ（`h-5`）の小さなピル型。
- そのセグメントの話者保存が進行中は disabled。

### メニュー

- 同時に開くのは1つだけ。開いているセグメント ID を親の state で持ち、
  **開いているセグメントにだけ**メニューの DOM を描く（全セグメントに描かない）。
- 中身は `speakerLabels` の全話者。表示は `<select>` の option と同じ
  （`speakerNames[label] ? "名前 (label)" : label`）。
  現在の話者には印（✓ など）を付け、選んでも何もしない（disabled でよい）。
- 閉じる条件: 話者を選んだ / メニューの外を押した / Escape / もう一度「話者」ボタンを押した。
- `role="menu"` / `role="menuitemradio"` + `aria-checked`。キーボードは Tab と Enter で
  操作できれば十分（矢印キーのロービング等は作らない）。
- 新しい話者をその場で追加する機能は**作らない**（既存の「話者を追加」に任せる）。
- 複数セグメントをまとめて変える機能も**作らない**。

### 保存

- 選んだら即保存。楽観更新 → `saveSegmentSpeaker` → 成功なら
  `result.savedSpeakerOverride` で確定（`commitLocalSegmentEdit` も呼ぶ）、
  失敗なら元に戻してエラーをトーストに出す。
- 成功時のトースト: 「話者を変更しました」+「元に戻す」。5秒で消える。
  「元に戻す」は変更前の話者ラベルで同じ保存処理を呼ぶ（取り消しの取り消しトーストは出さない）。
- トーストは同時に1つ。既存の `skipToast` / `orderToast` と重ならないようにする
  （`showSkipToast` が `setOrderToast(null)` しているのと同じ考え方）。

## 罠（ここを間違えやすい）

1. **`<p>` の中に入る。** プレビューのセグメントは `<p>` 内の `<span>`。メニューに
   `<div>` / `<ul>` / `<li>` を使うと HTML として不正になり hydration エラーになる。
   `<span>` と `<button>` だけで組む（`className="block"` 等で見た目を作る）。
2. **未保存の本文を消さない。** 編集フォームの textarea に未保存の文字が入っている
   セグメントの話者を、プレビューから変えても、その文字が残ること。
   つまり `segmentFormRevisions` を増やしてフォームを remount する方法は**使えない**
   （句読点補正はそれをやっているが、あれは本文を書き換える処理だから）。
   `previousIsSkipped` と同じ「render 中に前回値と比べて state を合わせる」方式で、
   フォームの `speakerValue` / `savedSpeakerOverride` / `committedSpeakerLabelRef`
   相当を親の `edit.speakerOverride` に追従させる。
   - フォーム自身の `updateSpeakerValue` も `onLocalEditChange` で同じ prop を変えるので、
     追従処理を足したことでフォーム側の保存・失敗時ロールバックが壊れないことを確認する。
   - この repo の eslint は render 中の ref 読み書きを禁じている
     （`react-hooks` の新ルール）。`committedSpeakerLabelRef` の扱いは lint が通る形にする。
3. **楽観更新では他のフィールドを保つ。** `editedText` / `isSkipped` は
   `current` の値をそのまま引き継ぐ（`updateSpeakerValue` の `onLocalEditChange` の書き方を参照）。
   `sortKey` は `updateLocalSegmentEdit` が面倒を見る。
4. **性能。** 2,000 セグメント超のジョブがある。`SegmentEditForm` は `memo`。
   「メニューが開いているか」「保存中か」のような頻繁に変わる値を**全フォームに props で
   渡さない**（前回、`orderPending` を全フォームに渡して drop→反映が 5 秒かかった）。
   今回フォームに新しい props は要らないはず。
5. **ドラッグ＆ドロップと共存。** セグメントの `<span>` は `draggable` で、
   `data-order-segment` を持つ。ボタンとメニューはその内側に入る。
   - メニュー上でマウスを動かしてもセグメントのドラッグが始まらないようにする
     （メニューの要素で `onDragStart` を止める等）。
   - 並び替えのドラッグが始まったらメニューは閉じる。
   - 既存の `handleOrderDragStart` / `getOrderDropTarget` の挙動は変えない。
6. **内側の `<a>` のクリック**（編集フォームへジャンプ）を巻き込まない。
   ボタン・メニュー項目のクリックは `preventDefault` + `stopPropagation`。
7. **話者が変わるとブロックが組み変わる**（`buildPreviewBlocks`）。メニューを開いた
   セグメントの `<span>` が別ブロックへ移っても、古いメニューが残らない・エラーにならないこと。
   選択時にメニューを閉じてから更新すれば足りる。
8. **メニューが切れないこと。** プレビューの枠（`aria-label="Markdown preview"`）や
   行末で見切れないよう、`z-index` と位置を調整する。セグメントは複数行にまたがる
   inline 要素なので、`absolute` の基準位置が x ボタンと同じ挙動になる点に注意
   （x と同じ基準に置けば位置関係は揃う）。

## やらないこと

- 右クリック（`contextmenu`）対応
- 新しい話者の追加、複数セグメントの一括変更
- 吸収された相槌（`absorbedBackchannels` のボタン）への話者ボタン
- サーバーアクション・DB・worker の変更
- 無関係なリファクタリング

## 完了の定義

- `npx tsc --noEmit` が通る
- `npx eslint src test` が 0 errors（既存の warning 1 件は可）
- `node --import tsx --test test/*.test.ts` が全部通る（既存 20 件を壊さない）
- `npm run build` が通る（サンドボックスで実行できない場合は、その旨を最終報告に書く）
- 純粋関数を切り出した場合は `test/` にテストを足す（切り出すものが無ければ不要）

## 最終報告に書くこと

- 変更したファイルと要点
- 罠 2（フォーム追従）をどう実装したか、フォーム側の保存・ロールバックへの影響をどう確かめたか
- 実行した確認コマンドと結果、**実行できなかった確認**
- 仕様と違う判断をした箇所があればその理由
