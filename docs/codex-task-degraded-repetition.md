# 実装指示書: diarize 出力の「反復劣化」の検出と局所復旧

## 背景(必読・実データで確認済み)

`gpt-4o-transcribe-diarize` は、相槌・発話の重なりが多い区間で **エラーにならず 200 を返したまま**、
同じ短文を何度も繰り返す劣化出力を返すことがある。既存の 5xx フォールバック
(`docs/codex-task-diarize-500-fallback.md`)は 5xx/タイムアウトしか拾わないので、これは素通りしている。
実験(`docs/degraded-repetition-experiment.md`、2026-11-02)で分かった実態は **「生成ループ」だけではない**:
区間の実際の発話は日本語の「お疲れ様です」「すいませんありがとうございます」の繰り返しで、
diarize モデルはそれを**英語の音写("It's so much." 等)にして 0.05〜0.4 秒に刻み、水増しして**返している。

### 実例: ジョブ `f2836771-0107-4b4e-8462-59e5feff839e`(チャンク4、`language=ja` 指定の日本語音源)

約 1444〜1452 秒の8秒間に、次のような出力が並んでいる(`start end 話者 text`、抜粋ではなく連続した全件):

```txt
1444.104 1444.304 A It's not so much.
1444.304 1444.904 B Oh, it's amazing.
1444.904 1444.954 A Oh,
1444.954 1445.454 B Oh, it's amazing.
1445.454 1445.504 A it's so
1445.504 1445.554 B Oh,
1445.554 1445.604 A much.
1445.604 1445.704 B sorry.
1445.704 1445.854 A It's so much.
1445.854 1446.404 B Thank you very much. Sorry,
1446.404 1446.654 A It's so much.
1446.654 1446.704 B sorry.
1446.704 1446.854 A It's so much.
1446.854 1447.154 B I have a lot of time.
1447.154 1447.354 A It's so much.
1447.354 1447.604 B Oh, it's so much.
1447.604 1447.754 C Thank you.
1447.754 1447.954 A It's so much.
1448.104 1448.154 A It's so much.
1448.504 1448.554 A It's so much.
1448.654 1448.854 A It's so much.
1449.054 1449.354 A It's so much.
1449.954 1450.304 A It's so much.
1450.404 1450.804 A Thank you very much.
1450.804 1451.354 B Oh, sorry, sorry, sorry. Yeah, yeah, yeah.
1451.404 1451.504 A It's so much.
1451.604 1451.654 A It's so much.
1451.654 1451.704 B Yeah, yeah, yeah.
1451.804 1451.954 A It's so much.
1451.954 1452.054 B Yeah, yeah, yeah.
1452.104 1452.154 A It's so much.
1452.204 1452.354 A It's so much.
1452.404 1452.504 A It's so much.
```

特徴(これが検出シグナルの根拠):

- **同じ文面が短い窓に集中する**。"It's so much." が 7 秒に 16 回。話者 B の発話が**間に挟まる**ので、「連続する同一文面」では取りこぼす。時間窓で数える必要がある。
- **セグメント長が 0.05〜0.4 秒**に断片化し、話者ラベルも A/B/C と短い間隔で入れ替わる。
- **`language=ja` なのに英語の幻覚**が出る("Thank you very much"、"Yeah, yeah, yeah" 等)。
- この前後(〜1444秒、1453秒〜)は普通の日本語に戻る。**劣化は数秒〜数十秒の局所現象**。

### 規模(2026-11-02 に本番DBを読み取り専用で集計)

相槌系(Mm-hmm / Uh-huh / Yeah / Oh 等)を除いても、同じ文面が3回以上連続するランが 12 以上のジョブにある
(`f2836771`: 21ラン/90セグメント、`ea59878c`: 15ラン/55セグメント、最長10連続)。
**1秒未満のセグメントがジョブの5〜8割を占めるのは通常**(本物の相槌が多い)なので、
「短い」こと自体は不具合の証拠ではない。劣化の証拠は「同一文面の集中」と「英語の幻覚」。

### 既に分かっていること(メモリより)

同じ重なり区間を `whisper-1` verbose_json に通すと、タイムスタンプ付きで正常に 200 が返った(150秒区間・11秒)。
75秒スライドの diarize は通るが出力が反復気味に劣化した。

### 今回の実験の結論(タスク0は実施済み。詳細は `docs/degraded-repetition-experiment.md`)

| 条件 | 結果 |
| --- | --- |
| diarize を 26 秒の窓に絞る(E1) | **劣化は消えない**("Thanks." 10回、英語音写、断片化)。→ diarize の狭い窓による復旧は不可 |
| whisper-1 + **現行の日本語プロンプト**(E2/E3) | **壊れる**。窓全体を覆う1セグメントで「英語と韓国語の文字起こしを含みます。」等の**プロンプト由来の幻覚**を返し、本物の発話(1452秒〜)も失う |
| whisper-1 + **プロンプトなし**(E4) | **正しく復旧**。「すいませんありがとうございます / はいお疲れ様です / お疲れ様です」「小川さんともこんな喋ったときないんで」等、日本語で読める。ただしタイムスタンプは約1秒刻みと粗い |
| `gpt-4o-transcribe`(非diarize)(E5) | 内容を大きく落とす(26秒で1文のみ)。復旧用途には不向き |

**帰結**: 復旧は **whisper-1 を「プロンプトなし」で**呼ぶ。話者は付かない。音源(`part_000.m4a`)は**モノラル**
(`16khz-32kbps` のブラウザ圧縮)で、pan relabel は効かない。復旧区間の話者は `unknown` のまま残る。

## 前提(着手前に必ず確認)

1. 作業ツリーに **未コミットの手起こし機能**がある(`createManualPlaceholderSegment` in `worker/src/diarize-fallback.ts`、
   `NormalizedSegment.needsManualTranscription`、`supabase/migrations/0027_manual_transcription_segments.sql` 他)。
   本タスクはこれに依存する。**既存の未コミット変更を戻さない・勝手にコミットしない。**
   `docs/manual-transcription-design.md` が仕様書。
2. マイグレーション 0027 は**ユーザーが本番DBに適用済み**(2026-11-02 に `information_schema` で列の存在を確認)。
   ただし**ワーカーは未配備**で、Web も未配備。配備順は 0027 → Web → ワーカー。スキーマ変更は本タスクでは**追加しない**。
   `worker/.env` は本番の service role キーと OpenAI キーを含む。**開かない・読まない・内容を出力しない。**
   本タスクの作業(タスク1〜4)にキーは不要。ネットワークも使わない。
3. Next.js は破壊的変更があるバージョン。**本タスクはワーカー(`worker/`)のみで完結させ、Web 側は触らない。**

## タスク0: 実験 — **実施済み(レビュー担当が実行)。Codex は実行しない**

結果は上の表と `docs/degraded-repetition-experiment.md`。**Codex の作業は不要**。

## タスク5(読み取り専用の実データ検証)の分担

Codex はスクリプトを**書くだけで実行しない**(キーが無いため実行できない。それで正しい)。レビュー担当が実行する。
下の「タスク5」の指示のうち、「実行して報告」は「`worker/scripts/analyze-degraded.ts` として書き、
実行方法を README か冒頭コメントに1行で書く」と読み替えること。

## タスク1: 検出(純粋関数)

新規 `worker/src/degraded-output.ts`。副作用なし、API・DB・ファイルを触らない。

```ts
export type DegradedRegion = {
  startSec: number;   // 絶対時刻(チャンク内ではなく元音声基準。NormalizedSegment と同じ)
  endSec: number;
  reasons: Array<"repeat" | "fragmentation">;
};

export function detectDegradedRegions(
  segments: NormalizedSegment[],     // 1チャンク分。内部で startSec 昇順に扱う(入力は破壊しない)
  options?: Partial<DegradedDetectionOptions>,
): DegradedRegion[];
```

### シグナル A: repeat(主シグナル)

- 各セグメントのテキストを正規化する(NFKC、小文字化、空白と句読点・引用符・ハイフン類の除去。
  `worker/src/segments.ts` の `normalizeInterjectionText` と同じ規則。**複製してよいが、挙動を揃えること**)。
- 正規化後の長さが **4文字以上**で、かつ**相槌除外リストに無い**テキストだけを数える。
  除外リストは新モジュール内に持つ(`segments.ts` の `INITIAL_SKIP_TEXTS` を拡張した上位集合):
  既存分に加えて `uhhuh`, `yeah`, `yes`, `ah`, `oh`, `right`, `sure`, `uhuh` 等。
  実データで "Mm-hmm." が1ジョブに115回、"Uh-huh." が18回出るが、これらは**本物の相槌**で反復劣化ではない。
- **スライディング窓 10 秒**(窓の始点は各セグメントの startSec)に、**同一の正規化テキストが 4 回以上**入ったら劣化。
  **話者ラベルは無視する**(実例では A/B/C が混在し、間に別文面が挟まる)。
- 該当テキストのセグメント群の `[最小 startSec, 最大 endSec]` を region の核にする。

### シグナル B: fragmentation(補助シグナル)

- 10 秒の窓に **長さ 0.3 秒未満のセグメントが 12 個以上**。
- 単独では「疑い」止まり: **シグナル A の region から ±10 秒以内**にある場合のみ region を広げる材料にし、
  B だけでは region を作らない(本物の高速な相槌の応酬を誤検出しないため)。
  ※ この絞り込みが適切かは、タスク4の実データ検証で見て調整してよい。調整した場合は理由を doc に書く。

### region の整形

- 窓が重なる / 3 秒以内に隣接する region はマージする。
- 前後に **1.5 秒のパディング**を足し、**重なる全セグメントを丸ごと含むよう拡張**する(セグメントを途中で切らない)。
  チャンクの範囲(`min(startSec)`〜`max(endSec)`)にクランプする。
- マージ後の長さが **90 秒を超える** region は修復対象にしない(局所現象でなく広範な問題で、置き換えの影響が大きすぎる)。
  純粋関数なのでログは出さず、戻り値を `{ regions: DegradedRegion[]; oversized: DegradedRegion[] }` にして
  呼び出し側(タスク3)が `oversized` を `console.warn` する。上の関数シグネチャはこの形に読み替えること。

しきい値(10秒 / 4回 / 4文字 / 0.3秒 / 12個 / 1.5秒 / 90秒)は `DegradedDetectionOptions` の既定値として定数化する。**env にはしない。**

## タスク2: 復旧

新規 `worker/src/degraded-repair.ts`、音声切り出しは `worker/src/ffmpeg.ts` に `extractAudioRange` を追加
(`worker/src/mix-resplit.ts` 233行付近の `-ss` を使った切り出しが参考実装。`AudioChunk` 型 `{chunkIndex, path, bytes}` を返す形にする)。

```ts
export async function repairDegradedRegions(options: {
  openai: OpenAI;
  config: WorkerConfig;
  chunk: AudioChunk;            // チャンクの WAV
  chunkStartSec: number;        // チャンク先頭の絶対時刻
  segments: NormalizedSegment[];
  promptSuffix?: string | null;
  workDir: string;              // ジョブ一時ディレクトリ配下。処理後に消すこと
  assertHealthy: () => void;
}): Promise<{ segments: NormalizedSegment[]; repairedRegions: number; placeholderRegions: number }>;
```

region ごとに次の順で処理する:

1. **whisper-1 を「プロンプトなし」で**(`transcribeChunkWithWhisper`、`worker/src/transcribe.ts`)region 区間だけ再転写する。
   **実験で、現行の日本語プロンプトを渡すとプロンプト由来の幻覚で壊れることが分かっている**(E2/E3)。
   `transcribeChunkWithWhisper` に `usePrompt?: boolean` を追加し、**既定は現状維持(`true`)**、
   本復旧からは `false` で呼ぶ。**既存の5xxフォールバック(`diarize-fallback.ts`)の挙動は変えない**
   (同じ問題が潜む可能性は別件として報告に書く。直すかはユーザー判断)。
   `promptSuffix`(用語辞書)も同様に渡さない。
   `chunkStartSec` には region の絶対開始時刻を渡す。話者は付かない(`"unknown"`)。
   whisper-1 のタイムスタンプは約1秒刻みと粗い。区間の内側に収まっていればよく、補正はしない。
   - 結果に再度 `detectDegradedRegions` をかけ、**劣化が残っていなければ採用**。
   - 結果が**0セグメント**(=無音・拍手・笑いなど発話無し)の場合は、元の劣化セグメントを**破棄するだけ**にする(プレースホルダーは作らない)。ログに残す。
2. whisper-1 の結果も劣化している、または `isDiarizeContentFailure` で失敗した → **手起こしプレースホルダー**
   (`createManualPlaceholderSegment`、`worker/src/diarize-fallback.ts`)で region 全体を1件に置き換える。
3. `isDiarizeContentFailure` 以外のエラー(quota / rate limit / ffmpeg 失敗など)は**握りつぶさず throw**
   (既存の方針: `docs/manual-transcription-design.md` D2)。チャンク単位の再開で冪等に再実行される。

> **話者ラベルについての設計判断**: diarize を狭い窓で再実行する案(段階1)は採らない。別リクエストの話者ラベル
> "A"/"B" はチャンク全体のそれと同一人物を指す保証がなく、`assignDisplayLabels` で別人として混線する
> (既存のフォールバックも同じ弱点を「新規話者の通常割当て」として許容している)。復旧区間は `"unknown"` とし、
> ステレオ音源なら後段の pan relabel が実文ありセグメントとして再ラベルする(`docs/manual-transcription-design.md` D8)。
> **ブラウザ圧縮(16kHz/32kbps)のアップロードはモノラルなので、実運用ではほぼ `"unknown"` のまま残り、
> ユーザーが UI で直す。** この点を README にも書く。
> なお E1 で、diarize の狭い窓は劣化が消えないと確認済み(段階1は不採用が確定)。

### 差し替えとインデックス

- region に**完全に含まれる元セグメントを全て取り除き**、復旧セグメントを挿入。`startSec` 昇順に整列し、
  **`segmentIndex` を 0 から連番で振り直す**(upsert キー `job_id,chunk_index,segment_index` の一意性。
  `diarize-fallback.ts` の `transcribeChunkWithDiarizeFallback` 末尾と同じ処理。**ここが最重要**)。
- region が 0 件なら入力をそのまま返す(余計な API 呼び出し・ffmpeg 実行をしない)。

## タスク3: 配線

`worker/src/processor.ts` のチャンクループ(`transcribed` を得た直後、`assignDisplayLabels` の**前**、通常経路・フォールバック経路の両方)。

- 検出 → region があれば `repairDegradedRegions` → `transcribed.segments` を差し替える。
- ログ: `[worker] chunk N: repaired M degraded region(s) (K to manual placeholder)`。region ごとに
  `[worker] degraded region 1444.1s-1452.5s (repeat): whisper-1 recovered 5 segment(s)` のように時刻と結果を出す。
- `skippedSegmentsCount` / `sourceSegmentsCount` の扱いは既存のまま変えない。
- `speakerReferencesEnabled` の話者リファレンス収集(`addSpeakerReferencesFromChunk`)には、復旧済みの `"unknown"` セグメントを使わせない
  (既存の `!chunkUsedFallback` 条件に、`repairedRegions > 0` のチャンクでも**復旧区間のセグメントは候補にしない**ことを保証する。
  最小実装は「そのチャンクでは参照収集をしない」で可)。
- 設定: 無効化用に **`DEGRADED_REPAIR_ENABLED`**(既定 `true`)だけ `config.ts` / `worker/.env.example` / `worker/README.md` に追加。
  false なら検出も呼ばない。※ 5xx フォールバックは「フラグ無し」としたが、こちらは誤検出で正常な区間を whisper-1 に置き換えうる
  (話者ラベルを失う)ため、**キルスイッチを残す**。

## タスク4: テスト(`worker/test/degraded-output.test.ts`、実行は `npm --prefix worker test`)

`node:test` + `node:assert/strict`(`worker/test/diarize-fallback.test.ts` の流儀)。

1. **実例フィクスチャ**: 上の「実例」の33件をそのまま `NormalizedSegment[]` にして、`detectDegradedRegions` が
   **約 1444〜1452.5 秒を覆う region を1件**返すこと(パディング・整列後の境界は ±2 秒で許容)。
   region が 1444.104 の `It's not so much.` から 1452.504 の最後まで、**全33件を含む**こと。
2. **A/B 混在で挟まる**ケース(上の実例そのもの)で、連続性に頼らず検出できること。
3. **誤検出しないこと**:
   - "Mm-hmm." / "Uh-huh." / "うん" / "そうですね" が10秒に5回以上並ぶ → 検出しない。
   - 普通の日本語会話(重複しない文面、長さ 0.3 秒未満が数個)→ 検出しない。
   - 同じ文面が 4 回でも **10 秒を超えて散らばる** → 検出しない。
4. **fragmentation 単独では region を作らない**こと。A の近傍では region を広げること。
5. region のマージ・パディング・クランプ・90秒超の除外。
6. `repairDegradedRegions` のうち、**差し替えとインデックスの再採番**(純粋部分を関数に切り出してテスト):
   元の segmentIndex に欠番が出ず 0 から連番、region 外のセグメントは無変更、startSec 昇順。

7. **プロンプトなし経路**: `createTranscriptionWithRetry`(`transcribe.ts`)のリクエスト組み立てを
   純粋関数 `buildTranscriptionRequest` に切り出し、`usePrompt=false` の whisper-1 では **`prompt` が付かない**こと、
   既定(`usePrompt` 省略)の whisper-1 では**従来どおり付く**こと、diarize では従来どおり付かないことをテストする。
   切り出しは挙動不変のリファクタに留める(`worker/test/transcribe.test.ts` が既存なので壊さない)。

API・ffmpeg を呼ぶ部分は単体テストでモックしなくてよい(既存の `diarize-fallback.test.ts` も純粋部分のみ)。

## タスク5: 実データでの誤検出確認(読み取り専用。コミット不要)

ワーカーの Supabase クライアントで `transcription_segments` を**読むだけ**の単発 `tsx` スクリプトを書き、
`detectDegradedRegions` を**全ジョブ**に適用して次を報告する(DB へは一切書かない):

- ジョブごとの region 数と総秒数、シグナル別(repeat / fragmentation)の件数。
- 各 region の**時刻と代表テキスト(先頭3件)**。人が見て「本当に劣化か」を判断できる量(多ければ上位20件)。
- **f2836771 の 1444〜1452 秒が検出されること**、**同ジョブの 300〜600 秒(以前 500 になったチャンク)**の扱い。
- しきい値を変えた場合の増減(4回→3回、10秒→15秒 など)を簡単な表で。
- 各 region の **ASCII 英字のみのセグメントの比率**。`language=ja` の音声で英語の音写が出るのが今回の主因だが、
  このモデルは本物の相槌も "Mm-hmm." と英語で返す(既存コードもそれを前提に除外している)ため、
  **検出には使わず、レビュー担当が判断する材料として報告するだけ**にする。

## 完了条件

- `npm --prefix worker run build`(tsc)と `npm --prefix worker test` が通る。
- 新規 env は `DEGRADED_REPAIR_ENABLED` のみ。`.env.example` / `README.md` に記載。シークレットはコミットしない。
- Web 側・スキーマは**無変更**。0027 未適用の注意を README に明記。
- 完了報告は「**確かめたこと**」と「**確かめていないこと**」を分けて書く。特に次は未検証と明記すること:
  実際の API 呼び出しでの復旧(タスク0の結果の範囲を超えるもの)、モノラル音源での挙動、2時間級ジョブでの所要時間増加。

## 備考(判断を残す)

- **なぜ whisper-1(プロンプトなし)か**: 実験(E4)で、diarize が英語音写に崩した区間を日本語として復旧できた唯一の選択肢。
  プロンプトありだと壊れる(E2/E3)ので、**プロンプトを渡さないことが仕様の一部**。テストでも `usePrompt=false` の経路を押さえること。
  代償は話者ラベルの喪失(上記)。ラベルの再付与は pan relabel とユーザー編集に任せる。
- **なぜ検出を純粋関数にするか**: しきい値調整が最も頻繁に起きる部分で、実データのフィクスチャで回帰テストできるようにするため。
- **なぜ 0 セグメントは破棄か**: 元の出力が「幻覚で埋まった非発話区間」である可能性が高く、
  プレースホルダーにすると手起こしパネルが拍手・笑いで埋まる。ただし**本物の発話を消す危険**もあるため、
  破棄した区間は必ずログに時刻を残す(タスク3)。運用で問題が出たらプレースホルダー化に倒す余地がある。

## 追補 (2026-11-02): レビュー後の修正 — 日本語の繰り返しは劣化とみなさない

実装後、全30ジョブの実データで検出結果を精査した(`worker/scripts/analyze-degraded.ts`)。結果:

- 検出 **40 区間 / 662 秒**(12 ジョブ)。`f2836771` の 1444〜1452 秒は 1436.7〜1457.2 秒の1区間として検出された(対象を覆っている)。
- 40 区間のうち **38 区間(651 秒)は、繰り返されている文面が英語/ASCII**("thatsgood" ×8、"idontknow" ×5、"ithinkitsmoreinterestingtoaskeachpersonsomething" ×11 など)。
- **日本語の文面が繰り返されていたのは2区間(計15秒)だけ**: `ありがとうございます` ×4(ジョブ ab18aaec, 216〜224s)、
  `よろしくお願いします` ×4(ジョブ c6311335, 11〜19s)。複数人が重ねて言う本物の発話で、**劣化ではない(誤検出)**。
- 今回の根本原因は「日本語が英語の音写になること」であり、日本語のまま正しく書き起こされた繰り返しは対象外にしてよい。

### 変更(`worker/src/degraded-output.ts`、シグナル A のみ)

- 繰り返しを数える対象から、**正規化後のテキストにひらがな・カタカナ・漢字(`/[぀-ヿ㐀-鿿]/`)を1文字でも含むもの**を除外する。
  (`"You'd think大川さんともこんなにしゃべったときないんで結構"` のような混在文も除外される。これは繰り返しではないので問題ない。)
- しきい値(10秒/4回/4文字/…)は変えない。シグナル B・region 整形・復旧処理は変更しない。
- 既知の取りこぼし: モデルが日本語のまま同じ語句を何十回も幻覚する場合は検出できない。実データには無かった。README に1行書く。

### テスト追加(`worker/test/degraded-output.test.ts`)

1. `ありがとうございます` を10秒に5回、`よろしくお願いします` を10秒に4回並べても**検出しない**(実データの2件に相当)。
2. 既存の実例33件の検出結果は**変わらない**(1444.104〜1452.504 を覆う1区間)。
3. 英語の繰り返しと日本語の繰り返しが同じ窓に混ざるとき、英語側だけで判定される。
