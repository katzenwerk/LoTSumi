# ライセンスと、ブラウザへ配るデコーダ

LoTSumi 自身のコードは MIT License です(`LICENSE`)。このページは、LoTSumi が配布する
`engine/decoder.wasm`(ブラウザで動く FFmpeg)に関する条件と、その確認方法をまとめたものです。
法的な助言ではなく、事実と手順の記録です。

## 0. ライセンスの及ぶ範囲

| ファイル | ライセンス |
|---|---|
| LoTSumi 自身のファイル（`index.js`、`engine/*.js`（`decoder-module.js` を除く）、`engine/decoder.c`、`engine/build.sh`、`demo/`（`demo/vendor/` を除く）、`tools/`、`docs/`） | MIT（`LICENSE`） |
| `engine/decoder.wasm` | FFmpeg（LGPL 2.1 以降）を含むため、LGPL の条件で配布。MIT は FFmpeg の部分には及びません |
| `engine/decoder-module.js` | Emscripten が生成した接続コード（MIT / NCSA）。FFmpeg のコードは含まれません（文字列の検索で確認） |
| `demo/vendor/aribb24.js` | MIT（`demo/vendor/LICENSE.aribb24`） |

## 1. decoder.wasm に含まれるもの

`engine/decoder.wasm` は、次を静的にリンクした 1 つのバイナリです。

| 構成要素 | 内容 | ライセンス |
|---|---|---|
| FFmpeg 7.1.5(libavformat、libavcodec、libavutil、libswresample) | MPEG-TS の分離、MPEG-2 Video と AAC の復号、音声の変換 | LGPL 2.1 以降 |
| `engine/decoder.c` | 上記を使う C のラッパー | MIT(LoTSumi) |
| Emscripten 4.0.23 のランタイム(musl libc、compiler-rt を含む) | WASM の実行に必要な部分 | MIT / NCSA(Emscripten)、MIT(musl)、compiler-rt のライセンス |

FFmpeg は、`--disable-gpl --disable-version3 --disable-nonfree` で構成しています。GPL や nonfree の
部品は含まれず、LGPL 2.1 以降のまま配布されます。

### FFmpeg の構成(`engine/BUILD.txt` と `engine/build.sh` の実際の指定)

- 無効: `--disable-everything`、`--disable-programs`、`--disable-avdevice`、`--disable-avfilter`、
  `--disable-swscale`、`--disable-postproc`、`--disable-network`、`--disable-zlib`、`--disable-bzlib`、`--disable-lzma`、
  `--disable-iconv`。
- 有効: ライブラリは `avformat`、`avcodec`、`avutil`、`swresample` のみ。
  デマルチプレクサは `mpegts`、デコーダは `mpeg2video`、`aac`、`aac_latm`、
  パーサは `mpegvideo`、`aac`、`aac_latm` のみ。
- **FFmpeg のソースには変更を加えていません**(`build.sh` にパッチの適用はありません)。

注: `decoder.wasm` の中には、FFmpeg の汎用の表(コーデック名の一覧など)も含まれるため、文字列を検索すると、
有効にしていないコーデック名が見つかることがあります。有効な部品の根拠は、上記の configure 指定です。

## 2. 対応するソースと、再ビルドの方法

- FFmpeg 7.1.5: https://ffmpeg.org/releases/ffmpeg-7.1.5.tar.xz
  SHA-256 `de668509caf9e35e3cd162473441fdb29538c6d96ed080292b3cf9e6fc5d558f`
  (`build.sh` が取得し、検証します)
- Emscripten: 4.0.23(https://github.com/emscripten-core/emsdk/tree/4.0.23)。他のバージョンでは `build.sh` が停止します。
- ビルドの設定と手順: `engine/build.sh`、結果の記録は `engine/BUILD.txt`。
- ラッパーのソース: `engine/decoder.c`。FFmpeg を変更・差し替えて再リンクする場合も、同じ手順で行えます。

```sh
# Emscripten 4.0.23 と make、curl、tar、xz が必要です。
engine/build.sh                 # FFmpeg を取得して decoder.wasm を再生成します。
tools/check-wasm.sh             # 同梱の decoder.wasm と、BUILD.txt の SHA-256 が一致するか確認します。
```

期待する SHA-256(`engine/BUILD.txt`):

```
15060be7e7655d7cd1d8127e56c4befc6d02b31d71a028226a2b44bfcf0cdc96  decoder.wasm
2f38363e3aa83828926f19d3b13bfdadc024ca8d5b634a81a1aec88bc1c8ad21  decoder-module.js
```

**未確認**: 別の環境で `build.sh` を実行して、同じ SHA-256 になるか(ビット単位の再現性)は、確認しておりません。
一致しない場合でも、同じ設定から同等のものを得られますが、検証は SHA-256 ではなく、ビルド記録(`BUILD.txt`)との
照合になります。

## 3. 配布物に含まれるライセンス文書

- `engine/COPYING.LGPLv2.1`: LGPL 2.1 の全文
- `engine/NOTICE.emscripten.txt`: Emscripten、musl、compiler-rt の通知
- `demo/vendor/LICENSE.aribb24`: aribb24.js(MIT)
- `THIRD_PARTY_NOTICES.md`: 上記の一覧
- GitHub Pages の公開物にも、これらを含めます(`tools/build-pages.sh`)。デモのページの下部から参照できます。

## 4. LoTSumi を組み込んで配信する場合

`decoder.wasm` を自分のサービスから配信する場合は、LGPL の条件に従う必要があります。目安は次のとおりです。

- FFmpeg を使っていることと、LGPL 2.1 以降であることを、利用者に分かる形で示す。
- ライセンス文書(上記 3)を、配信物に含める、またはリンクする。
- 対応するソース(上記 2 の入手先とビルド記録)を、利用者が入手できるようにする。
- FFmpeg を変更した場合は、その変更内容を提供する。
