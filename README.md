# LoTSumi

**ブラウザで動く、地デジ MPEG-TS 再生ライブラリ**

`FFmpeg WASM` ・ `WebGL2` ・ `MIT（同梱の FFmpeg WASM は LGPL）`

日本の地上デジタル放送の録画と LIVE を、サーバー側でトランスコードすることなく、ブラウザ上で直接再生する組み込み用ライブラリです。

> [!IMPORTANT]
> **iOS 27 以降の iPhone・iPad で使う場合は、ページを HTTPS で配信してください。**
> `http://` で開くと、WebKit の制限で処理が大幅に遅くなり、映像が止まるなど正常に再生できない場合があります。家庭内のアドレス（`192.168.x.x` など）も対象です。詳しくは [iOS 27 以降の Safari と HTTP](#ios-27-以降の-safari-と-http) を参照してください。

- MPEG-2 Video と AAC（AAC LATM を含む）を、FFmpeg WASM で直接復号。
- 1080i の映像を、WebGL2 でフィールド順に沿って描画（Bob、または動き適応型のインターレース解除）。自動逆テレシネにも実験的に対応。
- ARIB 字幕・文字スーパーのデータと同期時刻を提供（描画は組み込み先。デモは aribb24.js を使用）。
- **SharedArrayBuffer を使わず、COOP/COEP の設定が不要。** 組み込み先の Web アプリケーションに、特別な HTTP ヘッダーを要求しません。
- ブラウザ標準の映像デコーダーや、端末のハードウェアデコーダーに依存しない再生方式。
- 録画のシーク、再生速度の変更（音程を保つ）、音声トラックの切り替え、LIVE の再生に対応。
- 特定の録画管理アプリケーションや配信システムに依存しない構成。

**[ブラウザでデモを試す](https://katzenwerk.github.io/LoTSumi/demo/)**（インストール不要。手元の TS ファイルを選んで再生します）

完成した再生アプリケーションではなく、Chinachu のような録画管理・視聴アプリケーションに組み込むためのライブラリです。`demo/` には、利用方法を示すサンプルを用意しています。

## デモ

デモは、次の 2 通りで試せます。

| | ① GitHub Pages のデモ | ② 手元で動かすデモ |
| --- | --- | --- |
| 開き方 | [ブラウザで開く](https://katzenwerk.github.io/LoTSumi/demo/) | `node tools/serve.mjs` を実行し、`http://127.0.0.1:8080/demo/` を開く |
| 準備 | なし（インストールもサーバーも不要） | Node.js（外部パッケージは不要） |
| TS の与え方 | 手元の TS ファイルを選ぶ、またはドロップ | ファイルの選択に加え、TS の URL も指定できる（Chinachu の録画など） |
| 向いている場面 | まず試す、他の人に見せる | コードを変更して試す、配信元の TS を URL で再生する、スマートフォンで確認する |

### ① GitHub Pages のデモ

**[https://katzenwerk.github.io/LoTSumi/demo/](https://katzenwerk.github.io/LoTSumi/demo/)**

- 手元の TS ファイルを選ぶか、ページにドロップすると、その端末のブラウザ内だけで再生します。ファイルはアップロードされません。
- 録画のファイルは、このリポジトリにも、Pages にも含まれません。
- 特別な HTTP ヘッダーは不要です（SharedArrayBuffer を使用していません）。
- Pages には TS を置いていないため、URL を指定した再生はできません（ファイルを選んでください）。
- このページは、[.github/workflows/pages.yml](.github/workflows/pages.yml) で配信しています。

### ② 手元で動かすデモ

```sh
node tools/serve.mjs
```

PC のブラウザで `http://127.0.0.1:8080/demo/` を開きます。URL での再生、別ポートの TS 配信の転送、LAN 内のスマートフォンでの確認などの手順は、[手元でデモを起動する](#手元でデモを起動する)を参照してください。

## 背景と目的

地デジの映像は、再生環境や映像ソースによって、映像が乱れるなど正常に再生できない場合があります。FFmpeg でトランスコードすることで、こうした問題を回避できる場合がありますが、サーバー側に処理負荷がかかります。

LoTSumi は、FFmpeg による映像・音声の復号と映像の描画を端末側（ブラウザ）で行うことで、サーバー側でのトランスコードを不要にするものです。

主な目的は、サーバーの負担を減らすことです。FFmpeg でトランスコードした場合と同等の再生品質を目指していますが、同一の品質を保証するものではありません。

処理負荷はサーバーから端末へ移ります。再生できる端末の目安は、[端末性能](#端末性能)を参照してください。

## 仕組みの概要

サーバーは MPEG-TS を配信するだけです。MPEG-TS の取得から、デマルチプレクス、映像・音声の復号、描画、音声との同期までは、すべて**再生端末のブラウザ内**で処理します（図の枠の内側）。

```mermaid
flowchart TD
    A["HTTP(S) サーバー"] -->|"MPEG-TS を配信"| B
    subgraph T["再生端末のブラウザ内"]
        B["Web Worker"] --> C["FFmpeg WASM"]
        C --> D["MPEG-2 Video 復号"]
        C --> E["AAC 復号"]
        D -->|"YUV"| F["WebGL2"]
        E -->|"PCM"| G["Web Audio"]
        F --> H["映像表示"]
        G --> I["音声出力"]
        G -. "再生時計・同期" .-> F
    end
```

詳細は「[仕組み](#仕組み)」を参照してください。

## 依存関係

LoTSumi は JavaScript と FFmpeg WASM で構成されています。再生コアは外部の JavaScript ライブラリやフレームワークを必要としません。

| ライブラリ・ツール | バージョン | 用途 |
| --- | --- | --- |
| FFmpeg | 7.1.5 | MPEG-TS の分離、映像・音声の復号、音声の変換。WASM として同梱 |
| aribb24.js | 2.0.25 | デモでの ARIB 字幕・文字スーパーの描画 |
| Emscripten | 4.0.23 | FFmpeg WASM のビルド時のみ使用 |

FFmpeg は WASM として同梱しているため、サーバーや端末に別途インストールする必要はありません。

aribb24.js はデモで使用しており、再生コアは依存していません。

Node.js は、手元でデモを開くための小さな HTTP サーバー（`tools/serve.mjs`、外部パッケージなし）を起動する際の選択肢であり、ライブラリ自体の実行には必要ありません。

Chinachu や Mirakurun などの特定のシステムにも依存しません。動作条件を満たす HTTP(S) サーバーから MPEG-TS を取得できれば利用できます。

## 動作条件

### ブラウザ

以下の機能に対応している必要があります。

- WebAssembly
- Web Worker
- Fetch API（ストリーム読み取り）
- WebGL2
- Web Audio API

これらの機能に対応していない古いブラウザは対象外です。

音声の開始には、クリックやタップなどの利用者の操作が必要です。

SharedArrayBuffer、AudioWorklet、WebCodecs は使用しません。このため、COOP/COEP の設定は不要です。

FFmpeg WASM は、マルチスレッドと SIMD を無効にしてビルドしています。

ページが非表示になると、再生を一時停止します。

#### iOS 27 以降の Safari と HTTP

**iOS 27 以降の端末で使う場合は、ページを HTTPS で配信してください。** `http://` で開くと、正常に再生できない場合があります。

iOS 27 以降では、`http://` で開いたページの JavaScript と WebAssembly の実行が大幅に遅くなります。映像の復号が間に合わず、音声は出ていても映像が止まったり、再蓄積をくり返したりする場合があります。家庭内のアドレス（`192.168.x.x` など）も対象です。iOS のほかのブラウザでも、同じエンジン（WebKit）を使うものは影響を受けます。

これは、WebKit の保護機能が、HTTP のページで JIT（実行中に機械語へ変換して高速化する仕組み）を無効にするためです。WebKit では意図された動作とされており（[WebKit Bug 324968](https://bugs.webkit.org/show_bug.cgi?id=324968)）、LoTSumi 側では回避できません。HTTPS のページは、この制限を受けないと報告されています。

2026年12月に、JIT の一部を HTTP のページでも使えるようにする変更が WebKit に取り込まれました（[WebKit PR 83654](https://github.com/WebKit/WebKit/pull/83654)）。WebAssembly では、簡易な変換を行う BBQ が有効になり、より強い最適化を行う OMG は無効のままです。この変更を含む iOS では HTTP でも改善する可能性がありますが、対応する iOS のバージョンと、正常に再生できるかどうかは未確認です。

### サーバー

- ライブラリ一式と MPEG-TS を HTTP(S) で配信できること。
- MPEG-TS は、再生ページと同じオリジンの URL で配信すること。
- 録画の配信では、バイト Range リクエストに対応すること。
- Range リクエストに対して、正しい `Content-Range` と総ファイルサイズを含む HTTP 206 レスポンスを、非圧縮の本文で返すこと。
- LIVE の配信では、連続した MPEG-TS のレスポンスを返すこと。

サーバー側での映像・音声のトランスコードは不要です。ただし、元の MPEG-TS を配信するための通信帯域が必要です。

## 対応形式と制約

### 対応

- MPEG-2 Video と AAC（AAC LATM を含む）を含む MPEG-TS。
- 8 bit の YUV 4:2:0、4:2:2、4:4:4。
- 最大 1920×1088 の映像。
- プログレッシブ映像。
- インターレース映像の Bob 描画と、動き適応型のインターレース解除。
- 録画の再生、シーク、再生速度の変更（0.5〜2 倍）、音声 PID の切り替え。
- LIVE の再生。
- ARIB 字幕・文字スーパーのデータ取得。

インターレース映像は、フレームのフィールド順に従って、2 フィールドをそれぞれ描画します。止まっている部分は2つのフィールドを合わせて表示し、動いている部分だけを補間する「動き適応」も選べます（`deinterlace` オプション）。

自動逆テレシネにも実験的に対応しています。

### 非対応

- MPEG-2 Video 以外の映像（H.264 など）。
- AAC 以外の音声。
- 8 bit 以外の映像。
- 1920×1088 を超える映像。
- 認証情報を埋め込んだ URL。
- リダイレクトを伴う URL。
- 再生ページと異なるオリジンの URL。

### LIVE の制約

LIVE には、総再生時間、シーク、再生速度の変更がありません。

一時停止から再開する場合は、新しい接続を開きます。

音声は既定の PID を使用します。ステレオ音声の場合は、左右のチャンネルを切り替えられます。

## 組み込み方

ライブラリ一式を HTTP(S) で配信します。

ページには映像を描画する `canvas` 要素と、再生・終了のボタンを用意します。

再生はクリックやタップなど、利用者の操作から開始してください。再生のたびに新しいインスタンスを使用します。

```js
import { DirectPlayback } from './index.js';

let player;

document.getElementById('start').addEventListener('click', async () => {
    if (player) return;

    try {
        player = new DirectPlayback(document.getElementById('picture'));

        player.addEventListener('error', event => {
            console.error(event.detail.error);
        });

        player.load('/sample.ts');
        await player.play();
    } catch (error) {
        console.error(error);
        player?.destroy();
        player = undefined;
    }
});

const stop = () => {
    player?.destroy();
    player = undefined;
};

document.getElementById('stop').addEventListener('click', stop);
window.addEventListener('pagehide', stop);
```

LIVE の場合は、`load()` の代わりに `loadLive()` を使用します。

```js
player.loadLive(url);
await player.play();
```

再生コントロール、番組情報、全画面表示などの UI は、組み込み先のアプリケーションで実装してください。

## API

入口は `DirectPlayback` です。`EventTarget` を継承しています。

### インスタンスの生成

```js
new DirectPlayback(canvas, {
    inverseTelecine: false,
    telecineHint: null,
    deinterlace: 'bob'
});
```

`inverseTelecine` は自動逆テレシネを有効にするオプションです。既定では無効です。

`telecineHint` は、番組が film 素材である可能性が高いことを伝えるヒントです。`'film'` を指定すると、逆テレシネが少ない根拠で周期を採用します。`null`（既定）では標準の規則で判定します。`'film'` 以外の値は `null` と同じに扱います。LoTSumi は TS からジャンルを読まないため、ジャンルの判定は呼び出し側で行います。全番組に付けると誤った採用が増えるため、アニメや映画など、可能性の高いジャンルの番組にだけ付けてください。根拠と評価は [docs/ivtc-spec.md](docs/ivtc-spec.md) の §4d にあります。

`deinterlace` はインターレース解除の方式です。`'bob'`（フィールド内の補間）と `'adaptive'`（動き適応）を指定できます。現在の既定は `'bob'` です。

### 入力と再生操作

| API | 内容 |
| --- | --- |
| `load(url, startSeconds?, {chaseStatusUrl}?)` | 録画の読み込み。開始位置を秒単位で指定可能。`chaseStatusUrl` を渡すと追っかけ再生 |
| `loadLive(url)` | LIVE の読み込み |
| `play()` | 再生 |
| `pause()` | 一時停止 |
| `seek(seconds, audioPid?)` | 再生位置の変更。録画のみ。受け付けたかどうかを真偽値で返す |
| `setPlaybackRate(rate)` | 再生速度の変更（0.5〜2。範囲外は端に丸める）。音程は変えない。録画のみ。受け付けたかどうかを真偽値で返す |
| `destroy()` | 再生の終了とリソースの解放。Worker の終了待ちがある場合は Promise を返す |

### 追っかけ再生

録画中で、ファイルがまだ伸びている TS を再生します。

```js
player.load('/api/recording/ID/chase.m2ts', 0, {
    chaseStatusUrl: '/api/recording/ID/chase.json'
});
```

- `chaseStatusUrl` は、`{size, complete, identity, recordingStart}` の JSON を返す URL です。2 秒ごとに問い合わせます。
- TS の URL は、伸びたファイルの範囲を Range で返す必要があります（1 回の応答が要求より短くてもかまいません）。
- 最初に得た `identity` と `recordingStart` を、両方の URL のクエリに付けて固定します。途中で別の録画ファイルに変わると、再接続のあとエラーになります。
- 末尾に追いつくと、ファイルが伸びるのを待ってから続きを読みます。`duration` とシークできる範囲は、伸びに合わせて広がります（`durationchange`）。
- `complete` が真で、サイズが 2 秒変わらなければ、末尾で普通に終わります（`ended`）。
- 読み込みや状態の取得に失敗すると、再接続を続けます。30 秒続くとエラーになります。
- `chase` イベントの `detail.phase` は `reading`（読み込み中）、`waiting`（伸びを待機中）、`reconnecting`（再接続中）のいずれかです。

これらの形は Chinachu の chase API（mpeg2toh264 の追っかけ再生）と同じです。手元では `node tools/serve.mjs --chase 録画.ts` で、伸びる録画を模擬できます（デモの「入力」で「追っかけ」を選び、TS URL に `/chase.m2ts` を入力）。

### 再生状態

| プロパティ | 内容 |
| --- | --- |
| `paused` | 一時停止状態 |
| `ended` | 再生終了状態 |
| `currentTime` | 現在の再生位置 |
| `duration` | 録画の総再生時間。判明するまでは `NaN` |
| `playbackRate` | 現在の再生速度 |
| `videoWidth` | 映像の幅 |
| `videoHeight` | 映像の高さ |
| `aspect` | 表示アスペクト比 |

### 音声

| API・プロパティ | 内容 |
| --- | --- |
| `setVolume(volume, muted)` | 音量（0〜1）とミュートの設定 |
| `audioTracks` | 音声トラックの一覧（`pid`、`language`、`selected`） |
| `audioChannels` | 音声のチャンネル数 |
| `channelMode` | 音声チャンネルの設定（`both`、`left`、`right`） |

録画の音声トラックは、`seek(currentTime, pid)` で変更します。

### 描画

| API・プロパティ | 内容 |
| --- | --- |
| `renderingMode` | 現在の描画方式 |
| `setInverseTelecine(enabled)` | 自動逆テレシネの有効・無効 |
| `telecineHint` | 指定中のヒント（`film` または `null`） |
| `setTelecineHint(hint)` | ヒントの変更。ライブ再生で番組が替わったときなどに使う。次の判定から反映し、採用中の周期は保つ |
| `deinterlace` | 指定中のインターレース解除の方式（`bob` または `adaptive`） |
| `setDeinterlace(mode)` | インターレース解除の方式の変更 |

`renderingMode` は以下のいずれかを返します。

- `null`：描画開始前
- `progressive`：通常描画
- `bob`：Bob によるインターレース解除
- `adaptive`：動き適応型のインターレース解除
- `inverse-telecine`：逆テレシネ

### ARIB 字幕・文字スーパー

| イベント・プロパティ | 内容 |
| --- | --- |
| `private_stream_1` | 字幕・文字スーパーなどのデータを通知するイベント |
| `detail.data` | データ本体（ArrayBuffer） |
| `detail.pts` | データの PTS（秒） |
| `captionTime` | 字幕などの表示に使用する同期時計 |

LoTSumi 自体は、字幕・文字スーパーを描画しません。

データと同期時刻を提供するため、描画は組み込み先で実装してください。

デモでは aribb24.js を使用しています。接続例は [demo/captions.js](demo/captions.js) を参照してください。

### イベント

| イベント | 内容 |
| --- | --- |
| `play` | 再生開始操作 |
| `playing` | 再生中 |
| `pause` | 一時停止 |
| `seeking` | シーク開始 |
| `seeked` | シーク完了 |
| `timeupdate` | 再生位置の更新 |
| `durationchange` | 総再生時間の変更 |
| `ratechange` | 再生速度の変更 |
| `resize` | 映像サイズの変更 |
| `audiotracks` | 音声トラック情報 |
| `audiochannels` | 音声チャンネル情報 |
| `renderingmodechange` | 描画方式の変更 |
| `deinterlacefallback` | 描画が間に合わず、動き適応から Bob に戻したことの通知（`detail.late`、`detail.ticks`） |
| `ended` | 再生終了 |
| `status` | 状態通知（`detail` は文字列） |
| `chase` | 追っかけ再生の状態（`detail.phase`、`detail.size`、`detail.complete`） |
| `warning` | 破損箇所を飛ばして再生を続けたことの通知（`detail.message`、`detail.from`、`detail.to`） |
| `error` | エラー通知（`detail.error`） |

### 再生速度

`setPlaybackRate()` で、録画を 0.5〜2 倍の速度で再生します。音声は、音程を変えずに長さだけを変えて（WSOLA）鳴らし、映像はその音声に合わせて提示します。

- 速度を変えても、すでに鳴らす予定に入っている音声（0.5 秒弱）は元の速度のまま流れます。そのため、変更が音に表れるまで少し遅れます。
- 速度は、シークや再読み込みのあとも保ちます。
- 倍速再生では、通常の再生より多くの計算（映像の復号・描画と音声の伸縮）を行うため、端末の負荷が高くなります。処理性能の低い端末では、処理が追いつかず正常に再生できない場合があります。

### 破損したデータ

録画の再生を始めたあとで、データの破損により復号や位置の特定ができなくなった場合は、止まらずに少し先から読み直します。読み直す位置は、復号が進んだ所の 0.5 秒先です。同じ所で続けて失敗すると、飛ばす幅を 2 倍ずつ広げ、32 秒を超えると `error` になります。再開したときに `warning` イベントで、飛ばした範囲（`from`、`to`。秒）を通知します。

LIVE と、再生が始まる前の失敗は、これまでどおり `error` になります。

受信が途切れて時刻が飛んでいる録画で、その区間の位置を指定した場合は、途切れの後から再生します。

## 端末性能

映像・音声の復号をブラウザ上のソフトウェアで行うため、再生性能は端末の処理性能に依存します。

ハードウェアデコーダーは使用しませんが、映像の描画、YUV から RGB への変換、インターレース解除（Bob・動き適応）には WebGL2 を使用します。

### 動作確認済み端末

以下は筆者の環境での動作確認結果です。

Android 端末については、十分な動作検証を行えていません。

| 端末 | 1440×1080i | 1920×1080i | 備考 |
| --- | --- | --- | --- |
| iPhone 16 Plus | 再生可 | 再生可 | iOS 27.2 |
| iPhone SE（第2世代） | 再生可 | 再生可 | iOS 18.5。倍速再生も可 |
| iPad Air（第1世代） | 対象外 | 対象外 | 古い Safari のため |
| FireTV Stick 4k MAX | 再生不可 | 再生不可 | スペック不足 |

再生可否は、ブラウザのバージョン、端末の処理性能、映像ソースなどによって異なります。

上記は再生可否の確認結果であり、CPU 使用率、フレームレート、消費電力などの定量的な性能評価は未実施です。


### 主な処理負荷

主な処理負荷は、次の3段階に分けられます。

1. **MPEG-2 の復号**

   単一の Worker で、デマルチプレクス、映像と音声の復号をまとめて処理します。

   FFmpeg WASM は、SIMD、アセンブラ最適化、マルチスレッドを無効にした構成です。現時点では、MPEG-2 の復号が主な負荷になると考えています。

2. **YUV データの転送**

   復号した各フレームの Y、U、V の3面を Worker からメインスレッドへ渡し、WebGL のテクスチャに転送します。

   映像の解像度が大きくなるほど、転送量は増加します。

3. **映像の描画**

   インターレース映像の Bob 描画では、1フレームにつき2回の描画を行います。

   動き適応では、これに加えてフレームごとに動きを求める描画を1回行い、前のフレームの3面をテクスチャに残します（コピーはせず、2組のテクスチャを交互に使います）。画面の更新が遅れる状態が続いたときは、自動的に Bob に戻します。

   自動逆テレシネを有効にした場合は、フレームの標本化と判定処理がメインスレッドに加わります。

再生速度を等倍以外にすると、音声の伸縮がメインスレッドに加わります。また、速度に比例して、1 秒あたりに復号・転送・描画する映像の枚数が増えます。

### メモリ管理

主なメモリ上限は以下のとおりです。

| 項目 | 上限 |
| --- | --- |
| WASM ヒープ | 初期 48 MiB、最大 128 MiB |
| 圧縮映像の待機データ | 最大 16 MiB |
| 復号後の YUV フレーム | 最大15枚、かつ 46 MiB |

これらは各領域の上限であり、ブラウザ全体のメモリ使用量を示すものではありません。

## 手元でデモを起動する

`demo/` には、LoTSumi の利用方法と動作を確認するためのサンプルを用意しています。

GitHub Pages のデモ（インストール不要）は、上の「[デモ](#デモ)」を参照してください。ここでは、**手元の PC でデモを動かす場合**の手順を説明します。このリポジトリのルートディレクトリで、Node.js 付属のみで動く小さなサーバーを起動します。

```sh
node tools/serve.mjs
```

PC のブラウザで `http://127.0.0.1:8080/demo/` を開いてください（このアドレスは、手元のサーバー用で、GitHub Pages のデモとは別です）。ポートは `--port`、公開するアドレスは `--host` で変えられます。

このサーバーはバイト Range に対応しています（`python3 -m http.server` は Range に対応しないため、URL を指定した再生が失敗します）。

デモでは、TS ファイルを選ぶか、TS の URL を入力し、録画または LIVE を選択して再生します。ファイルを選ぶ場合、サーバーは TS を配信しません。

### 録画ファイルの再生

手元の TS ファイルは、ページでファイルを選べば再生できます。URL で再生する場合は、利用者が用意した TS ファイルを HTTP サーバーの配信ルートに置きます。

例えば、`sample.ts` を配置した場合は、デモの TS URL 欄に以下を入力します。

```text
/sample.ts
```

録画ファイルは同梱していません。

### スマートフォンなどでの動作確認

信頼できる LAN 内で、起動コマンドを `node tools/serve.mjs --host <PCのLANアドレス>` に置き換えます。

スマートフォンなどの端末から、以下の URL を開いてください。

```text
http://<PCのLANアドレス>:8080/demo/
```

iOS 27 以降の端末では、この方法（HTTP）だと正常に再生できない場合があります。HTTPS で配信するか、WebKit 側の改善を待つ必要があります（[iOS 27 以降の Safari と HTTP](#ios-27-以降の-safari-と-http)）。

### LIVE の再生

LIVE の再生には、デモと同じオリジンで連続した MPEG-TS を配信するエンドポイントが必要です。

必要に応じて、既存の配信サーバーでデモと TS を同じホスト・ポートにまとめてください。

静的 HTTP サーバーを起動するだけでは、LIVE 配信は開始されません。

### 別ポートの TS 配信を PC で使う

デモと TS 配信のポートが異なる場合は、PC 上のデモサーバーを転送付きで起動できます。

以下の配信元は、実際のホスト・ポートに置き換えてください。

```sh
node tools/serve.mjs --proxy http://127.0.0.1:20772
```

手元のデモ（`http://127.0.0.1:8080/demo/`）の TS URL 欄には、配信元 URL のパスを入力します。

Chinachu の場合の入力例：

```text
/api/recorded/RECORDING_ID/file.m2ts
```

デモサーバーが、ルート以下にないパスを `--proxy` の配信元へ転送することで、ブラウザから同じオリジンで TS を取得できます。

録画を再生する場合は、転送先が Range リクエストに対応し、デモサーバーを経由しても正しい Range 応答が返る必要があります。

この起動例は PC のループバックに限定しています。

## 性能計測

デモには、処理を段階ごとに分けて負荷を確認するための計測モードがあります。

[手元でデモを起動する](#手元でデモを起動する)と同じ手順で HTTP サーバーを起動し、デモの URL に `?mode=...` を付けて開きます。

計測モードでは、通常の再生の代わりに計測を行います。音声は出力せず、`render` 以外では映像も表示しません。

### 計測モード

| URL パラメータ | 処理の範囲 |
| --- | --- |
| `?mode=audio` | HTTP 取得、デマルチプレクス、AAC の復号 |
| `?mode=decode` | 上記に MPEG-2 の復号を追加。復号した映像は WASM 内で破棄 |
| `?mode=transfer` | 上記に YUV のコピーとメインスレッドへの転送を追加 |
| `?mode=render` | 上記に WebGL へのアップロードと描画を追加 |
| `&stats=0` | 計測値の集計と表示を停止。計測自体の影響を確認するためのオプション |

例えば、MPEG-2 の復号性能を確認する場合は、以下の URL でデモを開きます。

```text
http://127.0.0.1:8080/demo/?mode=decode
```

### 負荷の切り分け

隣り合う計測モードの差から、追加した処理による負荷を推定できます。

| 比較するモード | 確認する処理負荷 |
| --- | --- |
| `decode` と `audio` | MPEG-2 の復号 |
| `transfer` と `decode` | YUV のコピーと転送 |
| `render` と `transfer` | WebGL への転送と描画 |

計測モード間で処理のタイミングなども変化する可能性があるため、差分は個々の処理負荷の目安として扱ってください。

### 計測項目

| 項目 | 内容 |
| --- | --- |
| 音声枯渇 | 復号した音声が再生位置に間に合わなかった回数と合計時間 |
| 音声先行量 | 復号済みで未再生の音声の長さの最小値 |
| Worker 処理中 | Worker への要求から応答までの時間の割合。TS の待ち時間を含む |
| コーデック処理時間 | 音声・映像のコーデック呼び出し時間と、1枚あたりの平均 |
| 受信映像 | 映像の PTS 間隔の平均と最大、50 ms を超えた回数 |
| 提示推定 | 音声に合わせて映像を表示した場合の毎秒の推定枚数と、省略した枚数 |
| WebGL 描画 | JavaScript 側の描画呼び出し時間の平均 |

受信映像と提示推定は `transfer` と `render` で確認できます。

29.97fps の映像では、PTS 間隔は約 33.4 ms です。

WebGL 描画の計測は `render` のみで、GPU 側の処理完了までの時間は含みません。

### 計測上の制約

計測モードは、実際の再生とは以下の点が異なります。

- 音声は実際には出力せず、再生時計をシミュレーションします。
- 音声デバイスの遅延や、画面の更新との同期は反映されません。
- `render` はインターレース映像でも1フレームにつき1回だけ描画します。Bob の2回目の描画と、動き適応の動きを求める描画は行いません。
- 自動逆テレシネの処理は含まれません。
- ページが非表示になると、計測を停止します。
- iOS 27 以降の端末で HTTP のページを計測すると、端末本来の性能より大幅に遅い値になります。

比較する場合は、同じ録画の同じ区間を、同じ端末・同じ LAN で計測してください。

発熱や操作の応答性については、計測値とは別に実際の端末で確認してください。

計測モードは処理負荷の切り分けを目的としており、通常再生時の性能を直接保証するものではありません。

## 仕組み

LoTSumi は、MPEG-TS の取得から映像・音声の復号、描画までをブラウザ内で処理します。

（全体の流れの図は、冒頭近くの「[仕組みの概要](#仕組みの概要)」にあります。）

### 主な構成

| ファイル | 役割 |
| --- | --- |
| [engine/decode-worker.js](engine/decode-worker.js) | HTTP 取得、デマルチプレクス、映像・音声の復号を単一の Worker で処理 |
| [engine/decoder.c](engine/decoder.c) | FFmpeg の libavformat にカスタム AVIO を渡し、同一番組から MPEG-2 Video と AAC の最初の組を選択 |
| [engine/video.js](engine/video.js) | WebGL2 による映像描画、YUV から RGB への変換、フィールド順に沿った Bob 補間と動き適応型のインターレース解除、SAR の反映 |
| [engine/playback.js](engine/playback.js) | Web Audio による PCM の連続再生、音声時計を基準とした映像の同期 |
| [engine/time-stretch.js](engine/time-stretch.js) | 再生速度を変えるときの、音程を保った音声の伸縮（WSOLA） |

映像は PTS に従って提示し、再生位置に対して遅れた映像は省略します。

YUV から RGB への変換とインターレース解除は GPU 側で処理します。

録画と LIVE は、Worker と再生コアを共用しています。

### 自動逆テレシネ（実験）

放送には、film 素材（23.976fps）を 29.97i に焼き込んだ「ハードテレシネ」の番組があり、そのまま Bob で表示すると動きが粗く見えます。`?ivtc=1`（デモ）または `inverseTelecine` で有効にすると、映像の中身から 2:3 の周期を推定し、元の 24 コマに戻して表示することを試みます。

現在は、おおよそ次のような方針で試験しています。

- フィールドの繰り返しが同じ位相で複数回見えたときだけ、周期を採用する。繰り返しが見えないことでは、候補を取り消さない。
- 周期を採用している間も、織り込んだ絵に縞が 2 枚続けて出たら解除する。
- 周期が決まらない間は、従来どおり Bob にする。
- 映像から判定できない素材では、無理に採用しない。

判定に誤りがありうる実験的な機能です。素材によっては採用されず、Bob のままになります。設計の詳細、数値の根拠、既知の限界は [docs/ivtc-spec.md](docs/ivtc-spec.md) にあり、評価には [tools/telecine-eval](tools/telecine-eval) を使っています。

設計にあたって、VLC の逆テレシネ処理の考え方を参照しています（コードは写していません）。実装は仕様書から書き起こし、しきい値は自前の測定で決めています。

### 動き適応型のインターレース解除

Bob では、字幕の縁や細い横線のように1ライン単位の模様が、フィールドごとに1ライン上下して見えます。`deinterlace: 'adaptive'` では、画素ごとに動きを見て、止まっている部分は2つのフィールドを織り合わせて元の解像度で表示し、動いている部分だけを補間します。

- 画素ごとに動きの履歴を持ち、動き出しはすぐ、止まったと見なすのは数フレーム後にする。
- 織り合わせた結果に縞が出る部分は、止まっていても補間する。ただし、長く止まっている細い線は縞と区別して残す。
- 補間は、上下だけでなく斜め2方向も比べて、輪郭に沿って行う。
- 逆テレシネで周期が決まっている間は、逆テレシネを優先する。

設計と、録画を使った比較の結果は [docs/deinterlace-spec.md](docs/deinterlace-spec.md) にあります。yadif・bwdif などの既存手法の考え方を参考にしています。

## ビルド

通常の利用では、同梱している FFmpeg WASM を使用するため、ビルドは不要です。

### FFmpeg WASM の構成

`engine/decoder.wasm` は、FFmpeg 7.1.5 を Emscripten 4.0.23 でビルドし、C のラッパーと静的リンクしたものです。

使用する機能は以下に絞っています。

- MPEG-TS のデマルチプレクサー（mpegts）
- MPEG-2 Video デコーダー
- AAC デコーダー
- 対応するパーサー
- 音声変換（swresample）

GPL、version3、nonfree、エンコーダー、ネットワーク、マルチスレッド、SIMD は無効にしています。

### 再ビルド

ビルドに関する情報は、以下のファイルを参照してください。

| ファイル | 内容 |
| --- | --- |
| [engine/BUILD.txt](engine/BUILD.txt) | ビルド設定、ハッシュ、リンクフラグ |
| [engine/build.sh](engine/build.sh) | ビルドスクリプト |
| [engine/decoder.c](engine/decoder.c) | FFmpeg を利用する C のラッパー |

再ビルドには Emscripten 4.0.23 が必要です。

```sh
./engine/build.sh
```

以下の環境変数でビルド環境を指定できます。

| 環境変数 | 内容 |
| --- | --- |
| `LOTSUMI_FFMPEG_BUILD_ROOT` | ビルド用作業ディレクトリ。既定は `~/lotsumi-ffmpeg-build` |
| `JOBS` | ビルド時の並列処理数 |

## ライセンス

### LoTSumi

LoTSumi 自身のコード（JavaScript、`engine/decoder.c`、ビルドスクリプト、ツール、ドキュメント）は [MIT License](LICENSE) です。

ただし、`engine/decoder.wasm` には FFmpeg（LGPL 2.1 以降）が含まれるため、MIT ではなく LGPL の条件で配布します。MIT は、FFmpeg の部分には及びません。借りているものは、それぞれ元のライセンスのままです。ファイルごとの区分は [docs/licenses.md](docs/licenses.md)、一覧は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。

### FFmpeg

`engine/decoder.wasm` は、[FFmpeg](https://ffmpeg.org/) 7.1.5 のライブラリを静的リンクして作成しています。

FFmpeg は GNU Lesser General Public License version 2.1 or later（LGPL 2.1 以降）で提供されています。

ライセンスの全文は [engine/COPYING.LGPLv2.1](engine/COPYING.LGPLv2.1) を参照してください。

### Emscripten

FFmpeg WASM のビルドには Emscripten 4.0.23 を使用しています。

関連する通知は [engine/NOTICE.emscripten.txt](engine/NOTICE.emscripten.txt) を参照してください。

### aribb24.js

デモに同梱している aribb24.js 2.0.25 は、[monyone/aribb24.js](https://github.com/monyone/aribb24.js) のものです。

ライセンスは [MIT License](demo/vendor/LICENSE.aribb24) です。

### FFmpeg WASM の配布・再配布

`decoder.wasm` は、GPL を有効にせず（`--disable-gpl --disable-version3 --disable-nonfree`）構成した FFmpeg 7.1.5 を含み、LGPL 2.1 以降のまま配布します。FFmpeg のソースには変更を加えていません。

含まれる部品、FFmpeg のソースの入手先と SHA-256、ビルドの手順（`engine/build.sh`、`engine/BUILD.txt`、`engine/decoder.c`）、再ビルドの確認方法は、[docs/licenses.md](docs/licenses.md) にまとめています。ライセンス文書は [engine/COPYING.LGPLv2.1](engine/COPYING.LGPLv2.1)、[engine/NOTICE.emscripten.txt](engine/NOTICE.emscripten.txt)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあり、デモの公開物にも含まれます。

Web アプリケーションに組み込んで配信する場合も、FFmpeg の利用表示、ライセンス文書の同梱またはリンク、対応するソースの入手先の提示など、適用される条件を確認してください。

参考：

- [FFmpeg License and Legal Considerations](https://ffmpeg.org/legal.html)
- [GNU Lesser General Public License version 2.1](https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html)

## 状況と既知の制約

- 自動逆テレシネは実験的な機能です。検出後、映像ソースによっては Bob などの描画方式に戻る場合があります。
- 端末ごとの定量的な性能評価は未実施です。
- Android 端末など、十分に動作検証できていない環境があります。
- 処理性能の低い端末では、映像や音声の処理が実時間に間に合わない場合があります。
- 録画の再生位置の探索には、有効な映像の PTS が必要です。
- 別の環境で `engine/build.sh` を実行し、同梱の `decoder.wasm` と同じ SHA-256 になるかは、未確認です（[docs/licenses.md](docs/licenses.md)）。

