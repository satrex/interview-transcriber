# 実装指示書: 文字起こしエンジンを ElevenLabs Scribe v3 に乗り換える

## 背景(なぜやるか)

- ワーカーが使う `gpt-4o-transcribe-diarize` / `whisper-1` / `gpt-4o-transcribe` は **2027-02-26 に停止**する。後継 `gpt-transcribe` には話者・時刻の案内が無い。
- 実測(`docs/engine-comparison-2026-12.md`)で Scribe v3 が現行を大きく上回った。英語化がほぼ消え、話者も人手編集後と約94%一致。
- 「複数エンジンの食い違い表示」は**今回やらない**。まず主役の置き換えだけを行う。

生きた仕様書(必ず読む): `worker/src/processor.ts`(ジョブ全体の流れ)、`worker/src/transcribe.ts`(エラー分類・リトライの流儀、`NormalizedSegment`)、
`worker/src/segments.ts`(保存と一意制約 `job_id,chunk_index,segment_index`)、`worker/src/ffmpeg.ts`、`worker/src/term-dictionaries.ts`、
`src/components/use-segment-audio-playback.ts`(画面は `floor(startSec / chunkDuration)` のチャンクを再生し、チャンク末尾で切る)。

## 設計

### 1. エンジン切替(`worker/src/config.ts`)

- `TRANSCRIPTION_ENGINE` = `scribe`(既定) | `openai`。それ以外の値は起動時エラー。`openai` は停止日までの緊急切り戻し用。
- `scribe` のとき `ELEVENLABS_API_KEY` は必須、`OPENAI_API_KEY` は不要。`openai` のとき逆。
  **キーが無いときに黙ってもう一方へ落とさない**(過去に、環境変数の名前違いが黙って既定値になり障害になった)。
- `ELEVENLABS_MODEL`(既定 `scribe_v3`)、`ELEVENLABS_TIMEOUT_SECONDS`(既定 300)。
- 起動ログにエンジン名とモデル名を出す。キーは絶対にログに出さない。

### 2. API 呼び出し(新規 `worker/src/scribe.ts`)

SDK は追加しない。`fetch` + `FormData` で `POST https://api.elevenlabs.io/v1/speech-to-text`、ヘッダ `xi-api-key`。ファイルは `node:fs` の `openAsBlob` で渡す。

フィールド: `model_id`, `language_code=jpn`, `diarize=true`, `timestamps_granularity=word`, `tag_audio_events=false`, `temperature=0`, `file`、
用語ごとに `keyterms` を**同名フィールドの繰り返し**(実 API で動作確認済み)。

- **`num_speakers` は送らない。** `expected_speaker_count` を渡すと話者が1人に潰れる録音があった(実測)。理由をコメントに残す。
- レスポンス `words[]`: `{ text, type: "word"|"spacing"|"audio_event", start: number|null, end: number|null, speaker_id?: string|null, logprob }`。
  `words` が配列でなければエラー。
- エラー本文は `{ detail: { type, code, message, status } }`、422 では `detail` が配列のこともある。JSON でない場合もある。どれでも落ちないこと。

エラーは `ScribeTranscriptionError`(`errorCode`, `status`)に分類する。

| 条件 | errorCode | 扱い |
| --- | --- | --- |
| 402、または code/status が `insufficient_credits` / `quota_exceeded`(401 で返ることもあるので認証より先に判定) | `quota_exceeded` | リトライなし・`FinalJobFailure` |
| 401 / 403 | `transcription_auth_error` | リトライなし・Final |
| 429 | `rate_limited` | 最大3回、30秒×試行回数 |
| タイムアウト | `transcription_timeout` | 最大2回(再送は二重課金になり得るため少なめ) |
| 5xx・通信断 | `transcription_error` | 最大4回、15秒×試行回数 |
| その他 4xx | `transcription_error` | リトライなし・Final |

- 用語付きの要求が 400/422 で拒否され、`param` かメッセージが keyterms を指すときは、警告を出して**用語なしで1回だけ**やり直す。辞書の不備でジョブを落とさない。
- 待ち時間の関数と `fetch` はテストで差し替えられるよう引数で受ける。待ち時間中もジョブのロックは既存の heartbeat が維持する。各試行の前に `assertHealthy` を呼ぶ。

### 3. 送る音声

- **ジョブ(=30分パート)全体を1回で送る。** 5分ごとに切ると話者ラベルが要求ごとに変わるため。API 側は最大15時間まで受ける。
- `ffmpeg.ts` に、チャンクと**同じゲイン・リミッタ・モノラル・16kHz**で1本の FLAC を作る関数を足す。フィルタ引数は `buildSplitAudioArgs` と共通化し、
  既存チャンクのコマンドは1文字も変えない。
- 5分チャンクの作成とアップロードは**画面の再生用として残す**。

### 4. 単語列 → セグメント(純粋関数、新規 `worker/src/scribe-segments.ts`)

入力は `words` と `chunkSeconds`、出力は `NormalizedSegment[]` と空で捨てた数。

区切る条件(現在のトークンが `type: "word"` のときだけ判定):
1. 話者が変わった
2. 直前の語の終わりから 1.5 秒以上空いた
3. 直前が文末記号(`。？！?!`)で終わり、かつ現在のセグメントが 40 文字以上または 8 秒以上
4. 120 文字以上または 30 秒以上で、直前が `、` か文末記号。200 文字以上なら無条件
5. チャンク境界をまたぐ(`floor(現在語の start / chunkSeconds)` が現在のセグメントの開始側と違う)。画面の再生がチャンク末尾で切れるため

区切らない例外: 記号だけの語の前では区切らない(`。` だけのセグメントを作らない)。`（聞き取り不能）` のような開き括弧が閉じていない間は 2〜4 で区切らない。ただし 1 と 5 は優先する。
記号だけの語は話者が違っても直前のセグメントに付ける。

- `spacing` は文字としては足すが、時刻・話者の判定には使わない。`audio_event` は捨てる。
- `start`/`end` が null の語は直前の語の終わりの時刻を使う。`end < start` なら `start` に揃える。時刻は小数3桁。**startSec 昇順・非負**を保証する。
- `speaker_id` が無い語は直前の話者、先頭なら次に現れる話者、どこにも無ければ `unknown`。
- 話者ラベルは**初出順に A, B, C … Z**。27人目以降は `unknown`。人数で丸めない。
- `chunkIndex = floor(startSec / chunkSeconds)`、`segmentIndex` は**チャンクごとに0から**(一意制約のため)。
- 文字の整形は最小限。日本語文字・数字どうしの間の空白を消す(英単語どうしの空白は残す)、末尾の言いさし `-`/`--` と先頭の `...` を消す、途中の `--`(前後の空白ごと)は `…` にする、`trim`。
  **単語の置換や言い換えはしない**(`docs/transcription-tuning.md` の方針)。整形後に空、または記号だけなら捨てて数える。

### 5. ジョブ処理(`worker/src/processor.ts`)

- ダウンロード、ffprobe、音量測定、チャンク作成・アップロードは共通。その後をエンジンで分岐し、Scribe 側は**別ファイルの関数**に出す(`processor.ts` をこれ以上太らせない)。
  `openai` 側の挙動は変えない。
- DB に依存しない中核 `transcribeAudioWithScribe({ 入力音声, ゲイン, 用語, ... }) → segments` を切り出し、ジョブ処理とローカル確認スクリプト(6)の両方から使う。
- Scribe では**通さない**もの: パン分析と relabel、話者リファレンス、5xx フォールバック、劣化修復、mix-resplit。どれも旧モデルの弱点の補修で、しかも停止するモデルに依存する。
- 1回の要求で全体が返るので途中再開は無い。**API が成功してから**既存セグメントを消し、保存する(API 失敗で既存の結果を失わない)。
  消す直前と保存前に `heartbeat.assertHealthy()` と `assertJobClaimActive`。保存は chunk ごと。
- 進捗: 送信前 15、受信後 90、保存に応じて 99 まで。`processedAudioSeconds` は API 成功後に音声長とする。
- 0 セグメントは既存と同じく `PermanentJobFailure`。プロジェクト進捗の更新と完了処理は共通のまま。

### 6. ローカル確認スクリプト(`worker/scripts/transcribe-local.ts`、npm script `transcribe-local`)

`npm run transcribe-local -- <音声ファイル> --out <dir> [--keyterms a,b]`。Supabase には**一切触れず**、本番と同じ中核関数で
`<dir>/segments.json` と `<dir>/transcript.md`(`[hh:mm:ss] A: 本文`)を出す。要約(セグメント数、話者ごとの語数ではなくセグメント数、所要秒)を表示。
Supabase の環境変数が無くても動くこと。

### 7. 用語辞書(`worker/src/term-dictionaries.ts`)

- `loadTermDictionaryKeyterms` を足し、既存の取得処理と共有する。有効な項目の `term` だけを使う。**`aliases` は送らない**(表記ゆれ=避けたい表記なので、誤りを誘導する)。
- 整形(純粋関数): `< > { } [ ] \` を除き、空白を畳み、重複を除き、50文字以下・空白区切り5語以下のものだけ、最大100件。落とした数を警告する。

### 8. 画面と文書

- `src/lib/job-errors.ts` に `transcription_auth_error` / `transcription_timeout` / `transcription_error` の日本語表示を足す。
- `worker/.env.example`、`worker/README.md`、`docs/transcription-tuning.md`、`docs/architecture.md`、`docs/usage-and-billing.md`、`docs/term-dictionaries.md` の該当箇所、
  `AGENTS.md` の Transcription engine / MVP 7 の記述を実態に合わせる。関係ない記述は触らない。

## テスト(`worker/test/`、既存の `tsx --test` の流儀)

- セグメント化: 話者交代、無音の空き、文末、長文、チャンク境界と segmentIndex の振り直し、記号だけの語、括弧の途中、null の時刻・話者、A/B/C の初出順、空白と言いさしの整形、英単語間の空白維持。
- API: 送るフィールド(`num_speakers` が**無い**ことを含む)、エラー分類表の各行、JSON でないエラー、用語拒否時の1回だけのやり直し、リトライ回数。
- 用語の整形、設定の必須キー判定、既存の `buildSplitAudioArgs` が変わらないこと。
- テストデータは架空の文だけを使う。実ネットワークは呼ばない。

## 完了条件

`worker` で `npm run build` と `npm test`、ルートで `npx tsc --noEmit` と `npm run lint` が通る。新しい依存は足さない。DB マイグレーションは不要。
コミットはしない。`.env` を読まない・表示しない。最後に変更点、判断に迷った点、確かめていない点を報告する。

## レビュー後の修正(実録音2時間での確認で見つかったもの)

1. **開き括弧だけの語は次の語に付ける。** 実例: 「はい。「」/「貸すから、」。記号だけの語は直前に付ける規則のため、`「` `（` などが前の話者に付いていた。
   開き括弧だけの語は保留し、次の `word` と同じセグメントに入れる(話者・時刻は次の語に従う)。末尾で次の語が無ければ捨てる。閉じ括弧と句読点は従来どおり直前に付ける。
2. **語の途中で区切らない。** 実例: 「え」/「ーと、」。次の語が `ー` か小書き仮名(`ぁぃぅぇぉっゃゅょゎ` とカタカナ)・`ん`/`ン` で始まるとき、条件2〜4 では区切らない。1 と 5 は優先。
3. **応答待ちの打ち切りをタイムアウトとして扱う。** Node 標準の `fetch`(undici)は応答ヘッダを既定 300 秒しか待たず、`TypeError: fetch failed` で `cause.code`/`cause.name` に
   `UND_ERR_HEADERS_TIMEOUT` / `HeadersTimeoutError`(本文側は `UND_ERR_BODY_TIMEOUT`)が入る。今は通信断扱いで最大4回再送され、処理済みの要求が重複課金になり得る。`transcription_timeout` に分類する。
   `ELEVENLABS_TIMEOUT_SECONDS` の既定も実効値に合わせて 300 にし、300 を超えても応答開始までは 300 秒で切れることを README に書く。実測では30分の音声が 32〜40 秒。

それぞれ回帰テストを足す。
