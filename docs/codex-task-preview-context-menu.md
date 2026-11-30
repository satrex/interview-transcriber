# Codex task: プレビューのホバーボタンを右クリックメニューに置き換える

## 何を作るか

Markdown preview の各セグメントにホバーで出る「話者」ボタンと「x」（スキップ）ボタンを
**両方とも削除**し、代わりに**セグメントを右クリックすると出るメニュー**にまとめる。
メニューの中身は「話者の一覧」+ 区切り +「このセグメントをスキップ」。
メニューが開いている間、**対象のセグメントをハイライト**する。

対象ファイルは `src/components/transcript-markdown.tsx` だけのはず。
DB・サーバーアクション・worker の変更は不要。

## なぜ

- ひと言だけの短いセグメント（「はい」など）では、ホバーで出るボタンが本文を覆ってしまい、
  本文をクリック（編集へジャンプ）もドラッグもできない。ボタンを外へずらすと、今度は
  隣のセグメントや上の行にかぶり、ホバー対象が切り替わって表示がちらつく。
- 利用者は「x を押したつもりが隣のセグメントだった」という誤操作を実際に経験している。
  **どのセグメントが対象なのかを、操作を確定する前に目で確かめられること**が今回の主目的。
  だからハイライトは飾りではなく必須要件。
- 以前は右クリックを「標準メニューを潰す・気づけない・タッチ不可」で見送ったが、
  利用者は本人ひとりで、選択中は標準メニューを残せば実害が小さいと判断し直した。

## 参照すべき既存実装（生きた仕様書）

すべて `src/components/transcript-markdown.tsx`。直前のコミット 0b52608 で入った話者メニューを作り替える。

- `previewSpeakerMenuId` / `previewSpeakerMenuRef` / `previewSpeakerButtonRef` と、
  それを使う `useEffect`（位置決め・外側 pointerdown / Escape で閉じる）: 作り替えの対象。
- `savePreviewSpeaker` / `speakerToast` / `showSpeakerToast`: **変えずにそのまま使う。**
- `skipPreviewSegment` / `undoPreviewSkip` / `skipToast` / `previewSkipPendingIds`:
  **変えずにそのまま使う。**
- プレビュー枠（`aria-label="Markdown preview"` の div）の `onDragStart={handleOrderDragStart}` 等:
  イベントを枠 1 か所で受けて `closest("[data-order-segment]")` で対象を引く作法。
  `contextmenu` も同じく**枠 1 か所**で受ける（全セグメントにハンドラを付けない）。
- `activeReturnHighlightSegmentId` / `highlightedPreviewSegmentId` による
  `bg-amber-100 ring-2 ring-amber-300`: セグメントのハイライトの付け方。

## 仕様

### 開き方

- プレビュー枠の `onContextMenu` で、`event.target` から `closest("[data-order-segment]")` を引く。
  - セグメントが見つからない（話者名、吸収された相槌のボタン、余白）→ 何もしない（標準メニュー）。
  - **テキストが選択されている**（`window.getSelection()` が存在し `isCollapsed` でない）→
    何もしない（標準メニューでコピーできるようにする）。
  - それ以外 → `preventDefault()` して、そのセグメントのメニューを開く。
- メニューは**右クリックした位置**（`clientX` / `clientY`）に `position: fixed` で出し、
  ビューポートからはみ出さないよう clamp する（既存の `positionMenu` の考え方）。
  キーボードのコンテキストメニューキー等で座標が 0,0 になる場合は、セグメントの
  `getBoundingClientRect()` の左下を基準にする。
- 別のセグメントを右クリックしたら、メニューはそちらへ移る（同時に 1 つ）。

### メニューの中身

- 上から: `speakerLabels` の全話者（今と同じ表示・現在の話者は ✓ 付きで disabled、
  `role="menuitemradio"`）→ 区切り線 → 「このセグメントをスキップ」（`role="menuitem"`、
  赤系の文字色で破壊的操作だと分かるように）。
- 話者を選ぶ → `savePreviewSpeaker(segmentId, label)`。
  スキップ → メニューを閉じて `skipPreviewSegment(segmentId)`。
- そのセグメントの話者保存中（`previewSpeakerPendingIds`）は話者項目を、
  スキップ処理中（`previewSkipPendingIds`）はスキップ項目を disabled にする。
- メニューは `position: fixed` なので、**セグメントの `<span>` の中に置く必要はない。**
  プレビュー枠の外（トーストの近く）に 1 つだけ描くほうが単純で、`<p>` 内に
  ブロック要素を置けない制約も消える。そうしてよい（推奨）。

### 閉じ方

- 項目を選んだ / メニューの外を pointerdown した / Escape / 並び替えドラッグが始まった
  （`handleOrderDragStart` の既存の `setPreviewSpeakerMenuId(null)` 相当）/
  **ページやプレビューがスクロールした**（位置を追従させず、閉じるだけでよい）/ resize。
- 対象セグメントが表示から消えた場合（他の操作で skip された等）にメニューが残らないこと。

### ハイライト（必須）

- メニューが開いている間、対象セグメントの `<span>` 全体に、はっきり見えるハイライトを付ける。
  既存の amber（ジャンプ時のハイライト）とは**別の色**にして区別できるようにする
  （例: `bg-sky-100 ring-2 ring-sky-400`）。複数行にまたがるセグメントでも全行に付くこと。
- メニューが閉じたら消える。
- 加えて、マウスを乗せたセグメントの範囲が分かるよう、セグメントの `<span>` に
  ごく薄い hover 背景（CSS の `hover:` だけ。state は使わない）を付ける。
  右クリックする前に「どこからどこまでが 1 セグメントか」を見えるようにするため。
  既存の `<a>` の `hover:bg-amber-50`（1 文単位）と両立する見た目にする。

### 削除するもの

- 「話者」ボタン（`aria-label="このセグメントの話者を変更"`）と
  「x」ボタン（`aria-label="このセグメントをスキップ"`）を**両方削除**する。
- それに伴い不要になる ref / クラス（`previewSpeakerButtonRef`、`group/preview-segment`、
  `relative` など）は、他で使われていなければ片付ける。
- 編集フォーム側の「このセグメントをスキップする」チェックボックスと話者 `<select>` は**触らない。**

### 案内文

- 「Markdown preview」見出しの下の説明文に、「セグメントを右クリックすると話者変更・スキップができます。」
  の趣旨の一文を足す。

## 罠（ここを間違えやすい）

1. **性能。** 2,000 セグメント超のジョブがある。`contextmenu` は枠で 1 回受ける。
   マウス移動で親の state を更新しない（hover は CSS のみ）。
   メニューの開閉で `SegmentEditForm`（`memo`）に渡る props が変わらないこと。
2. **標準メニューを必要以上に潰さない。** テキスト選択中と、セグメント以外の場所では
   `preventDefault` しない。
3. **内側の `<a>` のクリック**（編集フォームへジャンプ）とドラッグ＆ドロップの既存挙動を変えない。
   右クリックではジャンプしないこと（`click` は左ボタンのみなので通常は問題ないが確認する）。
   macOS の Ctrl+クリックは `contextmenu` として届く。そのとき `<a>` の `onClick` が
   走ってジャンプしてしまわないことをコードで確かめ、必要なら `event.ctrlKey` を見て防ぐ。
4. **話者変更でブロックが組み変わる**（`buildPreviewBlocks`）。選択時にメニューを閉じてから更新する。
5. **eslint の `react-hooks` 新ルール**（render 中の ref 読み書き禁止、effect 内の
   同期 setState への警告など）に通る形で書く。
6. **未保存の本文を消さない。** 前回入れたフォーム追従（`previousSpeakerOverride`）は変えない。
   フォームを remount しない。

## やらないこと

- 新しい話者の追加、複数セグメントの一括変更
- 吸収された相槌（`absorbedBackchannels`）のボタンへのメニュー
- タッチ（長押し）対応
- スキップ項目に hover したときだけ色を変える等の、state を増やす演出
- 無関係なリファクタリング

## 完了の定義

- `npx tsc --noEmit` が通る
- `npx eslint src test` が 0 errors（既存の warning 1 件は可）
- `node --import tsx --test test/*.test.ts` が全部通る（既存 20 件を壊さない）
- `npm run build` が通る（サンドボックスで実行できない場合は、その旨を最終報告に書く）

## 最終報告に書くこと

- 変更の要点（メニューをどこに描いたか、ハイライトの実装）
- 罠 3（Ctrl+クリック）をどう確かめ、どうしたか
- 実行した確認コマンドと結果、**実行できなかった確認**
- 仕様と違う判断をした箇所があればその理由
