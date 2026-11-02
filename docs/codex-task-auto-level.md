# 実装指示書: ワーカーでの自動レベル調整(チャンク作成時)

## 背景(必読・2026-11-02 に実測)

- ジョブ `f2836771`(7月の録音)は**非常に小さい**: 統合ラウドネス **−33.6 LUFS**、短時間ラウドネスの中央値 −37 LUFS、
  真のピーク −2.7 dBTP。5月の録音は約 −21 LUFS(ただしピークは +5〜+6 dBTP で 0 dBFS を超えており、すでに十分大きい)。
- この小さい録音では、diarize モデルが日本語を**英語に訳す/ローマ字で返す**ことが多い("Sort of, you know, I guess..."、
  "Mitoyeki chikai desu ka?")。ゲインを足すと最悪の区間が大きく改善した(区間 F: 日本語の復元率 0.09 → 0.76)。
  8区間(各90〜120秒)の平均では一致度 0.43 → 約 0.57。ただし**同じ入力を2回かけても結果が大きく揺れる**(同じ原音で日本語
  287 文字 / 0 文字)ため、平均の改善は揺れと同程度で、「確実な改善」とまでは言えない。→ **既定で有効、キルスイッチ付き**とする。
- アプリでの聴き直しの音量が小さいという運用上の問題もある。**文字起こしに送るチャンクと、画面で再生するチャンクは同じファイル**
  (`worker/src/storage.ts` の `uploadJobAudioChunks`、`processor.ts` の `splitAudioIntoChunks` の戻り値をそのまま使う)。
  よってチャンク作成時に調整すれば、文字起こしと再生の両方が直る。
- ステレオのパン分析は**元ファイル**(`downloaded.localPath`)から行う(`extractPanEnvelope`)。チャンクの音量調整はパンに影響しない。
- 既存コードにレベル調整は無い(grep 済み)。

実験条件(これを再現する): ゲイン方式は `volume=13dB,alimiter=limit=0.9:level=0`(固定ゲイン+リミッター)。
`loudnorm=I=-20:TP=-2:LRA=11` は一致度が同程度(平均 0.56 vs 0.57)で、日本語の復元率はやや高かったが、1区間で一致度が
大きく落ちた(R2: 0.31)。**本タスクは固定ゲイン+リミッターを採用**する(ダイナミクスを保ち、結果が決定的で、チャンク間でゲインが跳ねない)。

## やること

### 1. 測定(新規 `worker/src/loudness.ts`)

ファイル全体の統合ラウドネスを ffmpeg の `ebur128` フィルタで測る。

- 測る信号は、**API に送る信号と同じモノラルダウンミックス**にする。`-ac 1` はフィルタの後ろに入るため、フィルタ連鎖の先頭に
  `aformat=channel_layouts=mono` を置いてから `ebur128=peak=true` に通す(`-f null -`、`-nostats`、`-vn -map 0:a:0`)。
- stderr 末尾のサマリから `I:`(LUFS)と `Peak:`(dBFS)を**純粋関数**でパースする(`parseEbur128Summary(stderr)`)。
  取れなければ `null`。ffmpeg の出力書式(2.x 系でも)に依存するので、**実際の ffmpeg 出力を貼ったテスト**を書く(後述)。
- 無音/極小(`I` が −70 LUFS 以下、`-inf`)は「測定不能」として `null` 扱い(巨大ゲインを掛けない)。
- 測定の失敗(ffmpeg エラー、タイムアウト、パース不能)は**ジョブを失敗させない**。`console.warn` して調整なしで続行する
  (本機能は精度改善であり、無くても従来どおり動くため)。

### 2. ゲインの決め方(純粋関数 `computeLevelGainDb(integratedLufs)`)

定数(env にはしない): 目標 **−20 LUFS**、上限 **+18 dB**、適用の最小幅 **3 dB**。

```txt
gain = clamp(−20 − integratedLufs, 0, 18)
gain < 3 なら 0(調整しない)
```

期待値: −33.6 → +13.6 / −21 → 0(調整なし) / −24 → +4 / −22 → 0 / −60 → +18 / 測定不能 → 0。
**大きい録音は一切触らない**(5月の録音は 0)。**音量を下げる方向には調整しない**(クリップ気味の録音の扱いは別問題)。

### 3. チャンク作成への適用(`worker/src/ffmpeg.ts` の `splitAudioIntoChunks`)

- オプション `gainDb?: number` を追加。0 または未指定なら**従来と完全に同じコマンド**(回帰させない)。
- 指定があれば、`-ac 1` の前に `-af volume=<gain>dB,alimiter=limit=0.89:level=0` を追加する。
  リミッターは **−1 dBFS(約 0.89)**で頭打ちにする。`level=0`(オートレベル無効)を必ず付ける。
  **ゲインは左右同一**(モノラルへのダウンミックス後に掛けるので自動的にそうなる。ステレオの各チャンネルに別々のゲインを掛けない)。
- `processor.ts` の `splitAudioIntoChunks` 呼び出し直前で測定→ゲイン決定→渡す。ログ:
  - `[worker] level: integrated -33.6 LUFS; applying +13.6 dB gain with limiter (-1 dBFS)`
  - `[worker] level: integrated -21.0 LUFS; no adjustment needed`
  - `[worker] level: measurement failed; continuing without adjustment. <理由>`
- **5xx フォールバックの `diarize-fallback.ts` の再分割、劣化復旧 `degraded-repair.ts` の範囲切り出しは変更しない**
  (どちらもチャンクの WAV から切るので、調整済みの音をそのまま引き継ぐ。**二重にゲインを掛けないこと**。ここは確認だけして報告)。
- 再開(resume)時もチャンクは毎回同じ手順で再作成される。測定・ゲインは決定的なので同じ結果になる。

### 4. 設定

- 新規 env は **`AUTO_LEVEL_ENABLED`**(既定 `true`)のみ。`config.ts` / `worker/.env.example` / `worker/README.md` に追記
  (既存の `parseBoolean` を使う。`DEGRADED_REPAIR_ENABLED` と同じ形)。false なら測定もしない。
- README に、方式(固定ゲイン+リミッター)、定数、**大きい録音には何もしない**こと、既存ジョブの再生音量は**再処理するまで変わらない**
  こと、VPS の ffmpeg で `alimiter` フィルタが使えることの確認手順(`ffmpeg -h filter=alimiter`)を書く。

### 5. 触らない・スコープ外(完了報告に1行ずつ書く)

- Web 側(`src/`)、スキーマ、ブラウザのアップロード変換は触らない。
- `mix-resplit.ts` は**元ファイル**(L/R 分離のステレオ)を使うため調整の対象外(既定でオフ: `SPEAKER_MIX_RESPLIT_ENABLED=false`)。
- プロジェクトのパート分割ジョブは**パートごと**に測定・調整される。パート間でゲインが揃わない場合がある(許容。README に書く)。
- 元ファイルがクリップ済みの録音(ピークが 0 dBFS 超)へのゲインは常に 0 になるとは限らない(ラウドネスが −26 未満なら掛かる)。
  その場合もリミッターで −1 dBFS に抑える。

## テスト

`worker/test/loudness.test.ts`(`node:test` + `node:assert/strict`、既存の流儀)。

1. `parseEbur128Summary`: **実際の ffmpeg の出力**をフィクスチャにする。次は手元の ffmpeg 7.1 で `-af aformat=channel_layouts=mono,ebur128=peak=true -nostats` を実行して得た実出力の書式
   (測定速度は実時間の約 342 倍で、30分の録音が数秒、2時間でも約 20 秒):
   末尾が `Integrated loudness:` / `I:         -33.6 LUFS` / `Loudness range:` / `LRA:  13.7 LU` / `True peak:` / `Peak:  -2.6 dBFS`
   の形式。**実際に手元の ffmpeg で生成したもの**を貼り、パース値が一致すること。取れない/不正なら `null`、`-inf` は `null`。
2. `computeLevelGainDb` の上記の期待値(−33.6 / −21 / −24 / −22 / −60 / `null` / NaN)。
3. `splitAudioIntoChunks` のコマンド組み立てを**純粋関数に切り出し**、`gainDb` 未指定/0 で従来と同一の引数列、指定時に
   `-af volume=…,alimiter=limit=0.89:level=0` が `-ac` の前に入ること、を確認する。
4. ffmpeg が使える環境では(`ffmpeg -version` が通るとき)、`lavfi` の小さな音(例: `sine=frequency=440:duration=5` を −30 dB で作る)で
   測定→ゲイン→チャンク作成→再測定を通し、再測定の統合ラウドネスが目標付近(±2 LU)になり、ピークが −1 dBFS を超えないことを確認する。
   ffmpeg が無い環境では `t.skip`。**このテストが実際に走ったか(skip されたか)を完了報告に書く。**

## 完了条件

- `npm --prefix worker run build` と `npm --prefix worker test`(tsx の IPC で EPERM になる環境では
  `cd worker && node --import tsx --test test/*.test.ts`)が通る。まず変更前のベースラインを記録する(現状: テスト 15 件)。
- 新規 env は `AUTO_LEVEL_ENABLED` のみ。シークレットはコミットしない。
- 完了報告は「確かめたこと」と「確かめていないこと」を分ける。特に次は**未検証**と明記: 実 API での精度への効果、
  VPS 上の ffmpeg の版でのフィルタ動作、2時間級ファイルでの測定の所要時間。
