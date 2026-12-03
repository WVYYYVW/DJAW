# DJAW — 引き継ぎ書（Claude Code 向け）

DJAW は、ユーザーが自分で作っている **DAW 風（リアルタイムではない）DJ ミックス編集アプリ**（dj.studio のようなもの）。
これまで macOS 用に SwiftUI で作ってきた（`mac/` にソース一式）。**これを Windows で動くように移植し、最終的には新しい版に一本化する**のが今の目標。

このファイルは、Mac 版を作ってきた Claude（claude.ai のクラウドセッション）から、Windows の Claude Code への引き継ぎ書。
最初に全部読み、`docs/` 以下も必要に応じて読むこと。

---

## 1. ユーザーについて・作業ルール（必ず守る）

- 返答は **日本語**。アプリの UI は日本語と英語の両対応（`L("日本語", "English")` 方式。Mac 版 `Model/Localization.swift`）。
- **必要な権限（ファイルアクセス・削除・ダウンロード・インストールなど）は、作業の最初にまとめて聞く**。途中で一つずつ聞かない。
- ユーザーは DJ のプロではない。ハードコア／ブレイクコア（hyperflip など）のミックスを DJAW で作り、DJ 機材で実際にプレイしたり、曲リスト付きで SoundCloud に上げたりしている。
- **手動ミックスが主役**。自動ミックスは補助機能（自動ミックスを叩き台にして手で直す、複数パターンやつなぎ方の候補を比べて選ぶ、という使い方）。
- 曲は自由配置ではなく「小節単位でつなぐ」ガイド付きの操作。カットインなど重ねないつなぎも使う。UI/UX と操作のしやすさを重視。
- 個人利用のみ（非商用ライセンスのモデルを同梱しているため）。
- 作業中に **音を鳴らさない**（ユーザーの PC で勝手に再生しない）。
- ユーザーが作業中のアプリを **勝手に再起動・終了しない**（保存していないミックスが消える）。再起動が必要なら先に聞く。
- 動作確認用に作った一時ファイル（例：`DJAW_*.wav` などのデバッグ出力）は、終わったら消す。
- 返答は簡潔に。結果を中心に、何が変わったかをユーザーの言葉で説明する。
- **更新したら GitHub の Releases に追加する**（2026-11-09 ユーザーの指示）。手順：`package.json` の version を上げる → `RELEASE_NOTES.md` をその版の内容に書き換える → commit・push → Actions の「Release」を起動（`gh api -X POST repos/WVYYYVW/DJAW/actions/workflows/release.yml/dispatches -f ref=main`。クラウドのセッションからはタグの push が通らないため。タグはワークフローが付ける）。Windows インストーラと Mac（Apple シリコン）の dmg が GitHub の機械で作られて載る。

---

## 2. 決まっていること（2026-11-05 にユーザーが選択）

| 項目 | 決定 |
|---|---|
| 技術 | **Electron + TypeScript**（Windows / Mac 両対応の 1 本のコード） |
| 範囲 | **段階的に全機能を移植**（下の「段階計画」） |
| Mac 版 | **新しい版に一本化**。移植版が追いついたら Swift 版の開発はやめる |
| 受け渡し | この GitHub リポジトリ（`WVYYYVW/DJAW`）。Windows では clone → `npm install` → `npm start` で起動できる形にする |

---

## 3. リポジトリ構成

```
CLAUDE.md                ← この引き継ぎ書
docs/PORTING.md          ← 設計の詳細・Swift→TS 対応表・落とし穴（必読）
mac/                     ← Mac 版（SwiftUI）一式。仕様の正本。動作の細部はここを読んで合わせる
  DJAW/Audio, Model, Store, Views, Timeline, Media, ML(モデル本体は除外)
  Tools/MixScore         ← ミックスの採点スクリプト（Python）
tools/signalsmith/       ← 音程を保ったテンポ変更ライブラリを直接動かす手順（検証済み）
（これから作る）app/ もしくはルートに Electron アプリ
```

`mac/` の Swift は 2026-11-05 時点の最新（Mac 上のコピーより、この 4 ファイルは新しい：
`Audio/StemSeparator.swift`, `Model/Automation.swift`, `Store/DebugHarness.swift`, `Views/TransitionEditorView.swift`）。

ML モデル本体（`*.mlpackage`, 合計 約 200MB）は容量とライセンスの都合でリポジトリに入れていない。
Windows 版では ONNX が必要になる → `docs/PORTING.md` の「ML モデル」を参照。

---

## 4. Windows 版の設計（要点。詳細は docs/PORTING.md）

**原則：「聞こえる音 ＝ 書き出される音」。** Mac 版は長い時間をかけて、プレビューと書き出しのタイミングを 1 サンプル単位で一致させた。
Windows 版では最初から **1 つの TypeScript 製レンダリングエンジン** で、プレビュー・書き出し・ミックス波形・つなぎチェックを全部作る。

- **プロセス構成**
  - Electron main：ウィンドウ、メニュー、ファイルダイアログ、保存・読み込み。
  - renderer（React）：UI。タイムラインは Canvas。
  - Web Worker（`nodeIntegrationInWorker`）：ミックスの描画（レンダリング）。重い処理は UI スレッドに置かない。
  - 解析用の子プロセス（`ELECTRON_RUN_AS_NODE` で fork）：解析・ONNX 推論・リサンプル。onnxruntime-node は Web Worker 内では落ちるため。
  - 再生：Worker が描画した音を AudioWorklet に流す（Worker → Worklet 間は MessageChannel）。
- **音声の読み込み**：Chromium の `decodeAudioData`（MP3/AAC/M4A/FLAC/WAV/OGG）でデコードし、
  **44.1kHz ステレオ 16bit の PCM キャッシュ**（`userData/cache/pcm/<指紋>.pcm`）に書き出す。以後はそこから必要な範囲だけ読む
  （曲を丸ごとメモリに置かない）。AIFF は自前のパーサで。48kHz 書き出しは最後にリサンプル。
- **テンポ変更（音程維持）**：`signalsmith-stretch`（MIT, WASM）を **AudioWorklet 用ラッパーを外して直接** 使う。
  `tools/signalsmith/` に手順とテストあり（Node で動作確認済み：入力 2646／出力 2646 サンプルの遅延、0.9 倍速で 440Hz → 439.9Hz）。
  出力ブロックごとに入力サンプル数を正確に指定できるので、Mac 版で苦労した「伸縮ユニットの速度ずれ」(StretchCalibration) は不要。遅延は固定値で正確に補正する。
- **ミックスの描画**：Mac 版 `MixRenderSession` と同じ考え方。
  曲ごとの声部（読み出し → 伸縮・ピッチ → 3 バンド EQ → DJ FX → エコー → リバーブ → フェーダー）を足し合わせる。
  自動化（フェーダー・EQ・FX）は **ミックス先頭から数えた 512 フレームごと** に `Automation.state` を評価（開始位置によらず同じ瞬間に評価するため）。
- **プロジェクトファイル**：Mac 版の `.djaw`（`DJAWPACK` コンテナ＋JSON、音声を埋め込み）をそのまま読み書きできるようにする（形式は `docs/PORTING.md`）。
- **UI**：React + TypeScript。見た目と操作は Mac 版に合わせる（SwiftUI のビューを読んで再現）。

---

## 5. 段階計画

### 第1段階：中核（これで「普通に使える」状態）
1. Electron + Vite + React + TypeScript の雛形。`npm start`（開発）、`npm run dist`（Windows インストーラ、electron-builder）。
2. データモデル：`Model/Models.swift`, `TempoFX.swift`, `Automation.swift`, `Localization.swift` をそのまま TS へ（関数・数値は同じに）。
3. 解析：`Audio/AudioAnalyzer.swift`（波形・BPM・頭拍）、`StructureAnalyzer.swift`（イントロ／ドロップ等・キー）、`LoudnessAnalyzer.swift`、`AnalysisCache.swift`（指紋＝サイズ＋先頭/末尾 256KB の SHA-256）。
   ビート検出は Beat This!（ONNX 化が必要）→ まず DSP の BPM 検出で動かし、ONNX ができたら差し替え。
4. 描画エンジン：`Audio/MixRenderSession.swift`, `PlaybackEngine.swift`（`ClipSchedule`, `BufferFeeder`, `Chain`）, `DJFX.swift`（FXKernel と TurntableFX をそのまま移植）, `StreamingPlayback.swift`, `OfflineRenderer.swift`（WAV 書き出し・ミックス波形）。
5. ストア：`Store/MixStore.swift` の編集操作・レイアウト（`layout()`, `updateCutNudges()`）・Undo/Redo・保存/読み込み/自動保存、`MixStore+Locks`, `+Loudness`, `+MixWaveform`, `+Simplify`, `+Takes`, `+Profiles`。
6. 画面：サイドバー（ライブラリ）、タイムライン（`Timeline/TimelineNSView.swift` 1655 行が仕様）、インスペクタ、つなぎエディタ、CUE エディタ、デッキ表示（ターンテーブル・ミキサー）、書き出し画面、ショートカット。
7. `.djaw` の相互読み込み（`mac/` で作ったユーザーの `hyperflip.djaw` が開けること）。

### 第2段階：自動ミックスと補助機能
`Model/AutoMixer.swift`, `MixStore` の自動ミックス部分（パターン・候補・検証 `TransitionCheck.swift`）, `Audio/GenreAnalyzer.swift`（EffNet）, CUE-DETR の CUE 候補, `Model/PerformanceGuide.swift`（演奏手順・曲リスト）, `Views/AutoArrangeSheet.swift`, `MusicLibrarySheet.swift`, 曲のプロファイル（ジャケット・アーティスト）。

### 第3段階：重い機能
ボーカル分離（Spleeter 2stems, `Audio/StemSeparator.swift`）、映像付き書き出しと映像プレビュー（`Media/VideoExporter.swift`, `VisualPainter.swift`, `Views/VisualPreviewView.swift`）。
Windows では WebCodecs（H.264）＋ mp4 マルチプレクサ、または ffmpeg。

各段階の終わりに、ユーザーに使ってもらって確認する。

---

## 6. 検証（自分で確かめてから渡す）

- 描画エンジンは Node だけで動くように作り、**テストで音を確かめる**（クリック音の位置、テンポ変更後の拍の位置、カットインの隙間・重なり、自動化の値）。
- Mac 版との比較：ユーザーの手元（Mac の `~/Downloads`）に Mac 版で書き出した WAV（`DJAW_pv_export13.wav` など）と、そのミックス `hyperflip.djaw` がある。
  同じ `.djaw` を Windows 版で書き出し、曲の入り・切り替えの位置が数 ms 以内で一致するかを相互相関で確かめる（Mac 版でも「書き出しとプレビューの差 約 20ms」を詰める作業をしていた）。
- UI は実際に起動して、画面を見て確かめる。

---

## 6.5 Windows 版の進み具合（2026-11-06）

第1〜3段階をすべて移植済み（Mac 版と同じ機能）。主なファイル：
- 描画：`src/core/render/`（session.ts＝MixRenderSession、ステムは `openStems`、offline.ts、mixWaveform.ts＝差分描画、video.ts＝映像書き出し、mp4.ts、resampler.ts、check.ts＝つなぎチェック）
- 映像：`src/core/visuals.ts`（VisualPainter・特徴量・オート VJ。Canvas 2D を y 反転して CoreGraphics と同じ座標で描く）
- 解析：`src/core/analysis/`（neural.ts＝Beat This!/CUE-DETR、genreModel.ts、stems.ts＝Spleeter）。ONNX は子プロセス（解析用とステム用の 2 本）
- 自動ミックス：`src/core/automixer.ts`、`src/renderer/store/automix.ts`、演奏手順 `src/core/performance.ts`
- ストア拡張：`src/renderer/store/{automix,simplify,profiles,video,stems,libraryFolders,sampler,loops}.ts`（`declare module './store'` で MixStore に足す方式。store.ts からこれらを import しないこと＝循環 import で起動時に落ちる）
- AAC エンコーダが無い環境（Linux、CI の Mac・Windows Server など。Electron は OS の AAC エンコーダを使えないことがある）では、映像の音声は Opus 48kHz に自動で切り替え。書き出し画面の M4A は押せなくなり WAV になる
- クラウド（MEGA）機能は 0.3.6 で削除（ユーザーの指示）。クラウドに保存したミックスの曲は relativePath で探す（`core/paths.ts` の `resolveRelative`）ので、そのまま開ける
- 0.3.0（2026-11-18）で Mac 版より先に進んだ機能：ステム4分割（`stems.ts`、Spleeter 4stems を1ステム1ファイルの ONNX に。melody＝原音−他3つ）、ライブラリのフォルダ（`store/libraryFolders.ts`）、サンプラー（`core/sampler.ts`＝拍の位置に正確に鳴らす SamplerVoice、`store/sampler.ts`、`components/SamplerPanel.tsx`、タイムラインのサンプラーレーン）、ループタブ（`store/loops.ts`、`components/LoopEditor.tsx`）
- 画面は Ableton 風（0.3.0〜）：上のツールバー・左のブラウザ・中央のアレンジ（`Timeline.tsx` はトラック見出しを別キャンバス `HEAD_W` で描く）・下の詳細パネル（`components/Panel.tsx`、タブ＝`store.panelTab`）。右インスペクタは廃止し、`Inspector.tsx` は各タブで使う部品の置き場。つなぎ／CUE／ループの各エディタはパネル内に埋め込み。エディタのキー操作は `store.focusArea === 'panel'`（最後にパネル内をクリックした）の時だけ効く
- 作業の進め方（2026-11-18 ユーザーの指示）：大きな変更はブランチで進め、デバッグしてバグが無いことを確かめてから main に入れて push する
- 解析用プロセス（0.3.2〜）：レンダラーからではなく**メインプロセスから** fork し（`src/main/analysisHost.ts`）、MessagePort で中継する。Mac ではレンダラー（ヘルパーアプリ）から起動すると落ちる。Electron の utilityProcess は起動引数にファイルがあると別のスクリプトを読むので使わない
- Mac では onnxruntime のメモリアリーナを切る（`beatmodel.ts`。Electron の PartitionAlloc が大きなアライン確保で SIGTRAP を起こす）
- 自動更新（`src/main/updater.ts`）：このリポジトリ（2026-11-19 から公開）の最新リリースを見る（ログイン不要）。0.3.2 だけは存在しない `DJAW-releases` を見ていたので、0.3.3 は手で入れてもらう必要がある。Windows は NSIS を `/S --updated` で（/S を外すとインストーラーが止まる）、Mac は dmg からアプリを取り出し codesign で検証して終了時に入れ替え。ダウンロードは `session.downloadURL`（Chromium のダウンロード機能、パーティション djaw-updates）で、進み具合は `update:status`（段階・バイト数・速度・残り時間）でレンダラーの `UpdateCard` に送る。ボタン類のアイコンは `.tbtn` の inline-flex で中央に（`.icon` は display:block なので、そうしないと左に寄る）
- E2E テスト（`.github/workflows/e2e.yml`、手動起動。リポジトリが公開になったので GitHub の機械の利用は無料）：`tests/e2e/smoke.cjs` が配布版を起動し、無音再生（`DJAW_MUTE=1`）で音が流れているか・解析・ステム・書き出し（WAV/M4A/映像）・保存・.djaw を引数で開く を確認。`tests/e2e/update.cjs` が 9.9.9 への自動更新、`tests/e2e/onnx-probe.cjs` が解析プロセス単体。スクリーンショットは下書きリリース `e2e-results` に上がる
- 画面（0.3.5〜0.3.6）：ツールバーは3列のグリッドで再生バーが常にウィンドウ中央。詳細パネルは「大きく表示」（`panelMaximized`、Ctrl+Alt+F）でアレンジを隠して全面に（アレンジはマウントしたまま `display:none`）。タブの欄は段組み（`.panel-columns` が CSS columns、`.span-all` で全幅）。全体タブ `components/Overview.tsx`（各曲の波形を Automation.state で整形：フェーダー・EQ・フィルター・ステム。FX の帯・つなぎ・ミックス波形）、FX タブ上部の `components/FXWave.tsx`（波形＋FX ごとの強さのレーン、ドラッグで移動・長さ）
- 曲の読み込み順（0.3.4〜）：保存済みの解析 → 全曲の音声と簡易解析（`analyzeQuick`＝モデルなし、波形・エネルギーのテンポ）→ AI の解析を1曲ずつミックス順（`loadAnalyses`、`addFiles`）。追加した曲は簡易テンポで並べ、AI の結果で `refineProvisional` が直す（手で触った曲は直さない）。読み込み中はミックス波形を止める（`holdMixWaveform`）
- 標準サンプル（0.3.8〜）：`assets/samples/*.wav`（`scripts/make-samples.mjs` で合成。決まった乱数なので作り直しても同じ）、一覧と標準キットは `core/builtinSamples.ts`。asarUnpack で展開（`env.builtinSampleDir()`）。保存時は埋め込まず、別のインストール先のパスはファイル名で付け直す（`prepareSamples`）。新しいミックス（未保存）でサンプラーを開くと標準キットが入る
- Windows のコード署名（0.3.9〜準備）：Certum「Open Source Code Signing in the cloud」（SimplySign）。リリースの Windows ジョブで `scripts/certum-login.ps1` が SimplySign Desktop を入れて自動ログイン（ユーザー名＋TOTP を SendKeys）、`scripts/sign-win.cjs`（electron-builder の `win.signtoolOptions.sign`）が signtool で署名、`signtool verify /pa` で確認。secret `CERTUM_USERNAME`・`CERTUM_OTP`（otpauth:// の URI ごと、または Base32）が無いときは署名しない。ps1 の TOTP は E2E で `-SelfTest`（RFC 6238 の値）
- 映像プレビューの全画面：HTML Fullscreen API（`VisualPreview.tsx` の `toggleFullScreen`）。Electron では Esc で自動で抜けないので自前で処理
- つなぎエディタ（0.3.10〜）：レーンの後ろに成分の波形（`laneWave`：上＝前の曲・下＝この曲。LOW＝低音、MID/HIGH＝低音以外、ステムは分離した WAV を `services/stemPeaks.ts` で読んで表示）。編集グリッド `store.editGrid`（拍単位、0＝なし、設定に保存）は `components/GridSelect.tsx` でつなぎエディタと FX レーンが共有。説明文と選んだ点の操作は高さ固定の `.te-selbar` 行に置く（0.3.12。ツールバーの高さが変わるとレーンが動き、ダブルクリックがずれる）
- 0.4.0（2026-11-23）：
  - 重ねる曲（デッキ C／D）：`core/layers.ts`（`placeLayers`・`layerDecks`）、`store/layers.ts`、`ProjectFile.layers`。描画は重ねる曲ごとに 1 曲だけの RenderSession を作って足す（`session.ts`）。`layerParts`（全部／ボーカル／伴奏）はステム
  - テンポ変更の開始位置 `Clip.tempoStart`（新しく作ると `'afterTransition'`、未設定＝つなぎと同時＝0.3 までの動き）。ループ中のつなぎ `Clip.outPass`
  - 多言語（11 言語）：表は `src/core/locales/<lang>.json`（英語の文が鍵）。**L(...) を足したり英語を変えたら** `node scripts/i18n.mjs extract` → 増えた鍵の訳を `_parts/c<N>_*.json`（200 個ずつ、最後の部分は残り全部）に足して `node scripts/i18n-merge.mjs`（全言語 n/n になること）。保存される文（自動ミックスのメモ・候補名）は `captureLanguages` で作り、表示で `localize`。サンプラーの標準音の名前は `sampleName()` で今の言語に
  - 保存：WAV は FLAC（`core/flac.ts`、`Jobs.flac`、`cache/flac/`）にして埋め込む。設定 `compressAudio`・`embedLibraryAudio`・`reopenLast`・`keepInLibrary`
  - E2E の smoke に、テンポ変更・重ねる曲・全言語の表示（日本語や訳し漏れの英語が残っていないか）・FLAC で埋め込んだ .djaw を元ファイルなしで開く、を追加。映像プレビューを閉じた直後に Playwright が報告する名前なしの "illegal access" はアプリの外（window の error にも来ない）なので数えない
- 0.4.1（2026-11-23）：訳し漏れの総点検
  - DJAW が自分で付けて保存する名前は `core/defaultNames.ts`（`DefaultName` で作り、`ShownName` で表示。どの言語で作られても今の言語に。`reLocalize`）。サンプラーの標準音の昔の名前は `builtinSamples.ts` の `oldNames`
  - キーの名前（ショートカット一覧・kbd）は `core/keys.ts` の `keyCaps()`。リストの区切り・箇条書きの記号も L で（`'・'` を直書きしない）
  - main プロセスの L は coreL そのもの（ラッパーで包むと、組み立て時に足される鍵が落ちて訳されない）
  - `scripts/i18n.mjs extract` は鍵の順番を保つ（新しい鍵は最後に追加、使わなくなった鍵も残す）。1 つの訳を直すときは `node scripts/i18n-set.mjs <lang> '<English>' '<訳>'` → `i18n-merge.mjs`
  - E2E の言語チェックは、全タブ・全シート・右クリックメニュー（サブメニュー含む）・古い版の名前を、10 言語で見る
- 0.4.2（2026-11-27）：CUE タブに曲の中の時間、ツールバーに流している曲の時間（`renderer/nowPlaying.ts`＝その時いちばん音の大きい曲）、デッキに経過時間。`usePlayhead` の間引きで最後の位置が落ちていたのを直した
  - Windows の E2E で、重い操作の後に初めて映像プレビューを開くと Playwright が新しいウィンドウに付く時にレンダラーが落ちる（killed 1）。アプリ単体では落ちない（`tests/e2e/preview-stress.cjs`＝Playwright なし・素の CDP で 10 回開閉、ワークフローで毎回実行）。smoke は早めに一度開いて回避（`SMOKE_EARLY_PREVIEW=0` で再現を見られる）
- 0.4.3（2026-11-27）：音質
  - signalsmith-stretch（位相ボコーダー）は音圧を上げた曲のピークを最大 +6 dB 増やす（RMS は同じ）。それが ±1 で切られて音割れ、書き出しの正規化は全体を −6 dB 下げていた（こもって聞こえる）。対策：マスターのリミッター `core/render/limiter.ts`（−0.5 dBFS、先読み 3 ms、リリース 40 ms、ステレオ連動）。RenderSession は先読みの分だけ先に描画する（`renderFrame` が `absoluteFrame` より lookahead 先）ので時間はずれない。重ねる曲のサブセッションは `limit: false`
  - キーロックオフ（キーシフトなし）の曲は伸縮を通さず `core/render/vinyl.ts`（窓付き sinc、ランダムアクセスで遅延なし）でリサンプリング。ピークは元のまま
  - 測り方：実曲を 30 秒描画して、帯域ごとの dB・ピーク・RMS を元と比べる（高域の減りはない。問題はピークだった）
  - 映像の曲名カード（`visuals.ts` の `trackInfo`）：曲名・アーティストは 1 行（`fitLine` で縮め、入らなければ `scrollLine` で横に流す。時間はカードが出てからの秒数で決まるので書き出しとプレビューで同じ。端のフェードはグラデーションの塗りで＝下の絵を消さない）。形式・長さ・後の字幕は `TrackInfoSettings`（`store.visualInfo`、設定に保存、`VisualOptions.trackInfo`）、画面は `components/TrackInfoOptions.tsx`（書き出し画面と映像プレビューで共有）
  - 映像と音のずれ：AAC のエンコーダは先頭に無音（プライミング、Mac で 2112 サンプル）を付けるが mp4-muxer は edit list を書かない → 音が映像より約 44 ms 遅れていた。`core/render/mp4edit.ts`：`encoderDelay`（そのパソコンのエンコーダでクリックをエンコード→デコードして遅れを測る。Opus は pre-skip がヘッダにあり 0）と `addAudioEditList`（書き終えた mp4 の moov の音声 trak に edts/elst を挿入）。Mp4Writer.close の後に適用（M4A も）。確認：`tests/mp4edit.test.ts`（ffmpeg の AAC で）、`tests/e2e/av-sync.cjs`（WAV と MP4／M4A の音の位置を ffmpeg で相互相関、2 ms 以内。E2E で ffmpeg を入れて実行）
  - 映像プレビューは、表示されるまでの 1 リフレッシュ分先の瞬間を、最も近い 30fps のコマで描く（`VisualPreview.tsx`。以前は切り捨て＋31fps 間引きで 1〜2 コマ遅れ）
- 0.4.4（2026-11-29）：
  - つなぎエディタのレーン高さ（`TransitionEditor.tsx` の overhead 測定）が、スクロールバーやステム状況の折り返しで行ったり来たりし React #185（更新の無限ループ）で画面が止まっていた。同じ大きさでは数回で打ち切り（`settle`）、`.te-lanes` に `scrollbar-gutter: stable`
  - ステムの音量は読み込む時点で掛かる（`Voice.read`）ので、伸縮の先読み（`seekLength`＝入力＋出力の遅れ、約 120 ms）の分だけ先の時刻の Automation で決める（`Voice.stemLead`）。声部を作るときも始まりの値で（途中から再生したときの約 0.1 秒の漏れ）。テスト：`render.test.ts`（段差の位置 10 ms 以内、途中からの再生）、smoke の「stem lanes change the sound」（つなぎの途中から再生してタップで測る）
  - `player.update` が layers を送っておらず、重ねる曲があると編集のたびに再生をやり直していた
- 0.4.5（2026-11-29）：映像
  - 色はジャケットから（`artworkPalette`＝主な 2 色の h/s/v、`Moment.sat` で全体の彩度）。背景にぼかしたジャケット（`artGlow`）、衝撃波と火花と揺れ（`noteImpacts`/`drawImpacts`/`shake`、乱数は時刻の種で決まる＝書き出しとプレビューで同じ）、ビルドの点滅（`strobe`）。トンネルは進みを積算（`travel`、速さが変わっても飛ばない）
  - 盛り上がり（`intensity`）は、聞こえている曲すべての区間（つなぎ中は両方）と音の大きさ（`energy`→`loud`）の大きい方。LiveFeatures の基準は 30 秒の 97 パーセンタイル（以前は最大値で、一瞬の大音で 30 秒ほど暗くなっていた）
  - 曲名カードの時刻 `TrackVisual.cardAt`：設定 `TrackInfoSettings.at`（start/switch/end）＋曲ごとの `Clip.infoOffsetBeats`（「曲」タブ `TrackCardTiming`）。カードは cardAt で選ぶ（main と別）
- 0.4.6（2026-11-29）：映像の 2 色は `trackColours`（1 色目＝ジャケットの主な色、2 色目はジャケットの 2 色目が色相で 0.22 以上離れているときだけ、近ければ 1 色目から ±0.42。彩度は 0.8 以上。灰色のジャケットは曲の色）。テスト `tests/visuals.test.ts`。背景のジャケットの光は弱めた
- 0.4.7（2026-11-29）：「曲」タブは見出し付きのグループ（`Panel.tsx` の `PanelGroup`、`.panel-groups`／`.pgroup-body` は等幅のグリッド）。DeckTab は `KeySection`・`TrackTempoSection`・`BeatGridSection` に分割。曲名カードは曲ごとに `Clip.infoAt`（null＝全体の設定）＋`infoOffsetBeats`、時刻は `store.cardTiming(id)`（`store/video.ts` の `cardTimes`、trackTimeline も同じ計算）。帯 `CardTimingStrip`（`TrackInfoOptions.tsx`）でドラッグ
  - つなぎは mix-in の小節から数える：`models.transitionStart(c, master)`（曲の音声が mix-in より後に始まるとき c.start より前）。Automation.state／switchTime、つなぎエディタの範囲、タイムラインの長さ表示、simplify、演奏手順、曲名カードで使う。テスト `layout.test.ts`
  - `tests/e2e/monkey.cjs`：シード付きのランダム操作（編集・再生・Undo・タブ・ウィンドウ・言語・保存・タイムラインやレーンのドラッグ）を数百回、毎回 応答・エラー・状態の整合・再生中の位置と音を確認。E2E で 200 回（シード＝run 番号）。映像プレビューの開閉は Playwright がウィンドウに付くとレンダラーが落ちる（アプリ単体では落ちない）ので monkey では切り、`preview-stress.cjs`（素の CDP、開いている間に編集も）で確かめる
  - 速さ：`Lanes.points` が描いていないレーンの点を毎回 UUID 付きで作っていた（再描画で数百 ms）→ 固定の点をキャッシュ（`flatPoints`、凍結）。`Automation.switchPoint` はレーンのオブジェクト／種類と形で覚える。未知の `transition` は読み込み時に crossfade、`applyTransition` は無視
- 0.4.8（2026-12-03）：複数ウィンドウと 2 曲のコピペ
  - main.ts は `windows`（ウィンドウごとに slot 番号と canClose）。メニュー・ダイアログは押されたウィンドウ／送り主（`currentWindow`・`senderWindow`）へ。2 回目の起動（second-instance）や Mac の open-file は新しいウィンドウ（今のウィンドウが空＝`isEmptyDocument` ならそこ）。ファイル → 新しいウィンドウ（Ctrl+Shift+N）
  - 自動保存はウィンドウごと（slot 0＝`Autosave.djaw`、n＝`Autosave-n.djaw`、レンダラーは `env.window`）。起動時に残っている `Autosave-n` があればそのウィンドウも開いて復元を聞く。解析プロセスはウィンドウごと（`analysisHost.ts` のキーは `送り主id/lane`、ウィンドウが閉じたら終了）。アップデートの表示は全ウィンドウへ
  - 設定は他のウィンドウも書くので、`saveSettings` はこのウィンドウが変えた項目だけを上書き（`settingsBase` との差分、最近使ったミックスは合併）。言語を変えると他のウィンドウにも `languageChanged`
  - 2 曲のコピペ：`store/pairClipboard.ts`。ページの copy／paste イベントで、テキスト「DJAW: A → B」と独自の型 `application/x-djaw-pair+json`（Chromium のウェブ用カスタムデータ。どの DJAW ウィンドウでも読める）。選択がないと copy が無効になるので `beforecopy`／`beforepaste` を取り消す。メニューや右クリックからは `edit:copy`／`edit:paste`（main が webContents.copy/paste）。文字の入力欄・選択中の文字・シートが開いている時は普通のコピペ。貼り付けは `insertPair`（新しい id、同じ中身の曲がもう読み込まれていればそのファイル、空のミックスならそのテンポ、`loadAnalyses` で解析・音声）
  - E2E `tests/e2e/multi-window.cjs`（2 つ目のウィンドウ・Ctrl+C/V・メニュー・Undo・入力欄・設定・再起動で新しいウィンドウ・閉じる）。monkey に同じミックスへのコピペ
- 0.4.9（2026-12-03）：
  - つなぎ中の音量（ユーザーの hff.djaw で調査）：(1) signalsmith の伸縮は音圧の高い曲のピークを最大 +9 dB にし、マスターのリミッターが曲全体を約 4 dB 下げていた（テンポ変更がつなぎと同時に始まると、出る曲がつなぎで急に小さくなる）→ `Voice.restorePeaks`：伸縮へ入れた音のピーク（0.2 秒保持、−12 dB/秒で下がる）に、伸縮後の音をソフトニー（0.9P から tanh）で収める。(2) 2 曲の合計が上限を超えるとリミッターが全体を下げていた → `limiter.ts` の `Yield`（リミッターの前段）：主役でない曲を別バス `FL/FR` に描き、はみ出す分だけその曲を下げる（最大 −18 dB、リリース 80 ms、先読み 3 ms）。主役は `Automation.leadTime`／`leadPoint`（入る曲の重みが出る曲より 0.05 以上大きくなるまで出る曲。両方フルなら出る曲のまま。`switchTime` は同点で入る曲なので別）。テスト `render.test.ts`「the leading track keeps its level」（出る曲を射影で測る）「a loud track keeps its loudness when its speed changes」
  - ライブラリへのドラッグ：ミックスの曲（folder が null）をライブラリの最上位に落とすと `moveTracksToFolder` が何もしなかった。タイムラインの曲をライブラリ（`.library-section`）までドラッグすると `dropOnLibrary`（ドラッグの編集を Undo してから removeFromMix）。テスト用に `window.djawTimeline`
- 0.4.10（2026-12-03）：0.4.9 の `Yield`（主役でない曲だけを下げる）は削除。入る曲がはっきり大きくなった所から出る曲が −15〜20 dB にされ、つなぎエディタの表示と音が違っていた（ユーザーの hff.djaw で 8〜9 小節目から出る曲が消えた）。**描いたレーンのとおりに鳴らす**のが原則：合計のはみ出しはマスターのリミッターが全体を同じだけ下げる。`restorePeaks` は残す。テスト `render.test.ts`「each track sounds as drawn: none drops out」（出る曲の割合が小節ごとに 3 dB 以内で一定）
- 0.4.11（2026-12-03）：ミックスの音量バランス（ユーザーの hff.djaw で測定）
  - 重なりの沈み：テンポを合わせた音圧の高い 2 曲はキックが同時に鳴り、合計のピークが +3 dBFS 前後 → リミッターがキックのたびに全体を 3〜4 dB 下げていた。`Limiter` の前段にソフトクリップ（`knee` 0.7×上限＝約 −3.6 dBFS から tanh）で短いピークだけ丸める。テスト「kick peaks over the top are rounded off」
  - 重なりの音量：`RenderSession.renderOwn` は曲ごとに別バッファに描いて足す。各曲の聞こえる音の強さ（`Voice.power`、0.4 秒でならす）から `blendTarget`＝√(いちばん大きい曲の強さ／合計) を全曲に同じだけ掛ける（2 曲同じなら −3 dB、片方が小さければほぼ 0。ブロック内で滑らかに）。描いたレーンの比は変わらない。重ねる曲のサブセッション（limit: false）は対象外
  - 「曲どうしをそろえる」の目標は中央値だが `Loudness.matchCeiling`（−5 LUFS）より大きくしない
  - オートメーションだけで合計を見積もる方式（曲の中身を見ない）は、入る曲のイントロが静かでも出る曲を −3 dB していたので不採用
- 0.4.12（2026-12-04）：
  - M4A：Electron の WebCodecs には AAC エンコーダが無い（Mac・Windows とも isConfigSupported が false、48 kHz では答えが返らず書き出しが止まっていた）。`services/m4a.ts`：WAV を一時ファイルに書いてから OS のエンコーダで変換（Mac＝`/usr/bin/afconvert -f m4af -d aac@<rate> -b 256000`、Windows＝PowerShell から WinRT の `MediaTranscoder`、`MediaEncodingProfile.CreateM4a`、192 kbps。使えるかは短い無音を一度変換して確かめる）。Linux は不可。WebCodecs の isConfigSupported と `encoderDelay` は 4〜5 秒で打ち切り（`mp4.ts` の `answer`）。映像の音声は今までどおり（AAC が無ければ Opus）
  - おすすめの書き出し形式：`services/sourceInfo.ts`（ファイルの頭から WAV/AIFF/FLAC/MP3/MP4/Ogg を読み、`recommend`）、書き出し画面の `Recommended`。テスト `sourceInfo.test.ts`
  - つなぎエディタ：「対称（mirror）」を削除。描く線は入る側／出る側、選んでいない線の点は小さく表示し、クリックでその線に切り替え（`LaneCanvas` の `otherPoint`）。ひな形の線（`Lanes.sampled`）は 400 点で取り、`fitCurve` の許容を 0.03 に（ブレーキ等の段差が坂に、フィルターの形が 0.06 ずれていた）。テスト `lanesMatch.test.ts`（全スタイル×ランダムな形で、エディタの線と鳴る曲線が 0.04 以内）。`TransitionLanes.echoOut`（エコーアウトを手で直しても残る。`laneCurve` の echo）
  - 狭いウィンドウ：パネルのタブは container query で文字を隠す、CUE の再生バーは折り返す、FX のグリッドは小節番号の右端を空ける。`tests/e2e/ux.cjs`（入力欄でキーを押しても再生・編集・タブ切替が起きない、1000×640 と 1280×760 で全タブのボタンがはみ出さず重ならない）
  - テスト：`render.test.ts`「a fader step drawn in the transition editor is heard at that moment」（テンポ変更・mix-in が音より前でも 30 ms 以内）。monkey は準備した後の Undo から始める（準備の曲の追加まで戻すとミックスが空になる）
- リリースの前に E2E を Mac・Windows で通すこと（Linux のクラウドだけの確認で Mac 版が壊れていた前例あり）
- まだ Windows 実機で確認していないもの：AAC（Media Foundation）での M4A／映像書き出し、映像プレビューの別ウィンドウ、iTunes XML の実データ

## 7. 参考：Mac 版の状態（2026-11-05）

Mac 版で最近入れた機能（すべて仕様として移植対象）：
- 自動ミックスがユーザーの手作りミックスから学んだ傾向（ジャンル別のペース、ドロップtoドロップ）
- 演奏手順（実機で再現するための操作手順）と SoundCloud 用の曲リスト（切り替え時刻はつなぎの曲線から判定）
- 同じ 2 曲のつなぎ方を複数「候補」として保存・比較・採用（TransitionTake）
- 隣り合う曲の色が被らない（ClipPalette）
- ミックス波形の部分的な再描画（変更箇所だけ描き直し、20 秒操作がなければ全体を正確に描き直し）
- つなぎエディタのレーン：フェーダー・EQ に加え、フィルター・エコー・リバーブ、ボーカル／伴奏
- 映像付き書き出し・映像プレビュー・オート VJ（フレーズ単位で切り替え）・ターンテーブルにジャケット
- 書き出しの残り時間表示（安定した段階に入ってから推定）
- 同じ曲を二重に読み込まない（パスと中身の指紋の両方で判定）
- ターンテーブルの回転を滑らかに（表示の更新に合わせて補間した時計で描く）

Mac 版の既知の課題（Windows 版では設計で回避できる）：書き出しとプレビューの約 20ms の差（AVAudioUnitTimePitch の速度ずれと補正の過渡）。
